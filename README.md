# VectorPlace

**Collaborative architecture canvas, design-review board, and live status board. Each person runs it on their own Mac; no central database.**

A [LastDB](https://lastdb.com) app. LastDB lets you build collaborative apps without running infrastructure.

[App page](https://lastdb.com/apps/vectorplace) · [All apps](https://lastdb.com/apps) · [Install LastDB](https://lastdb.com/docs/install) · [Build an app](https://lastdb.com/developer)

Team vector architecture whiteboard, async design-review board, and live status canvas over [LastDB](https://github.com/EdgeVector/lastdb) — **zero centralized database**.

Every participant runs VectorPlace against their own local LastDB replica over the app Unix socket (`LASTDB_SOCKET_PATH`). LastDB Cloud (or the local dev loopback relay) only relays encrypted signed logs.

## Quick start

```sh
lastdb app install vectorplace
vectorplace
```

Running `vectorplace` with no arguments starts a local server on loopback and
opens your browser. `vectorplace --help` lists the commands.

## Run from a checkout

```sh
bun install
lastdb dev up --preset org
lastdb dev install owner .
lastdb dev install writer .
lastdb dev install contributor .
lastdb dev install reader .
```

```sh
lastdb dev exec --as-app vectorplace owner -- ./bin/vectorplace serve --port 3101 --label "Owner"
```
