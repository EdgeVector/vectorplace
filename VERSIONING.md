# VectorPlace compatibility contract

VectorPlace remains experimental at `0.x`. Its canvas UI, block shapes, Mermaid import rules, and CLI/HTTP surfaces are still evolving prior to a reviewed `1.0` contract. Promotion requires the review and data-preservation evidence described in the [common LastDB app versioning policy](https://github.com/EdgeVector/lastdb/blob/main/docs/app-versioning.md).

A `stable` registry channel is a distribution lane. It does not change the app's declared stability or compatibility promise.

## Supported public surface

- **CLI launcher (`vectorplace`)**:
  - Clean-room shell launcher (`bin/vectorplace`) supporting `--version` / `-V`, `--help` / `-h`, and Bun runtime discovery across `PATH`, `~/.bun/bin`, `/opt/homebrew/bin`, and `/usr/local/bin`.
  - Commands: default UI launch, `serve`, `status`, `list`, `canvases`, `share`, `invitations`, `wait-sync`, `place`, `sticky`, `card`, `frame`, `pin`, `update`, `import-mermaid`, `delete`, and `roundtrip`.
- **Schema and existing canvas preservation**:
  - `vectorplace/Element` `HashRange` schema identity, tile hash key (`t:<col>:<row>`), chronological range key (`<13-digit-created_ms>#<element_id>`), and existing element fields remain compatible across `0.2.x` upgrades.
- **LastDB node access**:
  - Declares app API version 6 and uses `@lastdb/app-sdk` 7.9.0 over `LASTDB_SOCKET_PATH` (else the owner socket in `LASTDB_HOME`) with `read`/`write` access scoped to `vectorplace/Element` and extensions `changes` and `databases`.

VectorPlace 0.5 moves to app API 3 and People `^3.0.0`, People's first app API 3 release. A LastDB node registers only apps that declare its app API version, so 0.5 runs only on a LastDB that speaks app API 3; older nodes keep resolving 0.4.x from their own lists. The canvas schema, its keys and fields, the CLI and HTTP surfaces are unchanged. The share view's grant members now pass through the node's `node_key` spelling; `grantee` keeps the member's node key.

An incompatible public change increments the experimental minor version after compatibility review. Compatible fixes, documentation, and release tooling increment the patch. Experimental status does not permit data loss.

## Version sources and release evidence

`lastdb-app.json` and `package.json` declare the app release version; runtime `vectorplace --version` and `bin/vectorplace --version` derive from `lastdb-app.json`. `scripts/check-app-versioning.py` verifies source alignment in `ci-required.yml` (`qualify`), while the required `org-share` job exercises publisher, writer, and reader sharing on a released LastDB with `lastdb dev up --preset org` and its loopback dev relay.

## 0.6.0

This release requires LastDB app API 5. Nodes on earlier app APIs must use the previous compatible release. Required app versions are `people ^4.0.0`.

## 0.7.0

This version requires LastDB App API 6 and pins SDK 7.9.0. The registry must resolve People `^5.0.0` before activation.
Keep the previous releases available to older nodes. Preserve existing
record keys, field types and data when qualifying an upgrade.

## 0.7.1

Invitations use the client and command shipped together in the installed
People release. The Registry resolves the same `^5.0.0` range for app API 6.
The product gate uses the next Registry with nightly LastDB and the stable
Registry with stable LastDB. Canvas data and command interfaces are unchanged.

## 0.7.3

The local server listens on loopback hosts only, so `serve --host` refuses any
other address. Every request must name a loopback host. Requests that change data, and the live event stream, must come
from the VectorPlace window or a local client without a web origin. The CLI
adds `list --summary`, `share` and `invitations`, and documents `update --id`
and `wait-sync`. The canvas schema, keys, fields and UI payloads are unchanged.
