#!/usr/bin/env python3
"""Run the actual People-backed VectorPlace invite flow on DEV ExeMem.

One fresh enrolled publisher and one unpaid recipient exercise the real managed
app sessions, generic cloud mailbox and ordinary publisher-signed grants.
The trusted private ExeMem operation provisions the publisher's paid DEV account;
public app CI does not receive that authority or claim this cloud proof passed.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import signal
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
import uuid

from node import Programs
from share_node import connect, hex32_id, local_node, no_cloud_account, report, until
from support import OperationError, decode_json, failure, require, running, summary
from vectorplace_org_share import (
    APP, SYNC_SECONDS, apps_dir, fail, install_people, install_vectorplace,
    launcher_env, people_root, require_ci, vectorplace,
)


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
            require(address is not None, "invitation_server_start",
                    detail=f"The managed VectorPlace server did not become ready (exit={process.poll()}).")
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


def await_invitation(address, operation, done):
    deadline = time.monotonic() + SYNC_SECONDS
    last_status = "unknown"
    while time.monotonic() < deadline:
        result = canvas_http(address, f"/api/invitations/status?operation={operation}")
        last_status = result.get("status")
        if done(result):
            return result
        if last_status in ("failed", "expired", "cancelled", "declined"):
            fail("invitation_terminal", f"Invitation stopped with status {last_status}")
        time.sleep(2)
    fail("invitation_deadline", f"Invitation remained {last_status}")


def invitation_flow(publisher, invitee, root):
    """Exercise create/join/reload through VectorPlace's actual People-backed API."""
    metadata = publisher.call("/api/version")
    require("mailbox" in metadata.get("extensions", []), "mailbox_release_required",
            detail="This operation needs a signed LastDB release with the generic mailbox extension.")
    install_people(invitee, people_root())
    install_vectorplace(invitee)
    no_cloud_account(invitee)
    request_id = str(uuid.uuid4())
    with canvas_server(publisher, root, "invite-owner-create", crash=True) as owner_url:
        active_before = canvas_http(owner_url, "/api/info")["info"]["database_id"]
        started = canvas_http(owner_url, "/api/invitations/create", {
            "requestId": request_id, "name": "People invitation canvas", "role": "submit",
        })
        require(started.get("operationId") == request_id, "invitation_create_handle")
        prepared = await_invitation(owner_url, request_id, lambda value: isinstance(value.get("invitation"), str))
        database = hex32_id(prepared.get("databaseId"), "invitation_database")
        invitation = prepared["invitation"]
        require(prepared.get("role") == "submit", "invitation_default_role")
        require(canvas_http(owner_url, "/api/info")["info"]["database_id"] == active_before,
                "invitation_create_preserves_active_canvas")
        vectorplace(publisher, "sticky", "--title", "People invitation proof", "--text",
                    "Canvas content delivered through a People invitation", "--db", database, "--json")
        await_worker_state(publisher, present=True)
    # The first server was killed abruptly; its worker must stop before restart.
    # Recovery retains the same invitation, never another grant or token.
    with canvas_server(publisher, root, "invite-owner-resume") as owner_url:
        resumed = await_invitation(owner_url, request_id, lambda value: isinstance(value.get("invitation"), str))
        require(resumed.get("invitation") == invitation, "invitation_create_resume")
        with canvas_server(invitee, root, "invite-recipient") as joiner_url:
            preview = canvas_http(joiner_url, "/api/invitations/inspect", {"invitation": invitation})
            require(preview.get("databaseId") == database and preview.get("role") == "submit",
                    "invitation_preview_details")
            require(not canvas_http(joiner_url, "/api/invitations").get("operations"),
                    "invitation_preview_does_not_join")
            join_id = str(uuid.uuid4())
            receipt = canvas_http(joiner_url, "/api/invitations/join", {
                "requestId": join_id, "invitation": invitation, "name": "Invited canvas",
            })
            require(receipt.get("operationId") == join_id, "invitation_join_handle")
            received = await_invitation(joiner_url, join_id, lambda value: value.get("status") == "ready")
            require(received.get("databaseId") == database, "invitation_join_database")
            selected = canvas_http(joiner_url, "/api/canvases/select", {"database": database})
            require((selected.get("info") or {}).get("connection_state") == "ready", "invitation_canvas_ready")
            until("invitation_canvas_data",
                  lambda: any(item.get("element_title") == "People invitation proof"
                              for item in canvas_http(joiner_url, "/api/elements").get("elements", [])),
                  bool)
        with canvas_server(invitee, root, "invite-recipient-resume") as joiner_url:
            resumed = canvas_http(joiner_url, "/api/invitations/status?operation=" + join_id)
            require(resumed.get("status") == "ready" and resumed.get("databaseId") == database,
                    "invitation_join_resume")
    summary("### People invitations in VectorPlace\n\n"
            "- Managed publisher worker: **pass**\n"
            "- Publisher SIGKILL stops its exact owned worker before restart: **pass**\n"
            "- Prepare an invitation without contact exchange: **pass**\n"
            "- Unpaid recipient joins through People: **pass**\n"
            "- Exact canvas opens with verified initial data: **pass**\n"
            "- Publisher and recipient server restart retain their operations: **pass**\n")

def _runtime_dev_exemem_api():
    """DEV exemem_api from LASTDB_DEV_ENVIRONMENTS_JSON (flat or environments.dev)."""
    raw = (os.environ.get("LASTDB_DEV_ENVIRONMENTS_JSON") or "").strip()
    require(bool(raw), "dev_relay_missing",
            detail="LASTDB_DEV_ENVIRONMENTS_JSON not visible to this repo")
    doc = json.loads(raw)
    require(isinstance(doc, dict), "dev_environments_shape")
    envs = doc.get("environments")
    if isinstance(envs, dict) and isinstance(envs.get("dev"), dict):
        entry = envs["dev"]
    else:
        entry = doc
    api = entry.get("exemem_api") if isinstance(entry, dict) else None
    require(isinstance(api, str) and api.strip(), "dev_exemem_missing")
    return api.strip().rstrip("/")


def require_dev_only():
    for name in ("LASTDB_ENV", "LASTDB_RELAY_URL", "LASTDB_PROD_RELAY_URL", "LASTDB_DEV_LOCAL_RELAY"):
        require(not os.environ.get(name), "recipient_environment_override_refused",
                detail=f"Remove {name}; the unpaid recipient must use invitation-provided routing.")
    # RELAY_URL selects the safety check only; it does not override native routing.
    relay = (os.environ.get("RELAY_URL") or "").strip().rstrip("/")
    require(bool(re.fullmatch(r"https://[a-z0-9]+\.execute-api\.[a-z0-9-]+\.amazonaws\.com", relay)), "dev_relay_missing",
            detail="RELAY_URL must be the ExeMem DEV HTTPS origin")
    runtime_dev = _runtime_dev_exemem_api()
    require(runtime_dev == relay, "relay_not_runtime_dev",
            detail="RELAY_URL must match LASTDB_DEV_ENVIRONMENTS_JSON exemem_api")
    # PROD stays in the compiled profile; DEV was removed in lastdb #2269.
    source = os.environ.get("LASTDB_SOURCE")
    require(bool(source), "lastdb_source_missing")
    profile = Path(source) / "lastdb_node/environments.json"
    require(profile.is_file(), "compiled_profile_missing")
    endpoints = json.loads(profile.read_text(encoding="utf-8"))["environments"]
    prod = endpoints.get("prod") if isinstance(endpoints, dict) else None
    require(isinstance(prod, dict) and isinstance(prod.get("exemem_api"), str) and prod["exemem_api"].strip(),
            "prod_profile_missing")
    prod_api = prod["exemem_api"].strip().rstrip("/")
    require(relay != prod_api, "relay_matches_prod",
            detail="refusing to run VectorPlace Org sharing against PROD ExeMem")


def publisher_provisioning():
    # Load the shared helper from the exact reviewed People checkout, not a
    # similarly named module elsewhere in the private operation's PYTHONPATH.
    path = people_root() / "ci/lib/people_paid_publisher.py"
    require(path.is_file(), "dev_publisher_provision_helper_missing")
    spec = importlib.util.spec_from_file_location("vectorplace_paid_publisher", path)
    require(spec is not None and spec.loader is not None, "dev_publisher_provision_helper_missing")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.provisioned_publisher


def main():
    require_ci()
    require_dev_only()
    provisioned_publisher = publisher_provisioning()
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
            connect(programs, publisher)
            with provisioned_publisher(publisher.account):
                install_people(publisher, people_root())
                install_vectorplace(publisher)
                with running(invitee):
                    invitation_flow(publisher, invitee, root)
    report("Managed app servers and generated daemons stopped; temporary homes removed.")


if __name__ == "__main__":
    try:
        main()
    except OperationError as error:
        print(json.dumps(failure(error)), flush=True)
        raise SystemExit(1) from None
