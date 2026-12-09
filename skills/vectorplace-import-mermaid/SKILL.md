---
name: vectorplace-import-mermaid
description: "Place a Mermaid flowchart or architecture diagram on a VectorPlace canvas, lay it out in a frame, and verify the imported elements."
---

# Import Mermaid

1. Select the target with `vectorplace canvases --json`, confirm its role with `vectorplace status --db "$canvas_id" --json`, and list its existing elements to find a free origin. Pass the ID explicitly on the import.
2. Use a Mermaid flowchart. A simple input is `flowchart LR` followed by `A[Client] --> B[Local node]`. Keep node IDs stable within the input. Use `TD` for a top-down layout.
3. Run `vectorplace import-mermaid "$diagram_file" --db "$canvas_id" --frame "$title" --x "$x" --y "$y" --json`. For generated text, pipe it to `vectorplace import-mermaid --stdin` with the same flags. Keep diagram text as data.
4. Read `status`, `node_count`, `edge_count`, `applied`, and `pending`. For an applied import, compare the returned elements with `vectorplace list --db "$canvas_id" --json`. For a partial result, reconcile by returned IDs and retry only the missing changes.

An import creates elements. When revising an existing diagram, inspect the existing frame and use the interactive Blueprint tools or edit those elements. Reimporting the same file at the same coordinates can duplicate a diagram.
