---
name: vectorplace-review-design
description: "Review a VectorPlace design by placing spatial pins, replying to a discussion, resolving a review, or reopening a pin."
---

# Review design

1. Identify the canvas with `vectorplace canvases --json`. Use `vectorplace list --db "$canvas_id" --json` to get the intended card's element ID or locate the existing pin. Match the conversation and anchor before changing a pin.
2. To start a review on a card, run `vectorplace pin --db "$canvas_id" --target "$card_id" --text "$comment" --json`. Use the pin's ID for later replies, distinct from the anchor card's ID.
3. Reply with `vectorplace update --db "$canvas_id" --id "$pin_id" --reply "$reply" --json`. Use `--resolve` or `--reopen` only for the requested state change.
4. Report the pin ID and actual state. A submitted change may await the publisher, and an attempt to update a pin created by someone else can be refused. Inspect the result or use the Reviews lens to confirm an applied reply or resolution.

Use the pin body for the specific decision or question. Keep the suggested resolution separate from an actual resolved state.
