# VectorPlace

**Collaborative architecture canvas, design-review board, and live status board. Each person runs it on their own Mac; no central database.**

A [LastDB](https://lastdb.com) app. LastDB lets you build collaborative apps without running infrastructure.

[App page](https://lastdb.com/apps/vectorplace) · [All apps](https://lastdb.com/apps) · [Install LastDB](https://lastdb.com/docs/install) · [Build an app](https://lastdb.com/developer)

Team vector architecture whiteboard, async design-review board, and live status canvas over [LastDB](https://github.com/EdgeVector/lastdb) — **zero centralized database**.

Every participant runs VectorPlace against their own local LastDB replica over the app Unix socket (`LASTDB_SOCKET_PATH`). LastDB Cloud (or the local dev loopback relay) only relays encrypted signed logs.

## What's New in v0.2 (Kinetic War Room)

- **Kinetic Carbon & Kinetic Daylight surfaces:** High-contrast matte carbon dark mode (`#121215`, electric-lime/amber/violet semantic accents) paired with a crisp chalk daylight theme and inverted matte-carbon floating Command Dock.
- **Bound orthogonal connectors, multi-select & 4-corner resize:** Arrows store `from_id`/`to_id` and port sides in `meta` so moving or resizing cards re-routes connectors live while writing just one LastDB record. Drag-marquee multi-select (`V`), group drag with alignment snap guides (`PATCH /api/elements/batch`), multi-duplicate (`⌘D`), multi-delete (`DELETE /api/elements/batch`), and 4-corner live resize handles.
- **Direct inline creation & floating selection bar:** Click directly on the canvas to create Sticky Notes (`N`, press `Tab` to chain notes), Service Cards (`B`, with telemetry metric strip), Named Frames (`F`), and Spatial Review Pins (`M`) with zero creation modals. Floating contextual action bar with status cycling, micro-reactions, Frame `✓ APPROVED` rubber sign-off stamps, and an opt-in `{ }` LastDB Record Inspector toggle.
- **Honest async presence & Spatial Review Pins:** `"✦ N updates"` diff digest backed by local change timestamps with floating `UPDATED · <AUTHOR>` halos, plus first-class Spatial Review Pins (`element_kind: 'pin'`) anchored to cards with threaded replies, Open/Resolved status, and Layer 2 `created_by` ownership enforcement for `submit` reviewers.
- **4-Lens Switcher, Living Blueprint & Presentation Mode:** Switch between `Architecture`, `Live Status`, `Reviews`, and `Tiles` (showing `HashRange` spatial tile partitions). Collapsible Left Rail (`[`) offers ordered Frame Outline + bidirectional Mermaid Blueprint sync & activity feed, plus distraction-free Frame Presentation Mode (`←`/`→`/`Esc`).
- **Agent-driven Live Status (`--id` CLI & batch updates):** Any local script, cron job, or AI agent can update Service Card health and metrics via `vectorplace update --id <card_id> --status ... --metric "..."` or `PATCH /api/elements/batch`, turning an architecture diagram into a live ops view replicated automatically to every teammate's browser.

## Quick Start (Installed from LastDB App Registry)

```sh
lastdb app install vectorplace
# or upgrade an existing install (100% schema-compatible with v0.1):
lastdb app upgrade vectorplace

vectorplace
```

Running `vectorplace` with no arguments starts a local server (auto-picking an open port starting at `3100`) and opens your browser. Pass `--no-open` or `--port <n>` as needed. The server has no sign-in: it listens on loopback only, it answers only requests addressed to a loopback name, and it refuses changes and the live event stream from other web origins.

## Invite someone

Open **Share → Canvases & Join**, name your canvas, and choose **Create & copy invite**.
Canvas titles can contain spaces and Unicode; local titles survive a restart.
Send the People invitation to the person joining. They paste it into their own
VectorPlace window, review the publisher identity, access and expiry, and press
**Join Canvas**. For the current canvas, open **Share → Invites & Access** and
choose **Copy new invite**.
The default access allows proposals and edits to the recipient's own items;
the access selector also offers viewing or editing any item.
The displayed expiry is the fixed end of both the invitation and its access.

People handles the invitation and signed grants. Keep the publisher's VectorPlace
server running while someone joins; its People worker continues when the browser
reloads or closes. Both sides retain their operation handles, so reopening the
sharing panel resumes progress. The recipient sees waiting, downloading and ready
separately. **Copy again** copies the same prepared invitation.

Use a LastDB release serving App API 6 and People 5.x. **Create only** makes
a local canvas. The advanced join flow accepts `lastdb-read-v2.` links.
Ask the owner for a fresh link if you have an earlier one. Older installations
use their matching VectorPlace and People releases.

## Live Local Status Example

Use the included read-only collector to project your local `lastdb status`, `lastdb app status`, and optional GitHub `main` CI status onto live Service Cards:

```sh
bun scripts/live-status.ts --seed --watch 30 --url http://127.0.0.1:3100 \
  --repo EdgeVector/lastdb --repo EdgeVector/vectorplace
```

Switch to the **`Live Status`** lens in the top header to dim annotations and highlight Service Card health halos and telemetry strips.

## Run Locally with 4 Isolated Nodes (`lastdb dev`)

```sh
bun install
lastdb dev up --preset org
lastdb dev install owner .
lastdb dev install writer .
lastdb dev install contributor .
lastdb dev install reader .
```

Start separate UIs for each role in parallel terminals and watch drawings, bound arrows, review pins, and live status ticks sync across four independent LastDB databases:

```sh
lastdb dev exec --as-app vectorplace owner       -- ./bin/vectorplace serve --port 3101 --label "Owner"
lastdb dev exec --as-app vectorplace writer      -- ./bin/vectorplace serve --port 3102 --label "Writer"
lastdb dev exec --as-app vectorplace contributor -- ./bin/vectorplace serve --port 3103 --label "Contributor"
lastdb dev exec --as-app vectorplace reader      -- ./bin/vectorplace serve --port 3104 --label "Reader"
```

## CLI & Agent Commands

```sh
vectorplace                                                    # start UI & open browser
vectorplace serve [--port 3100] [--db <id>] [--label "Name"]   # headless/explicit server
vectorplace status [--db <id>] [--json]                        # inspect local node & role
vectorplace list [--db <id>] [--json]                          # list canvas elements
vectorplace list [--db <id>] --summary                         # JSON without drawing contents
vectorplace share [--db <id>]                                  # read your access and grants (no invite link)
vectorplace invitations                                        # read saved invitation progress
vectorplace wait-sync --range <range> [--db <id>]              # wait for an element to arrive
vectorplace canvases [--json]                                  # list local & shared DBs
vectorplace card --title "Auth API" --subtitle "Rust · :8080" --metric "p99 42ms" --status healthy --x 200 --y 100
vectorplace sticky --title "RFC Note" --text "Check grant renewal" --color "#facc15" --x 460 --y 120
vectorplace frame --title "Auth Redesign" --x 120 --y 40 --w 760 --h 420
vectorplace pin --target <card_id> --text "Confirm compaction threshold"
vectorplace update --id <element_id|node_id> --status warn --metric "p99 180ms · queue 14"
vectorplace update --id <pin_id> --reply "Agreed, 500 is safe" --resolve
vectorplace import-mermaid arch.mmd --frame "System Architecture" --x 0 --y 0
vectorplace place --stamp database --x 120 --y 120 --title "Local Node"
vectorplace delete --tile t:0:0 --range <range>
```
