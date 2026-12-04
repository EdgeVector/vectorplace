import { createCommandPalette } from './palette.js';
import {
  buildStandaloneSvg,
  copySvgToClipboard,
  downloadSvgFile,
  getItemsForFrame,
  sanitizeFilename,
} from './exporter.js';
import { createModals } from './modals.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PALETTE = [
  '#38bdf8', '#4ade80', '#a78bfa', '#fb7185', '#facc15',
  '#f97316', '#22d3ee', '#f472b6', '#e2e8f0', '#0f172a',
];
const STICKY_COLORS = [
  { hex: '#facc15', name: 'Yellow' },
  { hex: '#38bdf8', name: 'Sky' },
  { hex: '#a78bfa', name: 'Violet' },
  { hex: '#4ade80', name: 'Mint' },
  { hex: '#fb7185', name: 'Rose' },
];
const BLOCK_COLORS = [
  { hex: '#38bdf8', name: 'Sky' },
  { hex: '#4ade80', name: 'Mint' },
  { hex: '#a78bfa', name: 'Violet' },
  { hex: '#facc15', name: 'Amber' },
  { hex: '#fb7185', name: 'Rose' },
  { hex: '#22d3ee', name: 'Cyan' },
];
const CARD_STATUSES = [
  { id: 'healthy', label: 'Healthy', dot: '#4ade80' },
  { id: 'warn', label: 'Warn', dot: '#facc15' },
  { id: 'degraded', label: 'Degraded', dot: '#fb7185' },
  { id: 'neutral', label: 'Neutral', dot: '#94a3b8' },
];
const DRAW_TOOLS = ['pen', 'rect', 'circle', 'arrow', 'text', 'stamp', 'sticky', 'card', 'frame'];
const STYLE_BAR_TOOLS = ['pen', 'rect', 'circle', 'arrow', 'text', 'stamp', 'frame'];

const state = {
  info: null,
  config: {
    tile_size: 1024,
    max_element_span: 512,
    max_frame_span: 2048,
    max_primitives_bytes: 48000,
  },
  stamps: [],
  elements: new Map(), // `${tile_key}\0${range_key}` -> element
  pending: new Map(),  // mutation_id -> proposal
  muted: new Set(),

  // Camera
  camX: -120,
  camY: -80,
  zoom: 1,

  // Tool state
  tool: 'pen',
  color: '#38bdf8',
  strokeWidth: 4,
  fillEnabled: false,
  batchMode: false,
  selectedStampId: 'database',
  stampScale: 1,
  stampDrawerOpen: false,
  selectedKey: null,
  showTiles: true,
  spaceDown: false,

  // Block creation popover state
  stickyAnchor: null,
  stickyColor: '#facc15',
  cardAnchor: null,
  cardStatus: 'healthy',
  cardColor: '#38bdf8',
  pendingFrameRect: null,
  frameColor: '#38bdf8',

  // Interaction
  isPanning: false,
  panStart: null,
  dragging: null,
  drawing: null,
  arrowHoverSnap: null,
  draftPrimitives: [],
  hoverWorld: { x: 0, y: 0 },
  textAnchor: null,

  // Replay
  replayActive: false,
  replayPlaying: false,
  replaySpeed: 1,
  replayIndex: 0,
  replayTimer: null,
  replayOrdered: [],
};

// DOM refs
const viewport = document.getElementById('viewport');
const svg = document.getElementById('canvas-svg');
const worldLayer = document.getElementById('world-layer');
const tileGridLayer = document.getElementById('tile-grid-layer');
const framesLayer = document.getElementById('frames-layer');
const elementsLayer = document.getElementById('elements-layer');
const pendingLayer = document.getElementById('pending-layer');
const effectsLayer = document.getElementById('effects-layer');
const draftLayer = document.getElementById('draft-layer');
const selectionLayer = document.getElementById('selection-layer');
const dotGridPattern = document.getElementById('dot-grid');

const hoverPill = document.getElementById('hover-pill');
const nodePillBtn = document.getElementById('node-pill-btn');
const roleDot = document.getElementById('role-dot');
const roleText = document.getElementById('role-text');
const authorsBtn = document.getElementById('authors-btn');
const authorDots = document.getElementById('author-dots');
const authorCountEl = document.getElementById('author-count');

const syncBtn = document.getElementById('sync-btn');
const syncDot = document.getElementById('sync-dot');
const countLabel = document.getElementById('count-label');
const statusBanner = document.getElementById('status-banner');

const nodePopover = document.getElementById('node-popover');
const npAuthorsList = document.getElementById('np-authors-list');
const stampDrawer = document.getElementById('stamp-drawer');
const stampGrid = document.getElementById('stamp-grid');
const inspector = document.getElementById('inspector');
const helpPopover = document.getElementById('help-popover');

const styleBar = document.getElementById('style-bar');
const activeStampChip = document.getElementById('active-stamp-chip');
const activeStampName = document.getElementById('active-stamp-name');
const strokeControls = document.getElementById('stroke-controls');
const draftControls = document.getElementById('draft-controls');
const draftTitleInput = document.getElementById('draft-title');
const draftBytesEl = document.getElementById('draft-bytes');
const chkBatch = document.getElementById('chk-batch');

const replayBar = document.getElementById('replay-bar');
const replaySlider = document.getElementById('replay-slider');
const replayCounter = document.getElementById('replay-counter');
const replayMeta = document.getElementById('replay-meta');
const replayPlayBtn = document.getElementById('replay-play');
const replaySpeedBtn = document.getElementById('replay-speed');

const textPopover = document.getElementById('text-popover');
const textInput = document.getElementById('text-input');
const textMono = document.getElementById('text-mono');

const stickyPopover = document.getElementById('sticky-popover');
const stickyTitleInput = document.getElementById('sticky-title');
const stickyBodyInput = document.getElementById('sticky-body');
const stickyColorsWrap = document.getElementById('sticky-colors');

const cardPopover = document.getElementById('card-popover');
const cardTitleInput = document.getElementById('card-title');
const cardSubtitleInput = document.getElementById('card-subtitle');
const cardStatusesWrap = document.getElementById('card-statuses');
const cardColorsWrap = document.getElementById('card-colors');

const framePopover = document.getElementById('frame-popover');
const frameTitleInput = document.getElementById('frame-title');
const frameDimHint = document.getElementById('frame-dim-hint');
const frameColorsWrap = document.getElementById('frame-colors');

const coordReadout = document.getElementById('coord-readout');
const zoomReadout = document.getElementById('zoom-readout');
const minimap = document.getElementById('minimap');
const minimapCtx = minimap.getContext('2d');
const toasts = document.getElementById('toasts');

function compKey(tileKey, rangeKey) {
  return `${tileKey}\u0000${rangeKey}`;
}

function el(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  return node;
}

function getElementMeta(item) {
  if (!item || !Array.isArray(item.primitives)) return null;
  return item.primitives.find((p) => p && p.t === 'meta') ?? null;
}

function isFrameElement(item) {
  if (!item) return false;
  return item.element_kind === 'frame' || getElementMeta(item)?.block === 'frame';
}

function isCardElement(item) {
  if (!item) return false;
  return item.element_kind === 'card' || getElementMeta(item)?.block === 'card';
}

function isEditableBlock(item) {
  if (!item) return false;
  const meta = getElementMeta(item);
  if (meta && (meta.block === 'sticky' || meta.block === 'card' || meta.block === 'frame')) {
    return true;
  }
  return (
    item.element_kind === 'sticky' ||
    item.element_kind === 'card' ||
    item.element_kind === 'frame' ||
    item.element_kind === 'text'
  );
}

function authorColor(key) {
  if (!key) return '#94a3b8';
  let h = 0;
  for (let i = 0; i < key.length; i++) {
    h = (h * 31 + key.charCodeAt(i)) >>> 0;
  }
  const colors = ['#38bdf8', '#4ade80', '#a78bfa', '#fb7185', '#facc15', '#fb923c', '#2dd4bf', '#f472b6'];
  return colors[h % colors.length];
}

function shortKey(k) {
  if (!k) return '—';
  return k.length > 14 ? `${k.slice(0, 8)}…${k.slice(-4)}` : k;
}

function formatBytes(n) {
  return n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;
}

function toast(message, kind = 'ok', duration = 3400, action = null) {
  const div = document.createElement('div');
  div.className = `toast ${kind}`;
  const span = document.createElement('span');
  span.textContent = message;
  div.appendChild(span);

  if (action) {
    const btn = document.createElement('button');
    btn.className = 'toast-action';
    btn.textContent = action.label;
    btn.onclick = () => {
      action.onClick();
      div.remove();
    };
    div.appendChild(btn);
  }

  toasts.appendChild(div);
  setTimeout(() => div.remove(), duration);
}

function screenToWorld(clientX, clientY) {
  const rect = svg.getBoundingClientRect();
  return {
    x: (clientX - rect.left) / state.zoom + state.camX,
    y: (clientY - rect.top) / state.zoom + state.camY,
  };
}

function getViewportCenterWorld() {
  const rect = svg.getBoundingClientRect();
  return {
    x: state.camX + rect.width / (2 * state.zoom),
    y: state.camY + rect.height / (2 * state.zoom),
  };
}

function isWorldRectVisible(x, y, w, h) {
  const rect = svg.getBoundingClientRect();
  const vx0 = state.camX;
  const vy0 = state.camY;
  const vx1 = state.camX + rect.width / state.zoom;
  const vy1 = state.camY + rect.height / state.zoom;
  return x + w >= vx0 && x <= vx1 && y + h >= vy0 && y <= vy1;
}

function focusWorldPoint(cx, cy, targetZoom = null) {
  const rect = svg.getBoundingClientRect();
  if (targetZoom !== null) {
    state.zoom = Math.max(0.25, Math.min(2, targetZoom));
  }
  state.camX = cx - rect.width / (2 * state.zoom);
  state.camY = cy - rect.height / (2 * state.zoom);
  updateCameraTransform();
}

function focusWorldRect(x, y, w, h, pad = 110) {
  const rect = svg.getBoundingClientRect();
  const targetW = Math.max(200, w + pad * 2);
  const targetH = Math.max(160, h + pad * 2);
  const nextZoom = Math.max(0.28, Math.min(1.25, Math.min(rect.width / targetW, rect.height / targetH)));
  focusWorldPoint(x + w / 2, y + h / 2, nextZoom);
}

function canMutate() {
  if (!state.info) return false;
  return Boolean(state.info.may?.write || state.info.may?.propose);
}

function positionPopover(elNode, clientX, clientY, boxW = 304, boxH = 230) {
  const left = Math.min(window.innerWidth - boxW - 16, Math.max(70, clientX));
  const top = Math.min(window.innerHeight - boxH - 16, Math.max(66, clientY));
  elNode.style.left = `${left}px`;
  elNode.style.top = `${top}px`;
}

function dismissCreationPopovers() {
  textPopover.classList.add('hidden');
  stickyPopover.classList.add('hidden');
  cardPopover.classList.add('hidden');
  framePopover.classList.add('hidden');
  state.textAnchor = null;
  state.stickyAnchor = null;
  state.cardAnchor = null;
  if (state.pendingFrameRect) {
    state.pendingFrameRect = null;
    renderDraft();
  }
}

function updateCameraTransform() {
  worldLayer.setAttribute(
    'transform',
    `scale(${state.zoom}) translate(${-state.camX} ${-state.camY})`,
  );
  const gridStep = Math.max(12, 32 * state.zoom);
  dotGridPattern.setAttribute('width', String(gridStep));
  dotGridPattern.setAttribute('height', String(gridStep));
  dotGridPattern.setAttribute(
    'patternTransform',
    `translate(${(-state.camX * state.zoom) % gridStep} ${(-state.camY * state.zoom) % gridStep})`,
  );
  zoomReadout.textContent = `${Math.round(state.zoom * 100)}%`;
  renderTileGrid();
  renderMinimap();
}

function renderTileGrid() {
  tileGridLayer.replaceChildren();
  if (!state.showTiles) return;

  const rect = svg.getBoundingClientRect();
  const ts = state.config.tile_size;
  const minX = state.camX;
  const minY = state.camY;
  const maxX = state.camX + rect.width / state.zoom;
  const maxY = state.camY + rect.height / state.zoom;

  const c0 = Math.floor(minX / ts) - 1;
  const c1 = Math.floor(maxX / ts) + 1;
  const r0 = Math.floor(minY / ts) - 1;
  const r1 = Math.floor(maxY / ts) + 1;

  if ((c1 - c0) * (r1 - r0) > 120) return;

  for (let c = c0; c <= c1; c++) {
    for (let r = r0; r <= r1; r++) {
      const x = c * ts;
      const y = r * ts;
      tileGridLayer.appendChild(
        el('rect', { x, y, width: ts, height: ts, class: 'tile-rect' }),
      );
      const lbl = el('text', { x: x + 12, y: y + 22, class: 'tile-text' });
      lbl.textContent = `t:${c}:${r}`;
      tileGridLayer.appendChild(lbl);
    }
  }

  // Subtle world origin crosshair at (0, 0)
  tileGridLayer.appendChild(el('line', { x1: -14, y1: 0, x2: 14, y2: 0, class: 'tile-origin-axis' }));
  tileGridLayer.appendChild(el('line', { x1: 0, y1: -14, x2: 0, y2: 14, class: 'tile-origin-axis' }));
}

function renderPrimitive(p) {
  if (!p || p.t === 'meta') return null;

  if (p.t === 'path') {
    const attrs = {
      d: p.d,
      stroke: p.stroke ?? '#38bdf8',
      fill: p.fill ?? 'none',
      'stroke-width': p.sw ?? 3,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      opacity: p.op ?? 1,
    };
    if (p.dashed) attrs['stroke-dasharray'] = '7 5';
    return el('path', attrs);
  }
  if (p.t === 'rect') {
    const attrs = {
      x: p.x,
      y: p.y,
      width: p.w,
      height: p.h,
      rx: p.rx ?? 0,
      stroke: p.stroke ?? '#38bdf8',
      fill: p.fill ?? 'none',
      'stroke-width': p.sw ?? 2.5,
      opacity: p.op ?? 1,
    };
    if (p.dashed) attrs['stroke-dasharray'] = '7 5';
    return el('rect', attrs);
  }
  if (p.t === 'circle') {
    return el('circle', {
      cx: p.cx,
      cy: p.cy,
      r: p.r,
      stroke: p.stroke ?? '#38bdf8',
      fill: p.fill ?? 'none',
      'stroke-width': p.sw ?? 2.5,
      opacity: p.op ?? 1,
    });
  }
  if (p.t === 'line') {
    const attrs = {
      x1: p.x1,
      y1: p.y1,
      x2: p.x2,
      y2: p.y2,
      stroke: p.stroke ?? '#38bdf8',
      'stroke-width': p.sw ?? 2.5,
      'stroke-linecap': 'round',
      opacity: p.op ?? 1,
    };
    if (p.arrow) attrs['marker-end'] = 'url(#vp-arrow)';
    if (p.dashed) attrs['stroke-dasharray'] = '7 5';
    return el('line', attrs);
  }
  if (p.t === 'text') {
    const attrs = {
      x: p.x,
      y: p.y,
      fill: p.color ?? '#f8fafc',
      'font-size': p.size ?? 18,
      'font-family': p.mono
        ? 'ui-monospace, "SF Mono", Menlo, monospace'
        : '-apple-system, BlinkMacSystemFont, sans-serif',
      'font-weight': p.weight ?? '600',
    };
    if (p.anchor) attrs['text-anchor'] = p.anchor;
    if (p.op !== undefined) attrs.opacity = p.op;
    const node = el('text', attrs);
    node.textContent = p.text;
    return node;
  }
  return null;
}

function visibleElementsOrdered() {
  const list = [...state.elements.values()].filter((item) => !state.muted.has(item.created_by));
  list.sort((a, b) => a.created_ms - b.created_ms || a.range_key.localeCompare(b.range_key));
  return list;
}

function spawnBloom(item, showAuthorTag = true) {
  const color = authorColor(item.created_by);
  const g = el('g', { transform: `translate(${item.bounds_left} ${item.bounds_top})` });
  g.appendChild(
    el('rect', {
      x: -8,
      y: -8,
      width: item.bounds_width + 16,
      height: item.bounds_height + 16,
      rx: 12,
      stroke: color,
      class: 'bloom-ring',
    }),
  );
  if (showAuthorTag) {
    const tag = el('text', {
      x: item.bounds_width / 2,
      y: -14,
      'text-anchor': 'middle',
      fill: color,
      'font-size': 11,
      'font-family': 'ui-monospace, monospace',
      'font-weight': '700',
    });
    tag.textContent = `+ ${item.author_label || shortKey(item.created_by)}`;
    g.appendChild(tag);
  }
  effectsLayer.appendChild(g);
  setTimeout(() => g.remove(), 1100);
}

function renderElements() {
  framesLayer.replaceChildren();
  elementsLayer.replaceChildren();
  const ordered = state.replayActive
    ? state.replayOrdered.slice(0, state.replayIndex)
    : visibleElementsOrdered();

  for (const item of ordered) {
    const k = compKey(item.tile_key, item.range_key);
    const frame = isFrameElement(item);
    const g = el('g', {
      class: frame ? 'element-group frame-group' : 'element-group',
      transform: `translate(${item.bounds_left} ${item.bounds_top})`,
      'data-key': k,
    });

    if (frame) {
      for (const p of item.primitives) {
        const node = renderPrimitive(p);
        if (!node) continue;
        // Let clicks inside the empty body of a frame pass through while keeping the header & border clickable.
        if (
          p.t === 'rect' &&
          p.w >= item.bounds_width * 0.75 &&
          p.h >= item.bounds_height * 0.65
        ) {
          node.classList.add('frame-body-passthrough');
        }
        g.appendChild(node);
      }

      // Header bar hit strip & border hit perimeter for selecting/dragging/double-clicking frames
      g.appendChild(
        el('rect', {
          x: -4,
          y: -6,
          width: item.bounds_width + 8,
          height: Math.min(44, Math.max(36, item.bounds_height)),
          class: 'element-hit',
        }),
      );
      g.appendChild(
        el('rect', {
          x: 0,
          y: 0,
          width: item.bounds_width,
          height: item.bounds_height,
          class: 'frame-border-hit',
        }),
      );
      framesLayer.appendChild(g);
    } else {
      g.appendChild(
        el('rect', {
          x: -6,
          y: -6,
          width: item.bounds_width + 12,
          height: item.bounds_height + 12,
          class: 'element-hit',
        }),
      );

      for (const p of item.primitives) {
        const node = renderPrimitive(p);
        if (node) g.appendChild(node);
      }
      elementsLayer.appendChild(g);
    }
  }

  renderPending();
  renderSelection();
  renderMinimap();
  renderAuthorsSummary();
  updateCounts();
}

function renderPending() {
  pendingLayer.replaceChildren();
  for (const prop of state.pending.values()) {
    const item = prop.element;
    if (!item) continue;
    const g = el('g', {
      transform: `translate(${item.bounds_left} ${item.bounds_top})`,
      opacity: prop.action === 'delete' ? '0.4' : '0.88',
    });

    for (const p of item.primitives ?? []) {
      const node = renderPrimitive(p);
      if (node) g.appendChild(node);
    }

    g.appendChild(
      el('rect', {
        x: -6,
        y: -6,
        width: item.bounds_width + 12,
        height: item.bounds_height + 12,
        rx: 10,
        class: 'pending-box',
      }),
    );

    const badge = el('text', {
      x: item.bounds_width / 2,
      y: -12,
      'text-anchor': 'middle',
      fill: '#c4b5fd',
      'font-size': 10.5,
      'font-family': 'ui-monospace, monospace',
      'font-weight': '700',
    });
    badge.textContent =
      prop.action === 'delete'
        ? 'PENDING DELETE…'
        : prop.action === 'update'
          ? 'PENDING EDIT…'
          : 'PENDING PROPOSAL…';
    g.appendChild(badge);
    pendingLayer.appendChild(g);
  }
}

function renderSelection() {
  selectionLayer.replaceChildren();
  if (!state.selectedKey) {
    inspector.classList.add('hidden');
    return;
  }
  const item = state.elements.get(state.selectedKey);
  if (!item || state.muted.has(item.created_by)) {
    state.selectedKey = null;
    inspector.classList.add('hidden');
    return;
  }

  selectionLayer.appendChild(
    el('rect', {
      id: 'selection-box-rect',
      x: item.bounds_left - 7,
      y: item.bounds_top - 7,
      width: item.bounds_width + 14,
      height: item.bounds_height + 14,
      rx: 10,
      class: 'selection-box',
    }),
  );

  helpPopover.classList.add('hidden');
  inspector.classList.remove('hidden');

  const meta = getElementMeta(item);
  const frame = isFrameElement(item);
  const displayKind = meta?.block || item.element_kind;
  document.getElementById('insp-kind').textContent = displayKind;
  document.getElementById('insp-size').textContent = formatBytes(item.byte_size);
  document.getElementById('insp-title').textContent =
    meta?.title || item.element_title || `${displayKind} (${item.primitives.length} ops)`;

  const isMe = state.info && item.created_by && item.created_by === state.info.user_hash;
  document.getElementById('insp-author-avatar').style.background = authorColor(item.created_by);
  document.getElementById('insp-author-name').textContent =
    `${item.author_label || 'Anonymous'}${isMe ? ' (You)' : ''}`;
  document.getElementById('insp-key').textContent = shortKey(item.created_by);

  document.getElementById('insp-tile').textContent = item.tile_key;
  document.getElementById('insp-range').textContent = shortKey(item.range_key);
  document.getElementById('insp-bounds').textContent =
    `${Math.round(item.bounds_left)}, ${Math.round(item.bounds_top)} · ${Math.round(item.bounds_width)}×${Math.round(item.bounds_height)}`;
  document.getElementById('insp-time').textContent = item.created_ms
    ? new Date(item.created_ms).toLocaleTimeString()
    : '—';

  const frameRow = document.getElementById('insp-frame-row');
  if (frame) {
    const insideCount = Math.max(0, getItemsForFrame(item, visibleElementsOrdered()).length - 1);
    document.getElementById('insp-frame-count').textContent =
      `${insideCount} element${insideCount === 1 ? '' : 's'}`;
    frameRow.classList.remove('hidden');
  } else {
    frameRow.classList.add('hidden');
  }

  const editBtn = document.getElementById('insp-edit');
  editBtn.classList.toggle('hidden', !isEditableBlock(item) || !canMutate());

  const dupBtn = document.getElementById('insp-duplicate');
  dupBtn.disabled = !canMutate();

  const copySvgBtn = document.getElementById('insp-copy-svg');
  copySvgBtn.textContent = frame ? 'Frame SVG' : 'Copy SVG';
  copySvgBtn.title = frame
    ? 'Copy Frame + all elements inside it as standalone SVG'
    : 'Copy selected element as standalone SVG';

  const delBtn = document.getElementById('insp-delete');
  delBtn.disabled = !canMutate();
  delBtn.textContent =
    state.info?.role === 'submit' ? 'Propose Delete' : 'Delete Element';

  const muteBtn = document.getElementById('insp-mute');
  muteBtn.disabled = !item.created_by;
  muteBtn.textContent = state.muted.has(item.created_by)
    ? 'Unmute Author'
    : 'Mute Author Locally';
}

function getAuthorsSummary() {
  const map = new Map();
  for (const item of state.elements.values()) {
    const key = item.created_by || 'unknown';
    let entry = map.get(key);
    if (!entry) {
      entry = { key, label: item.author_label || shortKey(key), count: 0, items: [] };
      map.set(key, entry);
    }
    entry.count += 1;
    entry.items.push(item);
    if (item.author_label && entry.label === shortKey(key)) {
      entry.label = item.author_label;
    }
  }
  return [...map.values()].sort((a, b) => b.count - a.count);
}

function renderAuthorsSummary() {
  const authors = getAuthorsSummary();
  authorDots.replaceChildren();
  for (const a of authors.slice(0, 5)) {
    const s = document.createElement('span');
    s.style.background = authorColor(a.key);
    if (state.muted.has(a.key)) s.style.opacity = '0.3';
    authorDots.appendChild(s);
  }
  authorCountEl.textContent = String(authors.length);

  document.getElementById('np-author-total').textContent = `${authors.length} active`;
  npAuthorsList.replaceChildren();
  if (authors.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'muted-hint';
    empty.textContent = 'No drawings yet — place the first one!';
    npAuthorsList.appendChild(empty);
    return;
  }

  for (const a of authors) {
    const isMuted = state.muted.has(a.key);
    const isMe = state.info && a.key === state.info.user_hash;
    const row = document.createElement('div');
    row.className = 'author-row';

    const left = document.createElement('div');
    left.className = 'author-row-left';

    const dot = document.createElement('span');
    dot.className = 'avatar-dot';
    dot.style.background = authorColor(a.key);
    if (isMuted) dot.style.opacity = '0.3';

    const info = document.createElement('div');
    info.className = 'author-row-info';
    const name = document.createElement('div');
    name.className = 'author-row-name';
    name.textContent = `${a.label}${isMe ? ' (You)' : ''}`;
    const sub = document.createElement('div');
    sub.className = 'author-row-sub mono';
    sub.textContent = `${shortKey(a.key)} · ${a.count}`;

    info.appendChild(name);
    info.appendChild(sub);
    left.appendChild(dot);
    left.appendChild(info);

    const actions = document.createElement('div');
    actions.className = 'author-row-actions';

    const focusBtn = document.createElement('button');
    focusBtn.className = 'mini-btn';
    focusBtn.textContent = 'Focus';
    focusBtn.onclick = () => {
      const target = a.items[a.items.length - 1];
      if (target) {
        focusWorldPoint(
          target.bounds_left + target.bounds_width / 2,
          target.bounds_top + target.bounds_height / 2,
        );
        spawnBloom(target, false);
      }
    };

    const muteBtn = document.createElement('button');
    muteBtn.className = `mini-btn${isMuted ? ' active' : ''}`;
    muteBtn.textContent = isMuted ? 'Unmute' : 'Mute';
    muteBtn.onclick = () => void toggleMute(a.key);

    actions.appendChild(focusBtn);
    actions.appendChild(muteBtn);

    row.appendChild(left);
    row.appendChild(actions);
    npAuthorsList.appendChild(row);
  }
}

function scalePrimitive(p, s) {
  if (s === 1) return p;
  const r = (n) => Math.round(n * s * 10) / 10;
  if (p.t === 'path') {
    const d = p.d.replace(/-?\d+(\.\d+)?/g, (m) => String(r(Number(m))));
    return { ...p, d, sw: Math.max(1, r(p.sw ?? 3)) };
  }
  if (p.t === 'rect') {
    return { ...p, x: r(p.x), y: r(p.y), w: r(p.w), h: r(p.h), rx: r(p.rx ?? 0), sw: p.sw ? r(p.sw) : 0 };
  }
  if (p.t === 'circle') {
    return { ...p, cx: r(p.cx), cy: r(p.cy), r: r(p.r), sw: p.sw ? r(p.sw) : 0 };
  }
  if (p.t === 'line') {
    return { ...p, x1: r(p.x1), y1: r(p.y1), x2: r(p.x2), y2: r(p.y2), sw: Math.max(1, r(p.sw ?? 2.5)) };
  }
  if (p.t === 'text') {
    return { ...p, x: r(p.x), y: r(p.y), size: Math.max(9, r(p.size ?? 14)) };
  }
  return p;
}

function recolorPrimitive(p, targetColor, defaultColor) {
  const copy = { ...p };
  if (copy.stroke === defaultColor) copy.stroke = targetColor;
  if (copy.color === defaultColor) copy.color = targetColor;
  if (typeof copy.fill === 'string' && copy.fill.startsWith(defaultColor)) {
    copy.fill = targetColor + copy.fill.slice(defaultColor.length);
  }
  return copy;
}

// Card Port Snapping (top / right / bottom / left edge midpoints)
function findNearestCardPort(worldX, worldY, excludePoint = null) {
  const threshold = Math.max(16, Math.min(44, 28 / state.zoom));
  let best = null;
  let bestDist = threshold;

  for (const item of state.elements.values()) {
    if (state.muted.has(item.created_by)) continue;
    if (!isCardElement(item)) continue;
    const l = item.bounds_left;
    const t = item.bounds_top;
    const w = item.bounds_width;
    const h = item.bounds_height;
    const ports = [
      { x: l + w / 2, y: t, side: 'top' },
      { x: l + w, y: t + h / 2, side: 'right' },
      { x: l + w / 2, y: t + h, side: 'bottom' },
      { x: l, y: t + h / 2, side: 'left' },
    ];
    for (const pt of ports) {
      if (excludePoint && Math.hypot(pt.x - excludePoint.x, pt.y - excludePoint.y) < 3) {
        continue;
      }
      const dist = Math.hypot(pt.x - worldX, pt.y - worldY);
      if (dist < bestDist) {
        bestDist = dist;
        best = { x: Math.round(pt.x * 10) / 10, y: Math.round(pt.y * 10) / 10, side: pt.side };
      }
    }
  }
  return best;
}

function renderPortSnapDot(pt) {
  if (!pt) return;
  const rOuter = Math.max(7, 9 / state.zoom);
  const rInner = Math.max(3.5, 4.5 / state.zoom);
  draftLayer.appendChild(el('circle', { cx: pt.x, cy: pt.y, r: rOuter, class: 'port-snap-ring' }));
  draftLayer.appendChild(el('circle', { cx: pt.x, cy: pt.y, r: rInner, class: 'port-snap-dot' }));
}

function renderFramePreviewRect(rect, color) {
  if (!rect) return;
  draftLayer.appendChild(
    el('rect', {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      rx: 14,
      stroke: color,
      class: 'frame-draft-rect',
    }),
  );
  const lbl = el('text', {
    x: rect.x + 12,
    y: rect.y - 8,
    fill: color,
    class: 'frame-draft-label',
  });
  lbl.textContent = `Frame · ${Math.round(rect.width)}×${Math.round(rect.height)}`;
  draftLayer.appendChild(lbl);
}

function renderDraft() {
  draftLayer.replaceChildren();

  // Stamp hover ghost
  if (state.tool === 'stamp' && canMutate() && !state.isPanning && !state.stampDrawerOpen) {
    const stamp = state.stamps.find((s) => s.id === state.selectedStampId);
    if (stamp) {
      const sw = Math.round(stamp.width * state.stampScale);
      const sh = Math.round(stamp.height * state.stampScale);
      const x = Math.round(state.hoverWorld.x - sw / 2);
      const y = Math.round(state.hoverWorld.y - sh / 2);
      const g = el('g', { transform: `translate(${x} ${y})`, opacity: '0.55' });
      for (const p of stamp.primitives) {
        const styled = scalePrimitive(recolorPrimitive(p, state.color, stamp.defaultColor), state.stampScale);
        const node = renderPrimitive(styled);
        if (node) g.appendChild(node);
      }
      draftLayer.appendChild(g);
    }
  }

  // Pending frame placement preview while Frame Title popover is open
  if (state.pendingFrameRect) {
    renderFramePreviewRect(state.pendingFrameRect, state.frameColor);
  }

  // Batched draft strokes
  if (state.draftPrimitives.length > 0) {
    for (const p of state.draftPrimitives) {
      const node = renderPrimitive(p);
      if (node) draftLayer.appendChild(node);
    }
    const b = computePrimitivesBounds(state.draftPrimitives);
    if (b) {
      draftLayer.appendChild(
        el('rect', {
          x: b.minX - 6,
          y: b.minY - 6,
          width: b.width + 12,
          height: b.height + 12,
          rx: 9,
          class: 'draft-box',
        }),
      );
      const bytes = new TextEncoder().encode(JSON.stringify(state.draftPrimitives)).length;
      draftBytesEl.textContent = `${formatBytes(bytes)} · ${Math.round(b.width)}×${Math.round(b.height)}`;
    }
    draftControls.classList.remove('hidden');
  } else {
    draftControls.classList.add('hidden');
  }

  // Active drag drawing preview
  if (state.drawing) {
    if (state.drawing.kind === 'frame' && state.drawing.previewRect) {
      renderFramePreviewRect(state.drawing.previewRect, state.color);
    } else if (state.drawing.preview) {
      const node = renderPrimitive(state.drawing.preview);
      if (node) draftLayer.appendChild(node);
    }
    if (state.drawing.kind === 'arrow') {
      if (state.drawing.startSnap) renderPortSnapDot(state.drawing.startSnap);
      if (state.drawing.endSnap) renderPortSnapDot(state.drawing.endSnap);
    }
  } else if (state.tool === 'arrow' && canMutate() && state.arrowHoverSnap) {
    renderPortSnapDot(state.arrowHoverSnap);
  }
}

function renderMinimap() {
  const w = minimap.width;
  const h = minimap.height;
  minimapCtx.clearRect(0, 0, w, h);
  const isLight = document.body.classList.contains('theme-light');
  minimapCtx.fillStyle = isLight ? 'rgba(241, 245, 249, 0.92)' : 'rgba(8, 12, 22, 0.92)';
  minimapCtx.fillRect(0, 0, w, h);

  const visible = visibleElementsOrdered();
  const rect = svg.getBoundingClientRect();
  const vx0 = state.camX;
  const vy0 = state.camY;
  const vx1 = state.camX + rect.width / state.zoom;
  const vy1 = state.camY + rect.height / state.zoom;

  let minX = Math.min(-256, vx0);
  let minY = Math.min(-256, vy0);
  let maxX = Math.max(1280, vx1);
  let maxY = Math.max(896, vy1);

  for (const item of visible) {
    minX = Math.min(minX, item.bounds_left - 120);
    minY = Math.min(minY, item.bounds_top - 120);
    maxX = Math.max(maxX, item.bounds_left + item.bounds_width + 120);
    maxY = Math.max(maxY, item.bounds_top + item.bounds_height + 120);
  }

  const worldW = Math.max(1, maxX - minX);
  const worldH = Math.max(1, maxY - minY);
  const scale = Math.min((w - 14) / worldW, (h - 14) / worldH);
  const ox = (w - worldW * scale) / 2 - minX * scale;
  const oy = (h - worldH * scale) / 2 - minY * scale;

  minimap._map = { scale, ox, oy };

  // Faint tile grid lines inside minimap
  const ts = state.config.tile_size;
  minimapCtx.strokeStyle = isLight ? 'rgba(2, 132, 199, 0.14)' : 'rgba(56, 189, 248, 0.12)';
  minimapCtx.lineWidth = 0.75;
  for (let c = Math.floor(minX / ts); c <= Math.ceil(maxX / ts); c++) {
    const gx = c * ts * scale + ox;
    minimapCtx.beginPath();
    minimapCtx.moveTo(gx, 0);
    minimapCtx.lineTo(gx, h);
    minimapCtx.stroke();
  }
  for (let r = Math.floor(minY / ts); r <= Math.ceil(maxY / ts); r++) {
    const gy = r * ts * scale + oy;
    minimapCtx.beginPath();
    minimapCtx.moveTo(0, gy);
    minimapCtx.lineTo(w, gy);
    minimapCtx.stroke();
  }

  // Draw frames subtly behind elements
  for (const item of visible) {
    if (!isFrameElement(item)) continue;
    const rx = item.bounds_left * scale + ox;
    const ry = item.bounds_top * scale + oy;
    const rw = Math.max(4, item.bounds_width * scale);
    const rh = Math.max(4, item.bounds_height * scale);
    minimapCtx.fillStyle = isLight ? 'rgba(2, 132, 199, 0.08)' : 'rgba(56, 189, 248, 0.09)';
    minimapCtx.strokeStyle = getElementMeta(item)?.color || '#38bdf8';
    minimapCtx.lineWidth = 0.9;
    minimapCtx.fillRect(rx, ry, rw, rh);
    minimapCtx.strokeRect(rx, ry, rw, rh);
  }

  for (const item of visible) {
    if (isFrameElement(item)) continue;
    minimapCtx.fillStyle = getElementMeta(item)?.color || authorColor(item.created_by);
    const rx = item.bounds_left * scale + ox;
    const ry = item.bounds_top * scale + oy;
    const rw = Math.max(3, item.bounds_width * scale);
    const rh = Math.max(3, item.bounds_height * scale);
    minimapCtx.fillRect(rx, ry, rw, rh);
  }

  minimapCtx.strokeStyle = '#38bdf8';
  minimapCtx.lineWidth = 1.4;
  minimapCtx.strokeRect(
    vx0 * scale + ox,
    vy0 * scale + oy,
    (vx1 - vx0) * scale,
    (vy1 - vy0) * scale,
  );
}

function updateCounts() {
  const visibleCount = visibleElementsOrdered().length;
  const pendingTxt = state.pending.size > 0 ? ` (+${state.pending.size})` : '';
  countLabel.textContent = `${visibleCount}${pendingTxt}`;
  const welcome = document.getElementById('empty-welcome');
  if (welcome) {
    const showWelcome =
      state.elements.size === 0 &&
      state.pending.size === 0 &&
      state.info?.connection_state === 'ready' &&
      !state.replayActive;
    welcome.classList.toggle('hidden', !showWelcome);
    const mermaidBtn = document.getElementById('welcome-mermaid');
    const stickyBtn = document.getElementById('welcome-sticky');
    if (mermaidBtn) mermaidBtn.classList.toggle('hidden', !canMutate());
    if (stickyBtn) stickyBtn.classList.toggle('hidden', !canMutate());
  }
}

function updateHud() {
  const info = state.info;
  if (!info) return;

  roleDot.className = `role-dot ${info.role}`;
  const shortRoles = {
    owner: `${info.node_label} · owner`,
    write: `${info.node_label} · write`,
    submit: `${info.node_label} · submit`,
    read: `${info.node_label} · read-only`,
    unknown: info.node_label || 'Connected',
  };
  roleText.textContent = shortRoles[info.role] ?? info.role;
  document.title = `VectorPlace [${info.node_label} · ${info.role}]`;

  // Populate Node Popover details
  const grantWords = [];
  if (info.may?.read) grantWords.push('read');
  if (info.may?.propose) grantWords.push('submit');
  if (info.may?.write) grantWords.push('write');
  if (info.may?.grant) grantWords.push('grant');
  document.getElementById('np-role').textContent = `${info.node_label} (${info.role})`;
  document.getElementById('np-db').textContent = `${info.database_name} (${shortKey(info.database_id)})`;
  document.getElementById('np-key').textContent = shortKey(info.user_hash);
  document.getElementById('np-head').textContent = `#${info.changes_head} · ${info.tile_count} tiles`;
  document.getElementById('np-grants').textContent = grantWords.join(', ') || 'none';

  syncDot.className = 'sync-dot';
  if (info.connection_state === 'waiting_schema' || info.connection_state === 'reconnecting') {
    syncDot.classList.add('warn');
  } else if (info.connection_state === 'error') {
    syncDot.classList.add('err');
  }

  if (info.connection_state !== 'ready' && info.last_error) {
    statusBanner.textContent = info.last_error;
    statusBanner.classList.remove('hidden');
  } else if (!canMutate()) {
    statusBanner.textContent = 'Read-only local replica · pan, search (⌘K), export SVG, replay, or switch canvases';
    statusBanner.classList.remove('hidden');
  } else {
    statusBanner.classList.add('hidden');
  }

  for (const btn of document.querySelectorAll('.tool-btn')) {
    const t = btn.dataset.tool;
    if (DRAW_TOOLS.includes(t)) {
      btn.disabled = !canMutate();
    }
  }
  if (!canMutate() && DRAW_TOOLS.includes(state.tool)) {
    setTool('select');
  }
  updateStyleBarVisibility();
  updateCounts();
}

function updateStyleBarVisibility() {
  const showBar = canMutate() && (STYLE_BAR_TOOLS.includes(state.tool) || state.draftPrimitives.length > 0);
  styleBar.classList.toggle('hidden', !showBar);

  const isStamp = state.tool === 'stamp';
  const isFrame = state.tool === 'frame';
  activeStampChip.classList.toggle('hidden', !isStamp);
  strokeControls.classList.toggle('hidden', isStamp || isFrame);

  const stamp = state.stamps.find((s) => s.id === state.selectedStampId);
  if (stamp) {
    activeStampName.textContent = stamp.name;
  }
}

function pulseSyncDot() {
  syncDot.classList.add('pulse');
  setTimeout(() => syncDot.classList.remove('pulse'), 300);
}

// Geometry: RDP simplification + smooth quadratic Bézier curve fitting
function pointSegDist(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (dx === 0 && dy === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function simplifyPoints(pts, eps = 1.6) {
  if (pts.length <= 2) return pts;
  let maxD = 0;
  let idx = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const d = pointSegDist(pts[i], pts[0], pts[pts.length - 1]);
    if (d > maxD) {
      maxD = d;
      idx = i;
    }
  }
  if (maxD > eps) {
    const left = simplifyPoints(pts.slice(0, idx + 1), eps);
    const right = simplifyPoints(pts.slice(idx), eps);
    return [...left.slice(0, -1), ...right];
  }
  return [pts[0], pts[pts.length - 1]];
}

function pointsToSmoothPathD(pts) {
  const r = (n) => Math.round(n * 10) / 10;
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${r(pts[0].x)} ${r(pts[0].y)}`;
  if (pts.length === 2) {
    return `M ${r(pts[0].x)} ${r(pts[0].y)} L ${r(pts[1].x)} ${r(pts[1].y)}`;
  }
  let d = `M ${r(pts[0].x)} ${r(pts[0].y)}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const midX = (pts[i].x + pts[i + 1].x) / 2;
    const midY = (pts[i].y + pts[i + 1].y) / 2;
    d += ` Q ${r(pts[i].x)} ${r(pts[i].y)} ${r(midX)} ${r(midY)}`;
  }
  const last = pts[pts.length - 1];
  d += ` L ${r(last.x)} ${r(last.y)}`;
  return d;
}

function computePrimitivesBounds(prims) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const expand = (x, y) => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };
  for (const p of prims) {
    if (!p || p.t === 'meta') continue;
    if (p.t === 'path') {
      const nums = p.d.match(/-?\d+(\.\d+)?/g)?.map(Number) ?? [];
      for (let i = 0; i + 1 < nums.length; i += 2) {
        expand(nums[i], nums[i + 1]);
      }
    } else if (p.t === 'rect') {
      expand(p.x, p.y);
      expand(p.x + p.w, p.y + p.h);
    } else if (p.t === 'circle') {
      expand(p.cx - p.r, p.cy - p.r);
      expand(p.cx + p.r, p.cy + p.r);
    } else if (p.t === 'line') {
      expand(p.x1, p.y1);
      expand(p.x2, p.y2);
    } else if (p.t === 'text') {
      expand(p.x, p.y - (p.size ?? 18));
      expand(p.x + p.text.length * ((p.size ?? 18) * 0.62), p.y + 6);
    }
  }
  if (!Number.isFinite(minX)) return null;
  const pad = 8;
  minX = Math.round(minX - pad);
  minY = Math.round(minY - pad);
  maxX = Math.round(maxX + pad);
  maxY = Math.round(maxY + pad);
  return {
    minX,
    minY,
    width: Math.max(16, maxX - minX),
    height: Math.max(16, maxY - minY),
  };
}

function shiftPrimitives(prims, dx, dy) {
  const r = (n) => Math.round(n * 10) / 10;
  return prims.map((p) => {
    if (!p || p.t === 'meta') return p;
    if (p.t === 'path') {
      let toggle = true;
      const d = p.d.replace(/-?\d+(\.\d+)?/g, (m) => {
        const val = Number(m);
        const shifted = toggle ? r(val - dx) : r(val - dy);
        toggle = !toggle;
        return String(shifted);
      });
      return { ...p, d };
    }
    if (p.t === 'rect') return { ...p, x: r(p.x - dx), y: r(p.y - dy) };
    if (p.t === 'circle') return { ...p, cx: r(p.cx - dx), cy: r(p.cy - dy) };
    if (p.t === 'line') {
      return { ...p, x1: r(p.x1 - dx), y1: r(p.y1 - dy), x2: r(p.x2 - dx), y2: r(p.y2 - dy) };
    }
    if (p.t === 'text') return { ...p, x: r(p.x - dx), y: r(p.y - dy) };
    return p;
  });
}

// API actions
async function commitElement(payload, selectOnApply = false) {
  const res = await fetch('/api/elements', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) {
    const code = data?.error?.code ? `[${data.error.code}] ` : '';
    toast(`${code}${data?.error?.message ?? 'Write failed'}`, 'err', 4500);
    return null;
  }

  if (data.status === 'applied') {
    const item = data.element;
    const key = compKey(item.tile_key, item.range_key);
    state.elements.set(key, item);
    if (selectOnApply) {
      state.selectedKey = key;
    }
    renderElements();
    spawnBloom(item, false);
    toast(`Placed on ${item.tile_key} (${formatBytes(item.byte_size)})`, 'ok', 2000);
  } else if (data.status === 'pending') {
    state.pending.set(data.mutation_id, {
      mutation_id: data.mutation_id,
      submission_sequence: data.submission_sequence ?? 0,
      created_at_ms: Date.now(),
      status: 'pending',
      action: 'create',
      element: data.element,
    });
    renderPending();
    updateCounts();
    toast('Sealed proposal sent — waiting for owner settlement…', 'pending', 3200);
  }
  return data;
}

function applyPatchedResult(prevItem, data, verb = 'Updated') {
  const prevKey = compKey(prevItem.tile_key, prevItem.range_key);
  if (data.status === 'applied' && data.element) {
    if (data.moved_from?.tile_key && data.moved_from?.range_key) {
      state.elements.delete(compKey(data.moved_from.tile_key, data.moved_from.range_key));
    }
    state.elements.delete(prevKey);
    const nextItem = data.element;
    const nextKey = compKey(nextItem.tile_key, nextItem.range_key);
    state.elements.set(nextKey, nextItem);
    if (state.selectedKey === prevKey) {
      state.selectedKey = nextKey;
    }
    renderElements();
    spawnBloom(nextItem, false);

    if (data.moved_from && data.moved_from.tile_key !== nextItem.tile_key) {
      toast(`Moved across tiles: ${data.moved_from.tile_key} → ${nextItem.tile_key}`, 'ok', 2600);
    } else {
      toast(`${verb} on ${nextItem.tile_key}`, 'ok', 2000);
    }
  } else if (data.status === 'pending') {
    state.pending.set(data.mutation_id, {
      mutation_id: data.mutation_id,
      submission_sequence: data.submission_sequence ?? 0,
      created_at_ms: Date.now(),
      status: 'pending',
      action: 'update',
      element: data.element || prevItem,
    });
    renderElements();
    toast(
      `${verb === 'Moved' ? 'Move' : 'Edit'} proposal signed — awaiting owner settlement…`,
      'pending',
      3400,
    );
  }
}

async function commitElementMove(drag) {
  try {
    const res = await fetch('/api/elements', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tile_key: drag.item.tile_key,
        range_key: drag.item.range_key,
        bounds_left: drag.curLeft,
        bounds_top: drag.curTop,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      // Snap back visually to committed coordinates.
      renderElements();
      const code = data?.error?.code;
      if (code === 'not_record_creator') {
        toast(
          'Protected by LastDB Layer 2: submit members can only move their own notes/cards.',
          'err',
          5200,
        );
      } else if (code === 'permission_denied') {
        toast(
          'Permission denied: your LastDB node grant does not allow moving this element.',
          'err',
          4800,
        );
      } else if (code === 'conflict') {
        toast(
          'Revision conflict: another collaborator updated this element. Snapped back.',
          'err',
          4800,
        );
      } else {
        const prefix = code ? `[${code}] ` : '';
        toast(`${prefix}${data?.error?.message ?? 'Move failed'}`, 'err', 4500);
      }
      return;
    }

    applyPatchedResult(drag.item, data, 'Moved');
  } catch (err) {
    renderElements();
    toast(`Move failed: ${err instanceof Error ? err.message : String(err)}`, 'err', 4500);
  }
}

async function duplicateSelected() {
  if (!state.selectedKey) return;
  if (!canMutate()) {
    toast('Read-only replica: cannot duplicate elements on this node.', 'err');
    return;
  }
  const item = state.elements.get(state.selectedKey);
  if (!item) return;

  const nx = Math.round(item.bounds_left + 28);
  const ny = Math.round(item.bounds_top + 28);
  const meta = getElementMeta(item);

  let payload;
  if (meta?.block === 'sticky') {
    payload = {
      block: 'sticky',
      x: nx,
      y: ny,
      body: meta.body || item.element_title || 'Sticky note',
      ...(meta.title ? { title: meta.title } : {}),
      color: meta.color || '#facc15',
      width: Math.round(item.bounds_width),
    };
  } else if (meta?.block === 'card') {
    payload = {
      block: 'card',
      x: nx,
      y: ny,
      title: meta.title || item.element_title || 'Service',
      ...(meta.subtitle ? { subtitle: meta.subtitle } : {}),
      status: meta.status || 'healthy',
      color: meta.color || '#38bdf8',
    };
  } else if (meta?.block === 'frame') {
    payload = {
      block: 'frame',
      x: nx,
      y: ny,
      width: Math.round(item.bounds_width),
      height: Math.round(item.bounds_height),
      title: meta.title || item.element_title || 'Frame',
      color: meta.color || '#38bdf8',
    };
  } else {
    payload = {
      element_kind: item.element_kind,
      element_title: item.element_title,
      bounds_left: nx,
      bounds_top: ny,
      bounds_width: item.bounds_width,
      bounds_height: item.bounds_height,
      primitives: JSON.parse(JSON.stringify(item.primitives)),
    };
  }

  await commitElement(payload, true);
}

async function commitWorldPrimitives(prims, kind = 'sketch', title = '') {
  const bounds = computePrimitivesBounds(prims);
  if (!bounds) return;
  const maxSpan = state.config.max_element_span;
  if (bounds.width > maxSpan || bounds.height > maxSpan) {
    toast(`Max drawing bounds is ${maxSpan}×${maxSpan} world units.`, 'err', 4000);
    return;
  }
  const localPrims = shiftPrimitives(prims, bounds.minX, bounds.minY);
  await commitElement({
    element_kind: kind,
    element_title: title,
    bounds_left: bounds.minX,
    bounds_top: bounds.minY,
    bounds_width: bounds.width,
    bounds_height: bounds.height,
    primitives: localPrims,
  });
}

async function commitDraft() {
  if (state.draftPrimitives.length === 0) return;
  const prims = state.draftPrimitives;
  const title = draftTitleInput.value.trim();
  state.draftPrimitives = [];
  draftTitleInput.value = '';
  renderDraft();
  updateStyleBarVisibility();
  await commitWorldPrimitives(prims, 'sketch', title);
}

async function deleteSelected() {
  if (!state.selectedKey) return;
  const item = state.elements.get(state.selectedKey);
  if (!item) return;

  const q = new URLSearchParams({ tile: item.tile_key, range: item.range_key });
  const res = await fetch(`/api/elements?${q.toString()}`, { method: 'DELETE' });
  const data = await res.json();
  if (!res.ok) {
    const code = data?.error?.code ? `[${data.error.code}] ` : '';
    toast(`Refused: ${code}${data?.error?.message ?? 'Delete failed'}`, 'err', 5000);
    return;
  }
  if (data.status === 'applied') {
    state.elements.delete(state.selectedKey);
    state.selectedKey = null;
    renderElements();
    toast('Deleted from shared database.', 'ok');
  } else if (data.status === 'pending') {
    state.pending.set(data.mutation_id, {
      mutation_id: data.mutation_id,
      submission_sequence: 0,
      created_at_ms: Date.now(),
      status: 'pending',
      action: 'delete',
      element: item,
    });
    renderPending();
    toast('Delete proposal signed — awaiting owner settlement…', 'pending');
  }
}

async function toggleMute(authorKey) {
  const res = await fetch('/api/mute', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ author: authorKey }),
  });
  const data = await res.json();
  state.muted = new Set(data.muted_authors ?? []);
  renderElements();
  toast(
    data.muted
      ? `Muted ${shortKey(authorKey)} locally (only on your node).`
      : `Unmuted ${shortKey(authorKey)}.`,
    'ok',
  );
}

// SVG Export helpers
async function exportItemsAsSvg(items, label, filenameBase, downloadDirectly = false) {
  const theme = document.body.classList.contains('theme-light') ? 'light' : 'dark';
  const svgStr = buildStandaloneSvg(items, { theme, title: label });
  if (!svgStr) {
    toast('Nothing on the canvas to export yet.', 'err');
    return;
  }
  const filename = sanitizeFilename(filenameBase);
  if (downloadDirectly) {
    downloadSvgFile(svgStr, filename);
    toast(`Downloaded ${filename} (${items.length} elements).`, 'ok', 2800);
    return;
  }
  const copied = await copySvgToClipboard(svgStr);
  toast(
    copied
      ? `Copied clean SVG (${items.length} element${items.length === 1 ? '' : 's'}) to clipboard.`
      : `SVG ready (${items.length} elements) — click Download .svg.`,
    copied ? 'ok' : 'pending',
    4500,
    {
      label: 'Download .svg',
      onClick: () => downloadSvgFile(svgStr, filename),
    },
  );
}

async function exportVisibleCanvasSvg(downloadDirectly = false) {
  const items = visibleElementsOrdered();
  const dbName = state.info?.database_name || 'vectorplace-canvas';
  await exportItemsAsSvg(items, `VectorPlace — ${dbName}`, dbName, downloadDirectly);
}

async function exportSelectedSvg() {
  if (!state.selectedKey) return;
  const item = state.elements.get(state.selectedKey);
  if (!item) return;
  const meta = getElementMeta(item);
  const title = meta?.title || item.element_title || item.element_kind || 'element';
  if (isFrameElement(item)) {
    const items = getItemsForFrame(item, visibleElementsOrdered());
    await exportItemsAsSvg(items, title, `frame-${title}`, false);
  } else {
    await exportItemsAsSvg([item], title, title, false);
  }
}

// Tool switching
function setTool(tool, openStampDrawer = false) {
  state.tool = tool;
  state.arrowHoverSnap = null;
  for (const btn of document.querySelectorAll('.tool-btn')) {
    btn.classList.toggle('active', btn.dataset.tool === tool);
  }
  if (tool === 'stamp') {
    state.stampDrawerOpen = openStampDrawer;
  } else {
    state.stampDrawerOpen = false;
  }
  stampDrawer.classList.toggle('hidden', !state.stampDrawerOpen);
  dismissCreationPopovers();
  hoverPill.classList.add('hidden');
  updateStyleBarVisibility();
  updateCursor();
  renderDraft();
}

function updateCursor() {
  viewport.className = 'viewport';
  if (state.isPanning || state.dragging?.moved) {
    viewport.classList.add('cursor-panning');
  } else if (state.spaceDown || state.tool === 'pan') {
    viewport.classList.add('cursor-pan');
  } else if (state.tool === 'text') {
    viewport.classList.add('cursor-text');
  } else if (state.tool !== 'select') {
    viewport.classList.add('cursor-draw');
  }
}

function fitToContent() {
  const visible = visibleElementsOrdered();
  const rect = svg.getBoundingClientRect();
  if (visible.length === 0) {
    state.zoom = 1;
    state.camX = -rect.width / 2 + 256;
    state.camY = -rect.height / 2 + 180;
    updateCameraTransform();
    return;
  }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const item of visible) {
    minX = Math.min(minX, item.bounds_left);
    minY = Math.min(minY, item.bounds_top);
    maxX = Math.max(maxX, item.bounds_left + item.bounds_width);
    maxY = Math.max(maxY, item.bounds_top + item.bounds_height);
  }
  const pad = 130;
  const contentW = Math.max(240, maxX - minX + pad * 2);
  const contentH = Math.max(240, maxY - minY + pad * 2);
  state.zoom = Math.max(0.25, Math.min(1.4, Math.min(rect.width / contentW, rect.height / contentH)));
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  state.camX = cx - rect.width / (2 * state.zoom);
  state.camY = cy - rect.height / (2 * state.zoom);
  updateCameraTransform();
}

function zoomAt(factor, clientX, clientY) {
  const before = screenToWorld(clientX, clientY);
  state.zoom = Math.max(0.15, Math.min(4, state.zoom * factor));
  const rect = svg.getBoundingClientRect();
  state.camX = before.x - (clientX - rect.left) / state.zoom;
  state.camY = before.y - (clientY - rect.top) / state.zoom;
  updateCameraTransform();
}

// Replay
function startReplay() {
  const ordered = visibleElementsOrdered();
  if (ordered.length === 0) {
    toast('Nothing on the canvas yet to replay.', 'err');
    return;
  }
  state.replayActive = true;
  state.replayOrdered = ordered;
  state.replayIndex = 0;
  state.replayPlaying = true;
  replaySlider.max = String(ordered.length);
  replaySlider.value = '0';
  replayBar.classList.remove('hidden');
  document.getElementById('btn-replay').classList.add('active');
  replayPlayBtn.textContent = 'Pause';
  tickReplay();
}

function tickReplay() {
  if (state.replayTimer) clearTimeout(state.replayTimer);
  renderElements();
  replaySlider.value = String(state.replayIndex);
  replayCounter.textContent = `${state.replayIndex} / ${state.replayOrdered.length}`;
  const current = state.replayOrdered[state.replayIndex - 1];
  if (current) {
    spawnBloom(current, false);
  }
  replayMeta.textContent = current
    ? `${current.author_label || shortKey(current.created_by)} · ${current.element_title || current.element_kind}`
    : 'Start';

  if (state.replayPlaying && state.replayIndex < state.replayOrdered.length) {
    const baseDelay = Math.max(120, Math.min(550, Math.round(4200 / Math.max(1, state.replayOrdered.length))));
    state.replayTimer = setTimeout(() => {
      state.replayIndex += 1;
      tickReplay();
    }, Math.round(baseDelay / state.replaySpeed));
  } else if (state.replayIndex >= state.replayOrdered.length) {
    state.replayPlaying = false;
    replayPlayBtn.textContent = 'Replay';
  }
}

function stopReplay() {
  if (state.replayTimer) clearTimeout(state.replayTimer);
  state.replayActive = false;
  state.replayPlaying = false;
  replayBar.classList.add('hidden');
  document.getElementById('btn-replay').classList.remove('active');
  renderElements();
}

// Inline block creation popover chip builders
function initCreationPopoverControls() {
  // Sticky color chips
  stickyColorsWrap.replaceChildren();
  for (const c of STICKY_COLORS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `chip-swatch${c.hex === state.stickyColor ? ' active' : ''}`;
    b.style.background = c.hex;
    b.title = c.name;
    b.onclick = () => {
      state.stickyColor = c.hex;
      for (const s of stickyColorsWrap.children) s.classList.remove('active');
      b.classList.add('active');
    };
    stickyColorsWrap.appendChild(b);
  }

  // Card status pills
  cardStatusesWrap.replaceChildren();
  for (const st of CARD_STATUSES) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `status-pill-btn${st.id === state.cardStatus ? ' active' : ''}`;
    const dot = document.createElement('span');
    dot.className = 'status-pill-dot';
    dot.style.background = st.dot;
    const lbl = document.createElement('span');
    lbl.textContent = st.label;
    b.appendChild(dot);
    b.appendChild(lbl);
    b.onclick = () => {
      state.cardStatus = st.id;
      for (const s of cardStatusesWrap.children) s.classList.remove('active');
      b.classList.add('active');
    };
    cardStatusesWrap.appendChild(b);
  }

  // Card color chips
  cardColorsWrap.replaceChildren();
  for (const c of BLOCK_COLORS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `chip-swatch${c.hex === state.cardColor ? ' active' : ''}`;
    b.style.background = c.hex;
    b.title = c.name;
    b.onclick = () => {
      state.cardColor = c.hex;
      for (const s of cardColorsWrap.children) s.classList.remove('active');
      b.classList.add('active');
    };
    cardColorsWrap.appendChild(b);
  }

  // Frame color chips
  frameColorsWrap.replaceChildren();
  for (const c of BLOCK_COLORS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `chip-swatch${c.hex === state.frameColor ? ' active' : ''}`;
    b.style.background = c.hex;
    b.dataset.color = c.hex;
    b.title = c.name;
    b.onclick = () => {
      state.frameColor = c.hex;
      for (const s of frameColorsWrap.children) s.classList.remove('active');
      b.classList.add('active');
      renderDraft();
    };
    frameColorsWrap.appendChild(b);
  }
}

async function submitStickyPopover() {
  const body = stickyBodyInput.value.trim();
  const title = stickyTitleInput.value.trim();
  if (!body) {
    stickyBodyInput.focus();
    return;
  }
  const anchor = state.stickyAnchor;
  dismissCreationPopovers();
  if (!anchor) return;
  await commitElement(
    {
      block: 'sticky',
      x: Math.round(anchor.x),
      y: Math.round(anchor.y),
      body,
      ...(title ? { title } : {}),
      color: state.stickyColor,
    },
    true,
  );
}

async function submitCardPopover() {
  const title = cardTitleInput.value.trim();
  const subtitle = cardSubtitleInput.value.trim();
  if (!title) {
    cardTitleInput.focus();
    return;
  }
  const anchor = state.cardAnchor;
  dismissCreationPopovers();
  if (!anchor) return;
  await commitElement(
    {
      block: 'card',
      x: Math.round(anchor.x),
      y: Math.round(anchor.y),
      title,
      ...(subtitle ? { subtitle } : {}),
      status: state.cardStatus,
      color: state.cardColor,
    },
    true,
  );
}

async function submitFramePopover() {
  const title = frameTitleInput.value.trim() || 'Untitled Frame';
  const rect = state.pendingFrameRect;
  dismissCreationPopovers();
  if (!rect) return;
  await commitElement(
    {
      block: 'frame',
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      title,
      color: state.frameColor,
    },
    true,
  );
}

// Modals & ⌘K Command Palette setup
const modals = createModals({
  canMutate,
  getInfo: () => state.info,
  getMeta: getElementMeta,
  shortKey,
  toast,
  getViewportCenterWorld,
  onElementPatched: (prevItem, data, verb) => applyPatchedResult(prevItem, data, verb),
  onMermaidImported: async (data, hint) => {
    const prevKeys = new Set(state.elements.keys());
    try {
      const elRes = await fetch('/api/elements').then((r) => r.json());
      state.elements.clear();
      for (const item of elRes.elements ?? []) {
        state.elements.set(compKey(item.tile_key, item.range_key), item);
      }
      state.pending.clear();
      for (const prop of elRes.pending ?? []) {
        state.pending.set(prop.mutation_id, prop);
      }
      if (elRes.info) {
        state.info = elRes.info;
        updateHud();
      }
      renderElements();
    } catch {
      // SSE delta will also deliver elements.
    }

    // Fly to the newly imported frame (or union of newly added elements)
    const added = [];
    for (const [k, item] of state.elements.entries()) {
      if (!prevKeys.has(k)) added.push(item);
    }
    const newFrame = added.find(isFrameElement);
    if (newFrame) {
      state.selectedKey = compKey(newFrame.tile_key, newFrame.range_key);
      renderSelection();
      focusWorldRect(
        newFrame.bounds_left,
        newFrame.bounds_top,
        newFrame.bounds_width,
        newFrame.bounds_height,
        100,
      );
      spawnBloom(newFrame, false);
    } else if (added.length > 0) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const it of added) {
        minX = Math.min(minX, it.bounds_left);
        minY = Math.min(minY, it.bounds_top);
        maxX = Math.max(maxX, it.bounds_left + it.bounds_width);
        maxY = Math.max(maxY, it.bounds_top + it.bounds_height);
      }
      focusWorldRect(minX, minY, maxX - minX, maxY - minY, 100);
      for (const it of added.slice(0, 6)) spawnBloom(it, false);
    } else if (hint) {
      focusWorldPoint(hint.origin_x + 360, hint.origin_y + 190);
    }

    const summary =
      data.status === 'pending'
        ? `Mermaid diagram proposed (${data.node_count} cards, ${data.edge_count} connectors) — awaiting owner settlement.`
        : `Imported Mermaid: ${data.node_count} cards & ${data.edge_count} connectors placed!`;
    toast(summary, data.status === 'pending' ? 'pending' : 'ok', 4000);
  },
  onCanvasSwitched: (result, message) => {
    if (state.replayActive) stopReplay();
    state.selectedKey = null;
    state.draftPrimitives = [];
    dismissCreationPopovers();
    nodePopover.classList.add('hidden');
    nodePillBtn.classList.remove('active');

    if (result.info) {
      state.info = result.info;
      state.muted = new Set(result.info.muted_authors ?? []);
    }
    state.elements.clear();
    for (const item of result.elements ?? []) {
      state.elements.set(compKey(item.tile_key, item.range_key), item);
    }
    state.pending.clear();
    for (const prop of result.pending ?? []) {
      state.pending.set(prop.mutation_id, prop);
    }

    updateHud();
    renderElements();
    renderDraft();
    fitToContent();
    toast(message || 'Canvas switched.', 'ok', 3000);
  },
});

const palette = createCommandPalette({
  getElements: visibleElementsOrdered,
  canMutate,
  getMeta: getElementMeta,
  isFrame: isFrameElement,
  authorColor,
  shortKey,
  onSelectElement: (item) => {
    const key = compKey(item.tile_key, item.range_key);
    state.selectedKey = key;
    renderSelection();
    if (isFrameElement(item)) {
      focusWorldRect(item.bounds_left, item.bounds_top, item.bounds_width, item.bounds_height, 90);
    } else {
      const targetZoom = state.zoom < 0.7 ? 1 : null;
      focusWorldPoint(
        item.bounds_left + item.bounds_width / 2,
        item.bounds_top + item.bounds_height / 2,
        targetZoom,
      );
    }
    spawnBloom(item, false);
  },
  getCommands: () => [
    {
      id: 'mermaid',
      title: 'Import Mermaid Diagram',
      subtitle: 'Generate editable Service Cards, arrows & a Frame from Mermaid syntax',
      keywords: 'flowchart diagram import architecture cards',
      icon: '⑂',
      disabled: !canMutate(),
      run: () => modals.openMermaidModal(),
    },
    {
      id: 'copy-svg',
      title: 'Copy Canvas as SVG',
      subtitle: 'Copy clean standalone vector SVG to clipboard',
      keywords: 'export vector clipboard image',
      icon: '⎘',
      run: () => void exportVisibleCanvasSvg(false),
    },
    {
      id: 'download-svg',
      title: 'Download Canvas .svg',
      subtitle: 'Save clean standalone SVG file to disk',
      keywords: 'export save file vector',
      icon: '↓',
      run: () => void exportVisibleCanvasSvg(true),
    },
    {
      id: 'canvases',
      title: 'Switch / Share Canvas',
      subtitle: 'Switch databases on local LastDB node, create, join, or manage grants',
      keywords: 'database share link grant switch multi canvas',
      icon: '◈',
      run: () => modals.openCanvasModal('list'),
    },
    {
      id: 'fit',
      title: 'Fit All Content',
      subtitle: 'Zoom and pan to frame every element on this canvas',
      keywords: 'zoom reset view center',
      icon: '⊡',
      shortcut: '0',
      run: () => fitToContent(),
    },
    {
      id: 'replay',
      title: state.replayActive ? 'Stop Time-Lapse Replay' : 'Start Time-Lapse Replay',
      subtitle: 'Watch chronological creation order across authors',
      keywords: 'history timeline playback',
      icon: '▶',
      run: () => {
        if (state.replayActive) stopReplay();
        else startReplay();
      },
    },
    {
      id: 'theme',
      title: 'Toggle Dark / Paper Theme',
      subtitle: 'Switch canvas background between dark slate and crisp paper',
      keywords: 'light dark mode appearance',
      icon: '◐',
      run: () => {
        document.body.classList.toggle('theme-light');
        document.body.classList.toggle('theme-dark');
        renderMinimap();
      },
    },
    {
      id: 'tiles',
      title: state.showTiles ? 'Hide Spatial Tile Grid' : 'Show Spatial Tile Grid',
      subtitle: 'Toggle LastDB HashRange tile overlays (t:col:row)',
      keywords: 'grid hash range tiles',
      icon: '#',
      run: () => {
        state.showTiles = !state.showTiles;
        document.getElementById('btn-tiles').classList.toggle('active', state.showTiles);
        renderTileGrid();
      },
    },
  ],
});

// Pointer handlers
svg.addEventListener('pointerdown', (e) => {
  // Dismiss floating popovers on canvas click
  nodePopover.classList.add('hidden');
  nodePillBtn.classList.remove('active');
  helpPopover.classList.add('hidden');
  dismissCreationPopovers();

  if (e.button === 1 || state.spaceDown || state.tool === 'pan') {
    state.isPanning = true;
    state.panStart = { x: e.clientX, y: e.clientY, camX: state.camX, camY: state.camY };
    svg.setPointerCapture(e.pointerId);
    hoverPill.classList.add('hidden');
    updateCursor();
    return;
  }
  if (e.button !== 0) return;

  const world = screenToWorld(e.clientX, e.clientY);

  if (state.tool === 'select') {
    const targetGroup = e.target.closest?.('.element-group');
    const key = targetGroup ? targetGroup.getAttribute('data-key') : null;
    state.selectedKey = key;
    renderSelection();

    if (key && canMutate() && !state.replayActive) {
      const item = state.elements.get(key);
      if (item) {
        state.dragging = {
          key,
          item,
          groupEl: targetGroup,
          pointerId: e.pointerId,
          startClientX: e.clientX,
          startClientY: e.clientY,
          origLeft: item.bounds_left,
          origTop: item.bounds_top,
          curLeft: item.bounds_left,
          curTop: item.bounds_top,
          moved: false,
        };
        svg.setPointerCapture(e.pointerId);
      }
    }
    return;
  }

  if (!canMutate()) {
    toast('Read-only replica: this node holds read-only access.', 'err');
    return;
  }

  if (state.tool === 'stamp') {
    if (state.stampDrawerOpen) {
      state.stampDrawerOpen = false;
      stampDrawer.classList.add('hidden');
    }
    const stamp = state.stamps.find((s) => s.id === state.selectedStampId);
    if (!stamp) return;
    const sw = Math.round(stamp.width * state.stampScale);
    const sh = Math.round(stamp.height * state.stampScale);
    const bx = Math.round(world.x - sw / 2);
    const by = Math.round(world.y - sh / 2);
    const prims = stamp.primitives.map((p) =>
      scalePrimitive(recolorPrimitive(p, state.color, stamp.defaultColor), state.stampScale),
    );
    void commitElement({
      element_kind: 'stamp',
      element_title: stamp.name,
      bounds_left: bx,
      bounds_top: by,
      bounds_width: sw,
      bounds_height: sh,
      primitives: prims,
    });
    return;
  }

  if (state.tool === 'text') {
    state.textAnchor = world;
    positionPopover(textPopover, e.clientX, e.clientY, 310, 56);
    textPopover.classList.remove('hidden');
    textInput.value = '';
    setTimeout(() => textInput.focus(), 10);
    return;
  }

  if (state.tool === 'sticky') {
    state.stickyAnchor = world;
    positionPopover(stickyPopover, e.clientX, e.clientY, 304, 210);
    stickyTitleInput.value = '';
    stickyBodyInput.value = '';
    stickyPopover.classList.remove('hidden');
    setTimeout(() => stickyBodyInput.focus(), 10);
    return;
  }

  if (state.tool === 'card') {
    state.cardAnchor = world;
    positionPopover(cardPopover, e.clientX, e.clientY, 304, 224);
    cardTitleInput.value = '';
    cardSubtitleInput.value = '';
    cardPopover.classList.remove('hidden');
    setTimeout(() => cardTitleInput.focus(), 10);
    return;
  }

  svg.setPointerCapture(e.pointerId);
  if (state.tool === 'pen') {
    state.drawing = {
      kind: 'pen',
      points: [world],
      preview: { t: 'path', d: `M ${world.x} ${world.y}`, stroke: state.color, fill: 'none', sw: state.strokeWidth },
    };
  } else if (state.tool === 'arrow') {
    const startSnap = findNearestCardPort(world.x, world.y);
    const startPt = startSnap ? { x: startSnap.x, y: startSnap.y } : world;
    state.drawing = {
      kind: 'arrow',
      start: startPt,
      startSnap,
      endSnap: null,
      preview: null,
    };
    renderDraft();
  } else if (state.tool === 'frame') {
    state.drawing = {
      kind: 'frame',
      start: world,
      startClient: { x: e.clientX, y: e.clientY },
      previewRect: null,
    };
  } else {
    state.drawing = {
      kind: state.tool,
      start: world,
      preview: null,
    };
  }
});

svg.addEventListener('pointermove', (e) => {
  const world = screenToWorld(e.clientX, e.clientY);
  state.hoverWorld = world;
  const ts = state.config.tile_size;
  const col = Math.floor(world.x / ts);
  const row = Math.floor(world.y / ts);
  coordReadout.textContent = `t:${col}:${row} · ${Math.round(world.x)}, ${Math.round(world.y)}`;

  if (state.isPanning && state.panStart) {
    state.camX = state.panStart.camX - (e.clientX - state.panStart.x) / state.zoom;
    state.camY = state.panStart.camY - (e.clientY - state.panStart.y) / state.zoom;
    updateCameraTransform();
    return;
  }

  // Real-time drag-to-move in Select tool
  if (state.dragging) {
    const d = state.dragging;
    const distPx = Math.hypot(e.clientX - d.startClientX, e.clientY - d.startClientY);
    if (!d.moved && distPx > 4) {
      d.moved = true;
      d.groupEl.classList.add('dragging');
      hoverPill.classList.add('hidden');
      updateCursor();
    }
    if (d.moved) {
      const dx = (e.clientX - d.startClientX) / state.zoom;
      const dy = (e.clientY - d.startClientY) / state.zoom;
      let nextLeft = d.origLeft + dx;
      let nextTop = d.origTop + dy;
      if (e.shiftKey) {
        nextLeft = Math.round(nextLeft / 16) * 16;
        nextTop = Math.round(nextTop / 16) * 16;
      } else {
        nextLeft = Math.round(nextLeft);
        nextTop = Math.round(nextTop);
      }
      d.curLeft = nextLeft;
      d.curTop = nextTop;

      d.groupEl.setAttribute('transform', `translate(${nextLeft} ${nextTop})`);
      const selBox = document.getElementById('selection-box-rect');
      if (selBox) {
        selBox.setAttribute('x', String(nextLeft - 7));
        selBox.setAttribute('y', String(nextTop - 7));
      }
      document.getElementById('insp-bounds').textContent =
        `${nextLeft}, ${nextTop} · ${Math.round(d.item.bounds_width)}×${Math.round(d.item.bounds_height)}`;
    }
    return;
  }

  if (state.drawing) {
    hoverPill.classList.add('hidden');
    const d = state.drawing;
    if (d.kind === 'pen') {
      const last = d.points[d.points.length - 1];
      if (Math.hypot(world.x - last.x, world.y - last.y) >= 2.2 / state.zoom) {
        d.points.push(world);
        d.preview = {
          t: 'path',
          d: pointsToSmoothPathD(d.points),
          stroke: state.color,
          fill: 'none',
          sw: state.strokeWidth,
        };
      }
    } else if (d.kind === 'rect') {
      const x = Math.min(d.start.x, world.x);
      const y = Math.min(d.start.y, world.y);
      const w = Math.max(4, Math.abs(world.x - d.start.x));
      const h = Math.max(4, Math.abs(world.y - d.start.y));
      d.preview = {
        t: 'rect',
        x,
        y,
        w,
        h,
        rx: 8,
        stroke: state.color,
        fill: state.fillEnabled ? `${state.color}2e` : 'none',
        sw: state.strokeWidth,
      };
    } else if (d.kind === 'circle') {
      const r = Math.max(4, Math.hypot(world.x - d.start.x, world.y - d.start.y));
      d.preview = {
        t: 'circle',
        cx: d.start.x,
        cy: d.start.y,
        r,
        stroke: state.color,
        fill: state.fillEnabled ? `${state.color}2e` : 'none',
        sw: state.strokeWidth,
      };
    } else if (d.kind === 'arrow') {
      const endSnap = findNearestCardPort(world.x, world.y, d.start);
      const endPt = endSnap ? { x: endSnap.x, y: endSnap.y } : world;
      d.endSnap = endSnap;
      d.preview = {
        t: 'line',
        x1: d.start.x,
        y1: d.start.y,
        x2: endPt.x,
        y2: endPt.y,
        stroke: state.color,
        sw: state.strokeWidth,
        arrow: true,
      };
    } else if (d.kind === 'frame') {
      const maxFrame = state.config.max_frame_span ?? 2048;
      const x = Math.min(d.start.x, world.x);
      const y = Math.min(d.start.y, world.y);
      const width = Math.min(maxFrame, Math.max(16, Math.abs(world.x - d.start.x)));
      const height = Math.min(maxFrame, Math.max(16, Math.abs(world.y - d.start.y)));
      d.previewRect = { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
    }
    renderDraft();
    return;
  }

  // Hover card port snap indicator when in Arrow tool
  if (state.tool === 'arrow' && canMutate()) {
    const snap = findNearestCardPort(world.x, world.y);
    const prev = state.arrowHoverSnap;
    const changed = Boolean(snap) !== Boolean(prev) || (snap && prev && (snap.x !== prev.x || snap.y !== prev.y));
    state.arrowHoverSnap = snap;
    if (changed) renderDraft();
  }

  // Hover attribution pill when in select
  if (state.tool === 'select') {
    const targetGroup = e.target.closest?.('.element-group');
    const key = targetGroup?.getAttribute('data-key');
    const item = key ? state.elements.get(key) : null;
    if (item) {
      hoverPill.replaceChildren();
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.style.background = authorColor(item.created_by);
      const author = document.createElement('span');
      author.textContent = item.author_label || shortKey(item.created_by);
      hoverPill.appendChild(dot);
      hoverPill.appendChild(author);
      const label = getElementMeta(item)?.title || item.element_title;
      if (label) {
        const sub = document.createElement('span');
        sub.className = 'sub';
        sub.textContent = `· ${label}`;
        hoverPill.appendChild(sub);
      }
      hoverPill.style.left = `${e.clientX}px`;
      hoverPill.style.top = `${e.clientY - 14}px`;
      hoverPill.classList.remove('hidden');
    } else {
      hoverPill.classList.add('hidden');
    }
  } else {
    hoverPill.classList.add('hidden');
  }

  if (state.tool === 'stamp') {
    renderDraft();
  }
});

function finishPointerInteraction(e) {
  if (state.isPanning) {
    state.isPanning = false;
    state.panStart = null;
    updateCursor();
    return;
  }

  if (state.dragging) {
    const d = state.dragging;
    state.dragging = null;
    d.groupEl.classList.remove('dragging');
    updateCursor();
    if (d.moved && (d.curLeft !== d.origLeft || d.curTop !== d.origTop)) {
      void commitElementMove(d);
    }
    return;
  }

  if (!state.drawing) return;
  const d = state.drawing;
  state.drawing = null;

  if (d.kind === 'frame') {
    const maxFrame = state.config.max_frame_span ?? 2048;
    let rect;
    if (!d.previewRect || (d.previewRect.width < 24 && d.previewRect.height < 24)) {
      rect = {
        x: Math.round(d.start.x - 320),
        y: Math.round(d.start.y - 200),
        width: 640,
        height: 400,
      };
    } else {
      rect = {
        x: d.previewRect.x,
        y: d.previewRect.y,
        width: Math.min(maxFrame, Math.max(220, d.previewRect.width)),
        height: Math.min(maxFrame, Math.max(140, d.previewRect.height)),
      };
    }
    state.pendingFrameRect = rect;
    state.frameColor = BLOCK_COLORS.some((c) => c.hex === state.color) ? state.color : state.frameColor;
    for (const chip of frameColorsWrap.children) {
      chip.classList.toggle('active', chip.dataset.color === state.frameColor);
    }
    frameDimHint.textContent = `${rect.width}×${rect.height}`;
    frameTitleInput.value = '';
    const clientX = e?.clientX ?? d.startClient.x;
    const clientY = e?.clientY ?? d.startClient.y;
    positionPopover(framePopover, clientX, clientY, 304, 152);
    framePopover.classList.remove('hidden');
    renderDraft();
    setTimeout(() => frameTitleInput.focus(), 10);
    return;
  }

  let finalized = d.preview;
  if (d.kind === 'pen') {
    if (d.points.length < 2) {
      renderDraft();
      return;
    }
    const simplified = simplifyPoints(d.points, 1.8 / state.zoom);
    finalized = {
      t: 'path',
      d: pointsToSmoothPathD(simplified),
      stroke: state.color,
      fill: 'none',
      sw: state.strokeWidth,
    };
  }
  if (!finalized) {
    renderDraft();
    return;
  }

  if (state.batchMode) {
    state.draftPrimitives.push(finalized);
    renderDraft();
    updateStyleBarVisibility();
  } else {
    renderDraft();
    const kind = d.kind === 'arrow' || d.kind === 'rect' || d.kind === 'circle' ? 'diagram' : 'sketch';
    void commitWorldPrimitives([finalized], kind, '');
  }
}

svg.addEventListener('pointerup', finishPointerInteraction);
svg.addEventListener('pointercancel', finishPointerInteraction);

// Double-click to edit structured blocks & text labels
svg.addEventListener('dblclick', (e) => {
  if (state.tool !== 'select' && state.tool !== 'pan') return;
  let targetGroup = e.target.closest?.('.element-group');
  let key = targetGroup?.getAttribute('data-key') ?? null;
  if (!key) {
    const world = screenToWorld(e.clientX, e.clientY);
    const ordered = visibleElementsOrdered();
    for (let i = ordered.length - 1; i >= 0; i--) {
      const candidate = ordered[i];
      if (!isEditableBlock(candidate)) continue;
      const inBox =
        world.x >= candidate.bounds_left - 6 &&
        world.x <= candidate.bounds_left + candidate.bounds_width + 6 &&
        world.y >= candidate.bounds_top - 6 &&
        world.y <= candidate.bounds_top + candidate.bounds_height + 6;
      if (inBox) {
        key = compKey(candidate.tile_key, candidate.range_key);
        break;
      }
    }
  }
  if (!key) return;
  const item = state.elements.get(key);
  if (!item || !isEditableBlock(item)) return;
  if (!canMutate()) {
    toast('Read-only replica: switch to a write or submit node to edit blocks.', 'err');
    return;
  }
  state.selectedKey = key;
  renderSelection();
  modals.openBlockEditor(item);
});

svg.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey || Math.abs(e.deltaX) === 0) {
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      zoomAt(factor, e.clientX, e.clientY);
    } else {
      state.camX += e.deltaX / state.zoom;
      state.camY += e.deltaY / state.zoom;
      updateCameraTransform();
    }
  },
  { passive: false },
);

// Minimap navigation
let minimapDragging = false;
function jumpMinimap(e) {
  if (!minimap._map) return;
  const r = minimap.getBoundingClientRect();
  const mx = e.clientX - r.left;
  const my = e.clientY - r.top;
  const { scale, ox, oy } = minimap._map;
  focusWorldPoint((mx - ox) / scale, (my - oy) / scale);
}
minimap.addEventListener('pointerdown', (e) => {
  minimapDragging = true;
  jumpMinimap(e);
});
window.addEventListener('pointermove', (e) => {
  if (minimapDragging) jumpMinimap(e);
});
window.addEventListener('pointerup', () => {
  minimapDragging = false;
});

// Keyboard shortcuts
window.addEventListener('keydown', (e) => {
  // ⌘K / Ctrl+K toggles instant search & command palette from anywhere
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    modals.closeAll();
    dismissCreationPopovers();
    palette.toggle();
    return;
  }

  if (e.key === 'Escape') {
    if (palette.isOpen()) {
      palette.close();
      return;
    }
    if (modals.isAnyOpen()) {
      modals.closeAll();
      return;
    }
    state.selectedKey = null;
    state.stampDrawerOpen = false;
    stampDrawer.classList.add('hidden');
    dismissCreationPopovers();
    nodePopover.classList.add('hidden');
    nodePillBtn.classList.remove('active');
    helpPopover.classList.add('hidden');
    renderSelection();
    renderDraft();
    return;
  }

  if (palette.isOpen() || modals.isAnyOpen()) return;

  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && state.draftPrimitives.length > 0) {
      e.preventDefault();
      void commitDraft();
    }
    return;
  }

  if (e.code === 'Space') {
    e.preventDefault();
    state.spaceDown = true;
    updateCursor();
    return;
  }

  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'd' && state.selectedKey) {
    e.preventDefault();
    void duplicateSelected();
    return;
  }

  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && state.draftPrimitives.length > 0) {
    e.preventDefault();
    state.draftPrimitives.pop();
    renderDraft();
    updateStyleBarVisibility();
    return;
  }

  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && state.draftPrimitives.length > 0) {
    e.preventDefault();
    void commitDraft();
    return;
  }

  // Ignore modified keys so browser shortcuts (⌘C, ⌘R, ⌘F, etc.) never hijack tool switching
  if (e.metaKey || e.ctrlKey || e.altKey) return;

  if (e.key === '0') {
    fitToContent();
    return;
  }
  if (e.key === '?') {
    inspector.classList.add('hidden');
    helpPopover.classList.toggle('hidden');
    return;
  }

  const map = {
    v: 'select',
    h: 'pan',
    p: 'pen',
    r: 'rect',
    c: 'circle',
    a: 'arrow',
    t: 'text',
    s: 'stamp',
    n: 'sticky',
    b: 'card',
    f: 'frame',
  };
  const mapped = map[e.key.toLowerCase()];
  if (mapped) {
    if (mapped === 'select' || mapped === 'pan' || canMutate()) {
      setTool(mapped, mapped === 'stamp' ? !state.stampDrawerOpen : false);
    }
  } else if ((e.key === 'Delete' || e.key === 'Backspace') && state.selectedKey && canMutate()) {
    void deleteSelected();
  }
});

window.addEventListener('keyup', (e) => {
  if (e.code === 'Space') {
    state.spaceDown = false;
    updateCursor();
  }
});

// Wire controls
for (const btn of document.querySelectorAll('.tool-btn')) {
  btn.addEventListener('click', () => {
    const t = btn.dataset.tool;
    if (t === 'stamp') {
      setTool('stamp', state.tool === 'stamp' ? !state.stampDrawerOpen : true);
    } else {
      setTool(t);
    }
  });
}

document.getElementById('btn-change-stamp').addEventListener('click', () => {
  state.stampDrawerOpen = !state.stampDrawerOpen;
  stampDrawer.classList.toggle('hidden', !state.stampDrawerOpen);
  renderDraft();
});
document.getElementById('stamp-close').addEventListener('click', () => {
  state.stampDrawerOpen = false;
  stampDrawer.classList.add('hidden');
  renderDraft();
});

for (const btn of document.querySelectorAll('[data-scale]')) {
  btn.addEventListener('click', () => {
    state.stampScale = Number(btn.dataset.scale);
    for (const x of document.querySelectorAll('[data-scale]')) x.classList.remove('active');
    btn.classList.add('active');
    renderDraft();
  });
}

const swatchWrap = document.getElementById('color-swatches');
for (const c of PALETTE) {
  const b = document.createElement('button');
  b.className = `swatch${c === state.color ? ' active' : ''}`;
  b.style.background = c;
  b.title = c;
  b.onclick = () => {
    state.color = c;
    for (const s of swatchWrap.children) s.classList.remove('active');
    b.classList.add('active');
    buildStampDrawer();
    renderDraft();
  };
  swatchWrap.appendChild(b);
}

for (const btn of document.querySelectorAll('[data-sw]')) {
  btn.addEventListener('click', () => {
    state.strokeWidth = Number(btn.dataset.sw);
    for (const x of document.querySelectorAll('[data-sw]')) x.classList.remove('active');
    btn.classList.add('active');
  });
}

document.getElementById('btn-fill').addEventListener('click', (e) => {
  state.fillEnabled = !state.fillEnabled;
  e.currentTarget.classList.toggle('active', state.fillEnabled);
});

chkBatch.addEventListener('change', () => {
  state.batchMode = chkBatch.checked;
  if (!state.batchMode && state.draftPrimitives.length > 0) {
    void commitDraft();
  }
});

document.getElementById('btn-undo-draft').addEventListener('click', () => {
  state.draftPrimitives.pop();
  renderDraft();
  updateStyleBarVisibility();
});
document.getElementById('btn-commit-draft').addEventListener('click', () => void commitDraft());
document.getElementById('btn-clear-draft').addEventListener('click', () => {
  state.draftPrimitives = [];
  renderDraft();
  updateStyleBarVisibility();
});

// Top-left Node Popover & Canvases/Share triggers
function toggleNodePopover() {
  const willOpen = nodePopover.classList.contains('hidden');
  nodePopover.classList.toggle('hidden', !willOpen);
  nodePillBtn.classList.toggle('active', willOpen);
  if (willOpen) renderAuthorsSummary();
}
nodePillBtn.addEventListener('click', toggleNodePopover);
authorsBtn.addEventListener('click', toggleNodePopover);
document.getElementById('node-popover-close').addEventListener('click', () => {
  nodePopover.classList.add('hidden');
  nodePillBtn.classList.remove('active');
});

document.getElementById('btn-open-canvases').addEventListener('click', () => {
  nodePopover.classList.add('hidden');
  nodePillBtn.classList.remove('active');
  modals.openCanvasModal('list');
});
document.getElementById('btn-open-share').addEventListener('click', () => {
  nodePopover.classList.add('hidden');
  nodePillBtn.classList.remove('active');
  modals.openCanvasModal('share');
});

// Top-right HUD utility actions
document.getElementById('btn-palette').addEventListener('click', () => {
  modals.closeAll();
  dismissCreationPopovers();
  palette.toggle();
});
document.getElementById('btn-mermaid').addEventListener('click', () => {
  palette.close();
  dismissCreationPopovers();
  modals.openMermaidModal();
});
document.getElementById('btn-export-svg').addEventListener('click', () => {
  void exportVisibleCanvasSvg(false);
});
document.getElementById('welcome-mermaid')?.addEventListener('click', () => {
  modals.openMermaidModal();
});
document.getElementById('welcome-sticky')?.addEventListener('click', () => {
  setTool('sticky');
});
document.getElementById('welcome-canvases')?.addEventListener('click', () => {
  modals.openCanvasesModal('canvases');
});

document.getElementById('btn-tiles').addEventListener('click', (e) => {
  state.showTiles = !state.showTiles;
  e.currentTarget.classList.toggle('active', state.showTiles);
  renderTileGrid();
});

document.getElementById('btn-fit').addEventListener('click', fitToContent);

document.getElementById('btn-theme').addEventListener('click', () => {
  document.body.classList.toggle('theme-light');
  document.body.classList.toggle('theme-dark');
  renderMinimap();
});

document.getElementById('btn-help').addEventListener('click', () => {
  inspector.classList.add('hidden');
  helpPopover.classList.toggle('hidden');
});
document.getElementById('help-close').addEventListener('click', () => helpPopover.classList.add('hidden'));

document.getElementById('btn-replay').addEventListener('click', () => {
  if (state.replayActive) stopReplay();
  else startReplay();
});

replayPlayBtn.addEventListener('click', () => {
  if (state.replayIndex >= state.replayOrdered.length) {
    state.replayIndex = 0;
  }
  state.replayPlaying = !state.replayPlaying;
  replayPlayBtn.textContent = state.replayPlaying ? 'Pause' : 'Play';
  if (state.replayPlaying) tickReplay();
});

replaySpeedBtn.addEventListener('click', () => {
  const speeds = [1, 2, 4];
  state.replaySpeed = speeds[(speeds.indexOf(state.replaySpeed) + 1) % speeds.length];
  replaySpeedBtn.textContent = `${state.replaySpeed}×`;
});

replaySlider.addEventListener('input', () => {
  state.replayPlaying = false;
  replayPlayBtn.textContent = 'Play';
  state.replayIndex = Number(replaySlider.value);
  tickReplay();
});

document.getElementById('replay-close').addEventListener('click', stopReplay);

// Inspector actions
document.getElementById('insp-close').addEventListener('click', () => {
  state.selectedKey = null;
  renderSelection();
});
document.getElementById('insp-edit').addEventListener('click', () => {
  const item = state.elements.get(state.selectedKey);
  if (item && isEditableBlock(item) && canMutate()) {
    modals.openBlockEditor(item);
  }
});
document.getElementById('insp-duplicate').addEventListener('click', () => void duplicateSelected());
document.getElementById('insp-copy-svg').addEventListener('click', () => void exportSelectedSvg());
document.getElementById('insp-delete').addEventListener('click', () => void deleteSelected());
document.getElementById('insp-mute').addEventListener('click', () => {
  const item = state.elements.get(state.selectedKey);
  if (item?.created_by) void toggleMute(item.created_by);
});

syncBtn.addEventListener('click', async () => {
  pulseSyncDot();
  await fetch('/api/sync', { method: 'POST' });
});

document.getElementById('zoom-in').addEventListener('click', () => {
  const r = svg.getBoundingClientRect();
  zoomAt(1.25, r.left + r.width / 2, r.top + r.height / 2);
});
document.getElementById('zoom-out').addEventListener('click', () => {
  const r = svg.getBoundingClientRect();
  zoomAt(1 / 1.25, r.left + r.width / 2, r.top + r.height / 2);
});
zoomReadout.addEventListener('click', () => {
  const r = svg.getBoundingClientRect();
  zoomAt(1 / state.zoom, r.left + r.width / 2, r.top + r.height / 2);
});

// Inline Text popover wiring
async function submitTextLabel() {
  const txt = textInput.value.trim();
  const anchor = state.textAnchor;
  dismissCreationPopovers();
  if (!txt || !anchor) return;
  const prim = {
    t: 'text',
    x: anchor.x,
    y: anchor.y,
    text: txt,
    color: state.color,
    size: 20,
    mono: textMono.checked,
  };
  if (state.batchMode) {
    state.draftPrimitives.push(prim);
    renderDraft();
    updateStyleBarVisibility();
  } else {
    await commitWorldPrimitives([prim], 'text', txt);
  }
}

document.getElementById('text-commit').addEventListener('click', () => void submitTextLabel());
textInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') void submitTextLabel();
  if (e.key === 'Escape') dismissCreationPopovers();
});

// Inline Sticky Note popover wiring
document.getElementById('sticky-submit').addEventListener('click', () => void submitStickyPopover());
document.getElementById('sticky-cancel').addEventListener('click', dismissCreationPopovers);
document.getElementById('sticky-close').addEventListener('click', dismissCreationPopovers);
stickyTitleInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    stickyBodyInput.focus();
  } else if (e.key === 'Escape') {
    dismissCreationPopovers();
  }
});
stickyBodyInput.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    void submitStickyPopover();
  } else if (e.key === 'Escape') {
    dismissCreationPopovers();
  }
});

// Inline Service Card popover wiring
document.getElementById('card-submit').addEventListener('click', () => void submitCardPopover());
document.getElementById('card-cancel').addEventListener('click', dismissCreationPopovers);
document.getElementById('card-close').addEventListener('click', dismissCreationPopovers);
for (const inp of [cardTitleInput, cardSubtitleInput]) {
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void submitCardPopover();
    } else if (e.key === 'Escape') {
      dismissCreationPopovers();
    }
  });
}

// Inline Named Frame popover wiring
document.getElementById('frame-submit').addEventListener('click', () => void submitFramePopover());
document.getElementById('frame-cancel').addEventListener('click', dismissCreationPopovers);
document.getElementById('frame-close').addEventListener('click', dismissCreationPopovers);
frameTitleInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    void submitFramePopover();
  } else if (e.key === 'Escape') {
    dismissCreationPopovers();
  }
});

function buildStampDrawer() {
  stampGrid.replaceChildren();
  for (const s of state.stamps) {
    const card = document.createElement('button');
    card.className = `stamp-card${s.id === state.selectedStampId ? ' active' : ''}`;
    const preview = el('svg', {
      viewBox: `0 0 ${s.width} ${s.height}`,
      width: 48,
      height: 44,
    });
    for (const p of s.primitives) {
      const tinted = recolorPrimitive(p, state.color, s.defaultColor);
      const node = renderPrimitive(tinted);
      if (node) preview.appendChild(node);
    }
    const lbl = document.createElement('span');
    lbl.textContent = s.name;
    card.appendChild(preview);
    card.appendChild(lbl);
    card.onclick = () => {
      state.selectedStampId = s.id;
      state.stampDrawerOpen = false;
      stampDrawer.classList.add('hidden');
      for (const c of stampGrid.children) c.classList.remove('active');
      card.classList.add('active');
      updateStyleBarVisibility();
      renderDraft();
    };
    stampGrid.appendChild(card);
  }
}

// Live SSE stream from local LastDB sync engine
function connectEvents() {
  const es = new EventSource('/api/events');
  es.onmessage = (msg) => {
    let ev;
    try {
      ev = JSON.parse(msg.data);
    } catch {
      return;
    }

    if (ev.type === 'status') {
      state.info = ev.info;
      state.muted = new Set(ev.info.muted_authors ?? []);
      updateHud();
    } else if (ev.type === 'reset') {
      state.elements.clear();
      for (const item of ev.elements) {
        state.elements.set(compKey(item.tile_key, item.range_key), item);
      }
      pulseSyncDot();
      renderElements();
    } else if (ev.type === 'delta') {
      const newlySynced = [];
      let changed = false;
      const selectedId = state.selectedKey ? state.elements.get(state.selectedKey)?.element_id : null;
      for (const item of ev.upserted) {
        const k = compKey(item.tile_key, item.range_key);
        const existed = state.elements.has(k);
        state.elements.set(k, item);
        changed = true;
        if (selectedId && item.element_id === selectedId) {
          state.selectedKey = k;
        }
        if (!existed) newlySynced.push(item);
      }
      for (const d of ev.deleted) {
        if (state.elements.delete(compKey(d.tile_key, d.range_key))) {
          changed = true;
        }
      }
      if (changed) {
        pulseSyncDot();
        renderElements();
        for (const item of newlySynced) {
          if (state.muted.has(item.created_by)) continue;
          const isRemote = !state.info || item.created_by !== state.info.user_hash;
          spawnBloom(item, isRemote);
          if (isRemote && !isWorldRectVisible(item.bounds_left, item.bounds_top, item.bounds_width, item.bounds_height)) {
            toast(
              `${item.author_label || shortKey(item.created_by)} placed on ${item.tile_key}`,
              'ok',
              4200,
              {
                label: 'Jump →',
                onClick: () =>
                  focusWorldPoint(
                    item.bounds_left + item.bounds_width / 2,
                    item.bounds_top + item.bounds_height / 2,
                  ),
              },
            );
          }
        }
      }
    } else if (ev.type === 'proposal') {
      const prop = ev.proposal;
      if (prop.status === 'pending') {
        state.pending.set(prop.mutation_id, prop);
      } else {
        state.pending.delete(prop.mutation_id);
        const ms = ev.latency_ms ? ` in ${(ev.latency_ms / 1000).toFixed(2)}s` : '';
        if (prop.status === 'published') {
          toast(`Owner settled & published your proposal${ms}!`, 'ok', 3500);
        } else if (prop.status === 'not_accepted') {
          toast('Owner declined proposal (Layer 2 rule or conflict).', 'err', 4800);
        }
      }
      renderPending();
      updateCounts();
    }
  };
}

// Boot
async function boot() {
  initCreationPopoverControls();

  const [infoRes, elRes] = await Promise.all([
    fetch('/api/info').then((r) => r.json()),
    fetch('/api/elements').then((r) => r.json()),
  ]);

  state.info = infoRes.info;
  state.config = { ...state.config, ...(infoRes.config ?? {}) };
  state.stamps = infoRes.stamps ?? [];
  state.muted = new Set(infoRes.info.muted_authors ?? []);

  for (const item of elRes.elements ?? []) {
    state.elements.set(compKey(item.tile_key, item.range_key), item);
  }
  for (const prop of elRes.pending ?? []) {
    state.pending.set(prop.mutation_id, prop);
  }

  buildStampDrawer();
  updateHud();
  // Start with unobstructed canvas: smooth Pen for writers/contributors, Select for readers
  setTool(canMutate() ? 'pen' : 'select', false);
  renderElements();
  fitToContent();
  connectEvents();
}

window.addEventListener('resize', updateCameraTransform);
void boot();
