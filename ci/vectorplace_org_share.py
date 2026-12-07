#!/usr/bin/env python3
"""Prove VectorPlace Org sharing on a local loopback reference_relay with released LastDB.

Modeled on EdgeVector/people's people-org reference_relay recipe: fresh offline
homes (`admin backup init`), publisher with `LASTDB_DEV_LOCAL_RELAY=1` against a
source-matched loopback `reference_relay` (`http://127.0.0.1:<port>`), unpaid
writer + reader members (no cloud accounts on any node), People Org
create/grant/invite/accept, then VectorPlace canvas edits must sync both ways
and a reader write must be refused. Hard-fails; zero AWS traffic, zero repo
secrets, no retries that hide a failure beyond the bounded sync waits.
"""

from __future__ import annotations

import argparse
import base64
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid

from node import OwnedNode, Programs
from share_node import (
    await_empty_grants,
    connect,
    ensure_relay,
    hex32_id,
    local_node,
    no_cloud_account,
    node_key,
    report,
    until,
)
from support import OperationError, decode_json, failure, require, running, summary


ROOT = Path(__file__).resolve().parents[1]
APP = "vectorplace"
RECEIPT = "lastdb-app-install.json"
MIN_PEOPLE = (1, 1, 0)
SYNC_SECONDS = 150


def fail(code, detail=""):
    raise OperationError(code, command_output=(detail, ""))


def version_tuple(text):
    parts = []
    for item in text.split(".")[:3]:
        require(item.isdigit(), "version_parse", detail=text)
        parts.append(int(item))
    while len(parts) < 3:
        parts.append(0)
    return tuple(parts)


def people_root():
    path = Path(os.environ.get("PEOPLE_SOURCE", "")).resolve()
    require(path.is_dir() and (path / "lastdb-app.json").is_file() and (path / "src/people").is_file(),
            "people_source_missing")
    return path


def people_version(source):
    version = json.loads((source / "lastdb-app.json").read_text(encoding="utf-8"))["version"]
    require(version_tuple(version) >= MIN_PEOPLE, "people_version_too_old",
            detail=f"People {version} is below required 1.1.0")
    return version


def apps_dir(node):
    # Same layout as people_app.apps_dir: one apps tree beside the role homes.
    return node.home.parent / "apps"


def write_receipt(current, source, manifest):
    current.mkdir(parents=True, mode=0o700, exist_ok=True)
    link = current / "source"
    if link.exists() or link.is_symlink():
        link.unlink()
    link.symlink_to(source)
    blank = "0" * 40
    sha = blank
    try:
        sha = subprocess.check_output(["git", "-C", str(source), "rev-parse", "HEAD"],
                                      text=True, timeout=20).strip()
    except (subprocess.SubprocessError, OSError):
        pass
    # ManagedSchemaSetFile is `"*"` or a name→definition-id map — never a bare
    # name list. People's CI receipt uses `"*"`; place_schemas then posts every
    # manifest schema onto the Org database during `app prepare`.
    extensions = list(manifest.get("access", {}).get("extensions") or [])
    listing = {
        "app_id": manifest["app_id"], "channel": "next", "app_version": manifest["version"],
        "source": manifest.get("source") or f"https://github.com/EdgeVector/{manifest['app_id']}.git",
        "sha": sha, "api_version": 1, "lastdb_build": "ci",
        "publisher_account": "0" * 32, "publisher_key": "ci", "publisher_sig": "ci",
        "status": "listed", "published_at": "2026-12-05T00:00:00Z",
        "access": {"read": "*", "write": "*", "extensions": extensions},
        "dependencies": manifest.get("dependencies") or {},
    }
    receipt = {
        "app_id": manifest["app_id"], "sha": sha, "version": manifest["version"], "channel": "next",
        "index": "ci", "trust": "ci", "publisher": "ci", "consent_hash": "0" * 64,
        "inactive": False, "installed_at": "2026-12-05T00:00:00Z", "listing": listing,
    }
    (current / RECEIPT).write_text(json.dumps(receipt), encoding="utf-8")


def register_app(node, app_id, source, manifest):
    """Lay out the launcher tree and register the app on this node's owner socket.

    LastDB requires `data` to be exactly `<apps>/<app>/data` (absolute, real
    directory, outside the home). Homes share one apps tree, so the directory
    is created once and re-used on later nodes.
    """
    apps = apps_dir(node)
    current = apps / app_id / "current"
    write_receipt(current, source, manifest)
    link = apps / "bin" / app_id
    link.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    if link.exists() or link.is_symlink():
        link.unlink()
    link.symlink_to(node.programs.directory / "lastdb")
    # Must end with `<app>/data`; a per-home child fails register with HTTP 400.
    data = apps / app_id / "data"
    data.mkdir(parents=True, mode=0o700, exist_ok=True)
    (data / "tmp").mkdir(mode=0o700, exist_ok=True)
    access = manifest["access"]
    body = {
        "app": app_id,
        "access": {
            "read": access["read"],
            "write": access["write"],
            "extensions": access.get("extensions") or [],
        },
        "data": str(data.resolve()),
    }
    reply = owner_post(node, "/api/apps/register", body)
    require(isinstance(reply, dict) and reply.get("app") == app_id, f"{app_id}_app_register",
            detail=json.dumps(reply)[:400] if reply is not None else "empty")
    return link, data


def owner_post(node, path, body):
    """POST on the owner socket and keep the response body in failure detail."""
    from harness import UnixConnection as Connection

    connection = Connection(node.socket, timeout=30)
    payload = json.dumps(body, separators=(",", ":")).encode()
    headers = {"X-LastDB-Client": "cloud-backup-ci", "Content-Type": "application/json"}
    try:
        connection.request("POST", path, payload, headers)
        response = connection.getresponse()
        raw = response.read(65537)
        text = raw.decode(errors="replace")
        if response.status != 200:
            raise OperationError(
                "socket_http_status",
                socket_refusal={"operation": path, "status": response.status, "reason": "unrecognized"},
                command_output=(text[:2000], json.dumps(body)[:400]),
            )
        require(len(raw) <= 65536, "socket_json_size")
        return decode_json(raw)
    finally:
        connection.close()


def install_people(node, source):
    """Register People from its release checkout (people CI prepare_launcher pattern)."""
    import people_app

    # people_app.ROOT is derived from people_app.py's path. The workflow checks out
    # that release into PEOPLE_SOURCE and puts its ci/ on PYTHONPATH.
    require(Path(people_app.ROOT).resolve() == source.resolve(), "people_root_mismatch",
            detail=f"people_app.ROOT={people_app.ROOT} PEOPLE_SOURCE={source}")
    people_app.prepare_launcher(node)
    version = people_version(source)
    report(f"Installed People {version} from release source (required >=1.1.0).")
    return version


def install_vectorplace(node):
    manifest = json.loads((ROOT / "lastdb-app.json").read_text(encoding="utf-8"))
    require(manifest.get("app_id") == APP, "vectorplace_manifest")
    link, data = register_app(node, APP, ROOT, manifest)
    report(f"Registered VectorPlace {manifest['version']} from this checkout on `{node.home.name}`.")
    return link, data


def launcher_env(node):
    env = dict(node.programs.environment)
    env["LASTDB_APPS_ROOT"] = str(apps_dir(node))
    env["LASTDB_HOME"] = str(node.home)
    env["PATH"] = os.pathsep.join((str(node.programs.directory), str(apps_dir(node) / "bin"), env.get("PATH", "")))
    return env


@contextmanager
def canvas_server(node, root, name):
    """Run the real managed VectorPlace server, including its People worker."""
    log = root / f"{name}-vectorplace.log"
    with log.open("wb") as output:
        process = subprocess.Popen(
            [str(apps_dir(node) / "bin" / APP), "serve", "--port", "0", "--no-open"],
            env=launcher_env(node), stdin=subprocess.DEVNULL, stdout=output, stderr=output,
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
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)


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
    with canvas_server(publisher, root, "invite-owner-create") as owner_url:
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
    # A server restart must retain the same invitation, not create another grant or token.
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
            "- Create and copy invitation without contact exchange: **pass**\n"
            "- Unpaid recipient joins through People: **pass**\n"
            "- Exact canvas opens with verified initial data: **pass**\n"
            "- Publisher and recipient server restart retain their operations: **pass**\n")


def people(node, *arguments, stdin=None):
    from people_app import people as people_cmd
    return people_cmd(node, *arguments, stdin=stdin)


def vectorplace(node, *arguments, timeout=180, allow_failure=False):
    """Run VectorPlace through the restricted apps/bin launcher.

    Invoking `apps/bin/vectorplace` (a lastdb symlink) makes LastDB resolve the
    home from LASTDB_HOME and exec the app. Do not pass `--data-dir` / `--lastdb`
    on that argv: they are forwarded into app.ts and become "Unknown command".
    """
    link = apps_dir(node) / "bin" / APP
    command = [str(link), *arguments]
    try:
        result = subprocess.run(command, capture_output=True, env=launcher_env(node), timeout=timeout)
    except subprocess.TimeoutExpired as error:
        raise OperationError("vectorplace_deadline",
                             command_output=(str(error.stderr or b""), str(error.stdout or b""))) from error
    stdout = result.stdout.decode(errors="replace")
    stderr = result.stderr.decode(errors="replace")
    if result.returncode != 0 and not allow_failure:
        raise OperationError(
            "vectorplace_failed",
            command_output=(stderr, stdout),
            cli_refusal={"exit_code": result.returncode, "stderr_tail": stderr[-400:]},
        )
    if not stdout.strip():
        if allow_failure:
            return {"ok": False, "exit_code": result.returncode, "stderr": stderr[-400:]}
        return None
    try:
        payload = decode_json(stdout.encode())
    except OperationError:
        payload = None
        for line in reversed(stdout.splitlines()):
            line = line.strip()
            if line.startswith("{"):
                payload = decode_json(line.encode())
                break
        if payload is None:
            raise OperationError("vectorplace_invalid_json", command_output=(stderr, stdout))
    if isinstance(payload, dict):
        payload = dict(payload)
        payload["_exit_code"] = result.returncode
    return payload


def create_org(publisher, name):
    created = people(publisher, "db", "create", name, "--org")
    database = hex32_id(created.get("id") or created.get("databaseId"), "org_database")
    if created.get("default") is not False or (created.get("may") or {}).get("grant") is not True:
        fail("org_database", "create --org did not return an owned grantable database")
    report(f"Created Org database `{database}` as `{name}`.")
    return database


def grant_role(publisher, database, person, role):
    preview = people(publisher, "grant", "set", database, person, "--role", role)
    token = preview.get("token")
    if preview.get("applied") is not False or not isinstance(token, str) or not token:
        fail("grant_preview", f"role={role} applied={preview.get('applied')}")
    applied = people(publisher, "grant", "set", database, person, "--role", role,
                     "--apply", "--token", token)
    if applied.get("applied") is not True:
        # Chain can move under renewal; retry once through documented People path.
        applied = people(publisher, "db", "retry", database)
    if applied.get("applied") is not True and not any(
            row.get("status") == "confirmed"
            for row in (applied.get("databases") or []) if row.get("databaseId") == database):
        fail("grant_apply", f"role={role} result={json.dumps(applied)[:300]}")
    report(f"Granted `{role}` to `{person}`.")


def lastdb_json_first_line(node, *arguments, code="lastdb_share_failed", timeout=30):
    """Run an official `lastdb` CLI subcommand and decode its JSON reply line."""
    command = [str(node.programs.directory / "lastdb"), "--data-dir", str(node.home), *arguments]
    result = subprocess.run(command, capture_output=True, text=True,
                            env=node.programs.environment, timeout=timeout)
    if result.returncode != 0:
        raise OperationError(code, command_output=(result.stderr, result.stdout))
    for line in result.stdout.splitlines():
        text = line.strip()
        if text.startswith("{"):
            return decode_json(text.encode())
    fail(code, f"no JSON line in output: {result.stdout[:240]}")


def handoff(publisher, member, database, person, publisher_key, local_name, role, key):
    # Mint the open read link via the official `lastdb share link` CLI and verify
    # the embedded publisher/database identity before handing it off. (People's
    # `invite` wrapper currently fails on macOS under LastDB #2271's Seatbelt
    # sandbox because People's `own_key()` shells out to `lastdb share contact`
    # against LASTDB_HOME; tracked in papercuts for EdgeVector/people.)
    del key
    minted = lastdb_json_first_line(publisher, "share", "link", database, code="share_link_failed")
    link = minted.get("link")
    if (minted.get("databaseId") != database or not isinstance(link, str)
            or not link.startswith("lastdb-read-v1.")):
        fail("invite", f"person={person} share link mismatch")
    body = link[len("lastdb-read-v1."):]
    padded = body + "=" * (-len(body) % 4)
    decoded = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")))
    if decoded.get("database") != database or decoded.get("publisher") != publisher_key:
        fail("invite", f"person={person} link publisher/database mismatch")
    accepted = lastdb_json_first_line(
        member, "share", "accept", "--link", link, "--name", local_name,
        code="share_accept_failed",
    )
    accepted_db = accepted.get("database") if isinstance(accepted.get("database"), dict) else accepted
    accepted_id = accepted_db.get("id") or accepted_db.get("databaseId")
    if accepted_id != database:
        fail("accept", f"person={person} accepted id mismatch: {accepted}")
    until(f"role_{person}", lambda: people(member, "db", "show", database),
          lambda shown: (shown.get("database") or {}).get("role") == role)
    report(f"`{person}` accepted the Org canvas as `{role}`.")


def attach_vectorplace(publisher, database, org_name):
    """Save VectorPlace on the Org database through People."""
    try:
        bound = people(publisher, "db", "attach-app", database, APP, "--org", org_name)
    except OperationError as error:
        # Older People still accepts attach without --org when the db was created with --org.
        detail = (error.command_output or ("", ""))[0]
        if "unrecognized arguments" in detail or "unrecognized" in detail:
            bound = people(publisher, "db", "attach-app", database, APP)
        else:
            raise
    report(f"Attached VectorPlace to Org `{org_name}`: {json.dumps(bound)[:240]}")
    return bound


def list_elements(node, database):
    payload = vectorplace(node, "list", "--db", database, "--json")
    if isinstance(payload, list):
        return payload
    if isinstance(payload, dict) and isinstance(payload.get("elements"), list):
        return payload["elements"]
    fail("list_shape", f"unexpected list payload: {type(payload).__name__}")


def wait_title(node, database, title, stage):
    started = time.monotonic()

    def read():
        return list_elements(node, database)

    def done(elements):
        return any((el.get("element_title") or "") == title for el in elements)

    until(stage, read, done)
    elapsed = time.monotonic() - started
    report(f"{stage}: saw `{title}` on `{node.home.name}` in {elapsed:.1f}s.")
    return elapsed


def wait_range(node, database, range_key, stage):
    started = time.monotonic()
    payload = vectorplace(
        node, "wait-sync", "--db", database, "--range", range_key,
        "--timeout-ms", str(SYNC_SECONDS * 1000),
        allow_failure=True,
        timeout=SYNC_SECONDS + 30,
    )
    if not isinstance(payload, dict) or payload.get("synced") is not True:
        fail(stage, f"wait-sync missed range={range_key}: {payload}")
    elapsed = float(payload.get("elapsed_ms", (time.monotonic() - started) * 1000)) / 1000.0
    report(f"{stage}: range `{range_key[:24]}…` on `{node.home.name}` in {elapsed:.1f}s.")
    return elapsed


def publisher_edits(publisher, database):
    sticky = vectorplace(
        publisher, "sticky",
        "--title", "CI sticky",
        "--text", "publisher sticky for Org sharing",
        "--x", "40", "--y", "40",
        "--db", database, "--json",
    )
    require(isinstance(sticky, dict) and sticky.get("status") == "applied", "publisher_sticky_applied",
            detail=str(sticky)[:300])
    range_key = sticky["element"]["range_key"]
    mermaid_path = publisher.home.parent / "ci-architecture.mmd"
    mermaid_path.write_text("flowchart LR\n  A[Auth] --> B[API]\n  B --> C[(LastDB)]\n", encoding="utf-8")
    imported = vectorplace(
        publisher, "import-mermaid", str(mermaid_path),
        "--frame", "CI Architecture", "--x", "200", "--y", "40",
        "--db", database, "--json",
    )
    require(isinstance(imported, dict), "publisher_mermaid_shape", detail=str(imported)[:300])
    status = imported.get("status")
    require(status in ("applied", "partial"), "publisher_mermaid_status", detail=str(imported)[:300])
    report("Publisher applied a sticky note and a Mermaid import on the Org canvas.")
    return range_key


def writer_edit(writer, database):
    sticky = vectorplace(
        writer, "sticky",
        "--title", "Writer sticky",
        "--text", "writer sticky reaches publisher",
        "--x", "80", "--y", "320",
        "--db", database, "--json",
    )
    require(isinstance(sticky, dict) and sticky.get("status") == "applied", "writer_sticky_applied",
            detail=str(sticky)[:300])
    report("Writer applied a sticky note on the Org canvas.")
    return sticky["element"]["range_key"]


def reader_refused(reader, database):
    link = apps_dir(reader) / "bin" / APP
    command = [str(link), "sticky", "--title", "Reader sticky", "--text", "should be refused",
               "--db", database, "--json"]
    result = subprocess.run(command, capture_output=True, env=launcher_env(reader), timeout=120)
    stdout = result.stdout.decode(errors="replace")
    stderr = result.stderr.decode(errors="replace")
    if result.returncode == 0:
        fail("reader_not_refused", f"stdout={stdout[:400]}")
    blob = stdout if stdout.strip().startswith("{") else stderr
    lowered = blob.lower()
    if not any(token in lowered for token in (
            "permission_denied", "read only", "read-only", "refused", "403")):
        fail("reader_refusal_shape", f"exit={result.returncode} out={blob[:500]}")
    # Confirm nothing landed locally.
    elements = list_elements(reader, database)
    if any((el.get("element_title") or "") == "Reader sticky" for el in elements):
        fail("reader_record_kept", "reader sticky was persisted after refusal")
    report("Reader write was refused and left no Reader sticky on the canvas.")


def require_reference_relay():
    relay = os.environ.get("LASTDB_RELAY_URL", "")
    require(
        relay == os.environ.get("RELAY_URL")
        and bool(re.fullmatch(r"http://127\.0\.0\.1:[1-9][0-9]{0,4}", relay)),
        "reference_relay_url_invalid",
        detail=f"LASTDB_RELAY_URL and RELAY_URL must match http://127.0.0.1:<port>, got {relay!r}",
    )
    # Belt-and-suspenders: verify the compiled profile exists and relay never matches prod.
    source = os.environ.get("LASTDB_SOURCE")
    if source:
        profile = Path(source) / "lastdb_node/environments.json"
        require(profile.is_file(), "compiled_profile_missing")
        environments = json.loads(profile.read_text(encoding="utf-8")).get("environments") or {}
        prod_profile = environments.get("prod") or {}
        # LastDB names the key cloud_api; sources before that rename use the older key.
        prod = prod_profile.get("cloud_api") or prod_profile.get("exemem_api") or ""
        require(not prod or prod.rstrip("/") != relay.rstrip("/"), "relay_matches_prod")


def require_ci():
    require(os.environ.get("GITHUB_ACTIONS") == "true", "share_actions_only")
    event = os.environ.get("GITHUB_EVENT_NAME", "")
    require(event in ("pull_request", "push", "schedule", "workflow_dispatch"),
            "share_event_refused", detail=f"event={event}")
    for name in ("GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT", "PEOPLE_SOURCE", "LASTDB_SOURCE"):
        require(os.environ.get(name), f"{name.lower()}_missing")


def share(programs, root, publisher, writer, reader):
    timings = {}
    people_src = people_root()
    people_ver = install_people(publisher, people_src)
    install_people(writer, people_src)
    install_people(reader, people_src)
    install_vectorplace(publisher)
    install_vectorplace(writer)
    install_vectorplace(reader)

    no_cloud_account(publisher)
    no_cloud_account(writer)
    no_cloud_account(reader)

    org_name = f"vp-org-{os.environ['GITHUB_RUN_ID']}-{os.environ['GITHUB_RUN_ATTEMPT']}"
    database = create_org(publisher, org_name)
    attach_vectorplace(publisher, database, org_name)
    await_empty_grants(publisher, database)
    ensure_relay(publisher, database)

    publisher_key = node_key(programs, publisher, root, "publisher")
    writer_key = node_key(programs, writer, root, "writer")
    reader_key = node_key(programs, reader, root, "reader")
    require(len({publisher_key, writer_key, reader_key}) == 3, "member_keys_distinct")

    people(publisher, "person", "add", "Writer", "--node-key", writer_key,
           "--contact", str(root / "writer.contact"))
    people(publisher, "person", "add", "Reader", "--node-key", reader_key,
           "--contact", str(root / "reader.contact"))
    grant_role(publisher, database, "Writer", "write")
    grant_role(publisher, database, "Reader", "read")
    handoff(publisher, writer, database, "Writer", publisher_key, org_name, "write", writer_key)
    handoff(publisher, reader, database, "Reader", publisher_key, org_name, "read", reader_key)

    sticky_range = publisher_edits(publisher, database)
    timings["publisher_sticky_to_writer_s"] = wait_range(
        writer, database, sticky_range, "publisher_sticky_to_writer")
    timings["publisher_sticky_to_reader_s"] = wait_range(
        reader, database, sticky_range, "publisher_sticky_to_reader")
    timings["publisher_mermaid_to_writer_s"] = wait_title(
        writer, database, "CI Architecture", "publisher_mermaid_to_writer")
    timings["publisher_mermaid_to_reader_s"] = wait_title(
        reader, database, "CI Architecture", "publisher_mermaid_to_reader")

    writer_range = writer_edit(writer, database)
    timings["writer_sticky_to_publisher_s"] = wait_range(
        publisher, database, writer_range, "writer_sticky_to_publisher")

    reader_refused(reader, database)

    lines = [
        "### VectorPlace Org sharing assertions",
        "",
        "- Relay: loopback `reference_relay` (zero AWS traffic)",
        f"- People: `{people_ver}`",
        f"- LastDB: `{programs.version}`",
        f"- Org database: `{database}`",
        f"- Publisher sticky → writer: **pass** ({timings['publisher_sticky_to_writer_s']:.1f}s)",
        f"- Publisher sticky → reader: **pass** ({timings['publisher_sticky_to_reader_s']:.1f}s)",
        f"- Publisher Mermaid → writer: **pass** ({timings['publisher_mermaid_to_writer_s']:.1f}s)",
        f"- Publisher Mermaid → reader: **pass** ({timings['publisher_mermaid_to_reader_s']:.1f}s)",
        f"- Writer sticky → publisher: **pass** ({timings['writer_sticky_to_publisher_s']:.1f}s)",
        "- Reader write refused: **pass**",
        "",
        "Sync latency (seconds):",
        "",
        "```json",
        json.dumps(timings, indent=2, sort_keys=True),
        "```",
    ]
    summary("\n".join(lines))
    print(json.dumps({"ok": True, "database": database, "timings": timings,
                      "people": people_ver, "lastdb": programs.version}), flush=True)


def main():
    require_ci()
    require_reference_relay()
    os.environ.setdefault("PEOPLE_DIRECT_DAEMON_LOG", "daemon.log")
    os.umask(0o077)

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin-dir", type=Path, required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--reference-relay", action="store_true",
                        help="Run against loopback reference_relay (the sole supported mode)")
    args = parser.parse_args()

    programs = Programs(args.bin_dir.resolve(strict=True), args.version, dict(os.environ))
    temp_root = os.environ.get("RUNNER_TEMP") or "/tmp"
    if len(temp_root.encode()) > 45:
        temp_root = "/tmp"
    with tempfile.TemporaryDirectory(prefix="vp-org-", dir=temp_root) as temporary:
        root = Path(temporary).resolve()
        (root / "apps").mkdir(mode=0o700)
        os.environ["LASTDB_APPS_ROOT"] = str(root / "apps")

        def fresh(name):
            home = root / name
            initialized = programs.command(
                None,
                ["admin", "backup", "init", "--into", str(home),
                 "--recovery-phrase-out", str(home / "recovery-phrase.txt"), "--json"],
                timeout=20,
            )
            return OwnedNode(home, programs, account=initialized["account_id"],
                             local_relay_publisher=(name == "publisher"))

        publisher, writer = fresh("publisher"), fresh("writer")
        reader = local_node(programs, root, "reader")
        with running(publisher, remove_saved=True):
            connect(programs, publisher)
            with running(writer), running(reader):
                share(programs, root, publisher, writer, reader)
                invitee = local_node(programs, root, "invitee")
                with running(invitee):
                    invitation_flow(publisher, invitee, root)
    report("All generated daemons and managed app servers stopped cleanly and temporary homes were removed.")


if __name__ == "__main__":
    try:
        main()
    except OperationError as error:
        print(json.dumps(failure(error)), flush=True)
        raise SystemExit(1) from None
