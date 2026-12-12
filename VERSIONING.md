# VectorPlace compatibility contract

VectorPlace remains experimental at `0.x`. Its canvas UI, block shapes, Mermaid import rules, and CLI/HTTP surfaces are still evolving prior to a reviewed `1.0` contract. Promotion requires the review and data-preservation evidence described in the [common LastDB app versioning policy](https://github.com/EdgeVector/lastdb/blob/main/docs/app-versioning.md).

A `stable` registry channel is a distribution lane. It does not change the app's declared stability or compatibility promise.

## Supported public surface

- **CLI launcher (`vectorplace`)**:
  - Clean-room shell launcher (`bin/vectorplace`) supporting `--version` / `-V`, `--help` / `-h`, and Bun runtime discovery across `PATH`, `~/.bun/bin`, `/opt/homebrew/bin`, and `/usr/local/bin`.
  - Commands: default UI launch, `serve`, `status`, `list`, `canvases`, `place`, `sticky`, `card`, `frame`, `pin`, `update`, `import-mermaid`, `delete`, and `roundtrip`.
- **Schema and existing canvas preservation**:
  - `vectorplace/Element` `HashRange` schema identity, tile hash key (`t:<col>:<row>`), chronological range key (`<13-digit-created_ms>#<element_id>`), and existing element fields remain compatible across `0.2.x` upgrades.
- **LastDB node access**:
  - Declares app API version 2 and uses `@lastdb/app-sdk` 2.0.3 over `LASTDB_SOCKET_PATH` (else the owner socket in `LASTDB_HOME`) with `read`/`write` access scoped to `vectorplace/Element` and extensions `changes` and `databases`.

An incompatible public change increments the experimental minor version after compatibility review. Compatible fixes, documentation, and release tooling increment the patch. Experimental status does not permit data loss.

## Version sources and release evidence

`lastdb-app.json` and `package.json` declare the app release version; runtime `vectorplace --version` and `bin/vectorplace --version` derive from `lastdb-app.json`. `scripts/check-app-versioning.py` verifies source alignment in `ci-required.yml` (`qualify`), while the required `org-share` job exercises publisher, writer, and reader sharing on a released LastDB with `lastdb dev up --preset org` and its loopback dev relay.
