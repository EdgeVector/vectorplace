import { localJson } from './api.js';

// People owns invitations. This panel keeps opaque operation handles and displays progress.
const TERMINAL = new Set(['expired', 'cancelled', 'failed', 'declined']);
const LABELS = {
  preparing: 'Preparing invitation…', open: 'Invitation ready', waiting: 'Waiting for publisher',
  pending: 'Waiting for publisher', accepted: 'Access granted', downloading: 'Downloading canvas…',
  ready: 'Ready', expired: 'Invitation expired', cancelled: 'Invitation cancelled',
  failed: 'Invitation needs attention', declined: 'Invitation declined',
  bound: 'Publisher is granting access…', publishing: 'Preparing access…', complete: 'Invitation accepted',
};

export function createInvitationPanel(ctx) {
  const container = document.getElementById('invitation-operations');
  const createButton = document.getElementById('invitation-create');
  const roleSelect = document.getElementById('invitation-role');
  const joinInput = document.getElementById('canvas-join-link');
  const joinButton = document.getElementById('canvas-join-btn');
  const preview = document.getElementById('canvas-invitation-preview');
  const requests = new Map();
  const opened = new Set();
  const opening = new Set();
  const autoOpenAttempted = new Set();
  let copyWhenReady;
  let autoOpenTarget;
  let refreshing = false;
  let rendered = '';
  let inspectedInvitation;
  let inspectionEpoch = 0;
  let inspectTimer;
  try {
    for (const [key, id] of JSON.parse(localStorage.getItem('vectorplace.invitation-requests') || '[]')) requests.set(key, id);
    autoOpenTarget = localStorage.getItem('vectorplace.active-invitation-join');
  } catch { /* Operation history is also saved by the local server. */ }

  function saveRequests() {
    try { localStorage.setItem('vectorplace.invitation-requests', JSON.stringify([...requests].slice(-32))); }
    catch { /* Private browsing can disable browser storage. */ }
  }

  function requestId(key) {
    if (!requests.has(key)) { requests.set(key, crypto.randomUUID()); saveRequests(); }
    return requests.get(key);
  }

  function finishCreate(id) {
    for (const [key, value] of requests) if (key.startsWith('create:') && value === id) requests.delete(key);
    saveRequests();
  }

  async function call(path, body) {
    return localJson(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  }

  function readyToJoin() {
    const value = joinInput.value.trim();
    return value.startsWith('lastdb-read-v1.') || Boolean(value && value === inspectedInvitation);
  }

  async function inspectInvitation() {
    clearTimeout(inspectTimer);
    const invitation = joinInput.value.trim();
    if (invitation && invitation === inspectedInvitation) { joinButton.disabled = false; return; }
    const epoch = ++inspectionEpoch;
    inspectedInvitation = undefined;
    preview.replaceChildren();
    joinButton.disabled = !invitation.startsWith('lastdb-read-v1.');
    if (!invitation || invitation.startsWith('lastdb-read-v1.')) return;
    preview.textContent = 'Checking invitation with People…';
    try {
      const detail = await call('/api/invitations/inspect', { invitation });
      if (epoch !== inspectionEpoch || joinInput.value.trim() !== invitation) return;
      preview.replaceChildren();
      const access = { read: 'Can view', submit: 'Can propose additions and edit own items', write: 'Can edit any item' };
      for (const text of [
        access[detail.role] || detail.role,
        `Publisher: ${detail.publisher}`,
        `Canvas: ${detail.databaseId}`,
        `Invitation and access expire ${new Date(detail.expiresAt).toLocaleString()}`,
        'The publisher identity comes from this invitation. Confirm it with the person who sent it.',
      ]) {
        const line = document.createElement('p'); line.textContent = text; preview.appendChild(line);
      }
      inspectedInvitation = invitation;
      joinButton.disabled = false;
    } catch (error) {
      if (epoch === inspectionEpoch) preview.textContent = error.message;
    }
  }

  async function copyInvitation(operation) {
    if (!operation.invitation) return false;
    const ok = await ctx.copyText(operation.invitation);
    ctx.toast(ok ? 'Invitation copied. Send it to the person joining.' : 'Select and copy the invitation below.', ok ? 'ok' : 'err');
    return ok;
  }

  async function openCanvas(operation) {
    if (!operation.databaseId || opening.has(operation.operationId)) return;
    autoOpenAttempted.add(operation.operationId);
    opening.add(operation.operationId);
    rendered = '';
    try {
      const data = await call('/api/canvases/select', { database: operation.databaseId });
      if (data.info?.connection_state !== 'ready') throw new Error(data.info?.last_error || 'Canvas data is still downloading. Open it again to resume.');
      opened.add(operation.operationId);
      if (autoOpenTarget === operation.operationId) {
        autoOpenTarget = undefined;
        try { localStorage.removeItem('vectorplace.active-invitation-join'); } catch { /* Private browsing. */ }
      }
      ctx.onCanvasSwitched(data, `Opened "${data.info?.database_name || 'shared canvas'}"`);
    } catch (error) { ctx.showError(error.message); }
    finally { opening.delete(operation.operationId); rendered = ''; void refresh(); }
  }

  function render(operations, workerError) {
    const signature = JSON.stringify([operations, workerError, [...opened], [...opening]]);
    if (signature === rendered) return;
    rendered = signature;
    container.replaceChildren();
    if (workerError) {
      const warning = document.createElement('p');
      warning.className = 'info-callout'; warning.textContent = workerError;
      container.appendChild(warning);
    }
    if (!operations.length) {
      const empty = document.createElement('p');
      empty.className = 'muted-hint'; empty.textContent = 'New invitations and joins appear here. Progress survives a reload.';
      container.appendChild(empty);
    }
    for (const operation of operations) {
      if (operation.direction === 'create' && operation.inviteId &&
          ((TERMINAL.has(operation.status) && operation.retryable !== true) || operation.status === 'complete')) finishCreate(operation.operationId);
      const row = document.createElement('div'); row.className = 'invitation-operation';
      row.dataset.operationId = operation.operationId;
      const title = document.createElement('strong');
      const needsCanvas = operation.direction === 'join' && operation.status === 'ready' && !opened.has(operation.operationId);
      title.textContent = needsCanvas
        ? (opening.has(operation.operationId) ? 'Access granted · Downloading canvas…' : 'Access granted · Open canvas')
        : (LABELS[operation.status] || operation.status);
      row.appendChild(title);
      const detail = document.createElement('p'); detail.className = 'muted-hint';
      detail.textContent = operation.error || [
        operation.canvasName || (operation.direction === 'create' ? 'Canvas invitation' : 'Joining a canvas'),
        operation.role ? `Access: ${operation.role}` : '',
        operation.expiresAt ? `Invitation and access expire ${new Date(operation.expiresAt).toLocaleString()}` : '',
        operation.status === 'waiting' ? 'The publisher must keep VectorPlace running. Their browser can be closed.' : '',
      ].filter(Boolean).join(' · ');
      row.appendChild(detail);
      if (operation.invitation && !TERMINAL.has(operation.status)) {
        const input = document.createElement('textarea');
        input.rows = 2; input.readOnly = true; input.className = 'modal-input mono';
        input.setAttribute('aria-label', 'People invitation'); input.value = operation.invitation;
        input.addEventListener('focus', () => input.select()); row.appendChild(input);
        const copy = document.createElement('button'); copy.type = 'button';
        copy.className = 'btn btn-secondary btn-sm'; copy.textContent = 'Copy again';
        copy.addEventListener('click', () => void copyInvitation(operation)); row.appendChild(copy);
        finishCreate(operation.operationId);
        if (copyWhenReady === operation.operationId) {
          copyWhenReady = undefined;
          void copyInvitation(operation);
        }
        if (operation.direction === 'create' && operation.status === 'open') {
          const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'btn btn-secondary btn-sm';
          cancel.textContent = 'Cancel invite';
          cancel.addEventListener('click', async () => {
            cancel.disabled = true;
            try {
              await call('/api/invitations/cancel', { operationId: operation.operationId });
              rendered = ''; await refresh();
            } catch (error) { ctx.showError(error.message); cancel.disabled = false; }
          });
          row.appendChild(cancel);
        }
      }
      if (operation.databaseId && (operation.status === 'ready' ||
          (operation.direction === 'create' && ['open', 'complete'].includes(operation.status)))) {
        const open = document.createElement('button'); open.type = 'button'; open.className = 'btn btn-primary btn-sm';
        open.textContent = opening.has(operation.operationId) ? 'Downloading…' : 'Open canvas';
        open.disabled = opening.has(operation.operationId);
        open.addEventListener('click', () => void openCanvas(operation)); row.appendChild(open);
        if (operation.direction === 'join' && operation.operationId === autoOpenTarget && !opened.has(operation.operationId) &&
            !autoOpenAttempted.has(operation.operationId)) void openCanvas(operation);
      }
      if (operation.direction === 'create' && operation.status === 'failed' &&
          (!operation.inviteId || operation.retryable === true)) {
        const retry = document.createElement('button'); retry.type = 'button'; retry.className = 'btn btn-secondary btn-sm';
        retry.textContent = 'Retry preparation';
        retry.addEventListener('click', async () => {
          retry.disabled = true;
          try {
            await call('/api/invitations/create', {
              requestId: operation.operationId, name: operation.canvasName,
              databaseId: operation.databaseId, role: operation.role,
            });
            copyWhenReady = operation.operationId; rendered = ''; await refresh();
          } catch (error) { ctx.showError(error.message); retry.disabled = false; }
        });
        row.appendChild(retry);
      }
      container.appendChild(row);
    }
  }

  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try {
      const data = await localJson('/api/invitations');
      render(data.operations || [], data.workerError);
      createButton.disabled = !Boolean(ctx.getInfo()?.may?.grant);
    } catch (error) { ctx.showError(error.message); }
    finally { refreshing = false; }
  }

  async function createCanvas(name, role = 'submit') {
    const id = requestId(`create:name:${name}:role:${role}`);
    const operation = await call('/api/invitations/create', { requestId: id, name, role });
    copyWhenReady = operation.operationId;
    ctx.showSharing();
    rendered = ''; await refresh();
    return operation.operationId;
  }

  async function join(invitation, name) {
    if (invitation !== inspectedInvitation) throw new Error('Review the invitation details before joining.');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(invitation));
    const key = [...new Uint8Array(digest)].map((v) => v.toString(16).padStart(2, '0')).join('');
    const id = requestId(`join:${key}`);
    await call('/api/invitations/join', { requestId: id, invitation, ...(name ? { name } : {}) });
    autoOpenTarget = id;
    try { localStorage.setItem('vectorplace.active-invitation-join', id); } catch { /* Private browsing. */ }
    ctx.showSharing(); rendered = ''; await refresh();
  }

  createButton.addEventListener('click', async () => {
    createButton.disabled = true;
    try {
      const databaseId = ctx.getInfo()?.database_id;
      if (!databaseId || !ctx.getInfo()?.may?.grant) throw new Error('Choose a canvas you own before inviting someone.');
      const role = roleSelect.value;
      const id = requestId(`create:database:${databaseId}:${role}`);
      const operation = await call('/api/invitations/create', { requestId: id, databaseId, role });
      copyWhenReady = operation.operationId; rendered = ''; await refresh();
    } catch (error) { ctx.showError(error.message); }
    finally { createButton.disabled = !Boolean(ctx.getInfo()?.may?.grant); }
  });

  setInterval(() => {
    if (!document.getElementById('canvas-modal').classList.contains('hidden')) void refresh();
  }, 2500);

  joinButton.disabled = true;
  joinInput.addEventListener('input', () => {
    inspectionEpoch += 1;
    inspectedInvitation = undefined;
    preview.replaceChildren();
    joinButton.disabled = !joinInput.value.trim().startsWith('lastdb-read-v1.');
    clearTimeout(inspectTimer);
    inspectTimer = setTimeout(() => void inspectInvitation(), 250);
  });
  joinInput.addEventListener('blur', () => void inspectInvitation());

  // A local app link can prefill Join. Opening a link never accepts it silently.
  if (location.hash.startsWith('#invite=')) {
    const invitation = new URLSearchParams(location.hash.slice(1)).get('invite');
    history.replaceState(null, '', `${location.pathname}${location.search}`);
    if (invitation) {
      document.getElementById('canvas-join-link').value = invitation;
      void inspectInvitation();
      setTimeout(() => ctx.showJoin(), 0);
    }
  }

  return { createCanvas, join, refresh, inspectInvitation, readyToJoin };
}
