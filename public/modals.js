// Modals for VectorPlace v0.2: Mermaid Import, Canvas Switcher & Share, and Structured Block / Pin Editor.
import { createInvitationPanel } from './invitations.js';
import { localJson } from './api.js';

const MERMAID_TEMPLATES = [
  {
    id: 'lastdb-sharing',
    label: 'LastDB Sharing Flow',
    frameTitle: 'LastDB Whole-DB Sharing',
    source: [
      'flowchart LR',
      '  owner[Owner Node | Settles & grants] -->|publishes log| relay[LastDB Cloud Relay | Encrypted mailbox]',
      '  writer[Writer Node | Direct commits] -->|write| relay',
      '  contrib[Contributor | Layer 2 submit] -.->|sealed proposal| relay',
      '  relay -->|verifies & settles| owner',
      '  relay -->|local replica| reader[Reader Node | Zero central DB]',
    ].join('\n'),
  },
  {
    id: 'microservice-queue',
    label: 'Microservice API + Queue',
    frameTitle: 'API + Event Pipeline',
    source: [
      'flowchart LR',
      '  client[Web Client] --> gw[API Gateway]',
      '  gw --> auth[Auth Service]',
      '  gw --> orders[Order Service]',
      '  orders --> db[Primary Store]',
      '  orders -.->|async event| queue[Event Queue]',
      '  queue --> worker[Fulfillment Worker]',
      '  worker --> notify[Notification Service]',
    ].join('\n'),
  },
  {
    id: 'incident-warroom',
    label: 'Incident War-Room',
    frameTitle: 'Incident Response Runbook',
    source: [
      'flowchart TD',
      '  alert[P1 Alert Triggered] --> triage[On-Call Triage]',
      '  triage --> mitigate[Rollback or Feature Flag]',
      '  triage -.->|status update| comms[Status Page Comms]',
      '  mitigate --> verify[Verify Metrics Healthy]',
      '  verify --> postmortem[Blameless Postmortem]',
    ].join('\n'),
  },
];

const STICKY_COLORS = [
  { hex: '#f59e0b', name: 'Amber' },
  { hex: '#38bdf8', name: 'Sky' },
  { hex: '#8b5cf6', name: 'Violet' },
  { hex: '#10b981', name: 'Emerald' },
  { hex: '#f43f5e', name: 'Rose' },
];

const BLOCK_COLORS = [
  { hex: '#38bdf8', name: 'Sky' },
  { hex: '#10b981', name: 'Emerald' },
  { hex: '#8b5cf6', name: 'Violet' },
  { hex: '#f59e0b', name: 'Amber' },
  { hex: '#f43f5e', name: 'Rose' },
  { hex: '#64748b', name: 'Slate' },
];

const PIN_COLORS = [
  { hex: '#8b5cf6', name: 'Violet' },
  { hex: '#0ea5e9', name: 'Sky' },
  { hex: '#f59e0b', name: 'Amber' },
  { hex: '#10b981', name: 'Emerald' },
  { hex: '#f43f5e', name: 'Rose' },
];

const CARD_STATUSES = [
  { id: 'healthy', label: 'Healthy', dot: '#10b981' },
  { id: 'warn', label: 'Warn', dot: '#f59e0b' },
  { id: 'degraded', label: 'Degraded', dot: '#f43f5e' },
  { id: 'neutral', label: 'Unknown', dot: '#94a3b8' },
];

const PIN_STATUSES = [
  { id: 'open', label: 'Open', dot: '#8b5cf6' },
  { id: 'resolved', label: 'Resolved', dot: '#10b981' },
];

function safeExternalUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.href;
  } catch {
    return '';
  }
}

async function copyText(text) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below.
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function buildColorChips(container, palette, selectedHex, onSelect) {
  container.replaceChildren();
  for (const c of palette) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `chip-swatch${c.hex.toLowerCase() === String(selectedHex || '').toLowerCase() ? ' active' : ''}`;
    btn.style.background = c.hex;
    btn.title = c.name;
    btn.dataset.color = c.hex;
    btn.addEventListener('click', () => {
      for (const child of container.children) child.classList.remove('active');
      btn.classList.add('active');
      onSelect(c.hex);
    });
    container.appendChild(btn);
  }
}

function buildStatusPills(container, statuses, selectedStatus, onSelect) {
  container.replaceChildren();
  for (const s of statuses) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `status-pill-btn${s.id === selectedStatus ? ' active' : ''}`;
    btn.dataset.status = s.id;
    const dot = document.createElement('span');
    dot.className = 'status-pill-dot';
    dot.style.background = s.dot;
    const lbl = document.createElement('span');
    lbl.textContent = s.label;
    btn.appendChild(dot);
    btn.appendChild(lbl);
    btn.addEventListener('click', () => {
      for (const child of container.children) child.classList.remove('active');
      btn.classList.add('active');
      onSelect(s.id);
    });
    container.appendChild(btn);
  }
}

export function createModals(ctx) {
  // ── 1. Mermaid Import Modal ───────────────────────────────────────────────
  const mermaidBackdrop = document.getElementById('mermaid-modal');
  const mermaidTemplatesWrap = document.getElementById('mermaid-templates');
  const mermaidTitleInput = document.getElementById('mermaid-frame-title');
  const mermaidSourceInput = document.getElementById('mermaid-source');
  const mermaidErrorEl = document.getElementById('mermaid-error');
  const mermaidSubmitBtn = document.getElementById('mermaid-submit');
  const mermaidCloseBtn = document.getElementById('mermaid-close');
  const mermaidCancelBtn = document.getElementById('mermaid-cancel');

  mermaidTemplatesWrap.replaceChildren();
  for (const tpl of MERMAID_TEMPLATES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'template-chip';
    btn.textContent = tpl.label;
    btn.addEventListener('click', () => {
      mermaidSourceInput.value = tpl.source;
      mermaidTitleInput.value = tpl.frameTitle;
      mermaidErrorEl.classList.add('hidden');
      mermaidSourceInput.focus();
    });
    mermaidTemplatesWrap.appendChild(btn);
  }

  function openMermaidModal() {
    closeAll();
    mermaidErrorEl.classList.add('hidden');
    if (!mermaidSourceInput.value.trim()) {
      mermaidSourceInput.value = MERMAID_TEMPLATES[0].source;
      mermaidTitleInput.value = MERMAID_TEMPLATES[0].frameTitle;
    }
    const readOnly = !ctx.canMutate();
    mermaidSubmitBtn.disabled = readOnly;
    if (readOnly) {
      mermaidErrorEl.textContent =
        'This local LastDB replica is read-only. Switch to a write or submit node to import diagrams.';
      mermaidErrorEl.classList.remove('hidden');
    }
    mermaidBackdrop.classList.remove('hidden');
    setTimeout(() => mermaidSourceInput.focus(), 10);
  }

  function closeMermaidModal() {
    mermaidBackdrop.classList.add('hidden');
  }

  async function submitMermaidImport() {
    if (!ctx.canMutate()) return;
    const source = mermaidSourceInput.value.trim();
    if (!source) {
      mermaidErrorEl.textContent = 'Paste a Mermaid flowchart first (or pick a starter template above).';
      mermaidErrorEl.classList.remove('hidden');
      return;
    }

    mermaidErrorEl.classList.add('hidden');
    mermaidSubmitBtn.disabled = true;
    const prevLabel = mermaidSubmitBtn.textContent;
    mermaidSubmitBtn.textContent = 'Importing…';

    try {
      const center = ctx.getViewportCenterWorld();
      const origin_x = Math.round(center.x - 360);
      const origin_y = Math.round(center.y - 190);
      const frame_title = mermaidTitleInput.value.trim();

      const res = await fetch('/api/import/mermaid', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source,
          origin_x,
          origin_y,
          ...(frame_title ? { frame_title } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        const code = data?.error?.code ? `[${data.error.code}] ` : '';
        mermaidErrorEl.textContent = `${code}${data?.error?.message || 'Mermaid import failed.'}`;
        mermaidErrorEl.classList.remove('hidden');
        return;
      }

      closeMermaidModal();
      await ctx.onMermaidImported(data, { origin_x, origin_y, frame_title });
    } catch (err) {
      mermaidErrorEl.textContent = `Import failed: ${err instanceof Error ? err.message : String(err)}`;
      mermaidErrorEl.classList.remove('hidden');
    } finally {
      mermaidSubmitBtn.disabled = !ctx.canMutate();
      mermaidSubmitBtn.textContent = prevLabel;
    }
  }

  mermaidSubmitBtn.addEventListener('click', () => void submitMermaidImport());
  mermaidCloseBtn.addEventListener('click', closeMermaidModal);
  mermaidCancelBtn.addEventListener('click', closeMermaidModal);
  mermaidBackdrop.addEventListener('click', (e) => {
    if (e.target === mermaidBackdrop) closeMermaidModal();
  });
  mermaidSourceInput.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void submitMermaidImport();
    } else if (e.key === 'Escape') {
      closeMermaidModal();
    }
  });

  // ── 2. Canvas Switcher & Share Modal ──────────────────────────────────────
  const canvasBackdrop = document.getElementById('canvas-modal');
  const canvasCloseBtn = document.getElementById('canvas-modal-close');
  const canvasTabListBtn = document.getElementById('canvas-tab-list');
  const canvasTabShareBtn = document.getElementById('canvas-tab-share');
  const canvasPanelList = document.getElementById('canvas-panel-list');
  const canvasPanelShare = document.getElementById('canvas-panel-share');
  const canvasListEl = document.getElementById('canvas-list');
  const canvasCreateInput = document.getElementById('canvas-create-name');
  const canvasCreateRole = document.getElementById('canvas-create-role');
  const canvasCreateAccessHelp = document.getElementById('canvas-create-access-help');
  const canvasCreateBtn = document.getElementById('canvas-create-btn');
  const canvasCreateLocalBtn = document.getElementById('canvas-create-local-btn');
  const canvasJoinLinkInput = document.getElementById('canvas-join-link');
  const canvasJoinNameInput = document.getElementById('canvas-join-name');
  const canvasJoinBtn = document.getElementById('canvas-join-btn');
  const canvasErrorEl = document.getElementById('canvas-modal-error');

  const shareDbLabel = document.getElementById('share-db-label');
  const shareLinkBox = document.getElementById('share-link-box');
  const shareGrantsBox = document.getElementById('share-grants-box');
  const grantGranteeInput = document.getElementById('grant-grantee');
  const grantRoleSelect = document.getElementById('grant-role');
  const grantPeriodSelect = document.getElementById('grant-period');
  const grantSubmitBtn = document.getElementById('grant-submit-btn');

  const invitationAccessDescriptions = {
    read: 'Can view this canvas. People manages access; keep VectorPlace running while they join.',
    submit: 'Can propose additions and edits to their own items. People manages access; keep VectorPlace running while they join.',
    write: 'Can edit any item on this canvas. People manages access; keep VectorPlace running while they join.',
  };

  function updateCanvasCreateAccessHelp() {
    canvasCreateAccessHelp.textContent = invitationAccessDescriptions[canvasCreateRole.value] || invitationAccessDescriptions.submit;
  }

  function setCanvasTab(tab) {
    const isShare = tab === 'share';
    canvasTabListBtn.classList.toggle('active', !isShare);
    canvasTabShareBtn.classList.toggle('active', isShare);
    canvasPanelList.classList.toggle('hidden', isShare);
    canvasPanelShare.classList.toggle('hidden', !isShare);
  }

  canvasTabListBtn.addEventListener('click', () => setCanvasTab('list'));
  canvasTabShareBtn.addEventListener('click', () => setCanvasTab('share'));

  function showCanvasError(msg) {
    if (!msg) {
      canvasErrorEl.classList.add('hidden');
      return;
    }
    canvasErrorEl.textContent = msg;
    canvasErrorEl.classList.remove('hidden');
  }

  const invitations = createInvitationPanel({
    getInfo: ctx.getInfo, toast: ctx.toast, copyText,
    showError: showCanvasError, onCanvasSwitched: ctx.onCanvasSwitched,
    showSharing: () => setCanvasTab('share'),
    showJoin: () => openCanvasModal('list'),
  });

  document.getElementById('legacy-sharing-details').addEventListener('toggle', async (event) => {
    if (!event.currentTarget.open) return;
    try {
      renderSharePanel(await localJson('/api/canvases/share'));
    } catch (error) { showCanvasError(error.message); }
  });

  function renderCanvasesList(data) {
    canvasListEl.replaceChildren();
    const list = data?.canvases ?? [];
    if (list.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted-hint';
      empty.textContent = 'No databases reported by this local LastDB node.';
      canvasListEl.appendChild(empty);
      return;
    }

    for (const c of list) {
      const isActive = c.id === data.active_id;
      const row = document.createElement('button');
      row.type = 'button';
      row.className = `canvas-row${isActive ? ' active' : ''}`;

      const left = document.createElement('div');
      left.className = 'canvas-row-left';

      const dot = document.createElement('span');
      dot.className = `role-dot ${c.role || 'read'}`;
      left.appendChild(dot);

      const textWrap = document.createElement('div');
      textWrap.className = 'canvas-row-info';

      const nameRow = document.createElement('div');
      nameRow.className = 'canvas-row-name';
      nameRow.textContent = c.name || ctx.shortKey(c.id);
      textWrap.appendChild(nameRow);

      const idRow = document.createElement('div');
      idRow.className = 'canvas-row-sub mono';
      idRow.textContent = `${ctx.shortKey(c.id)}${c.default ? ' · default' : ''}`;
      textWrap.appendChild(idRow);

      left.appendChild(textWrap);
      row.appendChild(left);

      const right = document.createElement('div');
      right.className = 'canvas-row-right';

      const rolePill = document.createElement('span');
      rolePill.className = `role-badge role-${c.role || 'read'}`;
      rolePill.textContent = c.role || 'unknown';
      right.appendChild(rolePill);

      if (isActive) {
        const activeTag = document.createElement('span');
        activeTag.className = 'active-badge';
        activeTag.textContent = 'Active';
        right.appendChild(activeTag);
      }

      row.appendChild(right);

      if (!isActive) {
        row.addEventListener('click', async () => {
          showCanvasError('');
          row.disabled = true;
          try {
            const res = await fetch('/api/canvases/select', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ database: c.id }),
            });
            const result = await res.json();
            if (!res.ok) {
              showCanvasError(result?.error?.message || 'Failed to switch canvas.');
              row.disabled = false;
              return;
            }
            closeCanvasModal();
            ctx.onCanvasSwitched(result, `Switched to "${result.info?.database_name || c.name}"`);
          } catch (err) {
            showCanvasError(err instanceof Error ? err.message : String(err));
            row.disabled = false;
          }
        });
      }

      canvasListEl.appendChild(row);
    }
  }

  function renderSharePanel(shareData) {
    const info = ctx.getInfo();
    const dbName = info?.database_name || 'Current Canvas';
    const dbId = shareData?.database_id || info?.database_id || '';
    shareDbLabel.textContent = dbId ? `${dbName} · ${ctx.shortKey(dbId)}` : dbName;

    shareLinkBox.replaceChildren();
    if (shareData?.share_link) {
      const wrap = document.createElement('div');
      wrap.className = 'share-link-row';

      const input = document.createElement('input');
      input.type = 'text';
      input.readOnly = true;
      input.className = 'modal-input mono';
      input.value = shareData.share_link;
      input.addEventListener('focus', () => input.select());

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-primary btn-sm';
      copyBtn.textContent = 'Copy Link';
      copyBtn.addEventListener('click', async () => {
        const ok = await copyText(shareData.share_link);
        ctx.toast(ok ? 'Share link copied to clipboard.' : 'Copy failed — select link manually.', ok ? 'ok' : 'err');
      });

      wrap.appendChild(input);
      wrap.appendChild(copyBtn);
      shareLinkBox.appendChild(wrap);
    } else {
      const note = document.createElement('div');
      note.className = 'info-callout';
      const title = document.createElement('strong');
      title.textContent = 'Local-only node (no cloud relay link yet)';
      const body = document.createElement('div');
      body.className = 'muted-hint';
      body.textContent =
        shareData?.share_error ||
        'Attach a cloud sync account or run with a LastDB dev relay to generate shareable read links.';
      note.appendChild(title);
      note.appendChild(body);
      shareLinkBox.appendChild(note);
    }

    shareGrantsBox.replaceChildren();
    if (shareData?.grants_error) {
      const errNote = document.createElement('div');
      errNote.className = 'info-callout';
      errNote.textContent = shareData.grants_error;
      shareGrantsBox.appendChild(errNote);
    } else {
      const grants = shareData?.grants || {};
      const rows = [];

      if (grants.any) {
        const role = typeof grants.any === 'string' ? grants.any : grants.any.role || 'read';
        const exp = typeof grants.any === 'object' ? grants.any.expires_at_ms || grants.any.expires_at : null;
        rows.push({ grantee: 'any (public link holders)', role, exp });
      }
      for (const m of grants.members ?? []) {
        if (!m) continue;
        const grantee = m.grantee || m.user_hash || m.member || m.key || 'collaborator';
        const role = m.role || m.access || 'read';
        const exp = m.expires_at_ms || m.expires_at || null;
        rows.push({ grantee, role, exp });
      }

      if (rows.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'muted-hint';
        empty.textContent = 'No explicit grants configured on this database yet.';
        shareGrantsBox.appendChild(empty);
      } else {
        for (const r of rows) {
          const item = document.createElement('div');
          item.className = 'grant-row';

          const left = document.createElement('span');
          left.className = 'mono grant-key';
          left.textContent = r.grantee.length > 26 ? ctx.shortKey(r.grantee) : r.grantee;
          left.title = r.grantee;

          const right = document.createElement('div');
          right.className = 'grant-right';

          if (r.exp) {
            const expSpan = document.createElement('span');
            expSpan.className = 'muted-hint';
            const dt = new Date(Number(r.exp));
            expSpan.textContent = Number.isNaN(dt.getTime()) ? String(r.exp) : `exp ${dt.toLocaleDateString()}`;
            right.appendChild(expSpan);
          }

          const pill = document.createElement('span');
          pill.className = `role-badge role-${r.role}`;
          pill.textContent = r.role;
          right.appendChild(pill);

          item.appendChild(left);
          item.appendChild(right);
          shareGrantsBox.appendChild(item);
        }
      }
    }

    const canGrant = Boolean(info?.may?.grant || info?.role === 'owner');
    grantSubmitBtn.disabled = !canGrant;
    grantSubmitBtn.title = canGrant
      ? 'Update access grant on this database'
      : 'Only database owners/granters can issue grants';
  }

  async function refreshCanvasModalData() {
    showCanvasError('');
    canvasListEl.replaceChildren();
    const loading = document.createElement('div');
    loading.className = 'muted-hint';
    loading.textContent = 'Loading local LastDB databases…';
    canvasListEl.appendChild(loading);

    shareLinkBox.replaceChildren();
    const shareLoading = document.createElement('div');
    shareLoading.className = 'muted-hint';
    shareLoading.textContent = 'Checking sharing & grants…';
    shareLinkBox.appendChild(shareLoading);

    try {
      void invitations.refresh();
      renderCanvasesList(await localJson('/api/canvases'));

      if (document.getElementById('legacy-sharing-details').open) {
        renderSharePanel(await localJson('/api/canvases/share'));
      }
    } catch (err) {
      showCanvasError(err instanceof Error ? err.message : String(err));
    }
  }

  function openCanvasModal(initialTab = 'list') {
    closeAll();
    setCanvasTab(initialTab === 'share' ? 'share' : 'list');
    canvasBackdrop.classList.remove('hidden');
    void refreshCanvasModalData();
  }

  function closeCanvasModal() {
    canvasBackdrop.classList.add('hidden');
  }

  async function createCanvas(invite) {
    const name = canvasCreateInput.value.trim();
    if (!name) {
      showCanvasError('Enter a name for the new canvas.');
      canvasCreateInput.focus();
      return;
    }
    showCanvasError('');
    canvasCreateBtn.disabled = true;
    canvasCreateLocalBtn.disabled = true;
    delete canvasCreateBtn.dataset.completedOperationId;
    try {
      if (invite) {
        const operationId = await invitations.createCanvas(name, canvasCreateRole.value);
        canvasCreateBtn.dataset.completedOperationId = operationId;
        canvasCreateInput.value = '';
        return;
      }
      const data = await localJson('/api/canvases/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      canvasCreateInput.value = '';
      closeCanvasModal();
      ctx.onCanvasSwitched(data, `Created & switched to "${name}"`);
    } catch (err) {
      showCanvasError(err instanceof Error ? err.message : String(err));
    } finally {
      canvasCreateBtn.disabled = false;
      canvasCreateLocalBtn.disabled = false;
    }
  }
  canvasCreateBtn.addEventListener('click', () => void createCanvas(true));
  canvasCreateLocalBtn.addEventListener('click', () => void createCanvas(false));
  canvasCreateRole.addEventListener('change', updateCanvasCreateAccessHelp);
  updateCanvasCreateAccessHelp();

  canvasCreateInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') canvasCreateBtn.click();
    if (e.key === 'Escape') closeCanvasModal();
  });

  canvasJoinBtn.addEventListener('click', async () => {
    const link = canvasJoinLinkInput.value.trim();
    const name = canvasJoinNameInput.value.trim();
    if (!link) {
      showCanvasError('Paste a People invitation or an older read link first.');
      canvasJoinLinkInput.focus();
      return;
    }
    showCanvasError('');
    canvasJoinBtn.disabled = true;
    try {
      const invitation = invitations.normalizeInput(link);
      if (!invitation.startsWith('lastdb-read-v1')) {
        await invitations.join(invitation, name);
        canvasJoinLinkInput.value = '';
        canvasJoinNameInput.value = '';
        void invitations.inspectInvitation();
        return;
      }
      const data = await localJson('/api/canvases/accept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ link: invitation, ...(name ? { name } : {}) }),
      });
      canvasJoinLinkInput.value = '';
      canvasJoinNameInput.value = '';
      void invitations.inspectInvitation();
      closeCanvasModal();
      ctx.onCanvasSwitched(data, `Joined "${data.info?.database_name || name || 'shared canvas'}"`);
    } catch (err) {
      showCanvasError(err instanceof Error ? err.message : String(err));
    } finally {
      canvasJoinBtn.disabled = !invitations.readyToJoin();
    }
  });

  grantSubmitBtn.addEventListener('click', async () => {
    const grantee = grantGranteeInput.value.trim();
    const role = grantRoleSelect.value;
    const periodVal = Number(grantPeriodSelect.value);
    if (!grantee) {
      showCanvasError('Enter a collaborator public key or "any".');
      grantGranteeInput.focus();
      return;
    }
    showCanvasError('');
    grantSubmitBtn.disabled = true;
    try {
      const payload = {
        grantee,
        role,
        ...(periodVal > 0 ? { period_ms: periodVal } : {}),
      };
      const res = await fetch('/api/canvases/grant', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        showCanvasError(data?.error?.message || 'Grant failed.');
        return;
      }
      grantGranteeInput.value = '';
      ctx.toast(`Granted ${role} access to ${grantee === 'any' ? 'any' : ctx.shortKey(grantee)}.`, 'ok');
      const shareRes = await fetch('/api/canvases/share');
      if (shareRes.ok) renderSharePanel(await shareRes.json());
    } catch (err) {
      showCanvasError(err instanceof Error ? err.message : String(err));
    } finally {
      const info = ctx.getInfo();
      grantSubmitBtn.disabled = !Boolean(info?.may?.grant || info?.role === 'owner');
    }
  });

  canvasCloseBtn.addEventListener('click', closeCanvasModal);
  canvasBackdrop.addEventListener('click', (e) => {
    if (e.target === canvasBackdrop) closeCanvasModal();
  });

  // ── 3. Structured Block & Spatial Review Pin Editor Modal ─────────────────
  const editBackdrop = document.getElementById('block-editor-modal');
  const editHeading = document.getElementById('block-editor-heading');
  const editKindPill = document.getElementById('block-editor-kind');
  const editTitleRow = document.getElementById('be-row-title');
  const editTitleLabel = document.getElementById('be-title-label');
  const editTitleInput = document.getElementById('be-title');
  const editSubtitleRow = document.getElementById('be-row-subtitle');
  const editSubtitleInput = document.getElementById('be-subtitle');
  const editMetricRow = document.getElementById('be-row-metric');
  const editMetricInput = document.getElementById('be-metric');
  const editUrlRow = document.getElementById('be-row-url');
  const editUrlInput = document.getElementById('block-url-input');
  const editBodyRow = document.getElementById('be-row-body');
  const editBodyLabel = document.getElementById('be-body-label');
  const editBodyInput = document.getElementById('be-body');
  const editStatusRow = document.getElementById('be-row-status');
  const editStatusWrap = document.getElementById('be-status-pills');
  const editPinStatusRow = document.getElementById('be-row-pin-status');
  const editPinStatusWrap = document.getElementById('be-pin-status-pills');
  const editColorRow = document.getElementById('be-row-color');
  const editColorWrap = document.getElementById('be-color-chips');
  const editErrorEl = document.getElementById('block-editor-error');
  const editSaveBtn = document.getElementById('be-save');
  const editCancelBtn = document.getElementById('be-cancel');
  const editCloseBtn = document.getElementById('be-close');

  let editingItem = null;
  let editingBlockKind = 'text';
  let editingStatus = 'healthy';
  let editingPinStatus = 'open';
  let editingColor = '#38bdf8';

  function openBlockEditor(item) {
    if (!item) return;
    closeAll();
    editingItem = item;
    editErrorEl.classList.add('hidden');

    const meta = ctx.getMeta(item);
    const kind = meta?.block || item.element_kind || 'text';
    editingBlockKind = kind;
    editKindPill.textContent = kind;

    const firstTextPrim = (item.primitives ?? []).find((p) => p && p.t === 'text');
    editingColor =
      meta?.color ||
      firstTextPrim?.color ||
      (kind === 'sticky' ? '#f59e0b' : kind === 'pin' ? '#8b5cf6' : '#38bdf8');
    editingStatus = meta?.status || 'healthy';
    editingPinStatus =
      meta?.resolved || meta?.pin_status === 'resolved' || meta?.status === 'resolved'
        ? 'resolved'
        : 'open';

    editTitleRow.classList.add('hidden');
    editSubtitleRow.classList.add('hidden');
    if (editMetricRow) editMetricRow.classList.add('hidden');
    if (editUrlRow) editUrlRow.classList.add('hidden');
    editBodyRow.classList.add('hidden');
    editStatusRow.classList.add('hidden');
    if (editPinStatusRow) editPinStatusRow.classList.add('hidden');
    editColorRow.classList.remove('hidden');

    if (kind === 'sticky') {
      editHeading.textContent = 'Edit Sticky Note';
      editTitleRow.classList.remove('hidden');
      editTitleLabel.textContent = 'Title (optional)';
      editTitleInput.value = meta?.title || '';
      editBodyRow.classList.remove('hidden');
      if (editBodyLabel) editBodyLabel.textContent = 'Note Body';
      editBodyInput.value = meta?.body || item.element_title || '';
      buildColorChips(editColorWrap, STICKY_COLORS, editingColor, (hex) => {
        editingColor = hex;
      });
      setTimeout(() => editBodyInput.focus(), 10);
    } else if (kind === 'card') {
      editHeading.textContent = 'Edit Service Card';
      editTitleRow.classList.remove('hidden');
      editTitleLabel.textContent = 'Service / Component Title';
      editTitleInput.value = meta?.title || item.element_title || '';
      editSubtitleRow.classList.remove('hidden');
      editSubtitleInput.value = meta?.subtitle || '';
      if (editMetricRow && editMetricInput) {
        editMetricRow.classList.remove('hidden');
        editMetricInput.value = meta?.metric || '';
      }
      if (editUrlRow && editUrlInput) {
        editUrlRow.classList.remove('hidden');
        editUrlInput.value = safeExternalUrl(meta?.url) || '';
      }
      editStatusRow.classList.remove('hidden');
      buildStatusPills(editStatusWrap, CARD_STATUSES, editingStatus, (st) => {
        editingStatus = st;
      });
      buildColorChips(editColorWrap, BLOCK_COLORS, editingColor, (hex) => {
        editingColor = hex;
      });
      setTimeout(() => editTitleInput.focus(), 10);
    } else if (kind === 'pin') {
      const pinNum = meta?.pin_number ? ` #${meta.pin_number}` : '';
      editHeading.textContent = `Edit Review Pin${pinNum}`;
      editBodyRow.classList.remove('hidden');
      if (editBodyLabel) editBodyLabel.textContent = 'Review Comment';
      editBodyInput.value = meta?.body || item.element_title || '';
      if (editPinStatusRow && editPinStatusWrap) {
        editPinStatusRow.classList.remove('hidden');
        buildStatusPills(editPinStatusWrap, PIN_STATUSES, editingPinStatus, (st) => {
          editingPinStatus = st;
        });
      }
      buildColorChips(editColorWrap, PIN_COLORS, editingColor, (hex) => {
        editingColor = hex;
      });
      setTimeout(() => editBodyInput.focus(), 10);
    } else if (kind === 'arrow') {
      editHeading.textContent = 'Edit Connector';
      editTitleRow.classList.remove('hidden');
      editTitleLabel.textContent = 'Connector Label (optional)';
      editTitleInput.value = meta?.label || '';
      buildColorChips(editColorWrap, BLOCK_COLORS, editingColor, (hex) => {
        editingColor = hex;
      });
      setTimeout(() => editTitleInput.focus(), 10);
    } else if (kind === 'frame') {
      editHeading.textContent = 'Edit Frame';
      editTitleRow.classList.remove('hidden');
      editTitleLabel.textContent = 'Frame Title';
      editTitleInput.value = meta?.title || item.element_title || '';
      buildColorChips(editColorWrap, BLOCK_COLORS, editingColor, (hex) => {
        editingColor = hex;
      });
      setTimeout(() => editTitleInput.focus(), 10);
    } else {
      editHeading.textContent = 'Edit Text Label';
      editTitleRow.classList.remove('hidden');
      editTitleLabel.textContent = 'Label Text';
      editTitleInput.value = firstTextPrim?.text || item.element_title || '';
      buildColorChips(editColorWrap, BLOCK_COLORS, editingColor, (hex) => {
        editingColor = hex;
      });
      setTimeout(() => editTitleInput.focus(), 10);
    }

    editBackdrop.classList.remove('hidden');
  }

  function closeBlockEditor() {
    editBackdrop.classList.add('hidden');
    editingItem = null;
  }

  async function saveBlockEditor() {
    if (!editingItem) return;
    editErrorEl.classList.add('hidden');

    const patch = { color: editingColor };
    let elementTitle = editingItem.element_title || '';

    if (editingBlockKind === 'sticky') {
      const body = editBodyInput.value.trim();
      const title = editTitleInput.value.trim();
      if (!body) {
        editErrorEl.textContent = 'Sticky note body cannot be empty.';
        editErrorEl.classList.remove('hidden');
        return;
      }
      patch.body = body;
      patch.title = title;
      elementTitle = title || body.split('\n')[0].slice(0, 60);
    } else if (editingBlockKind === 'card') {
      const title = editTitleInput.value.trim();
      if (!title) {
        editErrorEl.textContent = 'Card title cannot be empty.';
        editErrorEl.classList.remove('hidden');
        return;
      }
      patch.title = title;
      patch.subtitle = editSubtitleInput.value.trim();
      patch.status = editingStatus;
      if (editMetricInput) {
        patch.metric = editMetricInput.value.trim();
      }
      if (editUrlInput) {
        const rawUrl = editUrlInput.value.trim();
        if (rawUrl) {
          const validatedUrl = safeExternalUrl(rawUrl);
          if (!validatedUrl) {
            editErrorEl.textContent = 'Link URL must be a valid http:// or https:// URL.';
            editErrorEl.classList.remove('hidden');
            editUrlInput.focus();
            return;
          }
          patch.url = validatedUrl;
        } else {
          patch.url = '';
        }
      }
      elementTitle = title;
    } else if (editingBlockKind === 'pin') {
      const body = editBodyInput.value.trim();
      if (!body) {
        editErrorEl.textContent = 'Review pin comment cannot be empty.';
        editErrorEl.classList.remove('hidden');
        return;
      }
      patch.body = body;
      patch.resolved = editingPinStatus === 'resolved';
      elementTitle = body.split('\n')[0].slice(0, 80);
    } else if (editingBlockKind === 'arrow') {
      const label = editTitleInput.value.trim().slice(0, 64);
      patch.label = label;
      elementTitle = label || editingItem.element_title || 'Connector';
    } else if (editingBlockKind === 'frame') {
      const title = editTitleInput.value.trim();
      if (!title) {
        editErrorEl.textContent = 'Frame title cannot be empty.';
        editErrorEl.classList.remove('hidden');
        return;
      }
      patch.title = title;
      elementTitle = title;
    } else {
      const text = editTitleInput.value.trim();
      if (!text) {
        editErrorEl.textContent = 'Text label cannot be empty.';
        editErrorEl.classList.remove('hidden');
        return;
      }
      patch.text = text;
      elementTitle = text;
    }

    editSaveBtn.disabled = true;
    try {
      const res = await fetch('/api/elements', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tile_key: editingItem.tile_key,
          range_key: editingItem.range_key,
          element_title: elementTitle,
          block_patch: patch,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        const code = data?.error?.code;
        if (code === 'not_record_creator') {
          const msg = 'Protected by LastDB Layer 2: submit members can only edit their own pins/notes.';
          editErrorEl.textContent = msg;
          editErrorEl.classList.remove('hidden');
          ctx.toast(msg, 'err', 5200);
        } else if (code === 'permission_denied') {
          const msg = 'Permission denied: your LastDB node grant does not allow editing this element.';
          editErrorEl.textContent = msg;
          editErrorEl.classList.remove('hidden');
          ctx.toast(msg, 'err', 4800);
        } else if (code === 'conflict') {
          const msg = 'Revision conflict: another collaborator updated this block. Close and reopen to see latest.';
          editErrorEl.textContent = msg;
          editErrorEl.classList.remove('hidden');
          ctx.toast(msg, 'err', 4800);
        } else {
          editErrorEl.textContent = data?.error?.message || 'Failed to save changes.';
          editErrorEl.classList.remove('hidden');
        }
        return;
      }

      const prevItem = editingItem;
      closeBlockEditor();
      ctx.onElementPatched(prevItem, data, 'Updated');
    } catch (err) {
      editErrorEl.textContent = err instanceof Error ? err.message : String(err);
      editErrorEl.classList.remove('hidden');
    } finally {
      editSaveBtn.disabled = false;
    }
  }

  editSaveBtn.addEventListener('click', () => void saveBlockEditor());
  editCancelBtn.addEventListener('click', closeBlockEditor);
  editCloseBtn.addEventListener('click', closeBlockEditor);
  editBackdrop.addEventListener('click', (e) => {
    if (e.target === editBackdrop) closeBlockEditor();
  });
  for (const field of [editTitleInput, editSubtitleInput, editMetricInput, editUrlInput].filter(Boolean)) {
    field.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void saveBlockEditor();
      } else if (e.key === 'Escape') {
        closeBlockEditor();
      }
    });
  }
  editBodyInput.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void saveBlockEditor();
    } else if (e.key === 'Escape') {
      closeBlockEditor();
    }
  });

  function closeAll() {
    closeMermaidModal();
    closeCanvasModal();
    closeBlockEditor();
  }

  function isAnyOpen() {
    return (
      !mermaidBackdrop.classList.contains('hidden') ||
      !canvasBackdrop.classList.contains('hidden') ||
      !editBackdrop.classList.contains('hidden')
    );
  }

  return {
    openMermaidModal,
    openCanvasModal,
    openCanvasesModal: (tab) => openCanvasModal(tab === 'share' ? 'share' : 'list'),
    openBlockEditor,
    closeAll,
    isAnyOpen,
    STICKY_COLORS,
    BLOCK_COLORS,
    PIN_COLORS,
    CARD_STATUSES,
    PIN_STATUSES,
  };
}
