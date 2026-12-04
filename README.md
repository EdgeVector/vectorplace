# VectorPlace

Massively multiplayer vector architecture canvas, sticky-note review board, and stamp mural over [LastDB](https://github.com/EdgeVector/lastdb) — **zero centralized database**.

Every participant runs VectorPlace against their own local LastDB replica over the app Unix socket (`LASTDB_SOCKET_PATH`). ExeMem (or the local dev loopback relay) only relays encrypted signed logs.

## Highlights

- **Spatial `HashRange` tiling (`vectorplace/Element`):** Hash key `t:<col>:<row>` (1024×1024 tiles), range key `<14-digit-created_ms>#<element_id>`. All reads batch up to 64 keys per `/v1/read`.
- **Real diagramming & protected reviews:**
  - **Sticky Notes (`N`)**, **Architecture Service Cards (`B`)** with live status badges (`healthy` / `warn` / `degraded` / `neutral`), **Named Frames (`F`)**, smooth Bézier freehand pen (`P`), shapes (`R`/`C`), port-snapping arrows (`A`), text labels (`T`), and 10 developer vector stamps (`S`).
  - **Drag-to-move (`V`)**, **Duplicate (`⌘D`)**, and **Double-click editing** backed by LastDB conditional `replace` (plus atomic cross-tile moves for `owner`/`write` and Layer 2 `created_by` protection for `submit` reviewers).
- **Agent-writable Mermaid diagrams:** Paste Mermaid flowcharts in the UI or run `vectorplace import-mermaid` from any script or AI agent to lay out editable Service Cards, arrows, and a Named Frame directly onto the shared canvas.
- **Instant local `⌘K` search & 1-click SVG export:** Search all frames, cards, sticky notes, authors, and tiles in <1 ms offline, and copy/download clean standalone SVGs for PRs and design docs.
- **In-app multi-canvas switcher & sharing:** Switch between your personal scratchpad and shared team canvases, create new databases, accept `lastdb-read-v1` share tokens, and inspect/manage grants right inside the UI.
- **Local-first moderation & time-lapse replay:** Mute any `created_by` key locally (`LASTDB_APP_DATA/muted-authors.json`), inspect cryptographic authorship on every item, and scrub chronological creation replay.

## Quick Start (Installed from LastDB App Registry)

```sh
lastdb app install vectorplace
vectorplace
```

Running `vectorplace` with no arguments starts a local server (auto-picking an open port starting at `3100`) and opens your browser. Pass `--no-open` or `--port <n>` as needed.

## Run Locally with 4 Isolated Nodes (`lastdb dev`)

```sh
bun install
lastdb dev up --preset org
lastdb dev install owner .
lastdb dev install writer .
lastdb dev install contributor .
lastdb dev install reader .
```

Start separate UIs for each role in parallel terminals and watch drawings sync across four independent LastDB databases:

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
vectorplace canvases [--json]                                  # list local & shared DBs
vectorplace card --title "Auth API" --subtitle "Rust · :8080" --status healthy --x 200 --y 100
vectorplace sticky --title "RFC Note" --text "Check grant renewal" --color "#facc15" --x 460 --y 120
vectorplace frame --title "Auth Redesign" --x 120 --y 40 --w 760 --h 420
vectorplace update --tile t:0:0 --range <range> --status warn --subtitle "p99 420ms"
vectorplace import-mermaid arch.mmd --frame "System Architecture" --x 0 --y 0
vectorplace place --stamp database --x 120 --y 120 --title "Local Node"
vectorplace delete --tile t:0:0 --range <range>
```
