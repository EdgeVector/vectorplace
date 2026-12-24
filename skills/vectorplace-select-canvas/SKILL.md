---
name: vectorplace-select-canvas
description: "Find the right personal, organization, or shared VectorPlace canvas, inspect its elements, and check what the current node can do."
---

# Select canvas

## Resolve the canvas

1. Run `vectorplace canvases --json`. Match the user's canvas name or database ID to one entry in `canvases`. Ask for the intended canvas if the name is ambiguous. The active/default canvas may be personal.
2. Put the selected ID in `canvas_id`. Run `vectorplace status --db "$canvas_id" --json` and compare `database_id`, `database_name`, and `role` with the target. If the canvas is missing, check that the member joined the intended shared database and that the replica has arrived.
3. Run `vectorplace list --db "$canvas_id" --summary`. It omits drawing contents; use `--json` when you need them. Use element titles, kinds, IDs and bounds to locate the user's content. Keep `tile_key` and `range_key` when another workflow needs an exact record.

| Role | Expected action |
| --- | --- |
| `owner`, `write` | Apply board edits |
| `submit` | Propose new content and changes allowed by the record rules |
| `read` | Inspect the board |
| `unknown` | Resolve access before editing |

Use `vectorplace share --db "$canvas_id"` to read your access and the grants on a canvas.

Use `vectorplace serve --db "$canvas_id"` for the interactive canvas. If a teammate needs the same board, compare the database ID on the two nodes. Matching titles alone are insufficient.
