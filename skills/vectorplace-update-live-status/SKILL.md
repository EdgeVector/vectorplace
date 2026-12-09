---
name: vectorplace-update-live-status
description: "Update health or metrics on existing VectorPlace Service Cards and verify the Live Status view."
---

# Update live status

1. Use `vectorplace canvases --json` to resolve the database and `vectorplace list --db "$canvas_id" --json` to look up the existing service card by title and element ID. Check the selected database and role using `vectorplace status --db "$canvas_id" --json`.
2. Read a current source for that service's metric or health. The supported card statuses are `healthy`, `warn`, `degraded`, and `neutral`. Keep the units and recent measurement in the metric text.
3. Run `vectorplace update --db "$canvas_id" --id "$card_id" --status "$status" --metric "$metric" --json`.
4. Check the write result. For an applied update, reopen the Live Status lens or list elements and confirm the same card now has the expected values. For a pending proposal, report that the published canvas still reflects its prior state until accepted.

Use a one-off update unless the task calls for ongoing collection. Existing cards are the source of stable identities for later updates.
