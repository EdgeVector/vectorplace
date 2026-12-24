---
name: vectorplace-share-canvas
description: "Create or join a shared VectorPlace canvas through People invitations, choose the right access, and confirm teammates can see the same board."
---

# Share canvas

Open the target canvas from `vectorplace serve --db "$canvas_id"` when sharing an existing board. Check the selected database ID with `vectorplace status --db "$canvas_id" --json`. Creating another canvas makes another database.

To check without the interface, run `vectorplace share --db "$canvas_id"` for your role and the grants, and `vectorplace invitations` for the progress of invitations saved by this app. Both only read and never print an invite link. Create and join invitations in the interface.

- **Existing canvas.** Open **Share → Invites & Access**, choose the intended role, and select **Copy new invite**. Share the link only with the authorized recipient.
- **New canvas.** Use **Share → Canvases & Join**, name the canvas, and choose **Create & copy invite** or **Create only** as requested.
- **Recipient.** In **Canvases & Join**, inspect the pasted invite and verify the publisher, role, and expiry before **Join Canvas**. Keep the publisher's app server running while the recipient joins. Use the existing operation while it progresses from waiting to downloading to ready.

Choose `read` for viewing, `submit` for proposals and permitted edits to the recipient's own items, or `write` for direct editing. An invitation grants access to the whole selected database. Treat the link as private.

After ready, check both nodes return the same database ID. Compare an existing known element on the publisher and recipient. A successful invitation or matching title alone does not establish that the recipient has loaded the board.
