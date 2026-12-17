#!/usr/bin/env python3
"""Prove VectorPlace Org sharing on a local `lastdb dev` Org session with released LastDB.

`lastdb dev up --preset org --people-source <People release>` starts the owner,
writer, contributor and reader nodes on fresh homes and a loopback `lastdb
dev-relay`, and People's developer preset creates the Org database and grants
each member its role (write, submit, read). No node holds a cloud account.

This recipe installs VectorPlace from this checkout on the owner (the
publisher), the writer and the reader with `lastdb dev install`, and runs it
with `lastdb dev exec --as-app vectorplace`. Canvas edits must sync both ways
between publisher and writer, reach the reader, and a reader write must be
refused. Hard-fails; zero AWS traffic, zero repo secrets, no retries that hide
a failure beyond the bounded sync waits.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time


ROOT = Path(__file__).resolve().parents[1]
APP = "vectorplace"
SYNC_SECONDS = 150
ROLES = {"owner": "owner", "writer": "write", "reader": "read"}


class Failure(Exception):
    pass


def report(line):
    print(line, flush=True)


def summary(text):
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if path:
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(text + "\n")


def fail(code, detail=""):
    raise Failure(f"{code}: {detail}" if detail else code)


class Session:
    """One `lastdb dev` session in this checkout."""

    def __init__(self, cli):
        self.cli = str(cli)

    def dev(self, *arguments, timeout=600, check=True):
        result = subprocess.run([self.cli, "dev", *arguments], cwd=ROOT, capture_output=True, text=True,
                                stdin=subprocess.DEVNULL, timeout=timeout)
        if check and result.returncode != 0:
            fail("lastdb_dev_failed", f"lastdb dev {' '.join(arguments[:2])} exit={result.returncode} "
                                      f"stderr={result.stderr[-1500:]} stdout={result.stdout[-500:]}")
        return result

    def dev_json(self, *arguments):
        stdout = self.dev(*arguments, "--json").stdout
        try:
            return json.loads(stdout)
        except ValueError:
            fail("lastdb_dev_json", f"lastdb dev {arguments[0]} printed {stdout[:400]!r}")

    def vectorplace(self, node, *arguments, timeout=180):
        """Run this checkout's launcher as the installed app on one node."""
        command = ["exec", "--as-app", APP, node, "--", str(ROOT / "bin" / APP), *arguments]
        try:
            return self.dev(*command, timeout=timeout, check=False)
        except subprocess.TimeoutExpired as error:
            fail("vectorplace_deadline", f"node={node} args={arguments[:1]} out={str(error.stdout)[-400:]}")

    def vectorplace_json(self, node, *arguments, timeout=180, allow_failure=False):
        result = self.vectorplace(node, *arguments, timeout=timeout)
        if result.returncode != 0 and not allow_failure:
            fail("vectorplace_failed", f"node={node} {arguments[0]} exit={result.returncode} "
                                       f"stderr={result.stderr[-600:]} stdout={result.stdout[-400:]}")
        payload = decode_last_json(result.stdout)
        if payload is None and not allow_failure:
            fail("vectorplace_invalid_json", f"node={node} {arguments[0]} stdout={result.stdout[-400:]}")
        return payload


def decode_last_json(stdout):
    text = stdout.strip()
    if not text:
        return None
    try:
        return json.loads(text)
    except ValueError:
        pass
    for line in reversed(text.splitlines()):
        line = line.strip()
        if line.startswith("{"):
            try:
                return json.loads(line)
            except ValueError:
                return None
    return None


def until(stage, read, done, seconds=SYNC_SECONDS):
    deadline = time.monotonic() + seconds
    last = None
    while time.monotonic() < deadline:
        last = read()
        if done(last):
            return last
        time.sleep(1)
    fail(stage, f"timed out after {seconds}s; last={str(last)[:400]}")


def require_local_session(status):
    """The session syncs over its own loopback relay, and no node holds a cloud account."""
    relay = status.get("relay") or {}
    url = relay.get("url") or ""
    if relay.get("kind") != "local" or relay.get("running") is not True \
            or not re.fullmatch(r"http://127\.0\.0\.1:[1-9][0-9]{0,4}", url):
        fail("relay_not_loopback", json.dumps(relay))
    nodes = {row["name"]: row for row in status.get("nodes") or []}
    for name in ROLES:
        row = nodes.get(name)
        if not row or row.get("ready") is not True:
            fail("node_not_ready", f"{name}: {row}")
        if row.get("account"):
            fail("node_has_cloud_account", name)
    database = status.get("database") or ""
    if not re.fullmatch(r"[0-9a-f]{64}", database):
        fail("org_database", f"session database {database!r}")
    return url, database


def require_role(session, node, database):
    info = session.vectorplace_json(node, "status", "--db", database, "--json")
    if info.get("database_id") != database or info.get("role") != ROLES[node]:
        fail("role_mismatch", f"{node}: database={info.get('database_id')} role={info.get('role')} "
                              f"error={info.get('last_error')}")
    report(f"`{node}` sees the Org canvas as `{ROLES[node]}`.")


def list_elements(session, node, database):
    payload = session.vectorplace_json(node, "list", "--db", database, "--json")
    if isinstance(payload, list):
        return payload
    if isinstance(payload, dict) and isinstance(payload.get("elements"), list):
        return payload["elements"]
    fail("list_shape", f"unexpected list payload: {type(payload).__name__}")


def wait_title(session, node, database, title, stage):
    started = time.monotonic()
    until(stage, lambda: list_elements(session, node, database),
          lambda elements: any((el.get("element_title") or "") == title for el in elements))
    elapsed = time.monotonic() - started
    report(f"{stage}: saw `{title}` on `{node}` in {elapsed:.1f}s.")
    return elapsed


def wait_range(session, node, database, range_key, stage):
    """Poll a fresh `vectorplace list` until the element with this range key is on the node."""
    started = time.monotonic()
    until(stage, lambda: list_elements(session, node, database),
          lambda elements: any(el.get("range_key") == range_key for el in elements))
    elapsed = time.monotonic() - started
    report(f"{stage}: range `{range_key[:24]}…` on `{node}` in {elapsed:.1f}s.")
    return elapsed


def publisher_edits(session, database, scratch):
    sticky = session.vectorplace_json(
        "owner", "sticky",
        "--title", "CI sticky",
        "--text", "publisher sticky for Org sharing",
        "--x", "40", "--y", "40",
        "--db", database, "--json",
    )
    if not isinstance(sticky, dict) or sticky.get("status") != "applied":
        fail("publisher_sticky_applied", str(sticky)[:300])
    range_key = sticky["element"]["range_key"]
    mermaid_path = scratch / "ci-architecture.mmd"
    mermaid_path.write_text("flowchart LR\n  A[Auth] --> B[API]\n  B --> C[(LastDB)]\n", encoding="utf-8")
    imported = session.vectorplace_json(
        "owner", "import-mermaid", str(mermaid_path),
        "--frame", "CI Architecture", "--x", "200", "--y", "40",
        "--db", database, "--json",
    )
    if not isinstance(imported, dict) or imported.get("status") not in ("applied", "partial"):
        fail("publisher_mermaid_status", str(imported)[:300])
    report("Publisher applied a sticky note and a Mermaid import on the Org canvas.")
    return range_key


def writer_edit(session, database):
    sticky = session.vectorplace_json(
        "writer", "sticky",
        "--title", "Writer sticky",
        "--text", "writer sticky reaches publisher",
        "--x", "80", "--y", "320",
        "--db", database, "--json",
    )
    if not isinstance(sticky, dict) or sticky.get("status") != "applied":
        fail("writer_sticky_applied", str(sticky)[:300])
    report("Writer applied a sticky note on the Org canvas.")
    return sticky["element"]["range_key"]


def reader_refused(session, database):
    result = session.vectorplace("reader", "sticky", "--title", "Reader sticky", "--text", "should be refused",
                                 "--db", database, "--json", timeout=120)
    if result.returncode == 0:
        fail("reader_not_refused", f"stdout={result.stdout[:400]}")
    blob = result.stdout if result.stdout.strip().startswith("{") else result.stderr
    lowered = blob.lower()
    if not any(token in lowered for token in ("permission_denied", "read only", "read-only", "refused", "403")):
        fail("reader_refusal_shape", f"exit={result.returncode} out={blob[:500]}")
    # Confirm nothing landed locally.
    if any((el.get("element_title") or "") == "Reader sticky" for el in list_elements(session, "reader", database)):
        fail("reader_record_kept", "reader sticky was persisted after refusal")
    report("Reader write was refused and left no Reader sticky on the canvas.")


def diagnose(session):
    """On failure, print what each node's VectorPlace and the session report."""
    status = session.dev("status", "--json", check=False, timeout=60)
    report(f"lastdb dev status: {status.stdout.strip()[:3000]}")
    database = (decode_last_json(status.stdout) or {}).get("database")
    for node in ROLES:
        arguments = ["status", "--json"] + (["--db", database] if database else [])
        result = session.vectorplace(node, *arguments, timeout=60)
        report(f"{node} vectorplace status exit={result.returncode}: {result.stdout.strip()[:1500]} "
               f"stderr={result.stderr.strip()[-800:]}")


def require_ci():
    if os.environ.get("GITHUB_ACTIONS") != "true":
        fail("share_actions_only")
    event = os.environ.get("GITHUB_EVENT_NAME", "")
    if event not in ("pull_request", "push", "schedule", "workflow_dispatch"):
        fail("share_event_refused", f"event={event}")


def share(session, people_source, version, scratch):
    timings = {}
    status = session.dev_json("up", "--preset", "org", "--people-source", str(people_source))
    relay, database = require_local_session(status)
    report(f"Org session up on `lastdb dev-relay` {relay}; Org database `{database}`.")
    circles = session.dev("exec", "--as-app", "people", "owner", "--", "bun",
                          str(ROOT / "ci/people-client.ts"), str(people_source))
    report(circles.stdout.strip())

    for node in ROLES:
        session.dev("install", node, str(ROOT))
    report("Installed VectorPlace from this checkout on owner, writer and reader.")

    sticky_range = publisher_edits(session, database, scratch)
    for node in ROLES:
        require_role(session, node, database)
    timings["publisher_sticky_to_writer_s"] = wait_range(
        session, "writer", database, sticky_range, "publisher_sticky_to_writer")
    timings["publisher_sticky_to_reader_s"] = wait_range(
        session, "reader", database, sticky_range, "publisher_sticky_to_reader")
    timings["publisher_mermaid_to_writer_s"] = wait_title(
        session, "writer", database, "CI Architecture", "publisher_mermaid_to_writer")
    timings["publisher_mermaid_to_reader_s"] = wait_title(
        session, "reader", database, "CI Architecture", "publisher_mermaid_to_reader")

    writer_range = writer_edit(session, database)
    timings["writer_sticky_to_publisher_s"] = wait_range(
        session, "owner", database, writer_range, "writer_sticky_to_publisher")

    reader_refused(session, database)

    people_version = json.loads((people_source / "lastdb-app.json").read_text(encoding="utf-8"))["version"]
    lines = [
        "### VectorPlace Org sharing assertions",
        "",
        f"- Relay: loopback `lastdb dev-relay` `{relay}` (zero AWS traffic, no cloud account on any node)",
        f"- People: `{people_version}`",
        f"- LastDB: `{version}`",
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
                      "people": people_version, "lastdb": version}), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", type=Path, required=True, help="the released `lastdb` program")
    parser.add_argument("--people-source", type=Path, required=True, help="the People release checkout")
    parser.add_argument("--version", required=True)
    args = parser.parse_args()
    require_ci()
    os.umask(0o077)
    people_source = args.people_source.resolve(strict=True)
    if not (people_source / "client/dev-org.json").is_file():
        fail("people_preset_missing", str(people_source))
    session = Session(args.cli.resolve(strict=True))
    scratch = Path(os.environ.get("RUNNER_TEMP") or "/tmp").resolve()
    try:
        share(session, people_source, args.version, scratch)
    except Failure:
        diagnose(session)
        raise
    finally:
        session.dev("down", "--delete", check=False, timeout=120)
    report("The session's nodes and relay stopped and its directory was removed.")


if __name__ == "__main__":
    try:
        main()
    except Failure as error:
        print(json.dumps({"ok": False, "error": str(error)}), flush=True)
        sys.exit(1)
