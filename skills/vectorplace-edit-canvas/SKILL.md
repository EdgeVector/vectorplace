---
name: vectorplace-edit-canvas
description: Inspect a VectorPlace canvas and add notes, stamps, or Mermaid diagrams to the selected LastDB database.
---

# Edit a VectorPlace canvas

Use the installed VectorPlace launcher. Pass the target canvas database ID as
`--db` to each command that reads or edits canvas contents.

1. Run `vectorplace canvases --json` and match the user's canvas to a unique
   entry in `canvases`. If multiple entries match, ask which canvas they mean.
2. Run `vectorplace status --db "$canvas_id" --json` and check the resolved
   `database_id`, `database_name`, and `role`. `owner` and `write` can apply
   edits. `submit` can propose them for the owner. `read` can inspect the canvas.
3. Run `vectorplace list --db "$canvas_id" --json` before writing. Use the listed
   bounds to pick an open spot near related elements or the location the user
   requested. Reuse an existing element when the user asked to edit it.

## Add content

```sh
vectorplace sticky --db "$canvas_id" --text "Review relay changes" --x 460 --y 120 --json
vectorplace place --db "$canvas_id" --stamp database --title "Local Node" --x 120 --y 120 --json
vectorplace import-mermaid diagram.mmd --db "$canvas_id" --frame "System Architecture" --x 120 --y 40 --json
```

Use coordinates selected from the actual canvas. The Mermaid importer supports
flowcharts. Use `vectorplace --help` for the flags supported by this release.

Check the write result. Report pending proposals as pending. For applied edits,
list the canvas again and match the returned element keys. If a batch is partial,
report which changes applied and which are pending before attempting another write.
Do not replay the entire batch, since it can create duplicate elements.
