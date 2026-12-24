---
name: vectorplace-edit-canvas
description: "Add or edit VectorPlace notes, stamps, service cards, frames, or existing canvas elements in a selected LastDB database."
---

# Edit canvas

## Find the target before editing

Use `vectorplace canvases --json` to select the board's exact database ID. Run `vectorplace status --db "$canvas_id" --json` to check the role, then `vectorplace list --db "$canvas_id" --summary` to locate the target or an open area. Use `--json` in place of `--summary` only when you need drawing contents. Use the bounds from the board for coordinates.

| Intent | Launcher command |
| --- | --- |
| Add a note | `vectorplace sticky --db "$canvas_id" --text "$note" --x "$x" --y "$y" --json` |
| Place a stamp | `vectorplace place --db "$canvas_id" --stamp database --title "$title" --x "$x" --y "$y" --json` |
| Add a service card | `vectorplace card --db "$canvas_id" --title "$title" --x "$x" --y "$y" --json` |
| Add a named frame | `vectorplace frame --db "$canvas_id" --title "$title" --x "$x" --y "$y" --w "$width" --h "$height" --json` |
| Edit an existing element | `vectorplace update --db "$canvas_id" --id "$element_id" --title "$title" --json` |
| Remove an exact element | `vectorplace delete --db "$canvas_id" --tile "$tile_key" --range "$range_key" --json` |

Use the proposed or applied result returned by the command. A `submit` member's edits can remain pending. When moving an element, use the returned key for subsequent operations because moving across tiles can change the record key. Confirm an applied edit by listing the same canvas and matching the returned ID or key.

Use the interactive canvas for group selection, bound connectors, and visual placement that cannot be expressed by these commands.
