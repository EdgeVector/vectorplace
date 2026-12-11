#!/usr/bin/env python3
"""Run People-backed VectorPlace invitations in the selected LastDB Cloud environment.

One fresh enrolled publisher and one unpaid recipient exercise the real managed
app sessions, generic cloud mailbox and ordinary publisher-signed grants.
The trusted private LastDB Cloud operation provisions the publisher's paid account;
public app CI does not receive that authority or claim this cloud proof passed.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import selectors
import shlex
import signal
import shutil
import subprocess
import tempfile
import time
import urllib.error
import urllib.request

from node import Programs
from share_node import hex32_id, local_node, no_cloud_account, report, until
from support import OperationError, decode_json, failure, require, running, summary
from vectorplace_org_share import (
    APP, SYNC_SECONDS, apps_dir, fail, install_people, install_vectorplace,
    launcher_env, node_key, people_root, reader_refused, require_ci, vectorplace,
)

INVITE_STATUSES = {"preparing", "open", "bound", "publishing", "complete", "waiting", "downloading",
                   "ready", "cancelled", "expired", "failed"}
INVITE_ACTIONS = {"recover_status", "prepare_canvas", "save_handle", "create_invitation", "identity", "sign",
                  "verify", "seal", "open", "fetch", "upload", "register_voucher", "databases"}
INVITE_REASONS = {"native_refusal", "mailbox_origin_unavailable", "mailbox_configuration", "mailbox_contract",
                  "paid_account_required", "voucher_used", "cloud_payment_required", "publisher_permission_missing",
                  "app_database_binding_mismatch", "native_transport", "people_command", "type_error",
                  "local_state_error", "invalid_request", "permission_denied", "conflict", "busy", "no_cloud_account"}

STARTUP_REFUSALS = (
    "app_registration_missing", "paid_account_required", "permission_denied",
    "no_cloud_account", "mailbox_configuration", "native_transport",
)


def startup_diagnostic(log, *, flow, node, exit_code):
    """Return closed, non-secret startup fields; never return arbitrary log text."""
    observed = log.read_text(encoding="utf-8", errors="replace")[:65536].lower()
    refusal = next((label for label in STARTUP_REFUSALS if label in observed), None)
    return {
        "flow": flow,
        "node": node,
        "exit": exit_code if isinstance(exit_code, int) else "running",
        "refusal": refusal or ("process_exit" if isinstance(exit_code, int) else "ready_timeout"),
    }


class BrowserOperation:
    """One real Chrome session; private stdin/stdout never become CI logs."""
    def __init__(self, root):
        self.root = root
        self.serial = 0
        self.process = subprocess.Popen(
            ["bun", str(Path(__file__).with_name("vectorplace_browser.mjs")), str(root)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )

    def __enter__(self):
        return self

    def action(self, action, **fields):
        self.serial += 1
        message = json.dumps({"id": self.serial, "action": action, **fields}).encode() + b"\n"
        try:
            self.process.stdin.write(message)
            self.process.stdin.flush()
            with selectors.DefaultSelector() as ready:
                ready.register(self.process.stdout, selectors.EVENT_READ)
                require(bool(ready.select(180)), "browser_" + action + "_deadline")
            reply = decode_json(self.process.stdout.readline())
        except (OSError, ValueError):
            fail("browser_" + action + "_process")
        if "error" in reply and action == "create":
            print(json.dumps({"browserCreateFailure": reply.get("diagnostic") or {}}), flush=True)
            if picture := reply.get("screenshot"):
                summary(f"- Actual browser create: **failed**; redacted `{picture['file']}` SHA-256 `{picture['sha256']}`")
        require(reply.get("id") == self.serial and "error" not in reply, "browser_" + action,
                detail=reply.get("error") or "unexpected browser operation reply")
        result = reply.get("result") or {}
        if result.get("screenshot"):
            picture = result["screenshot"]
            summary(f"- Actual browser {action}: **pass**; redacted `{picture['file']}` SHA-256 `{picture['sha256']}`")
        return result

    def __exit__(self, *_):
        try:
            if self.process.poll() is None:
                self.action("close")
            self.process.stdin.close()
            self.process.wait(timeout=15)
        finally:
            if self.process.poll() is None:
                self.process.terminate()
                try:
                    self.process.wait(timeout=60)
                except subprocess.TimeoutExpired:
                    self.process.kill()
                    self.process.wait(timeout=5)
            if not self.process.stdin.closed:
                self.process.stdin.close()
            self.process.stdout.close()
            self.cleanup_browser()

    def cleanup_browser(self):
        # A hard-killed controller cannot run JS finally. Signal only the
        # Chrome group bearing this exact fresh root's private profile path.
        prefix = str(self.root / "vp-browser-")
        def owned_groups():
            result = subprocess.run(["ps", "-ww", "-x", "-o", "pid=,pgid=,command="],
                                    capture_output=True, text=True, timeout=5)
            require(result.returncode == 0, "browser_cleanup_observer")
            groups = set()
            for line in result.stdout.splitlines():
                parts = line.strip().split(None, 2)
                if len(parts) != 3:
                    continue
                try:
                    arguments = shlex.split(parts[2])
                except ValueError:
                    continue
                if any(value.startswith("--user-data-dir=" + prefix) for value in arguments):
                    groups.add(int(parts[1]))
            return groups
        for group in owned_groups():
            try:
                os.killpg(group, signal.SIGKILL)
            except ProcessLookupError:
                pass
        deadline = time.monotonic() + 10
        while owned_groups():
            require(time.monotonic() < deadline, "browser_process_cleanup")
            time.sleep(0.1)
        for profile in self.root.glob("vp-browser-*"):
            require(not profile.is_symlink() and profile.resolve().parent == self.root
                    and profile.stat().st_uid == os.getuid(), "browser_profile_ownership")
            shutil.rmtree(profile)


@contextmanager
def canvas_server(node, root, name, *, crash=False):
    """Run the real managed VectorPlace server, including its People worker."""
    log = root / f"{name}-vectorplace.log"
    with log.open("wb") as output:
        process = subprocess.Popen(
            [str(apps_dir(node) / "bin" / APP), "serve", "--port", "0", "--no-open"],
            env=launcher_env(node), stdin=subprocess.DEVNULL, stdout=output, stderr=output,
            start_new_session=True,
        )
        try:
            deadline = time.monotonic() + 45
            address = None
            while time.monotonic() < deadline and process.poll() is None:
                match = re.search(r"VectorPlace listening at (http://127\.0\.0\.1:[0-9]+)",
                                  log.read_text(encoding="utf-8", errors="replace")[:65536])
                if match:
                    address = match.group(1)
                    break
                time.sleep(0.5)
            if address is None:
                diagnostic = startup_diagnostic(log, flow=name, node=node.home.name, exit_code=process.poll())
                require(False, "invitation_server_start",
                        detail="Managed VectorPlace startup classification: " + json.dumps(diagnostic, sort_keys=True))
            yield address
        finally:
            # The launcher can supervise Bun. Signal this exact owned group so
            # a crash kills the server too, while its detached worker sees EOF.
            try:
                os.killpg(process.pid, signal.SIGKILL if crash else signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                process.wait(timeout=15)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=5)
            await_worker_state(node, present=False)


def await_worker_state(node, *, present):
    """Observe only the exact owned-home worker; never emit process arguments."""
    deadline = time.monotonic() + 45
    home = str(node.home)
    while time.monotonic() < deadline:
        result = subprocess.run(["ps", "-ww", "-x", "-o", "command="], capture_output=True,
                                text=True, timeout=5)
        require(result.returncode == 0, "invitation_worker_observer")
        found = False
        for line in result.stdout.splitlines():
            try:
                arguments = shlex.split(line)
            except ValueError:
                continue
            if home in arguments and all(part in arguments for part in (
                    "invitation", "process", "--watch", "--exit-on-stdin-close")):
                found = True
                break
        if found == present:
            return
        time.sleep(0.25)
    fail("invitation_worker_start" if present else "invitation_worker_shutdown",
         "The exact owned-home People worker did not reach its expected lifecycle state.")


def canvas_http(address, path, body=None):
    payload = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(address + path, data=payload,
                                     headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=90) as response:
            raw = response.read(1024 * 1024)
    except urllib.error.HTTPError as error:
        # Error bodies and successful replies can contain invitation secrets.
        fail("invitation_http", f"HTTP {error.code} on {path.split('?')[0]}")
    return decode_json(raw)


def invitation_operation_ids(address):
    """Return only opaque operation handles for before/after membership checks."""
    operations = canvas_http(address, "/api/invitations").get("operations", [])
    return {item["operationId"] for item in operations
            if isinstance(item, dict) and isinstance(item.get("operationId"), str)}


def canvas_element_keys(address):
    """Identify exact records without relying on titles or prior history."""
    return {(item.get("tile_key"), item.get("range_key"))
            for item in canvas_http(address, "/api/elements").get("elements", [])
            if isinstance(item, dict)}


def await_invitation(address, operation, done):
    deadline = time.monotonic() + SYNC_SECONDS
    last_status = "unknown"
    while time.monotonic() < deadline:
        result = canvas_http(address, f"/api/invitations/status?operation={operation}")
        last_status = result.get("status")
        if done(result):
            return result
        if last_status in ("failed", "expired", "cancelled", "declined"):
            # People supplies fixed UI text and closed diagnostic labels only.
            # Never emit the full receipt, which can contain the invitation.
            detail = {key: result[key] for key in ("status", "error", "diagnostic") if key in result}
            fail("invitation_terminal", json.dumps(detail, sort_keys=True))
        time.sleep(2)
    fail("invitation_deadline", f"Invitation remained {last_status}")


def exact_published_element(address, expected):
    """Return the authoritative copy of one proposal, never a title match."""
    records = canvas_http(address, "/api/elements")
    for element in records.get("elements", []):
        if (element.get("element_id") == expected["element_id"]
                and element.get("tile_key") == expected["tile_key"]
                and element.get("range_key") == expected["range_key"]):
            if (element.get("element_title") == expected["element_title"]
                    and element.get("revision") not in (None, "", "pending")
                    and element.get("created_by") == expected["created_by"]):
                return element
    return None


def invitation_flow(publisher, invitee, root, environment, browser, invitee_key, *, role, canvas_name):
    """Exercise create/join/reload through VectorPlace's actual People-backed API."""
    metadata = publisher.call("/api/version")
    require("mailbox" in metadata.get("extensions", []), "mailbox_release_required",
            detail="This operation needs a signed LastDB release with the generic mailbox extension.")
    with canvas_server(publisher, root, "invite-owner-create", crash=True) as owner_url:
        active_before = canvas_http(owner_url, "/api/info")["info"]["database_id"]
        legacy_link = canvas_http(owner_url, "/api/canvases/share").get("share_link")
        require(isinstance(legacy_link, str) and legacy_link.startswith("lastdb-read-v1."),
                "invitation_legacy_address_link")
        try:
            started = browser.action("create", url=owner_url, name=canvas_name, flow="access", role=role,
                                     **({"selectRole": role} if role != "submit" else {}))
        except OperationError:
            try:
                state = canvas_http(owner_url, "/api/invitations")
                safe = []
                for operation in state.get("operations", [])[:4]:
                    diagnostic = operation.get("diagnostic") or {}
                    reason = diagnostic.get("reason")
                    labels = {"phase": diagnostic.get("phase") if isinstance(diagnostic.get("phase"), str)
                              and diagnostic["phase"] in INVITE_STATUSES else "unknown",
                              "action": diagnostic.get("action") if isinstance(diagnostic.get("action"), str)
                              and diagnostic["action"] in INVITE_ACTIONS else "unknown",
                              "reason": reason if isinstance(reason, str) and (reason in INVITE_REASONS or
                              re.fullmatch(r"mailbox_http_[1-5][0-9]{2}", reason)) else "unknown"}
                    code = diagnostic.get("httpStatus")
                    labels["httpStatus"] = code if type(code) is int and 0 <= code <= 599 else 0
                    status = operation.get("status")
                    safe.append({"status": status if isinstance(status, str) and status in INVITE_STATUSES else "unknown",
                                 "hasError": bool(operation.get("error")), "diagnostic": labels,
                                 "progress": {key: value is True for key, value in (operation.get("progress") or {}).items()
                                              if key in ("requestUploaded", "recipientBound", "grantRecorded",
                                                         "grantPublished", "responsePrepared", "attached")}})
                print(json.dumps({"createBackendProgress": {"operations": safe,
                                                          "hasWorkerError": bool(state.get("workerError"))}}), flush=True)
            except (OperationError, OSError, ValueError):
                print(json.dumps({"createBackendProgress": {"unavailable": True}}), flush=True)
            raise
        request_id = started.get("operationId")
        require(isinstance(request_id, str), "invitation_create_handle")
        prepared = await_invitation(owner_url, request_id, lambda value: isinstance(value.get("invitation"), str))
        database = hex32_id(prepared.get("databaseId"), "invitation_database")
        invitation = prepared["invitation"]
        require(prepared.get("role") == role,
                "invitation_selected_read_role" if role == "read" else "invitation_default_role")
        require(any(item.get("id") == database and item.get("name") == canvas_name
                    for item in canvas_http(owner_url, "/api/canvases").get("canvases", [])),
                "invitation_friendly_canvas_name")
        require(canvas_http(owner_url, "/api/info")["info"]["database_id"] == active_before,
                "invitation_create_preserves_active_canvas")
        sticky = vectorplace(publisher, "sticky", "--title", "People invitation proof", "--text",
                             "Canvas content delivered through a People invitation", "--db", database, "--json")
        initial = sticky.get("element")
        require(sticky.get("status") == "applied" and isinstance(initial, dict)
                and all(isinstance(initial.get(field), str) and initial[field]
                        for field in ("element_id", "tile_key", "range_key", "element_title", "created_by")),
                "invitation_initial_canvas_element")
        expected_initial = {field: initial[field]
                            for field in ("element_id", "tile_key", "range_key", "element_title", "created_by")}
        wrapped = role == "read"
        copied = browser.action("copy", operationId=request_id, flow="access", role=role, wrapper=wrapped)
        require(copied.get("invitationSha256") == hashlib.sha256(invitation.encode()).hexdigest(),
                "invitation_browser_copy_material")
        require(copied.get("wrapped") is wrapped, "invitation_browser_transfer_form")
        summary(f"- Actual invitation transfer mode: `{copied.get('mode')}` (material digest matched).")
        await_worker_state(publisher, present=True)
    # The publisher worker is gone, so the real recipient must wait after Join.
    browser.action("offline", role=role, flow="access")
    with canvas_server(invitee, root, "invite-recipient") as joiner_url:
        operations_before = invitation_operation_ids(joiner_url)
        legacy = browser.action("legacy-address", url=joiner_url, invitation=legacy_link,
                                role=role, flow="access")
        require(legacy.get("acceptRequestsBeforeJoin") == 0 and legacy.get("fragmentCleared") is True
                and legacy.get("legacyAcceptRequests") == 1 and legacy.get("peopleJoinRequests") == 0
                and legacy.get("inspectRequests") == 0 and legacy.get("remainedOnRecipient") is True,
                "invitation_legacy_address_bar_route")
        if wrapped:
            invalid = browser.action("invalid", url=joiner_url, role=role, flow="access")
            require(invalid.get("rejected") == 4 and invalid.get("noJoin") is True
                    and invalid.get("operationsUnchanged") is True,
                    "invitation_invalid_wrappers_do_not_join")
            require(invalid.get("wrapperOriginRequests") == 0 and invalid.get("remainedOnRecipient") is True,
                    "invitation_invalid_wrappers_stay_local")
        preview = browser.action("preview", url=joiner_url, name="Invited canvas", role=role,
                                 flow="access", wrapper=wrapped)
        require(preview.get("wrapperOriginRequests") == 0 and preview.get("remainedOnRecipient") is True,
                "invitation_wrapper_stays_local")
        require(preview.get("inspectRequests", 0) >= 1
                and preview.get("foreignInvitationApiRequests") == 0,
                "invitation_inspection_uses_recipient_origin")
        require(invitation_operation_ids(joiner_url) == operations_before,
                "invitation_preview_does_not_join")
        joined = browser.action("join", role=role, flow="access", wrapper=wrapped, name="Invited canvas")
        join_id = joined.get("operationId")
        require(isinstance(join_id, str), "invitation_join_handle")
        if wrapped:
            require(joined.get("normalizedResume") is True, "invitation_wrapper_raw_join_identity")
        require(canvas_http(joiner_url, "/api/invitations/status?operation=" + join_id).get("status") == "waiting",
                "invitation_waits_for_publisher")
        with canvas_server(publisher, root, "invite-owner-resume") as owner_url:
            resumed = await_invitation(owner_url, request_id, lambda value: value.get("inviteId") == prepared.get("inviteId"))
            require(resumed.get("databaseId") == database, "invitation_create_resume")
            require(any(item.get("id") == database and item.get("name") == canvas_name
                        for item in canvas_http(owner_url, "/api/canvases").get("canvases", [])),
                    "invitation_friendly_name_resume")
            received = await_invitation(joiner_url, join_id, lambda value: value.get("status") == "ready")
            require(received.get("databaseId") == database, "invitation_join_database")
            browser.action("ready", role=role, flow="access", operationId=join_id)
            selected = canvas_http(joiner_url, "/api/info")
            require((selected.get("info") or {}).get("connection_state") == "ready", "invitation_canvas_ready")
            require((selected.get("info") or {}).get("database_id") == database,
                    "invitation_recipient_selected_database")
            require((selected.get("info") or {}).get("database_name") == "Invited canvas",
                    "invitation_friendly_join_name")
            until("invitation_canvas_exact_data",
                  lambda: exact_published_element(joiner_url, expected_initial), bool)
            if role == "read":
                owner_canvas = canvas_http(owner_url, "/api/canvases/select", {"database": database})
                require((owner_canvas.get("info") or {}).get("database_id") == database,
                        "invitation_reader_owner_canvas")
                publisher_before = canvas_element_keys(owner_url)
                recipient_before = canvas_element_keys(joiner_url)
                reader_refused(invitee, database)
                require(canvas_element_keys(owner_url) == publisher_before,
                        "invitation_reader_no_publisher_record")
                require(canvas_element_keys(joiner_url) == recipient_before,
                        "invitation_reader_no_recipient_record")
                summary("- Read-role recipient mutation is refused without an extra element on either replica: **pass**")
                return
            # A submit invitation may propose changes but cannot directly write
            # the publisher's canvas. Use the installed VectorPlace command,
            # then require the ordinary owner-side settlement to make the
            # proposed record visible at the publisher.
            submitted = vectorplace(invitee, "sticky", "--title", "Submit role contribution", "--text",
                                    "Submitted through the invited contributor role", "--db", database, "--json")
            proposal = submitted.get("element")
            mutation_id = submitted.get("mutation_id")
            require(submitted.get("status") == "pending" and isinstance(mutation_id, str) and mutation_id
                    and isinstance(proposal, dict)
                    and all(isinstance(proposal.get(field), str) and proposal[field]
                            for field in ("element_id", "tile_key", "range_key", "element_title")),
                    "invitation_submit_proposal")
            expected = {field: proposal[field] for field in ("element_id", "tile_key", "range_key", "element_title")}
            expected["created_by"] = invitee_key
            require(expected["element_title"] == "Submit role contribution", "invitation_submit_exact_title")
            def mutation_published():
                status = invitee.call("/v1/x/databases", {
                    "action": "write_status", "database": database, "mutation_id": mutation_id,
                }).get("status")
                if status == "not_accepted":
                    fail("invitation_submit_not_accepted")
                return status == "published"
            until("invitation_submit_published",
                  mutation_published, bool)
            # The CLI submits through its own process, so this server's local
            # pending list does not authoritatively track that mutation. Select
            # the invited canvas explicitly before reading the owner's copy:
            # invitation creation intentionally preserves the prior active one.
            owner_canvas = canvas_http(owner_url, "/api/canvases/select", {"database": database})
            require((owner_canvas.get("info") or {}).get("database_id") == database,
                    "invitation_submit_owner_canvas")
            until("invitation_submit_settlement",
                  lambda: exact_published_element(owner_url, expected), bool)
            until("invitation_submit_recipient_readback",
                  lambda: exact_published_element(joiner_url, expected), bool)
            element = sticky["element"]
            vectorplace(publisher, "update", "--tile", element["tile_key"], "--range", element["range_key"],
                        "--title", "Updated through ordinary relay", "--db", database, "--json")
            until("invitation_later_update",
                  lambda: any(item.get("element_title") == "Updated through ordinary relay"
                              for item in canvas_http(joiner_url, "/api/elements").get("elements", [])), bool)
    with canvas_server(invitee, root, "invite-recipient-resume") as joiner_url:
        resumed = canvas_http(joiner_url, "/api/invitations/status?operation=" + join_id)
        require(resumed.get("status") == "ready" and resumed.get("databaseId") == database,
                "invitation_join_resume")
        browser.action("resume", url=joiner_url, role=role, flow="access", operationId=join_id)
        selected = canvas_http(joiner_url, "/api/info")
        require((selected.get("info") or {}).get("database_name") == "Invited canvas",
                "invitation_friendly_join_name_resume")
    summary(f"### People invitations in VectorPlace on {environment.upper()}\n\n"
            "- Managed publisher worker: **pass**\n"
            "- Publisher SIGKILL stops its exact owned worker before restart: **pass**\n"
            "- Prepare an invitation without contact exchange: **pass**\n"
            "- Unpaid recipient joins through People: **pass**\n"
            "- Exact canvas opens with verified initial data: **pass**\n"
            f"- {role}-role recipient behavior: **pass**\n"
            f"- {'HTTP(S)-wrapped' if wrapped else 'Raw'} invitation paste: **pass**\n"
            "- Later publisher update reaches the recipient through ordinary sharing: **pass**\n"
            "- Publisher and recipient server restart retain their operations: **pass**\n")


def write_preview_flow(publisher, invitee, root, browser):
    """Use the actual new-canvas browser control to check write invitation wording."""
    with canvas_server(publisher, root, "invite-write-preview-owner") as owner_url:
        started = browser.action("create", url=owner_url, name="Write preview canvas", role="write",
                                 selectRole="write", flow="preview")
        request_id = started.get("operationId")
        require(isinstance(request_id, str), "invitation_write_create_handle")
        prepared = await_invitation(owner_url, request_id,
                                   lambda value: isinstance(value.get("invitation"), str))
        require(prepared.get("role") == "write", "invitation_write_role")
        browser.action("copy", operationId=request_id, role="write", flow="preview")
    with canvas_server(invitee, root, "invite-write-preview-recipient") as joiner_url:
        operations_before = invitation_operation_ids(joiner_url)
        browser.action("preview", url=joiner_url, name="Write preview canvas", role="write", flow="preview")
        require(invitation_operation_ids(joiner_url) == operations_before,
                "invitation_write_preview_does_not_join")
    summary("- Write-role selector creates an edit invitation and preview says Can edit any item: **pass**")

def people_ci_helper(name):
    # Load the shared helper from the exact reviewed People checkout, not a
    # similarly named module elsewhere in the private operation's PYTHONPATH.
    path = people_root() / "ci/lib" / f"{name}.py"
    require(path.is_file(), "people_ci_helper_missing")
    spec = importlib.util.spec_from_file_location(f"vectorplace_{name}", path)
    require(spec is not None and spec.loader is not None, "people_ci_helper_missing")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main():
    require_ci()
    cloud = people_ci_helper("people_app_environment")
    environment = cloud.app_environment()
    provisioned_publisher = people_ci_helper("people_paid_publisher").provisioned_publisher
    os.environ.setdefault("PEOPLE_DIRECT_DAEMON_LOG", "daemon.log")
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin-dir", type=Path, required=True)
    parser.add_argument("--version", required=True)
    args = parser.parse_args()
    programs = Programs(args.bin_dir.resolve(strict=True), args.version, dict(os.environ))
    temp_root = os.environ.get("RUNNER_TEMP") or "/tmp"
    if len(temp_root.encode()) > 45:
        temp_root = "/tmp"
    with tempfile.TemporaryDirectory(prefix="vp-invite-", dir=temp_root) as temporary:
        root = Path(temporary).resolve()
        (root / "apps").mkdir(mode=0o700)
        os.environ["LASTDB_APPS_ROOT"] = str(root / "apps")
        publisher = local_node(programs, root, "publisher")
        invitee = local_node(programs, root, "invitee")
        with running(publisher, remove_saved=True):
            require("mailbox" in publisher.call("/api/version").get("extensions", []),
                    "mailbox_release_required")
            cloud.connect_publisher(programs, publisher)
            with provisioned_publisher(publisher.account):
                install_people(publisher, people_root())
                people_ci_helper("people_paid_target").prove_paid_target_boundary(publisher)
                install_vectorplace(publisher)
                with running(invitee):
                    invitee_key = node_key(programs, invitee, root, "invitee")
                    # Every browser flow may launch the recipient app. Prepare
                    # its dependency, registration and account boundary once,
                    # before the first preview server starts.
                    install_people(invitee, people_root())
                    install_vectorplace(invitee)
                    no_cloud_account(invitee)
                    with BrowserOperation(root) as browser:
                        write_preview_flow(publisher, invitee, root, browser)
                        invitation_flow(publisher, invitee, root, environment, browser, invitee_key,
                                        role="read", canvas_name="Read invitation canvas")
                        invitation_flow(publisher, invitee, root, environment, browser, invitee_key,
                                        role="submit", canvas_name="People invitation canvas")
    report("Managed app servers and generated daemons stopped; temporary homes removed.")


if __name__ == "__main__":
    try:
        main()
    except OperationError as error:
        print(json.dumps(failure(error)), flush=True)
        raise SystemExit(1) from None
