import { createCommandPalette } from './palette.js';
import {
  buildStandaloneSvg,
  copySvgToClipboard,
  downloadSvgFile,
  exportElementsToMermaid,
  getItemsForFrame,
  sanitizeFilename,
} from './exporter.js';
import { createModals } from './modals.js';
import {
  chooseBestPorts,
  clampResizeBounds,
  computeFitCamera,
  computeMarqueeSelection,
  computeSnapGuides,
  findNearestPort,
  getElementBounds,
  getPortPoint,
  routeOrthogonalConnector,
} from './canvas-math.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

const PALETTE = [
  '#38bdf8', '#10b981', '#8b5cf6', '#f43f5e', '#f59e0b',
  '#f97316', '#22d3ee', '#f472b6', '#cbd5e1', '#64748b',
];

const CARD_STATUS_ORDER = ['healthy', 'warn', 'degraded', 'neutral'];
const CARD_STATUS_META = {
  healthy: {
    id: 'healthy',
    label: 'Healthy',
    badge: 'HEALTHY',
    symbol: '●',
    dot: '#22c55e',
    lightDot: '#16a34a',
    darkText: '#4ade80',
    lightText: '#15803d',
    darkBg: '#181c20',
    lightBg: '#ffffff',
  },
  warn: {
    id: 'warn',
    label: 'Warn',
    badge: 'WARN',
    symbol: '▲',
    dot: '#f59e0b',
    lightDot: '#d97706',
    darkText: '#fbbf24',
    lightText: '#b45309',
    darkBg: '#221c13',
    lightBg: '#fffbeb',
  },
  degraded: {
    id: 'degraded',
    label: 'Degraded',
    badge: 'DEGRADED',
    symbol: '✕',
    dot: '#f43f5e',
    lightDot: '#e11d48',
    darkText: '#fb7185',
    lightText: '#be123c',
    darkBg: '#26141a',
    lightBg: '#fff1f2',
  },
  neutral: {
    id: 'neutral',
    label: 'Unknown',
    badge: 'UNKNOWN',
    symbol: '?',
    dot: '#71717a',
    lightDot: '#64748b',
    darkText: '#a1a1aa',
    lightText: '#52525b',
    darkBg: '#1a1a1f',
    lightBg: '#ffffff',
  },
};

const STALE_CARD_MS = 5 * 60 * 1000;

function resolveCardStatusMetaKey(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  if (clean === 'healthy' || clean === 'ok' || clean === 'up') return 'healthy';
  if (clean === 'warn' || clean === 'warning') return 'warn';
  if (clean === 'degraded' || clean === 'error' || clean === 'down' || clean === 'critical') return 'degraded';
  if (clean === 'neutral' || clean === 'unknown' || clean === 'none') return 'neutral';
  return 'healthy';
}

function normalizeCardStatus(item) {
  const meta = getElementMeta(item);
  const key = resolveCardStatusMetaKey(meta?.status);
  return key === 'neutral' ? 'unknown' : key;
}

function isCardStale(item) {
  const meta = getElementMeta(item);
  if (!meta) return false;
  const s = resolveCardStatusMetaKey(meta.status);
  if (s === 'neutral') return false;
  if (!String(meta.metric || '').trim()) return false;
  const ts = Number(meta.updated_ms || 0);
  if (!Number.isFinite(ts) || ts <= 0) return false;
  return Date.now() - ts > STALE_CARD_MS;
}

const MUTATION_TOOLS = new Set([
  'pen', 'rect', 'circle', 'arrow', 'text', 'stamp', 'sticky', 'card', 'frame', 'pin',
]);
const STYLE_BAR_TOOLS = new Set(['pen', 'rect', 'circle', 'arrow', 'text', 'stamp', 'frame']);
const SECONDARY_TOOLS = new Set(['pen', 'rect', 'circle', 'text', 'stamp']);
const TOOL_SHORTCUT_KEYS = {
  pen: 'P',
  rect: 'R',
  circle: 'C',
  text: 'T',
  stamp: 'S',
};

// ============================================================================
// APPLICATION STATE
// ============================================================================

const state = {
  info: null,
  canvasesCache: [],
  config: {
    tile_size: 1024,
    max_element_span: 512,
    max_frame_span: 1600,
    max_primitives_bytes: 48000,
  },
  stamps: [],
  elements: new Map(),         // compKey(tile_key, range_key) -> element
  elementsById: new Map(),     // element_id -> element
  elementsByNodeId: new Map(), // meta.node_id -> element (fallback)
  connectorBounds: new Map(),  // element_id -> live routed bounds
  pinNumbers: new Map(),       // element_id -> 1-based chronological pin #
  pending: new Map(),          // mutation_id -> proposal
  muted: new Set(),

  // Workspace Surface & Navigation
  theme: 'dark',               // 'dark' (Warm Graphite) | 'light' (Warm Paper)
  lens: 'arch',                // 'arch' | 'status' | 'reviews'
  tilesOverlay: false,         // independent LastDB spatial tile grid overlay
  activeStatusFilter: null,    // null | 'healthy' | 'warn' | 'degraded' | 'unknown' | 'stale'
  railCollapsed: false,
  railTab: 'outline',          // 'outline' | 'blueprint'
  railOutlineWidth: null,      // custom drag-resized width (px) for outline tab
  railBlueprintWidth: null,    // custom drag-resized width (px) for blueprint tab
  railResizing: null,
  blueprintDirty: false,
  reviewsDrawerOpen: false,
  reviewFilter: 'open',        // 'open' | 'resolved' | 'all'
  inspectorOpen: false,
  inspectorClosedId: null,     // element_id manually closed via #insp-close (avoid fighting user)
  pendingCardClickId: null,    // single-click card candidate for auto-opening inspector on pointerup
  presenting: false,
  presentIndex: 0,

  // Diff Digest (Async Presence) — opt-in canvas highlights so updates never look like warnings
  unseenChanges: new Map(),    // element_id -> { item, action, atMs }
  diffHighlightEnabled: false,
  localWrites: new Map(),      // element_id -> expiresAtMs
  statusJumpIdx: {},           // statusId -> round-robin index for Live Status summary chips
  freshnessTimer: null,        // 15s live-status freshness counter interval

  // Camera
  camX: -120,
  camY: -80,
  zoom: 1,
  camAnimRaf: null,

  // Tool & Drawing Options
  tool: 'select',
  color: '#38bdf8',
  strokeWidth: 4,
  fillEnabled: false,
  dashedEnabled: false,
  batchMode: false,
  selectedStampId: 'database',
  stampScale: 1,
  stampDrawerOpen: false,
  spaceDown: false,

  // Multi-Selection & Connect Mode
  selectedIds: new Set(),      // Set<element_id>
  connectFromId: null,         // element_id when in one-click "Connect ↗" mode

  // Inline Editor Creation State
  stickyAnchor: null,
  stickyColor: '#f59e0b',
  cardAnchor: null,
  cardStatus: 'healthy',
  cardColor: '#38bdf8',
  pendingFrameRect: null,
  frameColor: '#38bdf8',
  pinAnchor: null,             // { x, y, target_id, rel_x, rel_y, targetTitle }
  textAnchor: null,

  // Active Interactions
  isPanning: false,
  panStart: null,
  dragging: null,              // multi-drag & frame-contents drag state
  resizing: null,              // 4-corner resize state
  marquee: null,               // marquee selection box state
  drawing: null,               // pen / rect / circle / arrow / frame draft
  liveBounds: new Map(),       // element_id -> live transient bounds during drag/resize
  livePinCenters: new Map(),   // element_id -> { cx, cy } during direct pin drag
  snapGuides: [],              // [{ axis, pos, start, end }]
  arrowHoverSnap: null,        // { element, port, x, y, dist }
  draftPrimitives: [],
  hoverWorld: { x: 0, y: 0 },

  // Touch pinch state
  activePointers: new Map(),
  pinchState: null,

  // Time-Lapse Replay
  replayActive: false,
  replayPlaying: false,
  replaySpeed: 1,
  replayIndex: 0,
  replayTimer: null,
  replayOrdered: [],
};

// ============================================================================
// DOM REFERENCES
// ============================================================================

const viewport = document.getElementById('viewport');
const svg = document.getElementById('canvas-svg');
const dotGridPattern = document.getElementById('dot-grid');
const worldLayer = document.getElementById('world-layer');
const tileGridLayer = document.getElementById('tile-grid-layer');
const framesLayer = document.getElementById('frames-layer');
const connectorsLayer = document.getElementById('connectors-layer');
const elementsLayer = document.getElementById('elements-layer');
const pinsLayer = document.getElementById('pins-layer');
const pendingLayer = document.getElementById('pending-layer');
const effectsLayer = document.getElementById('effects-layer');
const guidesLayer = document.getElementById('guides-layer');
const draftLayer = document.getElementById('draft-layer');
const selectionLayer = document.getElementById('selection-layer');

// Persistent child group in #effects-layer for diff highlight rings so transient blooms don't collide
const diffHighlightsGroup = document.createElementNS(SVG_NS, 'g');
diffHighlightsGroup.setAttribute('id', 'diff-highlights-group');
effectsLayer.appendChild(diffHighlightsGroup);

// Header
const brandBtn = document.getElementById('brand-btn');
const btnCanvasSwitcher = document.getElementById('btn-canvas-switcher');
const canvasNameLabel = document.getElementById('canvas-name-label');
const nodePillBtn = document.getElementById('node-pill-btn');
const roleDot = document.getElementById('role-dot');
const roleText = document.getElementById('role-text');
const btnToggleRail = document.getElementById('btn-toggle-rail');
const lensSwitcher = document.getElementById('lens-switcher');
const reviewsBadgeCount = document.getElementById('reviews-badge-count');
const btnDiffDigest = document.getElementById('btn-diff-digest');
const diffDigestCount = document.getElementById('diff-digest-count');
const diffHaloTag = document.getElementById('diff-halo-tag');
const dockCmdBtn = document.getElementById('dock-cmd-btn');
const liveStatusBar = document.getElementById('live-status-bar');
const authorsBtn = document.getElementById('authors-btn');
const authorDots = document.getElementById('author-dots');
const authorCountEl = document.getElementById('author-count');
const syncBtn = document.getElementById('sync-btn');
const syncDot = document.getElementById('sync-dot');
const countLabel = document.getElementById('count-label');
const btnPalette = document.getElementById('btn-palette');
const btnToggleTiles = document.getElementById('btn-toggle-tiles');
const btnTheme = document.getElementById('btn-theme');
const btnPresent = document.getElementById('btn-present');
const btnShare = document.getElementById('btn-share');

// Left Rail
const leftRail = document.getElementById('left-rail');
const railResizer = document.getElementById('rail-resizer');
const railOutlinePane = document.getElementById('rail-outline');
const railBlueprintPane = document.getElementById('rail-blueprint');
const btnRailNewFrame = document.getElementById('btn-rail-new-frame');
const outlineFramesList = document.getElementById('outline-frames-list');
const railStatElements = document.getElementById('rail-stat-elements');
const railStatTiles = document.getElementById('rail-stat-tiles');
const btnBpFromCanvas = document.getElementById('btn-bp-from-canvas');
const btnBpApply = document.getElementById('btn-bp-apply');
const bpMermaidInput = document.getElementById('bp-mermaid-input');
const bpStatusLine = document.getElementById('bp-status-line');
const bpActivityCount = document.getElementById('bp-activity-count');
const bpActivityList = document.getElementById('bp-activity-list');

// Inline Editors
const inlineStickyEditor = document.getElementById('inline-sticky-editor');
const inlineStickyTitle = document.getElementById('inline-sticky-title');
const inlineStickyBody = document.getElementById('inline-sticky-body');
const inlineStickyColors = document.getElementById('inline-sticky-colors');
const inlineStickyCancel = document.getElementById('inline-sticky-cancel');
const inlineStickySave = document.getElementById('inline-sticky-save');

const inlineCardEditor = document.getElementById('inline-card-editor');
const inlineCardStatuses = document.getElementById('inline-card-statuses');
const inlineCardColors = document.getElementById('inline-card-colors');
const inlineCardTitle = document.getElementById('inline-card-title');
const inlineCardSubtitle = document.getElementById('inline-card-subtitle');
const inlineCardMetric = document.getElementById('inline-card-metric');
const inlineCardUrl = document.getElementById('inline-card-url');
const inlineCardCancel = document.getElementById('inline-card-cancel');
const inlineCardSave = document.getElementById('inline-card-save');

const inlineFrameEditor = document.getElementById('inline-frame-editor');
const inlineFrameDim = document.getElementById('inline-frame-dim');
const inlineFrameTitle = document.getElementById('inline-frame-title');
const inlineFrameColors = document.getElementById('inline-frame-colors');
const inlineFrameCancel = document.getElementById('inline-frame-cancel');
const inlineFrameSave = document.getElementById('inline-frame-save');

const inlinePinEditor = document.getElementById('inline-pin-editor');
const inlinePinBadge = document.getElementById('inline-pin-badge');
const inlinePinTarget = document.getElementById('inline-pin-target');
const inlinePinBody = document.getElementById('inline-pin-body');
const inlinePinCancel = document.getElementById('inline-pin-cancel');
const inlinePinSave = document.getElementById('inline-pin-save');

const textPopover = document.getElementById('text-popover');
const textInput = document.getElementById('text-input');
const textMono = document.getElementById('text-mono');
const textCommitBtn = document.getElementById('text-commit');

// Floating Contextual Selection Bar
const selectionBar = document.getElementById('selection-bar');
const selColors = document.getElementById('sel-colors');
const selCardControls = document.getElementById('sel-card-controls');
const selStatusBtn = document.getElementById('sel-status-btn');
const selStatusDot = document.getElementById('sel-status-dot');
const selStatusLabel = document.getElementById('sel-status-label');
const selMetricBtn = document.getElementById('sel-metric-btn');
const selOpenUrl = document.getElementById('sel-open-url');
const selConnectBtn = document.getElementById('sel-connect-btn');
const selPinBtn = document.getElementById('sel-pin-btn');
const selReactBtn = document.getElementById('sel-react-btn');
const reactPopover = document.getElementById('react-popover');
const selEditBtn = document.getElementById('sel-edit-btn');
const selDupBtn = document.getElementById('sel-dup-btn');
const selSvgBtn = document.getElementById('sel-svg-btn');
const selDelBtn = document.getElementById('sel-del-btn');
const selInspectBtn = document.getElementById('sel-inspect-btn');
const selMoreBtn = document.getElementById('sel-more-btn');
const selMorePopover = document.getElementById('sel-more-popover');

// Bottom Dock Shapes Flyout
const toolShapesBtn = document.getElementById('tool-shapes-btn');
const toolShapesIcon = document.getElementById('tool-shapes-icon');
const toolShapesKey = document.getElementById('tool-shapes-key');
const shapesFlyout = document.getElementById('shapes-flyout');

// Status, Welcome, Style Bar, Replay, Stamp, Presentation
const statusBanner = document.getElementById('status-banner');
const emptyWelcome = document.getElementById('empty-welcome');
const styleBar = document.getElementById('style-bar');
const activeStampChip = document.getElementById('active-stamp-chip');
const activeStampName = document.getElementById('active-stamp-name');
const strokeControls = document.getElementById('stroke-controls');
const btnFill = document.getElementById('btn-fill');
const btnDashed = document.getElementById('btn-dashed');
const chkBatch = document.getElementById('chk-batch');
const draftControls = document.getElementById('draft-controls');
const draftTitleInput = document.getElementById('draft-title');
const draftBytesEl = document.getElementById('draft-bytes');

const replayBar = document.getElementById('replay-bar');
const replayPlayBtn = document.getElementById('replay-play');
const replaySpeedBtn = document.getElementById('replay-speed');
const replaySlider = document.getElementById('replay-slider');
const replayCounter = document.getElementById('replay-counter');
const replayMeta = document.getElementById('replay-meta');

const stampDrawer = document.getElementById('stamp-drawer');
const stampGrid = document.getElementById('stamp-grid');

const presentBar = document.getElementById('present-bar');
const presentPrevBtn = document.getElementById('present-prev');
const presentNextBtn = document.getElementById('present-next');
const presentExitBtn = document.getElementById('present-exit');
const presentCounter = document.getElementById('present-counter');
const presentTitle = document.getElementById('present-title');

const coordReadout = document.getElementById('coord-readout');
const zoomReadout = document.getElementById('zoom-readout');
const minimap = document.getElementById('minimap');
const minimapCtx = minimap.getContext('2d');

// Right Drawers
const reviewsDrawer = document.getElementById('reviews-drawer');
const reviewsDrawerTotal = document.getElementById('reviews-drawer-total');
const reviewsDrawerClose = document.getElementById('reviews-drawer-close');
const reviewsCountOpen = document.getElementById('reviews-count-open');
const reviewsCountResolved = document.getElementById('reviews-count-resolved');
const reviewsCountAll = document.getElementById('reviews-count-all');
const reviewsRoleHint = document.getElementById('reviews-role-hint');
const reviewsList = document.getElementById('reviews-list');
const btnDropPin = document.getElementById('btn-drop-pin');

const inspector = document.getElementById('inspector');

// Popovers & Toasts
const hoverPill = document.getElementById('hover-pill');
const nodePopover = document.getElementById('node-popover');
const npAuthorsList = document.getElementById('np-authors-list');
const diffPopover = document.getElementById('diff-popover');
const diffPopoverBadge = document.getElementById('diff-popover-badge');
const diffPopoverClose = document.getElementById('diff-popover-close');
const btnDiffHighlight = document.getElementById('btn-diff-highlight');
const btnDiffClear = document.getElementById('btn-diff-clear');
const diffList = document.getElementById('diff-list');
const helpPopover = document.getElementById('help-popover');
const toasts = document.getElementById('toasts');

// ============================================================================
// CORE HELPERS & ELEMENT PREDICATES
// ============================================================================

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
  for (const p of item.primitives) {
    if (p && p.t === 'meta') return p;
  }
  return null;
}

function isFrameElement(item) {
  if (!item) return false;
  return item.element_kind === 'frame' || getElementMeta(item)?.block === 'frame';
}

function isCardElement(item) {
  if (!item) return false;
  return item.element_kind === 'card' || getElementMeta(item)?.block === 'card';
}

function isStickyElement(item) {
  if (!item) return false;
  return item.element_kind === 'sticky' || getElementMeta(item)?.block === 'sticky';
}

function isPinElement(item) {
  if (!item) return false;
  return item.element_kind === 'pin' || getElementMeta(item)?.block === 'pin';
}

function isArrowElement(item) {
  if (!item) return false;
  return getElementMeta(item)?.block === 'arrow';
}

function isBoundArrow(item) {
  if (!item) return false;
  const meta = getElementMeta(item);
  return Boolean(meta && meta.block === 'arrow' && (meta.from_id || meta.to_id));
}

function isPinResolved(item) {
  const meta = getElementMeta(item);
  return Boolean(meta?.resolved || meta?.pin_status === 'resolved' || meta?.status === 'resolved');
}

function isEditableBlock(item) {
  if (!item) return false;
  const meta = getElementMeta(item);
  if (
    meta &&
    (meta.block === 'sticky' ||
      meta.block === 'card' ||
      meta.block === 'frame' ||
      meta.block === 'pin' ||
      meta.block === 'arrow')
  ) {
    return true;
  }
  return (
    item.element_kind === 'sticky' ||
    item.element_kind === 'card' ||
    item.element_kind === 'frame' ||
    item.element_kind === 'pin' ||
    item.element_kind === 'text'
  );
}

function isResizableBlock(item) {
  return Boolean(item && (isCardElement(item) || isStickyElement(item) || isFrameElement(item)));
}

function getElementDisplayLabel(item) {
  if (!item) return '';
  const meta = getElementMeta(item);
  if (meta?.title) return meta.title;
  if (meta?.label) return meta.label;
  if (item.element_title) return item.element_title;
  if (meta?.body) return meta.body.split('\n')[0].slice(0, 60);
  return item.element_kind || 'element';
}

function rebuildElementIndexes() {
  state.elementsById.clear();
  state.elementsByNodeId.clear();
  for (const item of state.elements.values()) {
    if (!item) continue;
    if (item.element_id) {
      state.elementsById.set(item.element_id, item);
    }
    const meta = getElementMeta(item);
    if (meta?.node_id && !state.elementsByNodeId.has(meta.node_id)) {
      state.elementsByNodeId.set(meta.node_id, item);
    }
  }
}

function getElementById(id) {
  if (!id) return null;
  const key = String(id);
  return state.elementsById.get(key) || state.elementsByNodeId.get(key) || null;
}

function getLiveBounds(item) {
  return getElementBounds(item, state.liveBounds);
}

function visibleElementsOrdered() {
  const list = [...state.elements.values()].filter((item) => !state.muted.has(item.created_by));
  list.sort((a, b) => a.created_ms - b.created_ms || a.range_key.localeCompare(b.range_key));
  return list;
}

function activeCanvasElements() {
  return state.replayActive
    ? state.replayOrdered.slice(0, state.replayIndex)
    : visibleElementsOrdered();
}

function getSelectedElements() {
  const out = [];
  for (const id of state.selectedIds) {
    const item = state.elementsById.get(id);
    if (item && !state.muted.has(item.created_by)) {
      out.push(item);
    }
  }
  return out;
}

function getPrimarySelected() {
  const list = getSelectedElements();
  return list.length === 1 ? list[0] : null;
}

function compareFramesNatural(a, b) {
  const titleA = String(getElementMeta(a)?.title || a.element_title || '').trim();
  const titleB = String(getElementMeta(b)?.title || b.element_title || '').trim();
  const cmp = titleA.localeCompare(titleB, undefined, { numeric: true, sensitivity: 'base' });
  if (cmp !== 0) return cmp;
  return (a.created_ms || 0) - (b.created_ms || 0);
}

function getOrderedFrames() {
  const frames = visibleElementsOrdered().filter(isFrameElement);
  frames.sort(compareFramesNatural);
  return frames;
}

function hideHoverPill() {
  if (!hoverPill) return;
  hoverPill.classList.add('hidden');
}

function positionHoverPill(clientX, clientY) {
  if (!hoverPill || !viewport) return false;
  const vpRect = viewport.getBoundingClientRect();
  if (
    vpRect.width <= 0 ||
    vpRect.height <= 0 ||
    clientX < vpRect.left ||
    clientX > vpRect.right ||
    clientY < vpRect.top ||
    clientY > vpRect.bottom
  ) {
    hideHoverPill();
    return false;
  }

  hoverPill.classList.remove('hidden');
  const pillRect = hoverPill.getBoundingClientRect();
  const margin = 10;
  const pillW = pillRect.width || 160;
  const pillH = pillRect.height || 26;

  // .hover-pill uses `position: fixed; transform: translate(-50%, -100%)`
  const minLeft = vpRect.left + margin + pillW / 2;
  const maxLeft = vpRect.right - margin - pillW / 2;
  const clampedLeft =
    minLeft <= maxLeft
      ? Math.max(minLeft, Math.min(maxLeft, clientX))
      : vpRect.left + vpRect.width / 2;

  const minTop = vpRect.top + margin + pillH;
  const maxTop = vpRect.bottom - margin;
  let desiredTop = clientY - 14;
  if (desiredTop < minTop) {
    desiredTop = clientY + 22 + pillH;
  }
  const clampedTop =
    minTop <= maxTop
      ? Math.max(minTop, Math.min(maxTop, desiredTop))
      : vpRect.top + vpRect.height / 2;

  hoverPill.style.left = `${Math.round(clampedLeft)}px`;
  hoverPill.style.top = `${Math.round(clampedTop)}px`;
  return true;
}

async function copyPlainText(text) {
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

function shellQuote(val) {
  return `"${String(val ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function buildCliCommandForElement(item) {
  if (!item) return '';
  const meta = getElementMeta(item) || {};
  const id = meta.node_id || item.element_id || '';
  if (isCardElement(item)) {
    const parts = ['vectorplace card'];
    if (id) parts.push(`--id ${id}`);
    const title = meta.title || item.element_title || '';
    if (title) parts.push(`--title ${shellQuote(title)}`);
    const status = resolveCardStatusMetaKey(meta.status);
    parts.push(`--status ${status}`);
    if (meta.metric) parts.push(`--metric ${shellQuote(meta.metric)}`);
    if (meta.subtitle) parts.push(`--subtitle ${shellQuote(meta.subtitle)}`);
    return parts.join(' ');
  }
  const parts = ['vectorplace update'];
  if (id) parts.push(`--id ${id}`);
  if (isStickyElement(item)) {
    if (meta.title) parts.push(`--title ${shellQuote(meta.title)}`);
    if (meta.body) parts.push(`--text ${shellQuote(meta.body)}`);
  } else if (isFrameElement(item)) {
    const title = meta.title || item.element_title || '';
    if (title) parts.push(`--title ${shellQuote(title)}`);
  } else if (isPinElement(item)) {
    parts.push(`--reply ${shellQuote('...')}`);
    if (!isPinResolved(item)) parts.push('--resolve');
  } else if (meta.label) {
    parts.push(`--label ${shellQuote(meta.label)}`);
  } else {
    parts.push(`--x ${Math.round(item.bounds_left)} --y ${Math.round(item.bounds_top)}`);
  }
  return parts.join(' ');
}

function authorColor(key) {
  if (!key) return '#94a3b8';
  let h = 0;
  for (let i = 0; i < key.length; i++) {
    h = (h * 31 + key.charCodeAt(i)) >>> 0;
  }
  const colors = ['#38bdf8', '#10b981', '#8b5cf6', '#f43f5e', '#f59e0b', '#fb923c', '#2dd4bf', '#f472b6'];
  return colors[h % colors.length];
}

function shortKey(k) {
  if (!k) return '—';
  return k.length > 14 ? `${k.slice(0, 8)}…${k.slice(-4)}` : k;
}

function formatBytes(n) {
  return n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;
}

function formatRelativeTime(ms) {
  if (!ms) return 'just now';
  const diff = Math.max(0, Date.now() - ms);
  if (diff < 15_000) return 'just now';
  if (diff < 60_000) return `${Math.floor(diff / 1000)}s ago`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return new Date(ms).toLocaleDateString();
}

function formatCompactAge(ageMs) {
  const totalSec = Math.max(0, Math.floor(ageMs / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const totalHr = Math.floor(totalMin / 60);
  if (totalHr < 48) return `${totalHr}h`;
  return `${Math.floor(totalHr / 24)}d`;
}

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

function getElementActivityMs(item) {
  if (!item) return 0;
  const meta = getElementMeta(item);
  const updated = Number(meta?.updated_ms || 0);
  if (Number.isFinite(updated) && updated > 0) return updated;
  const created = Number(item.created_ms || 0);
  return Number.isFinite(created) ? created : 0;
}

function reactionsEqual(a, b) {
  const objA = a && typeof a === 'object' ? a : null;
  const objB = b && typeof b === 'object' ? b : null;
  const keysA = objA ? Object.keys(objA).filter((k) => Number(objA[k]) > 0) : [];
  const keysB = objB ? Object.keys(objB).filter((k) => Number(objB[k]) > 0) : [];
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (Number(objA[k]) !== Number(objB[k])) return false;
  }
  return true;
}

function isTelemetryOnlyCardUpdate(prevItem, nextItem) {
  if (!prevItem || !nextItem) return false;
  if (!isCardElement(prevItem) || !isCardElement(nextItem)) return false;
  const prevMeta = getElementMeta(prevItem);
  const nextMeta = getElementMeta(nextItem);
  if (!prevMeta || !nextMeta) return false;
  if (prevMeta.block !== 'card' || nextMeta.block !== 'card') return false;

  if ((prevMeta.title ?? '') !== (nextMeta.title ?? '')) return false;
  if ((prevMeta.subtitle ?? '') !== (nextMeta.subtitle ?? '')) return false;
  if ((prevMeta.status ?? 'healthy') !== (nextMeta.status ?? 'healthy')) return false;
  if ((prevMeta.color ?? '') !== (nextMeta.color ?? '')) return false;
  if ((prevMeta.node_id ?? '') !== (nextMeta.node_id ?? '')) return false;
  if ((prevMeta.url ?? '') !== (nextMeta.url ?? '')) return false;
  if (prevItem.bounds_left !== nextItem.bounds_left) return false;
  if (prevItem.bounds_top !== nextItem.bounds_top) return false;
  if (prevItem.bounds_width !== nextItem.bounds_width) return false;
  if (prevItem.bounds_height !== nextItem.bounds_height) return false;
  if (!reactionsEqual(prevMeta.reactions, nextMeta.reactions)) return false;

  return true;
}

function rectsOverlap(a, b, pad = 0) {
  return (
    a.left < b.right + pad &&
    a.right > b.left - pad &&
    a.top < b.bottom + pad &&
    a.bottom > b.top - pad
  );
}

function adjustConnectorLabelPosition(origX, origY, pillW, pillH, frameHeaderRects, endpointBoxes) {
  if (!frameHeaderRects || frameHeaderRects.length === 0) {
    return { x: origX, y: origY };
  }
  const makeRect = (x, y) => ({
    left: x - pillW / 2,
    right: x + pillW / 2,
    top: y - pillH / 2,
    bottom: y + pillH / 2,
  });

  const baseRect = makeRect(origX, origY);
  const hitHeader = frameHeaderRects.find((hdr) => rectsOverlap(baseRect, hdr));
  if (!hitHeader) {
    return { x: origX, y: origY };
  }

  const candidates = [hitHeader.frameTop - 22, hitHeader.frameTop + 52];
  let bestY = candidates[0];
  let bestScore = Infinity;

  for (const candY of candidates) {
    const candRect = makeRect(origX, candY);
    const hitsHeader = frameHeaderRects.some((hdr) => rectsOverlap(candRect, hdr));
    const hitsEndpoint = endpointBoxes.some((eb) => rectsOverlap(candRect, eb, 4));
    const dist = Math.abs(candY - origY);
    const score = (hitsHeader ? 10_000 : 0) + (hitsEndpoint ? 1_000 : 0) + dist;
    if (score < bestScore) {
      bestScore = score;
      bestY = candY;
    }
  }

  return { x: origX, y: bestY };
}

function truncateText(text, maxChars) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (maxChars <= 1) return clean.slice(0, 1);
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

function wrapLines(text, maxChars, maxLines) {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];
  const limit = Math.max(8, maxChars);
  const paras = normalized.split('\n');
  const lines = [];
  let truncated = false;

  const push = (l) => {
    if (lines.length >= maxLines) {
      truncated = true;
      return false;
    }
    lines.push(l);
    return true;
  };

  for (let pi = 0; pi < paras.length; pi++) {
    const para = paras[pi].trim();
    if (!para) {
      if (lines.length > 0 && lines[lines.length - 1] !== '' && pi < paras.length - 1) {
        if (!push('')) break;
      }
      continue;
    }
    const words = para.split(/\s+/);
    let cur = '';
    for (const w of words) {
      if (w.length > limit) {
        if (cur) {
          if (!push(cur)) break;
          cur = '';
        }
        let off = 0;
        while (off < w.length) {
          const chunk = w.slice(off, off + limit);
          off += limit;
          if (off < w.length) {
            if (!push(chunk)) break;
          } else {
            cur = chunk;
          }
        }
        if (truncated) break;
        continue;
      }
      const cand = cur ? `${cur} ${w}` : w;
      if (cand.length <= limit) {
        cur = cand;
      } else {
        if (!push(cur)) {
          cur = '';
          break;
        }
        cur = w;
      }
    }
    if (truncated) break;
    if (cur && !push(cur)) break;
  }

  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (truncated && lines.length > 0) {
    const last = lines[lines.length - 1].replace(/…+$/, '').trimEnd();
    lines[lines.length - 1] = last.length >= limit ? `${last.slice(0, limit - 1).trimEnd()}…` : `${last}…`;
  }
  return lines;
}

function hexToRgba(hex, alpha) {
  if (typeof hex !== 'string') return `rgba(56, 189, 248, ${alpha})`;
  const clean = hex.trim().replace(/^#/, '');
  let r = 56, g = 189, b = 248;
  if (clean.length === 3) {
    r = parseInt(clean[0] + clean[0], 16);
    g = parseInt(clean[1] + clean[1], 16);
    b = parseInt(clean[2] + clean[2], 16);
  } else if (clean.length >= 6) {
    r = parseInt(clean.slice(0, 2), 16);
    g = parseInt(clean.slice(2, 4), 16);
    b = parseInt(clean.slice(4, 6), 16);
  }
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
    return `rgba(56, 189, 248, ${alpha})`;
  }
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function toast(message, kind = 'ok', duration = 3400, action = null) {
  const div = document.createElement('div');
  div.className = `toast ${kind}`;
  const span = document.createElement('span');
  span.textContent = message;
  div.appendChild(span);

  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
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

function canMutate() {
  if (!state.info) return false;
  return Boolean(state.info.may?.write || state.info.may?.propose);
}

function markLocalWrite(elementId) {
  if (!elementId) return;
  const id = String(elementId);
  state.localWrites.set(id, Date.now() + 8000);
  if (state.unseenChanges.delete(id)) {
    renderDiffDigestUi();
  }
}

function isRecentLocalWrite(elementId) {
  if (!elementId) return false;
  const exp = state.localWrites.get(String(elementId));
  if (!exp) return false;
  if (Date.now() > exp) {
    state.localWrites.delete(String(elementId));
    return false;
  }
  return true;
}

// ============================================================================
// THEME, LENS, LEFT RAIL & PRESENTATION MODE
// ============================================================================

function applyTheme(theme, persist = true) {
  state.theme = theme === 'light' ? 'light' : 'dark';
  document.body.classList.toggle('theme-light', state.theme === 'light');
  document.body.classList.toggle('theme-dark', state.theme === 'dark');
  btnTheme.classList.toggle('active', state.theme === 'light');
  btnTheme.title =
    state.theme === 'light'
      ? 'Switch to Warm Graphite (dark) surface'
      : 'Switch to Warm Paper (light) surface';
  if (persist) {
    try {
      localStorage.setItem('vectorplace.theme', state.theme);
    } catch {
      // Ignore storage errors.
    }
  }
  renderAll();
}

function toggleTheme() {
  applyTheme(state.theme === 'light' ? 'dark' : 'light', true);
}

function applyRailWidthForTab() {
  if (!leftRail) return;
  const isBp = state.railTab === 'blueprint';
  leftRail.classList.toggle('blueprint-wide', isBp);
  if (state.railCollapsed) {
    leftRail.style.width = '';
    return;
  }
  const custom = isBp ? state.railBlueprintWidth : state.railOutlineWidth;
  if (Number.isFinite(custom) && custom >= 240 && custom <= 520) {
    leftRail.style.width = `${Math.round(custom)}px`;
  } else {
    leftRail.style.width = '';
  }
}

function applyRailCollapsed(collapsed, persist = true) {
  hideHoverPill();
  state.railCollapsed = Boolean(collapsed);
  leftRail?.classList.toggle('collapsed', state.railCollapsed);
  applyRailWidthForTab();
  btnToggleRail?.classList.toggle('active', !state.railCollapsed);
  btnToggleRail?.setAttribute('aria-pressed', String(!state.railCollapsed));
  if (persist) {
    try {
      localStorage.setItem('vectorplace.railCollapsed', state.railCollapsed ? '1' : '0');
    } catch {
      // Ignore storage errors.
    }
  }
  setTimeout(() => {
    updateCameraTransform();
    positionSelectionBar();
  }, 190);
}

function toggleRail() {
  applyRailCollapsed(!state.railCollapsed, true);
}

function setRailTab(tab) {
  hideHoverPill();
  state.railTab = tab === 'blueprint' ? 'blueprint' : 'outline';
  if (leftRail) {
    for (const btn of leftRail.querySelectorAll('.rail-tab')) {
      const active = btn.dataset.railTab === state.railTab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    }
  }
  railOutlinePane?.classList.toggle('hidden', state.railTab !== 'outline');
  railBlueprintPane?.classList.toggle('hidden', state.railTab !== 'blueprint');
  applyRailWidthForTab();
  if (state.railTab === 'blueprint') {
    if (!state.blueprintDirty || !bpMermaidInput.value.trim()) {
      syncBlueprintFromCanvas(false);
    }
    renderBlueprintActivity();
  }
  setTimeout(() => {
    updateCameraTransform();
    positionSelectionBar();
  }, 190);
}

function setTilesOverlay(enabled) {
  hideHoverPill();
  state.tilesOverlay = Boolean(enabled);
  document.body.classList.toggle('tiles-overlay', state.tilesOverlay);
  if (btnToggleTiles) {
    btnToggleTiles.classList.toggle('active', state.tilesOverlay);
    btnToggleTiles.setAttribute('aria-pressed', String(state.tilesOverlay));
  }
  renderTileGrid();
  renderOutlineRail();
}

function toggleTilesOverlay() {
  setTilesOverlay(!state.tilesOverlay);
}

function openReviewsDrawer() {
  hideHoverPill();
  if (state.inspectorOpen) {
    closeInspector(false);
  }
  state.reviewsDrawerOpen = true;
  reviewsDrawer?.classList.remove('hidden');
  renderReviewsDrawer();
  setTimeout(() => {
    updateCameraTransform();
    positionSelectionBar();
  }, 30);
}

function closeReviewsDrawer() {
  const wasOpen = state.reviewsDrawerOpen;
  hideHoverPill();
  state.reviewsDrawerOpen = false;
  reviewsDrawer?.classList.add('hidden');
  if (wasOpen) {
    setTimeout(() => {
      updateCameraTransform();
      positionSelectionBar();
    }, 30);
  }
}

function openInspector(item = null) {
  hideHoverPill();
  if (item && item.element_id) {
    if (state.selectedIds.size !== 1 || !state.selectedIds.has(item.element_id)) {
      state.selectedIds = new Set([item.element_id]);
    }
  }
  const primary = getPrimarySelected();
  if (!primary || state.presenting) {
    closeInspector(false);
    return;
  }
  if (state.reviewsDrawerOpen) {
    closeReviewsDrawer();
  }
  state.inspectorOpen = true;
  state.inspectorClosedId = null;
  selInspectBtn?.classList.add('active');
  updateInspector();
  setTimeout(() => {
    updateCameraTransform();
    positionSelectionBar();
  }, 30);
}

function closeInspector(manual = false) {
  const wasOpen = state.inspectorOpen;
  hideHoverPill();
  if (manual) {
    const primary = getPrimarySelected();
    state.inspectorClosedId = primary?.element_id || '__closed__';
  } else {
    state.inspectorClosedId = null;
  }
  state.inspectorOpen = false;
  selInspectBtn?.classList.remove('active');
  inspector?.classList.add('hidden');
  if (wasOpen) {
    setTimeout(() => {
      updateCameraTransform();
      positionSelectionBar();
    }, 30);
  }
}

function setLens(lens) {
  hideHoverPill();
  if (lens === 'tiles') {
    // Backwards compatibility: enable independent spatial tiles overlay without breaking active lens
    setTilesOverlay(true);
    return;
  }

  const valid = ['arch', 'status', 'reviews'];
  const prev = state.lens;
  const next = valid.includes(lens) ? lens : 'arch';
  state.lens = next;
  document.body.dataset.lens = next;
  document.body.classList.toggle('lens-arch', next === 'arch');
  document.body.classList.toggle('lens-status', next === 'status');
  document.body.classList.toggle('lens-reviews', next === 'reviews');

  if (lensSwitcher) {
    for (const btn of lensSwitcher.querySelectorAll('.lens-btn')) {
      const active = btn.dataset.lens === next;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    }
  }

  // Clear status filter when leaving Live Status lens
  if (prev === 'status' && next !== 'status' && state.activeStatusFilter) {
    state.activeStatusFilter = null;
  }

  // Clean right-drawer lifecycle across lenses
  if (next === 'reviews' && !state.presenting) {
    if (state.inspectorOpen) closeInspector(false);
    openReviewsDrawer();
  } else if (prev === 'reviews' || state.reviewsDrawerOpen) {
    closeReviewsDrawer();
  }

  renderTileGrid();
  renderAll();
}

function enterPresentMode() {
  const frames = getOrderedFrames();
  if (frames.length === 0) {
    toast('Add a Named Frame (F) to present.', 'err', 3400);
    return;
  }
  if (state.replayActive) stopReplay();
  state.presenting = true;
  state.presentIndex = 0;
  state.selectedIds.clear();
  cancelConnectMode();
  dismissInlineEditors();
  closeAllPopovers();
  document.body.classList.add('present-mode');
  presentBar.classList.remove('hidden');
  btnPresent.classList.add('active');
  syncFreshnessTimer();
  renderSelection();
  setTimeout(() => focusPresentSlide(0), 30);
}

function exitPresentMode() {
  if (!state.presenting) return;
  state.presenting = false;
  document.body.classList.remove('present-mode');
  presentBar.classList.add('hidden');
  btnPresent.classList.remove('active');
  renderLiveStatusSummary();
  setTimeout(() => {
    updateCameraTransform();
    positionSelectionBar();
  }, 30);
}

function togglePresentMode() {
  if (state.presenting) exitPresentMode();
  else enterPresentMode();
}

function focusPresentSlide(idx) {
  const frames = getOrderedFrames();
  if (frames.length === 0) {
    exitPresentMode();
    return;
  }
  const clamped = ((idx % frames.length) + frames.length) % frames.length;
  state.presentIndex = clamped;
  const frame = frames[clamped];
  const meta = getElementMeta(frame);
  presentCounter.textContent = `Slide ${clamped + 1} / ${frames.length}`;
  presentTitle.textContent = meta?.title || frame.element_title || `Frame ${clamped + 1}`;
  animateCameraToRect(
    frame.bounds_left,
    frame.bounds_top,
    frame.bounds_width,
    frame.bounds_height,
    72,
  );
}

// ============================================================================
// CAMERA, COORDINATES & SMOOTH ANIMATION
// ============================================================================

function cancelCameraAnimation() {
  if (state.camAnimRaf) {
    cancelAnimationFrame(state.camAnimRaf);
    state.camAnimRaf = null;
  }
}

function screenToWorld(clientX, clientY) {
  const rect = svg.getBoundingClientRect();
  return {
    x: (clientX - rect.left) / state.zoom + state.camX,
    y: (clientY - rect.top) / state.zoom + state.camY,
  };
}

function worldToViewportPx(worldX, worldY) {
  return {
    x: (worldX - state.camX) * state.zoom,
    y: (worldY - state.camY) * state.zoom,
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

function updateCameraTransform() {
  worldLayer.setAttribute(
    'transform',
    `scale(${state.zoom}) translate(${-state.camX} ${-state.camY})`,
  );
  const gridStep = Math.max(12, 22 * state.zoom);
  dotGridPattern.setAttribute('width', String(gridStep));
  dotGridPattern.setAttribute('height', String(gridStep));
  dotGridPattern.setAttribute(
    'patternTransform',
    `translate(${(-state.camX * state.zoom) % gridStep} ${(-state.camY * state.zoom) % gridStep})`,
  );
  zoomReadout.textContent = `${Math.round(state.zoom * 100)}%`;
  renderTileGrid();
  renderMinimap();
  positionSelectionBar();
  if (state.selectedIds.size > 0) {
    renderSelectionOverlay();
  }
}

function animateCameraTo(targetCamX, targetCamY, targetZoom, durationMs = 260) {
  cancelCameraAnimation();
  const startX = state.camX;
  const startY = state.camY;
  const startZ = state.zoom;
  const endZ = Math.max(0.18, Math.min(3.5, targetZoom));
  if (
    Math.abs(targetCamX - startX) < 1 &&
    Math.abs(targetCamY - startY) < 1 &&
    Math.abs(endZ - startZ) < 0.002
  ) {
    state.camX = targetCamX;
    state.camY = targetCamY;
    state.zoom = endZ;
    updateCameraTransform();
    return;
  }

  const t0 = performance.now();
  const tick = (now) => {
    const p = Math.min(1, (now - t0) / durationMs);
    const ease = 1 - Math.pow(1 - p, 3);
    state.camX = startX + (targetCamX - startX) * ease;
    state.camY = startY + (targetCamY - startY) * ease;
    state.zoom = startZ + (endZ - startZ) * ease;
    updateCameraTransform();
    if (p < 1) {
      state.camAnimRaf = requestAnimationFrame(tick);
    } else {
      state.camAnimRaf = null;
    }
  };
  state.camAnimRaf = requestAnimationFrame(tick);
}

function focusWorldPoint(cx, cy, targetZoom = null, animate = true) {
  const rect = svg.getBoundingClientRect();
  const nextZoom = targetZoom !== null ? Math.max(0.22, Math.min(2.2, targetZoom)) : state.zoom;
  const targetCamX = cx - rect.width / (2 * nextZoom);
  const targetCamY = cy - rect.height / (2 * nextZoom);
  if (animate) {
    animateCameraTo(targetCamX, targetCamY, nextZoom);
  } else {
    cancelCameraAnimation();
    state.zoom = nextZoom;
    state.camX = targetCamX;
    state.camY = targetCamY;
    updateCameraTransform();
  }
}

function animateCameraToRect(x, y, w, h, pad = 96, animate = true) {
  const rect = viewport ? viewport.getBoundingClientRect() : svg.getBoundingClientRect();
  if (pad && typeof pad === 'object') {
    const fit = computeFitCamera({ left: x, top: y, width: w, height: h }, rect, pad);
    if (animate) {
      animateCameraTo(fit.camX, fit.camY, fit.zoom);
    } else {
      cancelCameraAnimation();
      state.zoom = fit.zoom;
      state.camX = fit.camX;
      state.camY = fit.camY;
      updateCameraTransform();
    }
    return;
  }
  const targetW = Math.max(200, w + pad * 2);
  const targetH = Math.max(160, h + pad * 2);
  const nextZoom = Math.max(0.22, Math.min(1.4, Math.min(rect.width / targetW, rect.height / targetH)));
  focusWorldPoint(x + w / 2, y + h / 2, nextZoom, animate);
}

function fitToContent(animate = true) {
  hideHoverPill();
  const visible = visibleElementsOrdered();
  if (visible.length === 0) {
    focusWorldPoint(256, 180, 1, animate);
    return;
  }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const item of visible) {
    if (isPinElement(item)) {
      const pc = resolvePinCenter(item);
      minX = Math.min(minX, pc.cx - 20);
      minY = Math.min(minY, pc.cy - 20);
      maxX = Math.max(maxX, pc.cx + 20);
      maxY = Math.max(maxY, pc.cy + 20);
      continue;
    }
    if (isBoundArrow(item) && state.connectorBounds.has(item.element_id)) {
      const cb = state.connectorBounds.get(item.element_id);
      minX = Math.min(minX, cb.left);
      minY = Math.min(minY, cb.top);
      maxX = Math.max(maxX, cb.right);
      maxY = Math.max(maxY, cb.bottom);
      continue;
    }
    minX = Math.min(minX, item.bounds_left);
    minY = Math.min(minY, item.bounds_top);
    maxX = Math.max(maxX, item.bounds_left + item.bounds_width);
    maxY = Math.max(maxY, item.bounds_top + item.bounds_height);
  }
  const hasTopBar =
    (liveStatusBar && !liveStatusBar.classList.contains('hidden')) ||
    (statusBanner && !statusBanner.classList.contains('hidden'));
  animateCameraToRect(
    minX,
    minY,
    maxX - minX,
    maxY - minY,
    {
      padLeft: 48,
      padRight: 48,
      padTop: hasTopBar ? 68 : 56,
      padBottom: 84,
      minZoom: 0.22,
      maxZoom: 1.0,
    },
    animate,
  );
}

function zoomAt(factor, clientX, clientY) {
  cancelCameraAnimation();
  const before = screenToWorld(clientX, clientY);
  state.zoom = Math.max(0.15, Math.min(4, state.zoom * factor));
  const rect = svg.getBoundingClientRect();
  state.camX = before.x - (clientX - rect.left) / state.zoom;
  state.camY = before.y - (clientY - rect.top) / state.zoom;
  updateCameraTransform();
}

// ============================================================================
// TILE GRID LAYER (TILES LENS)
// ============================================================================

function renderTileGrid() {
  tileGridLayer.replaceChildren();
  if (!state.tilesOverlay && state.lens !== 'tiles') return;

  const rect = svg.getBoundingClientRect();
  const ts = state.config.tile_size || 1024;
  const minX = state.camX;
  const minY = state.camY;
  const maxX = state.camX + rect.width / state.zoom;
  const maxY = state.camY + rect.height / state.zoom;

  const c0 = Math.floor(minX / ts) - 1;
  const c1 = Math.floor(maxX / ts) + 1;
  const r0 = Math.floor(minY / ts) - 1;
  const r1 = Math.floor(maxY / ts) + 1;

  if ((c1 - c0) * (r1 - r0) > 140) return;

  const visible = visibleElementsOrdered();
  const isLight = state.theme === 'light';

  // Count visible elements per tile_key and gather frame header & foreground rects for anti-collision
  const tileCounts = new Map();
  const frameHeaderRects = [];
  const foregroundRects = [];
  for (const item of visible) {
    tileCounts.set(item.tile_key, (tileCounts.get(item.tile_key) || 0) + 1);
    const b = getLiveBounds(item);
    if (isFrameElement(item)) {
      frameHeaderRects.push({
        left: b.left - 6,
        right: b.right + 6,
        top: b.top - 28,
        bottom: b.top + 46,
      });
    } else if (!isArrowElement(item) && !isPinElement(item)) {
      foregroundRects.push(b);
    }
  }

  for (let c = c0; c <= c1; c++) {
    for (let r = r0; r <= r1; r++) {
      const x = c * ts;
      const y = r * ts;
      const tk = `t:${c}:${r}`;
      const count = tileCounts.get(tk) || 0;

      tileGridLayer.appendChild(
        el('rect', { x, y, width: ts, height: ts, class: 'tile-rect' }),
      );

      const labelText = count > 0 ? `${tk} · ${count} ${count === 1 ? 'record' : 'records'}` : tk;
      const pillW = Math.round(labelText.length * 6.8 + 18);
      const pillH = 22;
      const pad = 10;

      // Candidate corners inside the tile: prefer top-left, then bottom-left, top-right, bottom-right
      const candidates = [
        { corner: 'tl', x: x + pad, y: y + pad, pref: 0 },
        { corner: 'bl', x: x + pad, y: y + ts - pillH - pad, pref: 10 },
        { corner: 'tr', x: x + ts - pillW - pad, y: y + pad, pref: 20 },
        { corner: 'br', x: x + ts - pillW - pad, y: y + ts - pillH - pad, pref: 30 },
      ];

      let best = candidates[0];
      let bestScore = Infinity;
      for (const cand of candidates) {
        const box = { left: cand.x, top: cand.y, right: cand.x + pillW, bottom: cand.y + pillH };
        const hitsHeader = frameHeaderRects.some((hdr) => rectsOverlap(box, hdr, 4));
        const hitsCard = foregroundRects.some((fg) => rectsOverlap(box, fg, 4));
        const score = (hitsHeader ? 10_000 : 0) + (hitsCard ? 1_000 : 0) + cand.pref;
        if (score < bestScore) {
          bestScore = score;
          best = cand;
        }
      }

      tileGridLayer.appendChild(
        el('rect', {
          x: best.x,
          y: best.y,
          width: pillW,
          height: pillH,
          rx: 6,
          class: 'tile-label-pill',
          fill: isLight ? 'rgba(244, 244, 241, 0.92)' : 'rgba(18, 18, 22, 0.88)',
          stroke: isLight ? 'rgba(20, 20, 23, 0.22)' : 'rgba(163, 230, 53, 0.34)',
          'stroke-width': 1,
        }),
      );

      const lbl = el('text', {
        x: best.x + 9,
        y: best.y + 14.5,
        class: 'tile-text',
      });
      lbl.textContent = labelText;
      tileGridLayer.appendChild(lbl);
    }
  }

  // World origin crosshair
  tileGridLayer.appendChild(el('line', { x1: -16, y1: 0, x2: 16, y2: 0, class: 'tile-origin-axis' }));
  tileGridLayer.appendChild(el('line', { x1: 0, y1: -16, x2: 0, y2: 16, class: 'tile-origin-axis' }));
}

// ============================================================================
// THEME-AWARE PRISM SVG RENDERING (CARDS, STICKIES, FRAMES, PRIMITIVES)
// ============================================================================

function renderReactionChips(g, reactions, w, h, isLight) {
  if (!reactions || typeof reactions !== 'object') return;
  const entries = Object.entries(reactions).filter(([, count]) => Number(count) > 0);
  if (entries.length === 0) return;

  const chipH = 20;
  const chipY = h + 6;
  let curX = 4;
  for (const [emoji, count] of entries.slice(0, 6)) {
    const label = `${emoji} ${count}`;
    const chipW = Math.max(38, Math.round(label.length * 7.2 + 12));
    if (curX + chipW > w - 4) break;

    g.appendChild(
      el('rect', {
        x: curX,
        y: chipY,
        width: chipW,
        height: chipH,
        rx: 10,
        fill: isLight ? '#ffffff' : '#1f1f26',
        stroke: isLight ? '#dcdce0' : '#32323c',
        'stroke-width': 1,
      }),
    );
    const txt = el('text', {
      x: curX + chipW / 2,
      y: chipY + 13.5,
      'text-anchor': 'middle',
      fill: isLight ? '#141417' : '#e4e4e7',
      'font-size': 10.5,
      'font-family': '-apple-system, BlinkMacSystemFont, "Inter", sans-serif',
      'font-weight': '600',
    });
    txt.textContent = label;
    g.appendChild(txt);
    curX += chipW + 5;
  }
}

function renderCardVisual(item, g, meta, w, h, impactRole = null) {
  const isLight = state.theme === 'light';
  const statusId = resolveCardStatusMetaKey(meta?.status);
  const st = CARD_STATUS_META[statusId];
  const spineColor = isLight ? (st.lightDot || st.dot) : st.dot;
  const title = meta?.title || item.element_title || 'Service';
  const subtitle = meta?.subtitle || '';
  const metric = meta?.metric || '';
  const cardUrl = safeExternalUrl(meta?.url);
  const nodeId = meta?.node_id || '';
  const statusLens = state.lens === 'status';
  const isSelected = state.selectedIds.has(item.element_id);
  const isStale = statusLens && isCardStale(item);

  // Outer urgency halo for fresh degraded cards in Live Status lens OR active status-filter spotlight
  if ((statusLens && statusId === 'degraded' && !isStale) || impactRole === 'spotlight') {
    g.appendChild(
      el('rect', {
        x: -4,
        y: -4,
        width: w + 8,
        height: h + 8,
        rx: 13,
        fill: 'none',
        stroke: spineColor,
        'stroke-width': impactRole === 'spotlight' ? 2.2 : 2,
        opacity: impactRole === 'spotlight' ? 0.72 : 0.55,
      }),
    );
  }

  // Distinct surface + border hierarchy by health state (never overridden by diff amber!)
  let cardFill = isLight ? st.lightBg : st.darkBg;
  if (!statusLens && statusId === 'healthy') {
    cardFill = isLight ? '#ffffff' : '#1a1a1f';
  }

  let cardStroke;
  let cardStrokeWidth = 1.15;
  let cardDash = '';
  if (isSelected) {
    cardStroke = isLight ? '#141417' : '#a3e635';
    cardStrokeWidth = 1.6;
  } else if (isStale) {
    cardStroke = hexToRgba(isLight ? '#d97706' : '#f59e0b', 0.56);
    cardStrokeWidth = 1.35;
    cardDash = '5 3';
  } else if (statusId === 'degraded') {
    cardStroke = hexToRgba(spineColor, statusLens ? 0.88 : 0.72);
    cardStrokeWidth = statusLens ? 1.8 : 1.5;
  } else if (statusId === 'warn') {
    cardStroke = hexToRgba(spineColor, statusLens ? 0.72 : 0.52);
    cardStrokeWidth = statusLens ? 1.55 : 1.3;
  } else if (statusId === 'healthy' && statusLens) {
    cardStroke = hexToRgba(spineColor, isLight ? 0.42 : 0.36);
    cardStrokeWidth = 1.25;
  } else if (statusId === 'neutral' && statusLens) {
    cardStroke = isLight ? '#94a3b8' : '#52525b';
    cardStrokeWidth = 1.25;
    cardDash = '4 3';
  } else {
    cardStroke = isLight ? '#dcdce0' : '#2c2c34';
  }

  const cardRectAttrs = {
    x: 0,
    y: 0,
    width: w,
    height: h,
    rx: 10,
    class: 'card-shell',
    fill: cardFill,
    stroke: cardStroke,
    'stroke-width': cardStrokeWidth,
  };
  if (cardDash) cardRectAttrs['stroke-dasharray'] = cardDash;
  if (isStale) cardRectAttrs.opacity = 0.86;
  g.appendChild(el('rect', cardRectAttrs));

  // Flush left single-color semantic spine (4px — preserves previously known status color even when stale)
  g.appendChild(
    el('path', {
      d: `M 4.5 0.5 L 1 0.5 Q 0.5 0.5 0.5 10 L 0.5 ${Math.max(10, h - 10)} Q 0.5 ${h - 0.5} 4.5 ${h - 0.5} L 4.5 0.5 Z`,
      fill: spineColor,
      opacity: isStale ? 0.58 : 1,
    }),
  );

  // Crisp top-right tinted status badge (● HEALTHY / ▲ WARN / ✕ DEGRADED / ◷ STALE / ? UNKNOWN)
  const badgeColor = isStale ? (isLight ? '#d97706' : '#f59e0b') : spineColor;
  const badgeTextFill = isStale ? (isLight ? '#b45309' : '#fbbf24') : (isLight ? st.lightText : st.darkText);
  const badgeLabel = isStale ? '◷ STALE' : `${st.symbol} ${st.badge}`;
  const pillW = Math.round(badgeLabel.length * 6.0 + 14);
  const pillH = 18;
  const pillX = Math.max(14, w - 10 - pillW);
  const pillY = 8;

  const pillAttrs = {
    x: pillX,
    y: pillY,
    width: pillW,
    height: pillH,
    rx: 5,
    fill: hexToRgba(badgeColor, isLight ? 0.12 : statusId === 'neutral' ? 0.14 : 0.16),
    stroke: hexToRgba(badgeColor, isLight ? 0.34 : 0.38),
    'stroke-width': 0.9,
  };
  if (isStale) pillAttrs['stroke-dasharray'] = '3 2';
  g.appendChild(el('rect', pillAttrs));

  const stTxt = el('text', {
    x: pillX + pillW / 2,
    y: pillY + 12.2,
    'text-anchor': 'middle',
    fill: badgeTextFill,
    'font-size': 9.2,
    'font-family': 'ui-monospace, "SF Mono", Menlo, monospace',
    'font-weight': '700',
    'letter-spacing': '0.03em',
  });
  stTxt.textContent = badgeLabel;
  g.appendChild(stTxt);

  // Optional uppercase node_id label top-left
  if (nodeId) {
    const avail = pillX - 20;
    const maxNodeChars = Math.floor(avail / 6.2);
    if (maxNodeChars >= 3) {
      const nidTxt = el('text', {
        x: 15,
        y: 20,
        fill: isLight ? '#71717a' : '#8e8e9a',
        'font-size': 9.5,
        'font-family': 'ui-monospace, "SF Mono", Menlo, monospace',
        'font-weight': '600',
        'letter-spacing': '0.04em',
      });
      nidTxt.textContent = truncateText(nodeId.toUpperCase(), Math.min(20, maxNodeChars));
      g.appendChild(nidTxt);
    }
  }

  // Telemetry metric strip at bottom
  const stripH = metric ? (h < 92 ? 24 : 30) : 0;
  const ruleY = metric ? h - stripH : h;
  const headerBottom = 28;
  const bodyBottom = metric ? ruleY - 4 : h - 10;

  const maxTitleChars = Math.max(10, Math.floor((w - 28) / 8.3));
  const titleY = subtitle
    ? Math.max(44, Math.min(bodyBottom - 16, Math.round(headerBottom + (bodyBottom - headerBottom) * 0.35)))
    : Math.max(46, Math.min(bodyBottom - 4, Math.round(headerBottom + (bodyBottom - headerBottom) * 0.56)));

  const titleEl = el('text', {
    x: 15,
    y: titleY,
    fill: isLight ? '#141417' : '#f4f4f5',
    'font-size': 14.5,
    'font-family': '-apple-system, BlinkMacSystemFont, "Inter", sans-serif',
    'font-weight': '700',
  });
  titleEl.textContent = truncateText(title, maxTitleChars);
  g.appendChild(titleEl);

  if (subtitle && titleY + 14 <= bodyBottom) {
    const subChars = Math.max(11, Math.floor((w - 28) / 7.3));
    const maxSubLines = Math.max(1, Math.min(4, Math.floor((bodyBottom - titleY - 1) / 15)));
    const lines = maxSubLines === 1 ? [truncateText(subtitle, subChars)] : wrapLines(subtitle, subChars, maxSubLines);
    const subStartY = Math.min(bodyBottom, titleY + (bodyBottom - titleY <= 18 ? 15.5 : 17.5));
    for (let i = 0; i < lines.length; i++) {
      const y = subStartY + i * 15;
      if (y > bodyBottom) break;
      const subEl = el('text', {
        x: 15,
        y,
        fill: isLight ? '#525866' : '#a1a8b8',
        'font-size': 12.2,
        'font-family': '-apple-system, BlinkMacSystemFont, "Inter", sans-serif',
        'font-weight': '500',
      });
      subEl.textContent = lines[i];
      g.appendChild(subEl);
    }
  }

  if (metric) {
    const metricMidY = ruleY + stripH * 0.52;
    if (statusLens) {
      g.appendChild(
        el('rect', {
          x: 11,
          y: ruleY + 3,
          width: Math.max(16, w - 22),
          height: stripH - 6,
          rx: 5,
          fill: hexToRgba(spineColor, isLight ? 0.09 : statusId === 'healthy' ? 0.09 : 0.14),
        }),
      );
    }
    g.appendChild(
      el('line', {
        x1: 14,
        y1: ruleY,
        x2: w - 12,
        y2: ruleY,
        stroke: isLight ? '#ececef' : '#282832',
        'stroke-width': 1,
      }),
    );
    const baseMaxMetricChars = Math.max(10, Math.floor((w - 28) / 6.9));
    const maxMetricChars = cardUrl ? Math.max(8, baseMaxMetricChars - 2) : baseMaxMetricChars;
    const mEl = el('text', {
      x: 15,
      y: metricMidY + 4,
      fill:
        statusId === 'healthy'
          ? (isLight ? '#15803d' : '#86efac')
          : (isLight ? st.lightText : st.darkText),
      'font-size': 11.8,
      'font-family': 'ui-monospace, "SF Mono", Menlo, monospace',
      'font-weight': '600',
      'letter-spacing': '-0.02em',
    });
    mEl.textContent = truncateText(metric, maxMetricChars);
    g.appendChild(mEl);

    if (cardUrl) {
      const linkCue = el('text', {
        x: w - 14,
        y: metricMidY + 4,
        'text-anchor': 'end',
        fill: isLight ? '#64748b' : '#94a3b8',
        'font-size': 11.5,
        'font-family': 'ui-monospace, "SF Mono", Menlo, monospace',
        'font-weight': '700',
        opacity: 0.85,
      });
      linkCue.textContent = '↗';
      g.appendChild(linkCue);
    }
  }

  renderReactionChips(g, meta?.reactions, w, h, isLight);
}

function renderStickyVisual(item, g, meta, w, h) {
  const isLight = state.theme === 'light';
  const color = meta?.color || '#f59e0b';
  const title = meta?.title || '';
  const body = meta?.body || (!title ? item.element_title || 'Note' : '');

  // Base surface
  g.appendChild(
    el('rect', {
      x: 0,
      y: 0,
      width: w,
      height: h,
      rx: 12,
      fill: isLight ? '#ffffff' : '#191d23',
    }),
  );
  // Color tint & crisp border
  g.appendChild(
    el('rect', {
      x: 0,
      y: 0,
      width: w,
      height: h,
      rx: 12,
      fill: hexToRgba(color, isLight ? 0.13 : 0.16),
      stroke: hexToRgba(color, isLight ? 0.55 : 0.72),
      'stroke-width': 1.6,
    }),
  );
  // Top accent bar
  g.appendChild(
    el('rect', {
      x: 12,
      y: 9,
      width: Math.max(12, w - 24),
      height: 3.5,
      rx: 2,
      fill: color,
      opacity: 0.9,
    }),
  );

  const charsPerLine = Math.max(14, Math.floor((w - 32) / 7.2));
  const bodyStartY = title ? 58 : 36;
  const maxLines = Math.max(1, Math.floor((h - bodyStartY - 14) / 18));

  if (title) {
    const titleEl = el('text', {
      x: 16,
      y: 33,
      fill: isLight ? '#14171c' : color,
      'font-size': 13.5,
      'font-family': '-apple-system, BlinkMacSystemFont, "Inter", sans-serif',
      'font-weight': '700',
    });
    titleEl.textContent = truncateText(title, Math.max(10, Math.floor((w - 32) / 8)));
    g.appendChild(titleEl);

    g.appendChild(
      el('line', {
        x1: 16,
        y1: 42,
        x2: w - 16,
        y2: 42,
        stroke: hexToRgba(color, 0.32),
        'stroke-width': 1,
      }),
    );
  }

  const lines = wrapLines(body, charsPerLine, maxLines);
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]) continue;
    const tEl = el('text', {
      x: 16,
      y: bodyStartY + i * 18,
      fill: isLight ? '#1e293b' : '#f1f5f9',
      'font-size': 12.5,
      'font-family': '-apple-system, BlinkMacSystemFont, "Inter", sans-serif',
      'font-weight': '500',
    });
    tEl.textContent = lines[i];
    g.appendChild(tEl);
  }

  // Folded corner
  const fold = 18;
  g.appendChild(
    el('path', {
      d: `M ${w - fold} ${h} L ${w - fold} ${h - fold} L ${w} ${h - fold} Z`,
      fill: hexToRgba(color, isLight ? 0.24 : 0.28),
      stroke: hexToRgba(color, 0.72),
      'stroke-width': 1.25,
    }),
  );

  renderReactionChips(g, meta?.reactions, w, h, isLight);
}

function renderFrameVisual(item, g, meta, w, h) {
  const isLight = state.theme === 'light';
  const title = meta?.title || item.element_title || 'Frame';
  const isSelected = state.selectedIds.has(item.element_id);

  // Kinetic War Room monochrome container
  const bgRect = el('rect', {
    x: 0,
    y: 0,
    width: w,
    height: h,
    rx: 14,
    fill: isLight ? 'rgba(255, 255, 255, 0.48)' : 'rgba(255, 255, 255, 0.015)',
    stroke: isSelected
      ? (isLight ? '#141417' : '#a3e635')
      : (isLight ? '#d4d4dc' : '#2a2a35'),
    'stroke-width': isSelected ? 1.5 : 1.15,
    class: 'frame-body-passthrough',
  });
  g.appendChild(bgRect);

  // Crisp uppercase monospace header title
  const badgeX = 16;
  const badgeY = 14;
  const badgeH = 24;
  const maxChars = Math.max(8, Math.floor((w - 220) / 7.2));
  const badgeText = truncateText(title.toUpperCase(), maxChars);
  const badgeW = Math.min(w - 32, Math.max(82, Math.round(badgeText.length * 7.2 + 24)));

  g.appendChild(
    el('rect', {
      x: badgeX,
      y: badgeY,
      width: badgeW,
      height: badgeH,
      rx: 6,
      fill: isLight ? '#ffffff' : '#18181e',
      stroke: isLight ? '#d4d4dc' : '#2e2e3a',
      'stroke-width': 1,
    }),
  );
  const lbl = el('text', {
    x: badgeX + 12,
    y: badgeY + 15.5,
    fill: isLight ? '#141417' : '#d4d4d8',
    'font-size': 10.5,
    'font-family': 'ui-monospace, "SF Mono", Menlo, monospace',
    'font-weight': '700',
    'letter-spacing': '0.05em',
  });
  lbl.textContent = badgeText;
  g.appendChild(lbl);

  // Kinetic War Room Monochrome Rubber Sign-Off Stamps beside Frame Title
  let stampX = badgeX + badgeW + 10;
  const approvedCount = Number(meta?.reactions?.['✓'] || 0);
  if (approvedCount > 0 && stampX + 112 < w - 12) {
    const stampText = approvedCount > 1 ? `✓ APPROVED · ${approvedCount}` : '✓ APPROVED';
    const stampW = Math.round(stampText.length * 6.6 + 18);
    const approveStroke = isLight ? '#16a34a' : '#22c55e';
    g.appendChild(
      el('rect', {
        x: stampX,
        y: badgeY + 1,
        width: stampW,
        height: 22,
        rx: 4,
        fill: hexToRgba(approveStroke, isLight ? 0.08 : 0.11),
        stroke: approveStroke,
        'stroke-width': 1.35,
      }),
    );
    const sTxt = el('text', {
      x: stampX + stampW / 2,
      y: badgeY + 15.5,
      'text-anchor': 'middle',
      fill: isLight ? '#15803d' : '#4ade80',
      'font-size': 9.8,
      'font-family': 'ui-monospace, "SF Mono", Menlo, monospace',
      'font-weight': '800',
      'letter-spacing': '0.05em',
    });
    sTxt.textContent = stampText;
    g.appendChild(sTxt);
    stampX += stampW + 8;
  }

  // Live Review Pin tally rubber stamp for pins inside this Frame
  let openInFrame = 0;
  let totalInFrame = 0;
  for (const it of state.elements.values()) {
    if (!isPinElement(it) || state.muted.has(it.created_by)) continue;
    const pc = resolvePinCenter(it);
    if (
      pc.cx >= item.bounds_left &&
      pc.cx <= item.bounds_left + w &&
      pc.cy >= item.bounds_top &&
      pc.cy <= item.bounds_top + h
    ) {
      totalInFrame += 1;
      if (!isPinResolved(it)) openInFrame += 1;
    }
  }
  if (totalInFrame > 0 && stampX + 96 < w - 12) {
    const pinStampText =
      openInFrame > 0
        ? `● ${openInFrame} OPEN PIN${openInFrame === 1 ? '' : 'S'}`
        : '✓ 0 OPEN PINS';
    const pinStampW = Math.round(pinStampText.length * 6.6 + 18);
    const pinColor = openInFrame > 0 ? (isLight ? '#7c3aed' : '#a78bfa') : (isLight ? '#16a34a' : '#22c55e');
    g.appendChild(
      el('rect', {
        x: stampX,
        y: badgeY + 1,
        width: pinStampW,
        height: 22,
        rx: 4,
        fill: hexToRgba(pinColor, isLight ? 0.08 : 0.11),
        stroke: pinColor,
        'stroke-width': 1.35,
      }),
    );
    const pTxt = el('text', {
      x: stampX + pinStampW / 2,
      y: badgeY + 15.5,
      'text-anchor': 'middle',
      fill: openInFrame > 0 ? (isLight ? '#6d28d9' : '#c4b5fd') : (isLight ? '#15803d' : '#4ade80'),
      'font-size': 9.8,
      'font-family': 'ui-monospace, "SF Mono", Menlo, monospace',
      'font-weight': '800',
      'letter-spacing': '0.05em',
    });
    pTxt.textContent = pinStampText;
    g.appendChild(pTxt);
  }

  // Header strip & border perimeter hit zones
  g.appendChild(
    el('rect', {
      x: -4,
      y: -6,
      width: w + 8,
      height: Math.min(44, Math.max(36, h)),
      class: 'element-hit',
    }),
  );
  g.appendChild(
    el('rect', {
      x: 0,
      y: 0,
      width: w,
      height: h,
      class: 'frame-border-hit',
    }),
  );
}

function adaptTextColorForTheme(color) {
  if (state.theme !== 'light') return color;
  const lower = String(color || '').toLowerCase();
  if (lower === '#f8fafc' || lower === '#f1f5f9' || lower === '#e2e8f0' || lower === '#ffffff') {
    return '#14171c';
  }
  return color;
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
    if (p.arrow) attrs['marker-end'] = 'url(#vp-arrow)';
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
      fill: adaptTextColorForTheme(p.color ?? '#f8fafc'),
      'font-size': p.size ?? 18,
      'font-family': p.mono
        ? 'ui-monospace, "SF Mono", Menlo, monospace'
        : '-apple-system, BlinkMacSystemFont, "Inter", sans-serif',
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

// ============================================================================
// BOUND ORTHOGONAL CONNECTORS & REVIEW PINS RENDERING
// ============================================================================

function computePinnedTargetIds(ordered) {
  const set = new Set();
  for (const item of ordered) {
    if (!isPinElement(item)) continue;
    const meta = getElementMeta(item);
    if (meta?.target_id) set.add(String(meta.target_id));
  }
  return set;
}

function shouldDimElement(item, pinnedTargets) {
  if (state.lens === 'status') {
    if (isCardElement(item) || isBoundArrow(item) || isFrameElement(item)) return false;
    return true;
  }
  if (state.lens === 'reviews') {
    if (isPinElement(item) || isFrameElement(item)) return false;
    if (pinnedTargets.has(item.element_id)) return false;
    return true;
  }
  return false;
}

function getArrowStyleFromItem(item, meta) {
  const defaultStroke = state.theme === 'light' ? '#64748b' : '#94a3b8';
  let stroke = meta?.color || defaultStroke;
  let sw = 2.2;
  let dashed = Boolean(meta?.dashed);
  let arrow = true;
  for (const p of item.primitives ?? []) {
    if (!p) continue;
    if (p.t === 'line' || p.t === 'path') {
      if (!meta?.color && p.stroke && p.stroke !== 'none') stroke = p.stroke;
      if (p.sw !== undefined) sw = Number(p.sw) || 2.2;
      if (p.dashed) dashed = true;
      if (p.t === 'line' && p.arrow === false) arrow = false;
      break;
    }
  }
  return { stroke, sw, dashed, arrow };
}

function resolveBoundArrowGeometry(item, pairOffset = 0) {
  const meta = getElementMeta(item);
  if (!meta || (!meta.from_id && !meta.to_id)) return null;
  const fromEl = meta.from_id ? getElementById(meta.from_id) : null;
  const toEl = meta.to_id ? getElementById(meta.to_id) : null;
  if (!fromEl || !toEl) return null;
  if (state.muted.has(fromEl.created_by) || state.muted.has(toEl.created_by)) return null;

  const fb = getLiveBounds(fromEl);
  const tb = getLiveBounds(toEl);
  const selfLoop = fromEl.element_id === toEl.element_id;

  const routed = routeOrthogonalConnector(fb, tb, {
    fromPort: meta.from_port,
    toPort: meta.to_port,
    stub: 22,
    cornerRadius: 10,
    selfLoop,
    offset: pairOffset,
  });

  const style = getArrowStyleFromItem(item, meta);
  return {
    ...routed,
    ...style,
    label: meta.label || '',
  };
}

function computeStatusImpactTrace(ordered) {
  if (state.lens !== 'status' || !state.activeStatusFilter) return null;

  const filter = state.activeStatusFilter;
  const matchedCardIds = new Set();
  const matchedNodeIds = new Set();

  for (const item of ordered) {
    if (!isCardElement(item)) continue;
    const stale = isCardStale(item);
    const matches = filter === 'stale' ? stale : !stale && normalizeCardStatus(item) === filter;
    if (matches) {
      matchedCardIds.add(item.element_id);
      const nodeId = getElementMeta(item)?.node_id;
      if (nodeId) matchedNodeIds.add(String(nodeId));
    }
  }

  const tracedArrowIds = new Set();
  const neighborCardIds = new Set();

  for (const item of ordered) {
    if (!isBoundArrow(item)) continue;
    const meta = getElementMeta(item);
    if (!meta) continue;
    const fromEl = meta.from_id ? getElementById(meta.from_id) : null;
    const toEl = meta.to_id ? getElementById(meta.to_id) : null;
    const fromMatched =
      (fromEl && matchedCardIds.has(fromEl.element_id)) ||
      (meta.from_id && (matchedCardIds.has(String(meta.from_id)) || matchedNodeIds.has(String(meta.from_id))));
    const toMatched =
      (toEl && matchedCardIds.has(toEl.element_id)) ||
      (meta.to_id && (matchedCardIds.has(String(meta.to_id)) || matchedNodeIds.has(String(meta.to_id))));

    if (fromMatched || toMatched) {
      tracedArrowIds.add(item.element_id);
      if (fromEl && !matchedCardIds.has(fromEl.element_id)) {
        neighborCardIds.add(fromEl.element_id);
      }
      if (toEl && !matchedCardIds.has(toEl.element_id)) {
        neighborCardIds.add(toEl.element_id);
      }
    }
  }

  return {
    filter,
    matchedCardIds,
    tracedArrowIds,
    neighborCardIds,
  };
}

function getFilterAccentColor(filter, isLight) {
  switch (filter) {
    case 'degraded':
      return isLight ? '#e11d48' : '#f43f5e';
    case 'warn':
    case 'stale':
      return isLight ? '#d97706' : '#f59e0b';
    case 'healthy':
      return isLight ? '#16a34a' : '#22c55e';
    case 'unknown':
    default:
      return isLight ? '#64748b' : '#94a3b8';
  }
}

function renderConnectors(impactTrace = undefined) {
  connectorsLayer.replaceChildren();
  state.connectorBounds.clear();

  const ordered = activeCanvasElements();
  const trace = impactTrace === undefined ? computeStatusImpactTrace(ordered) : impactTrace;
  const pinnedTargets = computePinnedTargetIds(ordered);
  const boundItems = ordered.filter(isBoundArrow);

  // Assign gentle perpendicular offsets for parallel / bidirectional bound edges between same pair
  const pairGroups = new Map();
  for (const item of boundItems) {
    const meta = getElementMeta(item);
    const f = String(meta?.from_id || '');
    const t = String(meta?.to_id || '');
    if (!f || !t || f === t) continue;
    const pk = f < t ? `${f}\u0000${t}` : `${t}\u0000${f}`;
    let list = pairGroups.get(pk);
    if (!list) {
      list = [];
      pairGroups.set(pk, list);
    }
    list.push(item.element_id);
  }
  const offsetById = new Map();
  for (const ids of pairGroups.values()) {
    if (ids.length <= 1) continue;
    ids.forEach((id, i) => {
      offsetById.set(id, (i - (ids.length - 1) / 2) * 20);
    });
  }

  const isLight = state.theme === 'light';
  const frameHeaderRects = ordered.filter(isFrameElement).map((f) => {
    const fb = getLiveBounds(f);
    return {
      left: fb.left,
      right: fb.left + Math.min(fb.width, 360),
      top: fb.top - 12,
      bottom: fb.top + 42,
      frameTop: fb.top,
    };
  });

  for (const item of boundItems) {
    const resolved = resolveBoundArrowGeometry(item, offsetById.get(item.element_id) || 0);
    if (!resolved) continue; // Missing endpoint falls back to elementsLayer

    state.connectorBounds.set(item.element_id, resolved.bounds);
    const k = compKey(item.tile_key, item.range_key);
    const isSelected = state.selectedIds.has(item.element_id);
    const isTraced = Boolean(trace && trace.tracedArrowIds.has(item.element_id));
    const isTraceDimmed = Boolean(trace && !isTraced);
    const dimmed = isTraceDimmed || (!trace && shouldDimElement(item, pinnedTargets));

    const groupAttrs = {
      class: `connector-group element-group${isTraced ? ' status-traced' : ''}${isTraceDimmed ? ' status-dimmed' : ''}${dimmed ? ' dimmed' : ''}`,
      'data-key': k,
      'data-id': item.element_id,
    };
    if (isTraced) groupAttrs.opacity = '0.88';
    else if (isTraceDimmed) groupAttrs.opacity = '0.22';
    const g = el('g', groupAttrs);

    // Fat transparent hit target
    g.appendChild(
      el('path', {
        d: resolved.pathD,
        class: 'connector-hit',
        'stroke-width': 16,
      }),
    );

    const meta = getElementMeta(item) || {};
    const fromTarget = meta.from_id ? getElementById(meta.from_id) : null;
    const toTarget = meta.to_id ? getElementById(meta.to_id) : null;
    const fromStatus = fromTarget && isCardElement(fromTarget) ? getElementMeta(fromTarget)?.status : null;
    const toStatus = toTarget && isCardElement(toTarget) ? getElementMeta(toTarget)?.status : null;
    const worstEndpointStatus =
      fromStatus === 'degraded' || toStatus === 'degraded'
        ? 'degraded'
        : fromStatus === 'warn' || toStatus === 'warn'
          ? 'warn'
          : null;
    const connectedToSelected =
      (fromTarget && state.selectedIds.has(fromTarget.element_id)) ||
      (toTarget && state.selectedIds.has(toTarget.element_id)) ||
      (meta.from_id && state.selectedIds.has(meta.from_id)) ||
      (meta.to_id && state.selectedIds.has(meta.to_id));
    const lowerStroke = String(resolved.stroke || '').toLowerCase();
    const isDefaultBlue = lowerStroke === '#60a5fa' || lowerStroke === '#38bdf8' || !lowerStroke;

    let strokeColor = resolved.stroke;
    if (isSelected || connectedToSelected) {
      strokeColor = isLight ? '#16a34a' : '#a3e635';
    } else if (isTraced && trace) {
      strokeColor = getFilterAccentColor(trace.filter, isLight);
    } else if (state.lens === 'status' && worstEndpointStatus === 'degraded') {
      strokeColor = isLight ? '#e11d48' : '#f43f5e';
    } else if (state.lens === 'status' && worstEndpointStatus === 'warn') {
      strokeColor = isLight ? '#d97706' : '#f59e0b';
    } else if (isDefaultBlue) {
      strokeColor = isLight ? '#9ca3af' : '#4b505c';
    }

    const pathAttrs = {
      d: resolved.pathD,
      fill: 'none',
      stroke: strokeColor,
      'stroke-width':
        isSelected || connectedToSelected || isTraced
          ? Math.max(2.4, resolved.sw + 0.45)
          : Math.max(1.6, resolved.sw - 0.3),
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      class: `connector-path${isTraced ? ' traced' : ''}`,
    };
    if (resolved.dashed) pathAttrs['stroke-dasharray'] = '6 5';
    if (resolved.arrow) pathAttrs['marker-end'] = 'url(#vp-arrow)';
    g.appendChild(el('path', pathAttrs));

    // Optional label pill at longest middle segment midpoint (avoiding frame headers & endpoints)
    if (resolved.label) {
      const labelText = truncateText(resolved.label, 36);
      const pillW = Math.max(38, Math.round(labelText.length * 6.7 + 16));
      const pillH = 20;
      const endpointBoxes = [];
      if (fromTarget) endpointBoxes.push(getLiveBounds(fromTarget));
      if (toTarget) endpointBoxes.push(getLiveBounds(toTarget));
      const labelPos = adjustConnectorLabelPosition(
        resolved.labelX,
        resolved.labelY,
        pillW,
        pillH,
        frameHeaderRects,
        endpointBoxes,
      );
      g.appendChild(
        el('rect', {
          x: labelPos.x - pillW / 2,
          y: labelPos.y - pillH / 2,
          width: pillW,
          height: pillH,
          rx: 6,
          fill: isLight ? '#ffffff' : '#191d23',
          stroke: isSelected
            ? (isLight ? '#141417' : '#a3e635')
            : isTraced
              ? strokeColor
              : isLight
                ? 'rgba(15, 23, 42, 0.16)'
                : 'rgba(255, 255, 255, 0.14)',
          'stroke-width': isTraced ? 1.25 : 1,
        }),
      );
      const txt = el('text', {
        x: labelPos.x,
        y: labelPos.y + 3.8,
        'text-anchor': 'middle',
        fill: isLight ? '#334155' : '#cbd5e1',
        'font-size': 10.5,
        'font-family': 'ui-monospace, "SF Mono", Menlo, monospace',
        'font-weight': '600',
      });
      txt.textContent = labelText;
      g.appendChild(txt);
    }

    connectorsLayer.appendChild(g);
  }
}

function resolvePinCenter(pin) {
  const liveOverride = pin?.element_id ? state.livePinCenters.get(pin.element_id) : null;
  if (liveOverride) {
    return liveOverride;
  }
  const meta = getElementMeta(pin) || {};
  if (meta.target_id) {
    const target = getElementById(meta.target_id);
    if (target && !state.muted.has(target.created_by)) {
      const tb = getLiveBounds(target);
      const rx = Number.isFinite(Number(meta.rel_x)) ? Number(meta.rel_x) : tb.width - 8;
      const ry = Number.isFinite(Number(meta.rel_y)) ? Number(meta.rel_y) : -8;
      return { cx: tb.left + rx, cy: tb.top + ry, target };
    }
  }
  const b = getLiveBounds(pin);
  return { cx: b.left + (b.width || 32) / 2, cy: b.top + (b.height || 32) / 2, target: null };
}

function recomputePinNumbers() {
  state.pinNumbers.clear();
  const pins = visibleElementsOrdered().filter(isPinElement);
  pins.forEach((pin, idx) => {
    state.pinNumbers.set(pin.element_id, idx + 1);
  });
}

function renderPins() {
  pinsLayer.replaceChildren();
  recomputePinNumbers();

  const ordered = activeCanvasElements();
  const pins = ordered.filter(isPinElement);

  for (const pin of pins) {
    const meta = getElementMeta(pin) || {};
    const { cx, cy } = resolvePinCenter(pin);
    const num = state.pinNumbers.get(pin.element_id) || 1;
    const resolved = isPinResolved(pin);
    const active = state.selectedIds.has(pin.element_id);
    const k = compKey(pin.tile_key, pin.range_key);

    const g = el('g', {
      class: 'pin-group element-group',
      transform: `translate(${cx} ${cy})`,
      'data-key': k,
      'data-id': pin.element_id,
    });

    // Subtle soft halo in Reviews lens or when active
    if (active || (state.lens === 'reviews' && !resolved)) {
      g.appendChild(
        el('rect', {
          x: -17,
          y: -17,
          width: 34,
          height: 34,
          rx: 10,
          fill: hexToRgba(resolved ? '#a3e635' : meta.color || '#a78bfa', 0.22),
        }),
      );
    }

    // Kinetic square-rounded pin badge (24x24, rx=7)
    const rectAttrs = {
      x: -12,
      y: -12,
      width: 24,
      height: 24,
      rx: 7,
      class: `pin-circle${resolved ? ' resolved' : ''}${active ? ' active' : ''}`,
    };
    if (!resolved && meta.color && meta.color !== '#8b5cf6' && meta.color !== '#a78bfa') {
      rectAttrs.fill = meta.color;
    }
    g.appendChild(el('rect', rectAttrs));

    const txt = el('text', {
      x: 0,
      y: 4,
      'text-anchor': 'middle',
      class: `pin-num-text${resolved ? ' resolved' : ''}`,
    });
    txt.textContent = resolved ? '✓' : String(num);
    g.appendChild(txt);

    // Reply count pill if replies exist
    const replyCount = Array.isArray(meta.replies) ? meta.replies.length : 0;
    if (replyCount > 0) {
      g.appendChild(
        el('circle', {
          cx: 11,
          cy: -10,
          r: 6.5,
          fill: state.theme === 'light' ? '#14171c' : '#f1f5f9',
          stroke: state.theme === 'light' ? '#f8f7f3' : '#111316',
          'stroke-width': 1.5,
        }),
      );
      const rTxt = el('text', {
        x: 11,
        y: -7.2,
        'text-anchor': 'middle',
        fill: state.theme === 'light' ? '#ffffff' : '#111316',
        'font-size': 8.5,
        'font-family': 'ui-monospace, monospace',
        'font-weight': '700',
        'pointer-events': 'none',
      });
      rTxt.textContent = String(replyCount);
      g.appendChild(rTxt);
    }

    pinsLayer.appendChild(g);
  }
}

// ============================================================================
// MAIN ELEMENT & OVERLAY RENDERERS
// ============================================================================

function renderElementContent(item, g, w, h, impactRole = null) {
  const meta = getElementMeta(item);
  if (isFrameElement(item)) {
    renderFrameVisual(item, g, meta, w, h);
    return;
  }
  if (isCardElement(item)) {
    g.appendChild(el('rect', { x: -6, y: -6, width: w + 12, height: h + 12, class: 'element-hit' }));
    renderCardVisual(item, g, meta, w, h, impactRole);
    return;
  }
  if (isStickyElement(item)) {
    g.appendChild(el('rect', { x: -6, y: -6, width: w + 12, height: h + 12, class: 'element-hit' }));
    renderStickyVisual(item, g, meta, w, h);
    return;
  }

  g.appendChild(el('rect', { x: -6, y: -6, width: w + 12, height: h + 12, class: 'element-hit' }));
  for (const p of item.primitives ?? []) {
    const node = renderPrimitive(p);
    if (node) g.appendChild(node);
  }
}

function renderElements() {
  framesLayer.replaceChildren();
  elementsLayer.replaceChildren();

  const ordered = activeCanvasElements();
  const pinnedTargets = computePinnedTargetIds(ordered);
  const impactTrace = computeStatusImpactTrace(ordered);

  // Render connectors first so we know which bound arrows resolved live
  renderConnectors(impactTrace);

  // Determine which frames enclose any matched/neighbor card when status filter is active
  const activeImpactIds = impactTrace
    ? new Set([...impactTrace.matchedCardIds, ...impactTrace.neighborCardIds])
    : null;

  for (const item of ordered) {
    if (isPinElement(item)) continue;
    if (isBoundArrow(item) && state.connectorBounds.has(item.element_id)) continue;

    const k = compKey(item.tile_key, item.range_key);
    const frame = isFrameElement(item);
    const lb = getLiveBounds(item);

    let impactRole = null;
    let extraClass = '';
    let explicitOpacity = null;

    if (impactTrace) {
      if (isCardElement(item)) {
        if (impactTrace.matchedCardIds.has(item.element_id)) {
          impactRole = 'spotlight';
          extraClass = ' status-spotlight';
          explicitOpacity = '1';
        } else if (impactTrace.neighborCardIds.has(item.element_id)) {
          impactRole = 'neighbor';
          extraClass = ' status-neighbor';
          explicitOpacity = '0.88';
        } else {
          impactRole = 'dimmed';
          extraClass = ' status-dimmed dimmed';
          explicitOpacity = '0.22';
        }
      } else if (frame) {
        let containsImpact = false;
        for (const tid of activeImpactIds) {
          const target = state.elementsById.get(tid);
          if (!target) continue;
          const tb = getLiveBounds(target);
          if (tb.cx >= lb.left && tb.cx <= lb.right && tb.cy >= lb.top && tb.cy <= lb.bottom) {
            containsImpact = true;
            break;
          }
        }
        if (!containsImpact) {
          extraClass = ' status-dimmed';
          explicitOpacity = '0.45';
        }
      } else {
        extraClass = ' status-dimmed dimmed';
        explicitOpacity = '0.22';
      }
    } else if (shouldDimElement(item, pinnedTargets)) {
      extraClass = ' dimmed';
    }

    const groupAttrs = {
      class: `${frame ? 'element-group frame-group' : 'element-group'}${extraClass}`,
      transform: `translate(${lb.left} ${lb.top})`,
      'data-key': k,
      'data-id': item.element_id,
    };
    if (explicitOpacity !== null) groupAttrs.opacity = explicitOpacity;

    const g = el('g', groupAttrs);

    renderElementContent(item, g, lb.width, lb.height, impactRole);
    if (frame) {
      framesLayer.appendChild(g);
    } else {
      elementsLayer.appendChild(g);
    }
  }

  renderPins();
  renderPending();
  renderDiffHighlights();
  renderLiveStatusSummary();
  renderSelection();
  renderMinimap();
  renderAuthorsSummary();
  renderOutlineRail();
  renderReviewsDrawer();
  renderBlueprintActivity();
  if (!state.railCollapsed && state.railTab === 'blueprint' && !state.blueprintDirty) {
    syncBlueprintFromCanvas(false);
  }
  updateCounts();
}

function renderAll() {
  renderTileGrid();
  renderElements();
  renderDraft();
}

function renderPending() {
  pendingLayer.replaceChildren();
  for (const prop of state.pending.values()) {
    const item = prop.element;
    if (!item) continue;

    if (isPinElement(item)) {
      const { cx, cy } = resolvePinCenter(item);
      const g = el('g', { transform: `translate(${cx} ${cy})` });
      g.appendChild(el('circle', { cx: 0, cy: 0, r: 13, class: 'pin-circle pending' }));
      const txt = el('text', { x: 0, y: 4, 'text-anchor': 'middle', class: 'pin-num-text' });
      txt.textContent = '…';
      g.appendChild(txt);
      pendingLayer.appendChild(g);
      continue;
    }

    const g = el('g', {
      transform: `translate(${item.bounds_left} ${item.bounds_top})`,
      opacity: prop.action === 'delete' ? '0.4' : '0.88',
    });

    renderElementContent(item, g, item.bounds_width, item.bounds_height);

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
        : prop.action === 'replace' || prop.action === 'update'
          ? 'PENDING EDIT…'
          : 'PENDING PROPOSAL…';
    g.appendChild(badge);
    pendingLayer.appendChild(g);
  }
}

function spawnBloom(item, showAuthorTag = true) {
  if (!item) return;
  const color = authorColor(item.created_by);
  let x = item.bounds_left;
  let y = item.bounds_top;
  let w = item.bounds_width;
  let h = item.bounds_height;

  if (isPinElement(item)) {
    const pc = resolvePinCenter(item);
    x = pc.cx - 16;
    y = pc.cy - 16;
    w = 32;
    h = 32;
  } else if (isBoundArrow(item) && state.connectorBounds.has(item.element_id)) {
    const cb = state.connectorBounds.get(item.element_id);
    x = cb.left;
    y = cb.top;
    w = cb.width;
    h = cb.height;
  }

  const g = el('g', { transform: `translate(${x} ${y})` });
  g.appendChild(
    el('rect', {
      x: -8,
      y: -8,
      width: Math.max(16, w) + 16,
      height: Math.max(16, h) + 16,
      rx: 12,
      stroke: color,
      class: 'bloom-ring',
    }),
  );
  if (showAuthorTag) {
    const tag = el('text', {
      x: Math.max(16, w) / 2,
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

// ============================================================================
// SELECTION OVERLAY, 4-CORNER RESIZE HANDLES, CONTEXTUAL BAR & INSPECTOR
// ============================================================================

function getDisplayBoundsForItem(item) {
  if (isPinElement(item)) {
    const pc = resolvePinCenter(item);
    return {
      left: pc.cx - 15,
      top: pc.cy - 15,
      right: pc.cx + 15,
      bottom: pc.cy + 15,
      width: 30,
      height: 30,
      cx: pc.cx,
      cy: pc.cy,
    };
  }
  if (isBoundArrow(item) && state.connectorBounds.has(item.element_id)) {
    return state.connectorBounds.get(item.element_id);
  }
  return getLiveBounds(item);
}

function getUnionBounds(items) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const item of items) {
    const b = getDisplayBoundsForItem(item);
    minX = Math.min(minX, b.left);
    minY = Math.min(minY, b.top);
    maxX = Math.max(maxX, b.right);
    maxY = Math.max(maxY, b.bottom);
  }
  if (!Number.isFinite(minX)) return null;
  return {
    left: minX,
    top: minY,
    right: maxX,
    bottom: maxY,
    width: maxX - minX,
    height: maxY - minY,
    cx: (minX + maxX) / 2,
    cy: (minY + maxY) / 2,
  };
}

function renderSelectionOverlay() {
  selectionLayer.replaceChildren();
  const selected = getSelectedElements();
  if (selected.length === 0) return;

  const pad = 6;

  if (selected.length === 1) {
    const item = selected[0];
    const b = getDisplayBoundsForItem(item);
    selectionLayer.appendChild(
      el('rect', {
        id: 'selection-box-rect',
        x: b.left - pad,
        y: b.top - pad,
        width: b.width + pad * 2,
        height: b.height + pad * 2,
        rx: isPinElement(item) ? 18 : 10,
        class: 'selection-box',
      }),
    );

    // 4-Corner Resize Handles for card, sticky, frame
    if (isResizableBlock(item) && canMutate() && !state.replayActive && !state.presenting) {
      const hs = Math.max(7, Math.min(13, 9 / state.zoom));
      const half = hs / 2;
      const corners = [
        { id: 'nw', x: b.left - pad, y: b.top - pad },
        { id: 'ne', x: b.right + pad, y: b.top - pad },
        { id: 'sw', x: b.left - pad, y: b.bottom + pad },
        { id: 'se', x: b.right + pad, y: b.bottom + pad },
      ];
      for (const c of corners) {
        selectionLayer.appendChild(
          el('rect', {
            x: c.x - half,
            y: c.y - half,
            width: hs,
            height: hs,
            rx: 2,
            class: `resize-handle ${c.id}`,
            'data-handle': c.id,
          }),
        );
      }
    }
    return;
  }

  // Multi-selection: per-item crisp outlines + union dashed group box
  for (const item of selected) {
    const b = getDisplayBoundsForItem(item);
    selectionLayer.appendChild(
      el('rect', {
        x: b.left - 4,
        y: b.top - 4,
        width: b.width + 8,
        height: b.height + 8,
        rx: 9,
        class: 'selection-box',
      }),
    );
  }
  const union = getUnionBounds(selected);
  if (union) {
    selectionLayer.appendChild(
      el('rect', {
        x: union.left - 10,
        y: union.top - 10,
        width: union.width + 20,
        height: union.height + 20,
        rx: 12,
        class: 'selection-box-multi',
      }),
    );
  }
}

function closeSelMorePopover() {
  if (selMorePopover) selMorePopover.classList.add('hidden');
  if (selMoreBtn) {
    selMoreBtn.classList.remove('active');
    selMoreBtn.setAttribute('aria-expanded', 'false');
  }
  reactPopover?.classList.add('hidden');
}

function closeShapesFlyout() {
  if (shapesFlyout) shapesFlyout.classList.add('hidden');
  if (toolShapesBtn) {
    toolShapesBtn.setAttribute('aria-expanded', 'false');
    toolShapesBtn.classList.remove('open');
  }
}

function positionSelectionBar() {
  if (!selectionBar) return;
  const selected = getSelectedElements();
  const hide =
    selected.length === 0 ||
    state.presenting ||
    state.replayActive ||
    state.isPanning ||
    Boolean(state.dragging?.moved) ||
    Boolean(state.resizing) ||
    Boolean(state.marquee?.moved);

  if (hide) {
    selectionBar.classList.add('hidden');
    closeSelMorePopover();
    return;
  }

  const union = getUnionBounds(selected);
  if (!union) {
    selectionBar.classList.add('hidden');
    closeSelMorePopover();
    return;
  }

  selectionBar.classList.remove('hidden');
  const vpRect = viewport.getBoundingClientRect();
  const topCenter = worldToViewportPx(union.cx, union.top);
  const botCenter = worldToViewportPx(union.cx, union.bottom);

  const barW = selectionBar.offsetWidth || 320;
  const barH = selectionBar.offsetHeight || 36;
  const margin = 12;
  const halfW = barW / 2;
  const minX = Math.min(vpRect.width / 2, halfW + margin);
  const maxX = Math.max(vpRect.width / 2, vpRect.width - halfW - margin);
  const clampedX = Math.max(minX, Math.min(maxX, topCenter.x));

  const topSafeMin =
    (liveStatusBar && !liveStatusBar.classList.contains('hidden')) ||
    (statusBanner && !statusBanner.classList.contains('hidden'))
      ? 54
      : 14;
  const bottomDockReserve = 76;
  const aboveY = topCenter.y - 14;

  if (aboveY - barH >= topSafeMin) {
    const clampedTop = Math.max(topSafeMin + barH, Math.min(vpRect.height - bottomDockReserve, aboveY));
    selectionBar.style.left = `${Math.round(clampedX)}px`;
    selectionBar.style.top = `${Math.round(clampedTop)}px`;
    selectionBar.style.transform = 'translate(-50%, -100%)';
  } else {
    const belowY = botCenter.y + 14;
    const clampedTop = Math.max(topSafeMin, Math.min(vpRect.height - bottomDockReserve - barH, belowY));
    selectionBar.style.left = `${Math.round(clampedX)}px`;
    selectionBar.style.top = `${Math.round(clampedTop)}px`;
    selectionBar.style.transform = 'translate(-50%, 0)';
  }
}

function updateSelectionBarContent() {
  if (!selectionBar) return;
  const selected = getSelectedElements();
  if (selected.length === 0) {
    selectionBar.classList.add('hidden');
    closeSelMorePopover();
    return;
  }

  const primary = selected.length === 1 ? selected[0] : null;
  const primaryMeta = primary ? getElementMeta(primary) : null;
  const writable = canMutate();

  // Color dots (lives inside #sel-more-popover in compact bar)
  if (selColors) {
    selColors.replaceChildren();
    const colorable = selected.filter(isEditableBlock);
    if (writable && colorable.length > 0) {
      const paletteColors =
        primary && isStickyElement(primary)
          ? modals.STICKY_COLORS
          : primary && isPinElement(primary)
            ? modals.PIN_COLORS
            : modals.BLOCK_COLORS;
      const currentColor = String(primaryMeta?.color || '').toLowerCase();
      for (const c of paletteColors) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `sel-color-dot${c.hex.toLowerCase() === currentColor ? ' active' : ''}`;
        btn.style.background = c.hex;
        btn.title = c.name;
        btn.addEventListener('click', () => {
          closeSelMorePopover();
          void patchSelectionColor(c.hex);
        });
        selColors.appendChild(btn);
      }
      selColors.classList.remove('hidden');
    } else {
      selColors.classList.add('hidden');
    }
  }

  // Card status + metric controls
  const isSingleCard = Boolean(primary && isCardElement(primary));
  selCardControls?.classList.toggle('hidden', !isSingleCard || !writable);
  if (isSingleCard) {
    const st = CARD_STATUS_META[resolveCardStatusMetaKey(primaryMeta?.status)] || CARD_STATUS_META.healthy;
    if (selStatusDot) selStatusDot.style.background = st.dot;
    if (selStatusLabel) selStatusLabel.textContent = st.label;
  }
  if (selMetricBtn) {
    selMetricBtn.classList.toggle('hidden', !isSingleCard || !writable);
    selMetricBtn.textContent = primaryMeta?.metric ? 'Edit Metric' : '+ Metric';
  }

  // One-click drill-down URL button (also available on read-only replicas)
  const cardUrl = isSingleCard ? safeExternalUrl(primaryMeta?.url) : '';
  if (selOpenUrl) {
    if (cardUrl) {
      selOpenUrl.href = cardUrl;
      selOpenUrl.title = `Open ${cardUrl}`;
      selOpenUrl.classList.remove('hidden');
    } else {
      selOpenUrl.removeAttribute('href');
      selOpenUrl.title = 'Open linked URL';
      selOpenUrl.classList.add('hidden');
    }
  }

  // Connect & Pin buttons
  const canConnectFrom = Boolean(
    primary && writable && !isPinElement(primary) && !isArrowElement(primary) && !isFrameElement(primary),
  );
  selConnectBtn?.classList.toggle('hidden', !canConnectFrom);
  selConnectBtn?.classList.toggle('active', Boolean(primary && state.connectFromId === primary.element_id));

  const canAttachPin = Boolean(
    primary && writable && !isPinElement(primary) && !isArrowElement(primary) && !isFrameElement(primary),
  );
  selPinBtn?.classList.toggle('hidden', !canAttachPin);

  // Reactions / Frame Rubber-Stamp Sign-Off (Cards, Stickies & Frames)
  const canReact = Boolean(
    primary && writable && (isCardElement(primary) || isStickyElement(primary) || isFrameElement(primary)),
  );
  selReactBtn?.parentElement?.classList.toggle('hidden', !canReact);
  if (canReact && selReactBtn) {
    selReactBtn.title = isFrameElement(primary)
      ? 'Add ✓ Approved rubber stamp or reaction to frame'
      : 'Add micro-reaction';
  }
  if (!canReact) reactPopover?.classList.add('hidden');

  // Edit / Dup / SVG / Del / Inspect
  selEditBtn?.classList.toggle('hidden', !(primary && isEditableBlock(primary) && writable));
  selDupBtn?.classList.toggle('hidden', !writable);
  selDelBtn?.classList.toggle('hidden', !writable);
  if (selDelBtn) selDelBtn.textContent = selected.length > 1 ? `Delete (${selected.length})` : 'Delete';
  if (selSvgBtn) selSvgBtn.textContent = primary && isFrameElement(primary) ? 'Frame SVG' : 'Copy SVG';
  selInspectBtn?.classList.toggle('hidden', !primary);
  selInspectBtn?.classList.toggle('active', Boolean(primary && state.inspectorOpen));

  // Hide orphan/adjacent separators cleanly
  let prevWasVisibleItem = false;
  let lastVisibleSep = null;
  for (const child of selectionBar.children) {
    if (child.classList.contains('bar-sep')) {
      if (prevWasVisibleItem) {
        child.classList.remove('hidden');
        lastVisibleSep = child;
        prevWasVisibleItem = false;
      } else {
        child.classList.add('hidden');
      }
    } else if (!child.classList.contains('hidden')) {
      prevWasVisibleItem = true;
      lastVisibleSep = null;
    }
  }
  if (lastVisibleSep) lastVisibleSep.classList.add('hidden');

  positionSelectionBar();
}

function updateInspector() {
  const primary = getPrimarySelected();
  if (!primary || !state.inspectorOpen || state.presenting) {
    inspector?.classList.add('hidden');
    selInspectBtn?.classList.remove('active');
    return;
  }

  helpPopover?.classList.add('hidden');
  inspector?.classList.remove('hidden');
  selInspectBtn?.classList.add('active');

  const meta = getElementMeta(primary);
  const frame = isFrameElement(primary);
  const isCard = isCardElement(primary);
  const writable = canMutate();
  const displayKind = meta?.block || primary.element_kind;

  const setText = (id, val) => {
    const node = document.getElementById(id);
    if (node) node.textContent = val;
  };

  setText('insp-kind', displayKind);
  setText('insp-size', formatBytes(primary.byte_size));
  setText('insp-title', getElementDisplayLabel(primary) || `${displayKind} (${primary.primitives.length} ops)`);

  // Subtitle / summary line
  const inspSubtitle = document.getElementById('insp-subtitle');
  if (inspSubtitle) {
    const subText = meta?.subtitle || (isStickyElement(primary) ? meta?.body || '' : '');
    if (subText) {
      inspSubtitle.textContent = subText;
      inspSubtitle.classList.remove('hidden');
    } else {
      inspSubtitle.textContent = '';
      inspSubtitle.classList.add('hidden');
    }
  }

  // Interactive Health Status pills (Service Cards)
  const inspStatusSection = document.getElementById('insp-status-section');
  const inspStatusPills = document.getElementById('insp-status-pills');
  if (inspStatusSection && inspStatusPills) {
    inspStatusSection.classList.toggle('hidden', !isCard);
    if (isCard) {
      inspStatusPills.replaceChildren();
      const curStatus = resolveCardStatusMetaKey(meta?.status);
      for (const stId of CARD_STATUS_ORDER) {
        const st = CARD_STATUS_META[stId];
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `insp-status-pill status-pill-btn ${stId}${curStatus === stId ? ' active' : ''}`;
        btn.dataset.status = stId;
        btn.disabled = !writable;
        btn.title = writable ? `Set status to ${st.label}` : `Status: ${st.label}`;
        const dot = document.createElement('span');
        dot.className = 'status-pill-dot';
        dot.style.background = st.dot;
        const lbl = document.createElement('span');
        lbl.textContent = st.label;
        btn.appendChild(dot);
        btn.appendChild(lbl);
        if (writable) {
          btn.addEventListener('click', () => {
            if (curStatus === stId) return;
            void patchElementBlock(primary, { status: stId }, `Status → ${st.label}`);
          });
        }
        inspStatusPills.appendChild(btn);
      }
    }
  }

  // Live Metric section (Service Cards)
  const inspMetricSection = document.getElementById('insp-metric-section');
  const inspMetricValue = document.getElementById('insp-metric-value');
  const inspMetricEdit = document.getElementById('insp-metric-edit');
  if (inspMetricSection) {
    inspMetricSection.classList.toggle('hidden', !isCard);
    if (isCard) {
      const metricStr = String(meta?.metric || '').trim();
      if (inspMetricValue) {
        inspMetricValue.textContent = metricStr || 'No metric set';
        inspMetricValue.classList.toggle('muted-hint', !metricStr);
      }
      if (inspMetricEdit) {
        inspMetricEdit.classList.toggle('hidden', !writable);
        inspMetricEdit.disabled = !writable;
      }
    }
  }

  // External Link section (Service Cards)
  const safeUrl = isCard ? safeExternalUrl(meta?.url) : '';
  const inspLinkSection = document.getElementById('insp-link-section');
  const inspLinkAnchor = document.getElementById('insp-link-anchor');
  if (inspLinkSection && inspLinkAnchor) {
    if (safeUrl) {
      inspLinkAnchor.href = safeUrl;
      inspLinkAnchor.textContent = `${safeUrl.replace(/^https?:\/\//i, '')} ↗`;
      inspLinkAnchor.title = safeUrl;
      inspLinkSection.classList.remove('hidden');
    } else {
      inspLinkAnchor.removeAttribute('href');
      inspLinkAnchor.textContent = '';
      inspLinkAnchor.title = '';
      inspLinkSection.classList.add('hidden');
    }
  }

  // Upstream / Downstream Connections & Impact section
  const inspConnectionsSection = document.getElementById('insp-connections-section');
  const inspIncomingWrap = document.getElementById('insp-incoming-wrap');
  const inspIncomingList = document.getElementById('insp-incoming-list');
  const inspOutgoingWrap = document.getElementById('insp-outgoing-wrap');
  const inspOutgoingList = document.getElementById('insp-outgoing-list');
  if (inspConnectionsSection && (inspIncomingList || inspOutgoingList)) {
    const incoming = [];
    const outgoing = [];
    if (!isArrowElement(primary) && !isPinElement(primary) && !frame) {
      for (const cand of visibleElementsOrdered()) {
        if (!isBoundArrow(cand)) continue;
        const am = getElementMeta(cand);
        if (!am) continue;
        const fromEl = am.from_id ? getElementById(am.from_id) : null;
        const toEl = am.to_id ? getElementById(am.to_id) : null;
        if (toEl && toEl.element_id === primary.element_id && fromEl && fromEl.element_id !== primary.element_id) {
          incoming.push({ target: fromEl, label: am.label || '' });
        }
        if (fromEl && fromEl.element_id === primary.element_id && toEl && toEl.element_id !== primary.element_id) {
          outgoing.push({ target: toEl, label: am.label || '' });
        }
      }
    }
    const hasConnections = incoming.length > 0 || outgoing.length > 0;
    inspConnectionsSection.classList.toggle('hidden', !hasConnections);

    const renderConnList = (wrapEl, listEl, entries, arrowSym) => {
      if (!listEl) return;
      listEl.replaceChildren();
      const groupWrap = wrapEl || listEl.closest?.('.insp-conn-group');
      groupWrap?.classList.toggle('hidden', entries.length === 0);
      for (const entry of entries) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'insp-conn-chip';
        const targetTitle = getElementDisplayLabel(entry.target);
        const nameSpan = document.createElement('span');
        nameSpan.textContent = `${arrowSym} ${targetTitle}`;
        chip.appendChild(nameSpan);
        if (entry.label) {
          const lblSpan = document.createElement('span');
          lblSpan.className = 'insp-conn-label';
          lblSpan.textContent = `· ${entry.label}`;
          chip.appendChild(lblSpan);
        }
        chip.title = `Select and pan to ${targetTitle}`;
        chip.addEventListener('click', () => {
          state.inspectorClosedId = null;
          jumpToElement(entry.target);
          if (state.inspectorOpen) updateInspector();
        });
        listEl.appendChild(chip);
      }
    };
    renderConnList(inspIncomingWrap, inspIncomingList, incoming, '←');
    renderConnList(inspOutgoingWrap, inspOutgoingList, outgoing, '→');
  }

  // Review Pins summary & quick add
  const inspPinsSection = document.getElementById('insp-pins-section');
  const inspPinsSummary = document.getElementById('insp-pins-summary');
  const inspAddPin = document.getElementById('insp-add-pin');
  const canAttachPins = !isPinElement(primary) && !isArrowElement(primary) && !frame;
  if (inspPinsSection) {
    inspPinsSection.classList.toggle('hidden', !canAttachPins);
    if (canAttachPins) {
      const attached = visibleElementsOrdered().filter((it) => {
        if (!isPinElement(it)) return false;
        const pm = getElementMeta(it);
        if (!pm?.target_id) return false;
        const tgt = getElementById(pm.target_id);
        return tgt?.element_id === primary.element_id || String(pm.target_id) === primary.element_id;
      });
      const openCount = attached.filter((p) => !isPinResolved(p)).length;
      if (inspPinsSummary) {
        inspPinsSummary.textContent =
          attached.length === 0
            ? '0 review pins'
            : `${openCount} open · ${attached.length} review pin${attached.length === 1 ? '' : 's'}`;
      }
      if (inspAddPin) {
        inspAddPin.disabled = !writable;
      }
    }
  }

  // Accent color swatches
  const inspColorsSection = document.getElementById('insp-colors-section');
  const inspColors = document.getElementById('insp-colors');
  const canColor = writable && isEditableBlock(primary);
  if (inspColorsSection && inspColors) {
    inspColorsSection.classList.toggle('hidden', !canColor);
    if (canColor) {
      inspColors.replaceChildren();
      const paletteColors = isStickyElement(primary)
        ? modals.STICKY_COLORS
        : isPinElement(primary)
          ? modals.PIN_COLORS
          : modals.BLOCK_COLORS;
      const curColor = String(meta?.color || '').toLowerCase();
      for (const c of paletteColors) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `sel-color-dot${c.hex.toLowerCase() === curColor ? ' active' : ''}`;
        btn.style.background = c.hex;
        btn.title = c.name;
        btn.addEventListener('click', () => {
          void patchElementBlock(primary, { color: c.hex }, 'Recolored');
        });
        inspColors.appendChild(btn);
      }
    }
  }

  // LastDB Record & Provenance metadata (inside #insp-record-details)
  const isMe = state.info && primary.created_by && primary.created_by === state.info.user_hash;
  const avatarEl = document.getElementById('insp-author-avatar');
  if (avatarEl) avatarEl.style.background = authorColor(primary.created_by);
  setText('insp-author-name', `${primary.author_label || 'Anonymous'}${isMe ? ' (You)' : ''}`);
  setText('insp-key', shortKey(primary.created_by));
  setText('insp-tile', primary.tile_key);
  setText('insp-range', shortKey(primary.range_key));
  const lb = getLiveBounds(primary);
  setText('insp-bounds', `${Math.round(lb.left)}, ${Math.round(lb.top)} · ${Math.round(lb.width)}×${Math.round(lb.height)}`);
  setText('insp-time', primary.created_ms ? new Date(primary.created_ms).toLocaleTimeString() : '—');

  const urlRow = document.getElementById('insp-url-row');
  const urlLink = document.getElementById('insp-url');
  if (urlRow && urlLink) {
    if (safeUrl) {
      urlLink.href = safeUrl;
      urlLink.textContent = `${safeUrl.replace(/^https?:\/\//i, '')} ↗`;
      urlLink.title = safeUrl;
      urlRow.classList.remove('hidden');
    } else {
      urlLink.removeAttribute('href');
      urlLink.textContent = '';
      urlLink.title = '';
      urlRow.classList.add('hidden');
    }
  }

  const revRow = document.getElementById('insp-revision-row');
  if (revRow) {
    if (primary.revision) {
      setText('insp-revision', shortKey(primary.revision));
      revRow.classList.remove('hidden');
    } else {
      revRow.classList.add('hidden');
    }
  }

  const frameRow = document.getElementById('insp-frame-row');
  if (frameRow) {
    if (frame) {
      const insideCount = Math.max(0, getItemsForFrame(primary, visibleElementsOrdered()).length - 1);
      setText('insp-frame-count', `${insideCount} element${insideCount === 1 ? '' : 's'}`);
      frameRow.classList.remove('hidden');
    } else {
      frameRow.classList.add('hidden');
    }
  }

  const editBtn = document.getElementById('insp-edit');
  if (editBtn) editBtn.classList.toggle('hidden', !isEditableBlock(primary) || !writable);
  const dupBtn = document.getElementById('insp-duplicate');
  if (dupBtn) dupBtn.disabled = !writable;

  const copySvgBtn = document.getElementById('insp-copy-svg');
  if (copySvgBtn) copySvgBtn.textContent = frame ? 'Frame SVG' : 'Copy SVG';

  const delBtn = document.getElementById('insp-delete');
  if (delBtn) {
    delBtn.disabled = !writable;
    delBtn.textContent = state.info?.role === 'submit' ? 'Propose Delete' : 'Delete Element';
  }

  const muteBtn = document.getElementById('insp-mute');
  if (muteBtn) {
    muteBtn.disabled = !primary.created_by;
    muteBtn.textContent = state.muted.has(primary.created_by) ? 'Unmute Author' : 'Mute Author Locally';
  }
}

let lastRenderedSelectionSig = '';

function renderSelection() {
  // Prune removed or muted IDs
  for (const id of [...state.selectedIds]) {
    const item = state.elementsById.get(id);
    if (!item || state.muted.has(item.created_by)) {
      state.selectedIds.delete(id);
    }
  }
  const sig = [...state.selectedIds].sort().join(',');
  if (sig !== lastRenderedSelectionSig) {
    lastRenderedSelectionSig = sig;
    closeSelMorePopover();
  }
  renderConnectors();
  renderSelectionOverlay();
  updateSelectionBarContent();
  updateInspector();
}

// ============================================================================
// GUIDES LAYER (ALIGNMENT SNAP GUIDES, MARQUEE BOX, MAGNETIC PORTS)
// ============================================================================

function renderGuides() {
  guidesLayer.replaceChildren();

  // Alignment snap guides during drag
  for (const g of state.snapGuides) {
    if (g.axis === 'x') {
      guidesLayer.appendChild(
        el('line', { x1: g.pos, y1: g.start, x2: g.pos, y2: g.end, class: 'snap-guide-line' }),
      );
    } else {
      guidesLayer.appendChild(
        el('line', { x1: g.start, y1: g.pos, x2: g.end, y2: g.pos, class: 'snap-guide-line' }),
      );
    }
  }

  // Marquee selection box
  if (state.marquee && state.marquee.moved) {
    const x = Math.min(state.marquee.startWorld.x, state.marquee.curWorld.x);
    const y = Math.min(state.marquee.startWorld.y, state.marquee.curWorld.y);
    const w = Math.abs(state.marquee.curWorld.x - state.marquee.startWorld.x);
    const h = Math.abs(state.marquee.curWorld.y - state.marquee.startWorld.y);
    guidesLayer.appendChild(
      el('rect', { x, y, width: w, height: h, rx: 4, class: 'marquee-box' }),
    );
  }

  // Magnetic port snap indicators when using Arrow tool or Connect mode
  const showPortsFor = [];
  if (state.drawing?.kind === 'arrow') {
    if (state.drawing.startSnap) showPortsFor.push(state.drawing.startSnap);
    if (state.drawing.endSnap) showPortsFor.push(state.drawing.endSnap);
  } else if (state.tool === 'arrow' && canMutate() && state.arrowHoverSnap) {
    showPortsFor.push(state.arrowHoverSnap);
  }

  for (const snap of showPortsFor) {
    const b = getLiveBounds(snap.element);
    // Subtle dots on all 4 ports of hovered card
    for (const side of ['top', 'right', 'bottom', 'left']) {
      const pt = getPortPoint(b, side);
      const isActive = side === snap.port;
      const rInner = Math.max(3, (isActive ? 4.5 : 3) / state.zoom);
      if (isActive) {
        const rOuter = Math.max(7, 10 / state.zoom);
        guidesLayer.appendChild(el('circle', { cx: pt.x, cy: pt.y, r: rOuter, class: 'port-snap-ring' }));
      }
      guidesLayer.appendChild(
        el('circle', {
          cx: pt.x,
          cy: pt.y,
          r: rInner,
          class: 'port-snap-dot',
          opacity: isActive ? 1 : 0.45,
        }),
      );
    }
  }

  // Highlight source element in one-click Connect mode
  if (state.connectFromId) {
    const src = getElementById(state.connectFromId);
    if (src) {
      const b = getLiveBounds(src);
      guidesLayer.appendChild(
        el('rect', {
          x: b.left - 5,
          y: b.top - 5,
          width: b.width + 10,
          height: b.height + 10,
          rx: 13,
          class: 'port-snap-ring',
        }),
      );
    }
  }
}

// ============================================================================
// LEFT RAIL: OUTLINE & LIVING BLUEPRINT
// ============================================================================

function renderOutlineRail() {
  const visible = visibleElementsOrdered();
  const frames = getOrderedFrames();
  const tiles = new Set(visible.map((it) => it.tile_key));
  railStatElements.textContent = String(visible.length);
  railStatTiles.textContent = String(tiles.size);

  outlineFramesList.replaceChildren();
  if (frames.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'rail-empty-hint';
    empty.append('No named frames yet. Press ');
    const kbd = document.createElement('kbd');
    kbd.textContent = 'F';
    empty.appendChild(kbd);
    empty.append(' or click + Frame to structure this canvas.');
    outlineFramesList.appendChild(empty);
    return;
  }

  const openPins = visible.filter((it) => isPinElement(it) && !isPinResolved(it));

  for (const frame of frames) {
    const meta = getElementMeta(frame);
    const title = meta?.title || frame.element_title || 'Untitled Frame';
    const color = meta?.color || '#38bdf8';
    const enclosed = getItemsForFrame(frame, visible);
    const innerCount = Math.max(0, enclosed.length - 1);
    const isActive = state.selectedIds.has(frame.element_id);

    // Count open pins inside frame bounds
    let pinCount = 0;
    for (const pin of openPins) {
      const pc = resolvePinCenter(pin);
      if (
        pc.cx >= frame.bounds_left &&
        pc.cx <= frame.bounds_left + frame.bounds_width &&
        pc.cy >= frame.bounds_top &&
        pc.cy <= frame.bounds_top + frame.bounds_height
      ) {
        pinCount += 1;
      }
    }

    const row = document.createElement('div');
    row.className = `outline-frame-item${isActive ? ' active' : ''}`;
    row.setAttribute('role', 'button');
    row.tabIndex = 0;

    const top = document.createElement('div');
    top.className = 'outline-frame-top';

    const nameWrap = document.createElement('div');
    nameWrap.className = 'outline-frame-name';
    const dot = document.createElement('span');
    dot.className = 'outline-frame-dot';
    dot.style.background = color;
    const nameSpan = document.createElement('span');
    nameSpan.textContent = title;
    nameWrap.appendChild(dot);
    nameWrap.appendChild(nameSpan);

    const actions = document.createElement('div');
    actions.className = 'outline-frame-actions';
    if (pinCount > 0) {
      const pb = document.createElement('span');
      pb.className = 'outline-pin-badge';
      pb.title = `${pinCount} open review pin${pinCount === 1 ? '' : 's'}`;
      pb.textContent = String(pinCount);
      actions.appendChild(pb);
    }

    const svgBtn = document.createElement('button');
    svgBtn.type = 'button';
    svgBtn.className = 'outline-svg-btn';
    svgBtn.textContent = 'SVG';
    svgBtn.title = 'Copy Frame + enclosed items as standalone SVG';
    svgBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void exportItemsAsSvg(enclosed, title, `frame-${title}`, false);
    });
    actions.appendChild(svgBtn);

    top.appendChild(nameWrap);
    top.appendChild(actions);

    const metaRow = document.createElement('div');
    metaRow.className = 'outline-frame-meta mono';
    const countSpan = document.createElement('span');
    countSpan.textContent = `${innerCount} item${innerCount === 1 ? '' : 's'}`;
    metaRow.appendChild(countSpan);
    if (state.tilesOverlay) {
      const tileSpan = document.createElement('span');
      tileSpan.className = 'outline-frame-tile';
      tileSpan.textContent = frame.tile_key;
      metaRow.appendChild(tileSpan);
    }

    row.appendChild(top);
    row.appendChild(metaRow);

    const flyToFrame = () => {
      state.selectedIds = new Set([frame.element_id]);
      renderSelection();
      animateCameraToRect(
        frame.bounds_left,
        frame.bounds_top,
        frame.bounds_width,
        frame.bounds_height,
        90,
      );
      spawnBloom(frame, false);
    };
    row.addEventListener('click', flyToFrame);
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        flyToFrame();
      }
    });

    outlineFramesList.appendChild(row);
  }
}

function syncBlueprintFromCanvas(showStatus = true) {
  const src = exportElementsToMermaid(visibleElementsOrdered());
  bpMermaidInput.value = src;
  state.blueprintDirty = false;
  if (showStatus) {
    const cards = visibleElementsOrdered().filter(isCardElement).length;
    bpStatusLine.textContent = `Synced ${cards} card${cards === 1 ? '' : 's'} from local replica`;
  }
}

async function applyBlueprintToCanvas() {
  if (!canMutate()) {
    toast('Read-only replica: switch to a write or submit node to apply Mermaid blueprints.', 'err');
    return;
  }
  const source = bpMermaidInput.value.trim();
  if (!source) {
    bpStatusLine.textContent = 'Enter a Mermaid flowchart first.';
    bpMermaidInput.focus();
    return;
  }
  btnBpApply.disabled = true;
  bpStatusLine.textContent = 'Generating cards & bound connectors…';
  try {
    const center = getViewportCenterWorld();
    const origin_x = Math.round(center.x - 360);
    const origin_y = Math.round(center.y - 190);
    const res = await fetch('/api/import/mermaid', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source, origin_x, origin_y }),
    });
    const data = await res.json();
    if (!res.ok) {
      bpStatusLine.textContent = data?.error?.message || 'Mermaid import failed.';
      toast(bpStatusLine.textContent, 'err', 4500);
      return;
    }
    state.blueprintDirty = false;
    bpStatusLine.textContent = `Applied ${data.node_count} cards · ${data.edge_count} arrows`;
    await handleMermaidImported(data, { origin_x, origin_y });
  } catch (err) {
    bpStatusLine.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    btnBpApply.disabled = false;
  }
}

function renderBlueprintActivity() {
  const recent = visibleElementsOrdered()
    .slice()
    .sort((a, b) => getElementActivityMs(b) - getElementActivityMs(a))
    .slice(0, 25);

  bpActivityCount.textContent = String(recent.length);
  bpActivityList.replaceChildren();

  if (recent.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'rail-empty-hint';
    empty.textContent = 'Recent creates, edits, and CLI agent updates appear here.';
    bpActivityList.appendChild(empty);
    return;
  }

  for (const item of recent) {
    const meta = getElementMeta(item);
    const kind = meta?.block || item.element_kind || 'element';
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'bp-activity-item';

    const top = document.createElement('div');
    top.className = 'bp-activity-top';

    const author = document.createElement('span');
    author.className = 'bp-activity-author';
    author.style.color = authorColor(item.created_by);
    author.textContent = item.author_label || shortKey(item.created_by);

    const time = document.createElement('span');
    time.className = 'bp-activity-time mono';
    time.textContent = formatRelativeTime(getElementActivityMs(item));

    top.appendChild(author);
    top.appendChild(time);

    const desc = document.createElement('div');
    desc.className = 'bp-activity-desc';
    desc.textContent = `${kind} · ${getElementDisplayLabel(item)}`;

    row.appendChild(top);
    row.appendChild(desc);
    row.addEventListener('click', () => jumpToElement(item));
    bpActivityList.appendChild(row);
  }
}

// ============================================================================
// SPATIAL REVIEW PINS DRAWER
// ============================================================================

function renderReviewsDrawer() {
  recomputePinNumbers();
  const allPins = visibleElementsOrdered().filter(isPinElement);
  const openPins = allPins.filter((p) => !isPinResolved(p));
  const resolvedPins = allPins.filter(isPinResolved);

  // Header Reviews lens badge
  reviewsBadgeCount.textContent = String(openPins.length);
  reviewsBadgeCount.classList.toggle('hidden', openPins.length === 0);

  reviewsDrawerTotal.textContent = String(allPins.length);
  reviewsCountOpen.textContent = String(openPins.length);
  reviewsCountResolved.textContent = String(resolvedPins.length);
  reviewsCountAll.textContent = String(allPins.length);

  // Update active filter tab
  for (const btn of reviewsDrawer.querySelectorAll('.drawer-filter-btn')) {
    const active = btn.dataset.reviewFilter === state.reviewFilter;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  }

  // Role hint tailored to local LastDB grant
  const role = state.info?.role;
  if (role === 'read') {
    reviewsRoleHint.textContent =
      'Read-only replica: view review threads. Switch to a submit or write node to drop pins or reply.';
    reviewsRoleHint.classList.remove('hidden');
  } else if (role === 'submit') {
    reviewsRoleHint.textContent =
      'Contributor (Layer 2 submit): drop pins freely; you can reply to or resolve your own pins. Proposals settle via owner.';
    reviewsRoleHint.classList.remove('hidden');
  } else {
    reviewsRoleHint.classList.add('hidden');
  }
  btnDropPin.disabled = !canMutate();

  if (!state.reviewsDrawerOpen) return;

  reviewsList.replaceChildren();
  const filtered =
    state.reviewFilter === 'open'
      ? openPins
      : state.reviewFilter === 'resolved'
        ? resolvedPins
        : allPins;

  // Also include pending pin proposals at the top when viewing open/all
  const pendingPins =
    state.reviewFilter === 'resolved'
      ? []
      : [...state.pending.values()].filter((p) => p.element && isPinElement(p.element));

  if (filtered.length === 0 && pendingPins.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'rail-empty-hint';
    empty.textContent =
      allPins.length === 0
        ? 'No spatial review pins yet. Press M and click any card or area on the canvas to start a signed review thread.'
        : `No ${state.reviewFilter} review threads.`;
    reviewsList.appendChild(empty);
    return;
  }

  for (const prop of pendingPins) {
    const pin = prop.element;
    const meta = getElementMeta(pin) || {};
    const card = document.createElement('div');
    card.className = 'review-card';

    const head = document.createElement('div');
    head.className = 'review-card-head';
    const authorWrap = document.createElement('div');
    authorWrap.className = 'review-author';
    const badge = document.createElement('span');
    badge.className = 'pin-num-badge';
    badge.textContent = '…';
    const aName = document.createElement('span');
    aName.textContent = pin.author_label || state.info?.node_label || 'You';
    authorWrap.appendChild(badge);
    authorWrap.appendChild(aName);

    const statusPill = document.createElement('span');
    statusPill.className = 'review-status-pill pending';
    statusPill.textContent = 'Pending';
    head.appendChild(authorWrap);
    head.appendChild(statusPill);

    const body = document.createElement('p');
    body.className = 'review-body';
    body.textContent = meta.body || pin.element_title || 'Review pin';

    card.appendChild(head);
    card.appendChild(body);
    reviewsList.appendChild(card);
  }

  for (const pin of filtered) {
    const meta = getElementMeta(pin) || {};
    const num = state.pinNumbers.get(pin.element_id) || 1;
    const resolved = isPinResolved(pin);
    const active = state.selectedIds.has(pin.element_id);
    const { cx, cy, target } = resolvePinCenter(pin);

    const card = document.createElement('div');
    card.className = `review-card${resolved ? ' resolved' : ''}${active ? ' active' : ''}`;
    card.dataset.pinId = pin.element_id;

    const head = document.createElement('div');
    head.className = 'review-card-head';

    const authorWrap = document.createElement('div');
    authorWrap.className = 'review-author';
    const numBadge = document.createElement('span');
    numBadge.className = 'pin-num-badge';
    if (resolved) numBadge.style.background = '#10b981';
    numBadge.textContent = `#${num}`;
    const aName = document.createElement('span');
    aName.textContent = pin.author_label || shortKey(pin.created_by);
    authorWrap.appendChild(numBadge);
    authorWrap.appendChild(aName);

    const statusPill = document.createElement('span');
    statusPill.className = `review-status-pill${resolved ? ' resolved' : ''}`;
    statusPill.textContent = resolved ? 'Resolved' : 'Open';

    head.appendChild(authorWrap);
    head.appendChild(statusPill);
    card.appendChild(head);

    if (target) {
      const targetRow = document.createElement('div');
      targetRow.className = 'review-target mono';
      targetRow.textContent = `↪ ${getElementDisplayLabel(target)}`;
      targetRow.title = 'Jump to anchored card';
      targetRow.addEventListener('click', (e) => {
        e.stopPropagation();
        jumpToElement(target);
      });
      card.appendChild(targetRow);
    }

    const body = document.createElement('p');
    body.className = 'review-body';
    body.textContent = meta.body || pin.element_title || '';
    card.appendChild(body);

    const replies = Array.isArray(meta.replies) ? meta.replies : [];
    if (replies.length > 0) {
      const repliesBox = document.createElement('div');
      repliesBox.className = 'review-replies';
      for (const rep of replies) {
        const repItem = document.createElement('div');
        repItem.className = 'review-reply-item';
        const strong = document.createElement('strong');
        strong.textContent = `${rep.author || 'Collaborator'}: `;
        repItem.appendChild(strong);
        repItem.append(rep.text || '');
        repliesBox.appendChild(repItem);
      }
      card.appendChild(repliesBox);
    }

    if (canMutate()) {
      const form = document.createElement('form');
      form.className = 'review-reply-form';
      form.addEventListener('click', (e) => e.stopPropagation());

      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'review-reply-input';
      input.maxLength = 400;
      input.placeholder = 'Reply to thread…';

      const sendBtn = document.createElement('button');
      sendBtn.type = 'submit';
      sendBtn.className = 'btn btn-secondary btn-xs';
      sendBtn.textContent = 'Reply';

      form.appendChild(input);
      form.appendChild(sendBtn);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const text = input.value.trim();
        if (!text) return;
        sendBtn.disabled = true;
        const ok = await patchElementBlock(pin, { add_reply: { text } }, 'Replied');
        sendBtn.disabled = false;
        if (ok) input.value = '';
      });
      card.appendChild(form);
    }

    const actions = document.createElement('div');
    actions.className = 'review-card-actions';

    const timeSpan = document.createElement('span');
    timeSpan.className = 'muted-hint mono';
    timeSpan.textContent = formatRelativeTime(pin.created_ms);
    actions.appendChild(timeSpan);

    if (canMutate()) {
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = `btn-resolve-kinetic${resolved ? ' reopen' : ''}`;
      toggleBtn.textContent = resolved ? 'Reopen Thread' : '✓ Resolve Pin';
      toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void patchElementBlock(pin, { resolved: !resolved }, resolved ? 'Reopened' : 'Resolved');
      });
      actions.appendChild(toggleBtn);
    }

    card.appendChild(actions);

    card.addEventListener('click', () => {
      state.selectedIds = new Set([pin.element_id]);
      renderSelection();
      focusWorldPoint(cx, cy, state.zoom < 0.75 ? 1 : null);
      spawnBloom(pin, false);
    });

    reviewsList.appendChild(card);
  }
}

// ============================================================================
// ASYNC DIFF DIGEST ("✦ N updates")
// ============================================================================

function seenStorageKeys() {
  const dbId = state.info?.database_id || 'personal';
  return {
    atKey: `vectorplace.seenAt.${dbId}`,
    revKey: `vectorplace.seenRevs.${dbId}`,
  };
}

function saveDiffSeenSnapshot() {
  const { atKey, revKey } = seenStorageKeys();
  const revs = {};
  for (const item of state.elements.values()) {
    if (item.element_id) revs[item.element_id] = item.revision || String(item.created_ms || 0);
  }
  try {
    localStorage.setItem(atKey, String(Date.now()));
    localStorage.setItem(revKey, JSON.stringify(revs));
  } catch {
    // Ignore quota errors.
  }
}

function initDiffDigestForCurrentCanvas() {
  state.unseenChanges.clear();
  const { atKey, revKey } = seenStorageKeys();
  let storedAt = null;
  let storedRevs = null;
  try {
    const rawAt = localStorage.getItem(atKey);
    if (rawAt) storedAt = Number(rawAt);
    const rawRevs = localStorage.getItem(revKey);
    if (rawRevs) storedRevs = JSON.parse(rawRevs);
  } catch {
    storedAt = null;
    storedRevs = null;
  }

  if (!storedAt || !Number.isFinite(storedAt)) {
    saveDiffSeenSnapshot();
    renderDiffDigestUi();
    return;
  }

  const myKey = state.info?.user_hash || '';
  for (const item of visibleElementsOrdered()) {
    const rev = item.revision || String(item.created_ms || 0);
    const prevRev = storedRevs && typeof storedRevs === 'object' ? storedRevs[item.element_id] : undefined;
    const isNewer = (item.created_ms || 0) > storedAt;
    const isChangedRev = storedRevs && prevRev !== rev;
    if ((isNewer || isChangedRev) && item.updated_by !== myKey && item.created_by !== myKey) {
      state.unseenChanges.set(item.element_id, {
        item,
        action: prevRev ? 'updated' : 'created',
        atMs: item.created_ms || Date.now(),
      });
    }
  }
  renderDiffDigestUi();
}

function recordUnseenChange(item, existed, prevItem = null) {
  if (!item || !item.element_id) return;
  if (state.muted.has(item.created_by)) return;
  if (isRecentLocalWrite(item.element_id)) return;
  if (existed && prevItem && isTelemetryOnlyCardUpdate(prevItem, item)) return;
  state.unseenChanges.set(item.element_id, {
    item,
    action: existed ? 'updated' : 'created',
    atMs: Date.now(),
  });
  renderDiffDigestUi();
}

function markDiffSeen() {
  state.unseenChanges.clear();
  saveDiffSeenSnapshot();
  diffPopover.classList.add('hidden');
  btnDiffDigest.classList.remove('active');
  renderDiffDigestUi();
}

function syncFreshnessTimer() {
  const shouldRun = state.lens === 'status' && !state.presenting;
  if (shouldRun && !state.freshnessTimer) {
    state.freshnessTimer = setInterval(() => {
      if (state.lens === 'status' && !state.presenting) {
        const staleSig = activeCanvasElements()
          .filter((c) => isCardElement(c) && isCardStale(c))
          .map((c) => c.element_id)
          .sort()
          .join(',');
        if (staleSig !== (state.lastStaleSig || '')) {
          state.lastStaleSig = staleSig;
          renderElements();
        } else {
          renderLiveStatusSummary();
        }
      } else {
        syncFreshnessTimer();
      }
    }, 15_000);
  } else if (!shouldRun && state.freshnessTimer) {
    clearInterval(state.freshnessTimer);
    state.freshnessTimer = null;
  }
}

function renderLiveStatusBar() {
  syncFreshnessTimer();
  if (!liveStatusBar) return;
  if (state.lens !== 'status' || state.presenting) {
    liveStatusBar.classList.add('hidden');
    return;
  }

  const cards = activeCanvasElements().filter(isCardElement);
  const buckets = { healthy: [], warn: [], degraded: [], stale: [], unknown: [] };
  let lastUpdatedMs = 0;
  for (const c of cards) {
    const meta = getElementMeta(c);
    if (isCardStale(c)) {
      buckets.stale.push(c);
    } else {
      const norm = normalizeCardStatus(c);
      buckets[norm].push(c);
    }
    if (String(meta?.metric || '').trim()) {
      const ts = Number(meta?.updated_ms || c.created_ms || 0);
      if (Number.isFinite(ts) && ts > lastUpdatedMs) {
        lastUpdatedMs = ts;
      }
    }
  }
  state.lastStaleSig = buckets.stale.map((c) => c.element_id).sort().join(',');

  liveStatusBar.replaceChildren();
  const specs = [
    {
      filterKey: 'healthy',
      cssKey: 'healthy',
      symbol: CARD_STATUS_META.healthy.symbol,
      label: CARD_STATUS_META.healthy.label,
      title: 'Filter & trace Healthy service cards',
    },
    {
      filterKey: 'warn',
      cssKey: 'warn',
      symbol: CARD_STATUS_META.warn.symbol,
      label: CARD_STATUS_META.warn.label,
      title: 'Filter & trace Warn service cards and 1-hop impact',
    },
    {
      filterKey: 'degraded',
      cssKey: 'degraded',
      symbol: CARD_STATUS_META.degraded.symbol,
      label: CARD_STATUS_META.degraded.label,
      title: 'Filter & trace Degraded service cards and 1-hop impact',
    },
    ...(buckets.stale.length > 0
      ? [
          {
            filterKey: 'stale',
            cssKey: 'stale',
            symbol: '◷',
            label: 'Stale',
            title: 'Filter stale cards (telemetry has not refreshed in > 5m)',
          },
        ]
      : []),
    {
      filterKey: 'unknown',
      cssKey: 'neutral unknown',
      symbol: CARD_STATUS_META.neutral.symbol,
      label: CARD_STATUS_META.neutral.label,
      title: 'Filter cards with unknown / unreported health state',
    },
  ];

  for (const spec of specs) {
    const list = buckets[spec.filterKey] || [];
    const isZero = list.length === 0;
    const isActive = state.activeStatusFilter === spec.filterKey;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `live-status-chip lsb-chip lsb-clickable ${spec.cssKey}${isActive ? ' active-filter' : ''}${isZero ? ' lsb-zero zero' : ''}`;
    chip.dataset.statusFilter = spec.filterKey;
    chip.setAttribute('aria-pressed', String(isActive));
    chip.textContent = `${spec.symbol} ${list.length} ${spec.label}`;
    chip.title = isActive
      ? `Showing ${spec.label} blast radius — click to clear filter`
      : isZero
        ? `No ${spec.label} cards (click to filter)`
        : spec.title;
    chip.addEventListener('click', () => {
      hideHoverPill();
      state.activeStatusFilter = state.activeStatusFilter === spec.filterKey ? null : spec.filterKey;
      renderElements();
    });
    liveStatusBar.appendChild(chip);
  }

  if (state.activeStatusFilter) {
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'lsb-clear-btn';
    clearBtn.textContent = 'Clear';
    clearBtn.title = 'Clear status filter (Esc)';
    clearBtn.addEventListener('click', () => {
      hideHoverPill();
      state.activeStatusFilter = null;
      renderElements();
    });
    liveStatusBar.appendChild(clearBtn);
  }

  if (lastUpdatedMs > 0) {
    const sep = document.createElement('span');
    sep.className = 'live-status-sep';
    sep.setAttribute('aria-hidden', 'true');
    liveStatusBar.appendChild(sep);

    const ageMs = Math.max(0, Date.now() - lastUpdatedMs);
    const badge = document.createElement('span');
    if (ageMs < 90_000) {
      badge.className = 'live-status-freshness fresh';
      const dot = document.createElement('span');
      dot.className = 'live-status-freshness-dot';
      dot.setAttribute('aria-hidden', 'true');
      badge.appendChild(dot);
      const txt = document.createElement('span');
      txt.textContent = `synced ${Math.floor(ageMs / 1000)}s ago`;
      badge.appendChild(txt);
      badge.title = `Live telemetry synced at ${new Date(lastUpdatedMs).toLocaleTimeString()}`;
    } else if (ageMs <= 300_000) {
      badge.className = 'live-status-freshness aging';
      badge.textContent = `synced ${Math.max(1, Math.floor(ageMs / 60_000))}m ago`;
      badge.title = `Last telemetry update at ${new Date(lastUpdatedMs).toLocaleTimeString()}`;
    } else {
      badge.className = 'live-status-freshness stale';
      badge.textContent = `▲ stale · ${formatCompactAge(ageMs)}`;
      badge.title = `Live collector has not pushed an update recently (last synced ${new Date(lastUpdatedMs).toLocaleString()})`;
    }
    liveStatusBar.appendChild(badge);
  }

  const bannerVisible = statusBanner && !statusBanner.classList.contains('hidden');
  liveStatusBar.style.top = bannerVisible ? '46px' : '12px';
  liveStatusBar.classList.remove('hidden');
}

function renderLiveStatusSummary() {
  renderLiveStatusBar();
}

function renderDiffHighlights() {
  diffHighlightsGroup.replaceChildren();
  if (diffHaloTag) {
    diffHaloTag.classList.toggle('hidden', !state.diffHighlightEnabled);
    diffHaloTag.textContent = 'HALO ON';
  }
  // Never clutter Live Status operational cards with diff boxes; opt-in elsewhere
  if (!state.diffHighlightEnabled || state.lens === 'status' || state.unseenChanges.size === 0) return;

  for (const entry of state.unseenChanges.values()) {
    const live = state.elementsById.get(entry.item.element_id);
    if (!live || state.muted.has(live.created_by)) continue;
    const b = getDisplayBoundsForItem(live);
    diffHighlightsGroup.appendChild(
      el('rect', {
        x: b.left - 6,
        y: b.top - 6,
        width: b.width + 12,
        height: b.height + 12,
        rx: isPinElement(live) ? 11 : 12,
        class: 'diff-highlight-ring',
      }),
    );

    if (!isPinElement(live) && !isArrowElement(live)) {
      const who = (live.author_label || shortKey(live.created_by)).toUpperCase();
      const verb = entry.action === 'added' ? 'NEW' : 'UPDATED';
      const tagText = truncateText(`${verb} · ${who}`, 24);
      const tagW = Math.round(tagText.length * 6.1 + 14);
      diffHighlightsGroup.appendChild(
        el('rect', {
          x: b.left + 8,
          y: b.top - 14,
          width: tagW,
          height: 17,
          rx: 4,
          fill: '#38bdf8',
        }),
      );
      const t = el('text', {
        x: b.left + 8 + tagW / 2,
        y: b.top - 2.5,
        'text-anchor': 'middle',
        fill: '#082032',
        'font-size': 9.2,
        'font-family': 'ui-monospace, "SF Mono", Menlo, monospace',
        'font-weight': '800',
      });
      t.textContent = tagText;
      diffHighlightsGroup.appendChild(t);
    }
  }
}

function renderDiffDigestUi() {
  // Prune any unseen items that were deleted or muted
  for (const [id] of [...state.unseenChanges.entries()]) {
    const live = state.elementsById.get(id);
    if (!live || state.muted.has(live.created_by)) {
      state.unseenChanges.delete(id);
    } else {
      state.unseenChanges.get(id).item = live;
    }
  }

  const count = state.unseenChanges.size;
  diffDigestCount.textContent = String(count);
  btnDiffDigest.classList.toggle('hidden', count === 0);
  diffPopoverBadge.textContent = `${count} unseen`;

  diffList.replaceChildren();
  if (count === 0) {
    const empty = document.createElement('div');
    empty.className = 'rail-empty-hint';
    empty.textContent = 'You are all caught up with local /app/x/changes.';
    diffList.appendChild(empty);
  } else {
    const entries = [...state.unseenChanges.values()].sort((a, b) => b.atMs - a.atMs);
    for (const entry of entries) {
      const item = entry.item;
      const meta = getElementMeta(item);
      const kind = meta?.block || item.element_kind || 'element';
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'diff-item';

      const main = document.createElement('div');
      main.className = 'diff-item-main';
      const title = document.createElement('div');
      title.className = 'diff-item-title';
      title.textContent = getElementDisplayLabel(item);
      const sub = document.createElement('div');
      sub.className = 'diff-item-sub';
      sub.textContent = `${item.author_label || shortKey(item.created_by)} ${entry.action} ${kind}`;
      main.appendChild(title);
      main.appendChild(sub);

      const time = document.createElement('span');
      time.className = 'mono muted-hint';
      time.textContent = formatRelativeTime(entry.atMs);

      row.appendChild(main);
      row.appendChild(time);
      row.addEventListener('click', () => {
        diffPopover.classList.add('hidden');
        btnDiffDigest.classList.remove('active');
        jumpToElement(item);
      });
      diffList.appendChild(row);
    }
  }

  renderDiffHighlights();
  renderLiveStatusSummary();
}

// ============================================================================
// AUTHORS SUMMARY, MINIMAP, HUD & COUNTS
// ============================================================================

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
    focusBtn.type = 'button';
    focusBtn.className = 'mini-btn';
    focusBtn.textContent = 'Focus';
    focusBtn.onclick = () => {
      const target = a.items[a.items.length - 1];
      if (target) jumpToElement(target);
    };

    const muteBtn = document.createElement('button');
    muteBtn.type = 'button';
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

function renderMinimap() {
  const w = minimap.width;
  const h = minimap.height;
  minimapCtx.clearRect(0, 0, w, h);
  const isLight = state.theme === 'light';
  minimapCtx.fillStyle = isLight ? 'rgba(248, 247, 243, 0.94)' : 'rgba(17, 19, 22, 0.94)';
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

  const ts = state.config.tile_size || 1024;
  minimapCtx.strokeStyle = isLight ? 'rgba(2, 132, 199, 0.12)' : 'rgba(56, 189, 248, 0.10)';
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

  for (const item of visible) {
    if (!isFrameElement(item)) continue;
    const rx = item.bounds_left * scale + ox;
    const ry = item.bounds_top * scale + oy;
    const rw = Math.max(4, item.bounds_width * scale);
    const rh = Math.max(4, item.bounds_height * scale);
    minimapCtx.fillStyle = isLight ? 'rgba(2, 132, 199, 0.08)' : 'rgba(56, 189, 248, 0.08)';
    minimapCtx.strokeStyle = getElementMeta(item)?.color || '#38bdf8';
    minimapCtx.lineWidth = 0.9;
    minimapCtx.fillRect(rx, ry, rw, rh);
    minimapCtx.strokeRect(rx, ry, rw, rh);
  }

  for (const item of visible) {
    if (isFrameElement(item)) continue;
    if (isPinElement(item)) {
      const pc = resolvePinCenter(item);
      minimapCtx.fillStyle = isPinResolved(item) ? '#10b981' : '#8b5cf6';
      minimapCtx.beginPath();
      minimapCtx.arc(pc.cx * scale + ox, pc.cy * scale + oy, 2.2, 0, Math.PI * 2);
      minimapCtx.fill();
      continue;
    }
    minimapCtx.fillStyle = getElementMeta(item)?.color || authorColor(item.created_by);
    const rx = item.bounds_left * scale + ox;
    const ry = item.bounds_top * scale + oy;
    const rw = Math.max(3, item.bounds_width * scale);
    const rh = Math.max(3, item.bounds_height * scale);
    minimapCtx.fillRect(rx, ry, rw, rh);
  }

  minimapCtx.strokeStyle = isLight ? '#0284c7' : '#38bdf8';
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
  countLabel.textContent = `${visibleCount}${pendingTxt} · Local`;

  const showWelcome =
    state.elements.size === 0 &&
    state.pending.size === 0 &&
    state.info?.connection_state === 'ready' &&
    !state.replayActive;
  emptyWelcome.classList.toggle('hidden', !showWelcome);
  const wMermaid = document.getElementById('welcome-mermaid');
  const wCard = document.getElementById('welcome-card');
  const wSticky = document.getElementById('welcome-sticky');
  const writable = canMutate();
  if (wMermaid) wMermaid.classList.toggle('hidden', !writable);
  if (wCard) wCard.classList.toggle('hidden', !writable);
  if (wSticky) wSticky.classList.toggle('hidden', !writable);
}

function updateStatusBanner() {
  if (state.connectFromId) {
    statusBanner.textContent = 'Click a target card or sticky to connect (Esc to cancel)';
    statusBanner.classList.remove('hidden');
    return;
  }
  const info = state.info;
  if (info && info.connection_state !== 'ready' && info.last_error) {
    statusBanner.textContent = info.last_error;
    statusBanner.classList.remove('hidden');
  } else if (info && !canMutate()) {
    statusBanner.textContent =
      'Read-only local replica · pan, search (⌘K), inspect reviews, export SVG, or switch canvases';
    statusBanner.classList.remove('hidden');
  } else {
    statusBanner.classList.add('hidden');
  }
}

function updateHud() {
  const info = state.info;
  if (!info) return;

  canvasNameLabel.textContent = info.database_name || 'personal';
  roleDot.className = `role-dot ${info.role}`;
  const shortRoles = {
    owner: `${info.node_label} · owner`,
    write: `${info.node_label} · write`,
    submit: `${info.node_label} · submit`,
    read: `${info.node_label} · read-only`,
    unknown: info.node_label || 'Connected',
  };
  roleText.textContent = shortRoles[info.role] ?? info.role;
  document.title = `VectorPlace — ${info.database_name} [${info.node_label} · ${info.role}]`;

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

  for (const btn of document.querySelectorAll('.tool-btn[data-tool]')) {
    const t = btn.dataset.tool;
    if (MUTATION_TOOLS.has(t)) {
      btn.disabled = !canMutate();
    }
  }
  if (toolShapesBtn) {
    toolShapesBtn.disabled = !canMutate();
  }
  if (!canMutate() && MUTATION_TOOLS.has(state.tool)) {
    setTool('select');
  }

  updateStatusBanner();
  updateStyleBarVisibility();
  renderReviewsDrawer();
  updateCounts();
}

function updateStyleBarVisibility() {
  const showBar =
    canMutate() &&
    !state.presenting &&
    (STYLE_BAR_TOOLS.has(state.tool) || state.draftPrimitives.length > 0);
  styleBar.classList.toggle('hidden', !showBar);

  const isStamp = state.tool === 'stamp';
  const isFrame = state.tool === 'frame';
  activeStampChip.classList.toggle('hidden', !isStamp);
  strokeControls.classList.toggle('hidden', isStamp || isFrame);

  const stamp = state.stamps.find((s) => s.id === state.selectedStampId);
  if (stamp) activeStampName.textContent = stamp.name;
}

function pulseSyncDot() {
  syncDot.classList.add('pulse');
  setTimeout(() => syncDot.classList.remove('pulse'), 300);
}

// ============================================================================
// GEOMETRY HELPERS (SMOOTH PEN, BOUNDS, STAMPS)
// ============================================================================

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

  // Pending frame placement preview while inline Frame editor is open
  if (state.pendingFrameRect) {
    renderFramePreviewRect(state.pendingFrameRect, state.frameColor);
  }

  // Batched sketch draft strokes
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
  }

  renderGuides();
}

// ============================================================================
// DIRECT INLINE EDITORS (#inline-editor-layer)
// ============================================================================

function positionInlineEditor(node, worldX, worldY, boxW = 280, boxH = 210) {
  const vpRect = viewport.getBoundingClientRect();
  const pt = worldToViewportPx(worldX, worldY);
  const left = Math.max(12, Math.min(vpRect.width - boxW - 12, pt.x));
  const top = Math.max(12, Math.min(vpRect.height - boxH - 76, pt.y));
  node.style.left = `${Math.round(left)}px`;
  node.style.top = `${Math.round(top)}px`;
}

function dismissInlineEditors() {
  hideHoverPill();
  inlineStickyEditor.classList.add('hidden');
  inlineCardEditor.classList.add('hidden');
  inlineFrameEditor.classList.add('hidden');
  inlinePinEditor.classList.add('hidden');
  textPopover.classList.add('hidden');
  state.stickyAnchor = null;
  state.cardAnchor = null;
  state.pinAnchor = null;
  state.textAnchor = null;
  if (state.pendingFrameRect) {
    state.pendingFrameRect = null;
    renderDraft();
  }
}

function closeAllPopovers() {
  hideHoverPill();
  nodePopover?.classList.add('hidden');
  nodePillBtn?.classList.remove('active');
  diffPopover?.classList.add('hidden');
  btnDiffDigest?.classList.remove('active');
  helpPopover?.classList.add('hidden');
  closeSelMorePopover();
  closeShapesFlyout();
}

function openInlineStickyAt(worldX, worldY) {
  dismissInlineEditors();
  state.stickyAnchor = { x: Math.round(worldX), y: Math.round(worldY) };
  inlineStickyTitle.value = '';
  inlineStickyBody.value = '';
  positionInlineEditor(inlineStickyEditor, worldX, worldY, 248, 198);
  inlineStickyEditor.classList.remove('hidden');
  setTimeout(() => inlineStickyBody.focus(), 10);
}

function openInlineCardAt(worldX, worldY) {
  dismissInlineEditors();
  state.cardAnchor = { x: Math.round(worldX), y: Math.round(worldY) };
  inlineCardTitle.value = '';
  inlineCardSubtitle.value = '';
  inlineCardMetric.value = '';
  if (inlineCardUrl) inlineCardUrl.value = '';
  positionInlineEditor(inlineCardEditor, worldX, worldY, 288, 256);
  inlineCardEditor.classList.remove('hidden');
  setTimeout(() => inlineCardTitle.focus(), 10);
}

function openInlineFrameForRect(rect) {
  dismissInlineEditors();
  state.pendingFrameRect = rect;
  inlineFrameDim.textContent = `${Math.round(rect.width)}×${Math.round(rect.height)}`;
  inlineFrameTitle.value = '';
  positionInlineEditor(inlineFrameEditor, rect.x + 16, rect.y + 16, 280, 148);
  inlineFrameEditor.classList.remove('hidden');
  renderDraft();
  setTimeout(() => inlineFrameTitle.focus(), 10);
}

function openInlinePinAt(worldX, worldY, forcedTarget = null) {
  dismissInlineEditors();
  let target = forcedTarget;
  if (!target) {
    const ordered = visibleElementsOrdered();
    for (let i = ordered.length - 1; i >= 0; i--) {
      const cand = ordered[i];
      if (!isCardElement(cand) && !isStickyElement(cand)) continue;
      if (
        worldX >= cand.bounds_left &&
        worldX <= cand.bounds_left + cand.bounds_width &&
        worldY >= cand.bounds_top &&
        worldY <= cand.bounds_top + cand.bounds_height
      ) {
        target = cand;
        break;
      }
    }
  }

  const nextNum = visibleElementsOrdered().filter(isPinElement).length + 1;
  inlinePinBadge.textContent = `#${nextNum}`;

  if (target) {
    const relX = forcedTarget
      ? Math.round(target.bounds_width - 8)
      : Math.round(worldX - target.bounds_left);
    const relY = forcedTarget ? -8 : Math.round(worldY - target.bounds_top);
    const anchorX = target.bounds_left + relX;
    const anchorY = target.bounds_top + relY;
    state.pinAnchor = {
      x: Math.round(anchorX - 16),
      y: Math.round(anchorY - 16),
      target_id: target.element_id,
      rel_x: relX,
      rel_y: relY,
      targetTitle: getElementDisplayLabel(target),
    };
    inlinePinTarget.textContent = `On ${truncateText(state.pinAnchor.targetTitle, 24)}`;
    positionInlineEditor(inlinePinEditor, anchorX + 16, anchorY, 284, 174);
  } else {
    state.pinAnchor = {
      x: Math.round(worldX - 16),
      y: Math.round(worldY - 16),
      target_id: null,
      rel_x: null,
      rel_y: null,
      targetTitle: '',
    };
    inlinePinTarget.textContent = 'Spatial Review Pin';
    positionInlineEditor(inlinePinEditor, worldX + 14, worldY, 284, 174);
  }

  inlinePinBody.value = '';
  inlinePinEditor.classList.remove('hidden');
  setTimeout(() => inlinePinBody.focus(), 10);
}

async function submitInlineSticky(chainNext = false) {
  const body = inlineStickyBody.value.trim();
  const title = inlineStickyTitle.value.trim();
  if (!body && !title) {
    inlineStickyBody.focus();
    return;
  }
  const anchor = state.stickyAnchor;
  if (!anchor) return;
  dismissInlineEditors();

  await commitElement(
    {
      block: 'sticky',
      x: anchor.x,
      y: anchor.y,
      body: body || title,
      ...(title ? { title } : {}),
      color: state.stickyColor,
    },
    !chainNext,
  );

  if (chainNext) {
    openInlineStickyAt(anchor.x + 216, anchor.y);
  }
}

async function submitInlineCard() {
  const title = inlineCardTitle.value.trim();
  const subtitle = inlineCardSubtitle.value.trim();
  const metric = inlineCardMetric.value.trim();
  const rawUrl = inlineCardUrl ? inlineCardUrl.value.trim() : '';
  let url = '';
  if (rawUrl) {
    url = safeExternalUrl(rawUrl);
    if (!url) {
      toast('Link URL must be a valid http:// or https:// URL.', 'err', 3400);
      inlineCardUrl?.focus();
      return;
    }
  }
  if (!title) {
    inlineCardTitle.focus();
    return;
  }
  const anchor = state.cardAnchor;
  dismissInlineEditors();
  if (!anchor) return;
  await commitElement(
    {
      block: 'card',
      x: anchor.x,
      y: anchor.y,
      title,
      ...(subtitle ? { subtitle } : {}),
      ...(metric ? { metric } : {}),
      ...(url ? { url } : {}),
      status: state.cardStatus,
      color: state.cardColor,
    },
    true,
  );
}

async function submitInlineFrame() {
  const title = inlineFrameTitle.value.trim() || 'Untitled Frame';
  const rect = state.pendingFrameRect;
  dismissInlineEditors();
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

async function submitInlinePin() {
  const body = inlinePinBody.value.trim();
  if (!body) {
    inlinePinBody.focus();
    return;
  }
  const anchor = state.pinAnchor;
  dismissInlineEditors();
  if (!anchor) return;

  const payload = {
    block: 'pin',
    x: anchor.x,
    y: anchor.y,
    body,
    ...(anchor.target_id
      ? { target_id: anchor.target_id, rel_x: anchor.rel_x, rel_y: anchor.rel_y }
      : {}),
  };
  const data = await commitElement(payload, true);
  if (data) {
    openReviewsDrawer();
  }
}

async function submitTextLabel() {
  const txt = textInput.value.trim();
  const anchor = state.textAnchor;
  dismissInlineEditors();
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

// ============================================================================
// API MUTATIONS (CREATE, PATCH, BATCH MOVE/RESIZE/DUPLICATE/DELETE)
// ============================================================================

function formatApiErrorToast(data, fallbackMsg) {
  const code = data?.error?.code;
  if (code === 'not_record_creator') {
    return 'Protected by LastDB Layer 2: submit members can only edit/move their own records.';
  }
  if (code === 'permission_denied') {
    return 'Permission denied: your LastDB node grant does not allow this action.';
  }
  if (code === 'conflict') {
    return 'Revision conflict: another collaborator updated this element. Refreshed latest.';
  }
  return `${code ? `[${code}] ` : ''}${data?.error?.message ?? fallbackMsg}`;
}

async function commitElement(payload, selectOnApply = false) {
  const res = await fetch('/api/elements', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) {
    toast(formatApiErrorToast(data, 'Write failed'), 'err', 4500);
    return null;
  }

  if (data.status === 'applied') {
    const item = data.element;
    markLocalWrite(item.element_id);
    state.elements.set(compKey(item.tile_key, item.range_key), item);
    rebuildElementIndexes();
    if (selectOnApply) {
      state.selectedIds = new Set([item.element_id]);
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
    renderReviewsDrawer();
    updateCounts();
    toast('Sealed proposal sent — waiting for owner settlement…', 'pending', 3200);
  }
  return data;
}

function applyPatchedResult(prevItem, data, verb = 'Updated') {
  const prevKey = compKey(prevItem.tile_key, prevItem.range_key);
  if (data.status === 'applied' && data.element) {
    markLocalWrite(data.element.element_id);
    if (data.moved_from?.tile_key && data.moved_from?.range_key) {
      state.elements.delete(compKey(data.moved_from.tile_key, data.moved_from.range_key));
    }
    state.elements.delete(prevKey);
    const nextItem = data.element;
    state.elements.set(compKey(nextItem.tile_key, nextItem.range_key), nextItem);
    rebuildElementIndexes();
    renderElements();
    spawnBloom(nextItem, false);

    if (data.moved_from && data.moved_from.tile_key !== nextItem.tile_key) {
      toast(`Moved across tiles: ${data.moved_from.tile_key} → ${nextItem.tile_key}`, 'ok', 2600);
    } else if (verb) {
      toast(`${verb} on ${nextItem.tile_key}`, 'ok', 1800);
    }
  } else if (data.status === 'pending') {
    state.pending.set(data.mutation_id, {
      mutation_id: data.mutation_id,
      submission_sequence: data.submission_sequence ?? 0,
      created_at_ms: Date.now(),
      status: 'pending',
      action: 'replace',
      element: data.element || prevItem,
    });
    renderElements();
    toast(`${verb || 'Edit'} proposal signed — awaiting owner settlement…`, 'pending', 3200);
  }
}

async function patchElementBlock(item, blockPatch, verb = 'Updated') {
  try {
    const res = await fetch('/api/elements', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tile_key: item.tile_key,
        range_key: item.range_key,
        block_patch: blockPatch,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      toast(formatApiErrorToast(data, 'Update failed'), 'err', 4800);
      return false;
    }
    applyPatchedResult(item, data, verb);
    return true;
  } catch (err) {
    toast(`Update failed: ${err instanceof Error ? err.message : String(err)}`, 'err', 4200);
    return false;
  }
}

async function patchSelectionColor(hex) {
  const targets = getSelectedElements().filter(isEditableBlock);
  if (targets.length === 0) return;

  if (targets.length === 1) {
    await patchElementBlock(targets[0], { color: hex }, 'Recolored');
    return;
  }

  try {
    const updates = targets.map((it) => ({
      tile_key: it.tile_key,
      range_key: it.range_key,
      block_patch: { color: hex },
    }));
    const res = await fetch('/api/elements/batch', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ updates }),
    });
    const data = await res.json();
    handleBatchUpdateResponse(res.status, data, 'Recolored');
  } catch (err) {
    toast(`Recolor failed: ${err instanceof Error ? err.message : String(err)}`, 'err', 4200);
  }
}

async function cycleSelectedCardStatus() {
  const card = getPrimarySelected();
  if (!card || !isCardElement(card)) return;
  const meta = getElementMeta(card);
  const cur = meta?.status || 'healthy';
  const idx = CARD_STATUS_ORDER.indexOf(cur);
  const next = CARD_STATUS_ORDER[(idx + 1) % CARD_STATUS_ORDER.length];
  await patchElementBlock(card, { status: next }, `Status → ${CARD_STATUS_META[next].label}`);
}

function handleBatchUpdateResponse(httpStatus, data, verb = 'Moved') {
  if (!data || typeof data !== 'object') {
    renderElements();
    toast(`${verb} failed.`, 'err', 4200);
    return;
  }

  for (const mv of data.moved ?? []) {
    if (mv?.from?.tile_key && mv?.from?.range_key) {
      state.elements.delete(compKey(mv.from.tile_key, mv.from.range_key));
    }
  }
  for (const elItem of data.updated ?? []) {
    markLocalWrite(elItem.element_id);
    // Remove stale key if same element_id moved tiles
    const prev = state.elementsById.get(elItem.element_id);
    if (prev) state.elements.delete(compKey(prev.tile_key, prev.range_key));
    state.elements.set(compKey(elItem.tile_key, elItem.range_key), elItem);
  }
  for (const p of data.pending ?? []) {
    state.pending.set(p.mutation_id, {
      mutation_id: p.mutation_id,
      submission_sequence: p.submission_sequence ?? 0,
      created_at_ms: Date.now(),
      status: 'pending',
      action: 'replace',
      element: p.element,
    });
  }
  for (const err of data.errors ?? []) {
    if (err?.latest) {
      state.elements.set(compKey(err.latest.tile_key, err.latest.range_key), err.latest);
    }
  }

  rebuildElementIndexes();
  renderElements();

  const okCount = (data.updated ?? []).length;
  const pendCount = (data.pending ?? []).length;
  const errCount = (data.errors ?? []).length;

  if (httpStatus === 207 || data.status === 'partial') {
    const hasLayer2 = (data.errors ?? []).some(
      (e) => e.code === 'not_record_creator' || e.code === 'permission_denied',
    );
    const donePart =
      okCount > 0 && pendCount > 0
        ? `${okCount} updated, ${pendCount} proposed`
        : pendCount > 0
          ? `${pendCount} proposed`
          : `${okCount} ${verb.toLowerCase()}`;
    const errPart = hasLayer2
      ? `${errCount} protected by LastDB Layer 2`
      : `${errCount} could not be updated`;
    toast(`${donePart}; ${errPart}.`, 'pending', 4800);
  } else if (httpStatus === 403 || data.status === 'refused') {
    const firstErr = (data.errors ?? [])[0];
    toast(formatApiErrorToast({ error: firstErr }, `${verb} refused`), 'err', 5000);
  } else if (httpStatus === 202 || data.status === 'pending') {
    toast(`${verb} proposal (${pendCount} items) signed — awaiting owner settlement…`, 'pending', 3400);
  } else if (okCount > 0) {
    toast(`${verb} ${okCount} element${okCount === 1 ? '' : 's'}.`, 'ok', 2000);
  }
}

async function commitDragMove(drag) {
  const movedEntries = drag.entries.filter(
    (en) => Math.round(en.curLeft) !== Math.round(en.origLeft) || Math.round(en.curTop) !== Math.round(en.origTop),
  );
  if (movedEntries.length === 0) return;

  const allowTileMove = state.info?.role !== 'submit';
  const buildMovePayload = (en) => {
    const base = {
      element_id: en.item.element_id,
      tile_key: en.item.tile_key,
      range_key: en.item.range_key,
      bounds_left: Math.round(en.curLeft),
      bounds_top: Math.round(en.curTop),
      allow_tile_move: allowTileMove,
    };
    if (en.anchoredTarget) {
      base.block_patch = {
        rel_x: Math.round(en.curRelX),
        rel_y: Math.round(en.curRelY),
      };
    }
    return base;
  };

  if (movedEntries.length === 1) {
    const en = movedEntries[0];
    try {
      const res = await fetch('/api/elements', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildMovePayload(en)),
      });
      const data = await res.json();
      if (!res.ok) {
        renderElements();
        toast(formatApiErrorToast(data, 'Move failed'), 'err', 4800);
        return;
      }
      applyPatchedResult(en.item, data, 'Moved');
    } catch (err) {
      renderElements();
      toast(`Move failed: ${err instanceof Error ? err.message : String(err)}`, 'err', 4500);
    }
    return;
  }

  try {
    const updates = movedEntries.map(buildMovePayload);
    const res = await fetch('/api/elements/batch', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ updates }),
    });
    const data = await res.json();
    handleBatchUpdateResponse(res.status, data, 'Moved');
  } catch (err) {
    renderElements();
    toast(`Move failed: ${err instanceof Error ? err.message : String(err)}`, 'err', 4500);
  }
}

async function commitResize(rz) {
  const { item, curBounds } = rz;
  try {
    const res = await fetch('/api/elements', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        element_id: item.element_id,
        tile_key: item.tile_key,
        range_key: item.range_key,
        bounds_left: curBounds.bounds_left,
        bounds_top: curBounds.bounds_top,
        bounds_width: curBounds.w,
        bounds_height: curBounds.h,
        allow_tile_move: state.info?.role !== 'submit',
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      renderElements();
      toast(formatApiErrorToast(data, 'Resize failed'), 'err', 4800);
      return;
    }
    applyPatchedResult(item, data, 'Resized');
  } catch (err) {
    renderElements();
    toast(`Resize failed: ${err instanceof Error ? err.message : String(err)}`, 'err', 4500);
  }
}

function buildClonePayload(item, offsetX, offsetY, idRemap) {
  const nx = Math.round(item.bounds_left + offsetX);
  const ny = Math.round(item.bounds_top + offsetY);
  const meta = getElementMeta(item);
  const newId = idRemap.get(item.element_id);

  if (meta?.block === 'sticky') {
    return {
      block: 'sticky',
      ...(newId ? { element_id: newId } : {}),
      x: nx,
      y: ny,
      body: meta.body || item.element_title || 'Sticky note',
      ...(meta.title ? { title: meta.title } : {}),
      color: meta.color || '#f59e0b',
      width: Math.round(item.bounds_width),
    };
  }
  if (meta?.block === 'card') {
    const safeUrl = safeExternalUrl(meta.url);
    return {
      block: 'card',
      ...(newId ? { element_id: newId } : {}),
      x: nx,
      y: ny,
      width: Math.round(item.bounds_width),
      height: Math.round(item.bounds_height),
      title: meta.title || item.element_title || 'Service',
      ...(meta.subtitle ? { subtitle: meta.subtitle } : {}),
      ...(meta.metric ? { metric: meta.metric } : {}),
      ...(safeUrl ? { url: safeUrl } : {}),
      status: meta.status || 'healthy',
      color: meta.color || '#38bdf8',
    };
  }
  if (meta?.block === 'frame') {
    return {
      block: 'frame',
      ...(newId ? { element_id: newId } : {}),
      x: nx,
      y: ny,
      width: Math.round(item.bounds_width),
      height: Math.round(item.bounds_height),
      title: meta.title || item.element_title || 'Frame',
      color: meta.color || '#38bdf8',
    };
  }
  if (meta?.block === 'pin') {
    const mappedTarget = meta.target_id ? idRemap.get(meta.target_id) || meta.target_id : undefined;
    return {
      block: 'pin',
      ...(newId ? { element_id: newId } : {}),
      x: nx,
      y: ny,
      body: meta.body || item.element_title || 'Review pin',
      ...(meta.color ? { color: meta.color } : {}),
      ...(mappedTarget ? { target_id: mappedTarget, rel_x: meta.rel_x, rel_y: meta.rel_y } : {}),
    };
  }
  if (meta?.block === 'arrow') {
    const mappedFrom = meta.from_id ? idRemap.get(meta.from_id) : undefined;
    const mappedTo = meta.to_id ? idRemap.get(meta.to_id) : undefined;
    const style = getArrowStyleFromItem(item, meta);
    if (mappedFrom && mappedTo) {
      return {
        block: 'arrow',
        ...(newId ? { element_id: newId } : {}),
        from_id: mappedFrom,
        ...(meta.from_port ? { from_port: meta.from_port } : {}),
        to_id: mappedTo,
        ...(meta.to_port ? { to_port: meta.to_port } : {}),
        ...(meta.label ? { label: meta.label } : {}),
        color: style.stroke,
        dashed: style.dashed,
        sw: style.sw,
        x: nx,
        y: ny,
      };
    }
    const linePrim = (item.primitives ?? []).find((p) => p && p.t === 'line');
    return {
      block: 'arrow',
      ...(newId ? { element_id: newId } : {}),
      x1: Math.round((linePrim ? item.bounds_left + linePrim.x1 : item.bounds_left) + offsetX),
      y1: Math.round((linePrim ? item.bounds_top + linePrim.y1 : item.bounds_top) + offsetY),
      x2: Math.round(
        (linePrim ? item.bounds_left + linePrim.x2 : item.bounds_left + item.bounds_width) + offsetX,
      ),
      y2: Math.round(
        (linePrim ? item.bounds_top + linePrim.y2 : item.bounds_top + item.bounds_height) + offsetY,
      ),
      ...(meta.label ? { label: meta.label } : {}),
      color: style.stroke,
      dashed: style.dashed,
      sw: style.sw,
    };
  }
  return {
    ...(newId ? { element_id: newId } : {}),
    element_kind: item.element_kind,
    element_title: item.element_title,
    bounds_left: nx,
    bounds_top: ny,
    bounds_width: item.bounds_width,
    bounds_height: item.bounds_height,
    primitives: JSON.parse(JSON.stringify(item.primitives)),
  };
}

async function duplicateSelected() {
  const selected = getSelectedElements();
  if (selected.length === 0) return;
  if (!canMutate()) {
    toast('Read-only replica: cannot duplicate elements on this node.', 'err');
    return;
  }

  const stamp = Math.random().toString(36).slice(2, 8);
  const idRemap = new Map();
  selected.forEach((it, idx) => {
    idRemap.set(it.element_id, `dup-${stamp}-${idx}`);
  });

  // Put frames & cards before bound arrows/pins so endpoint lookup succeeds
  const ordered = selected.slice().sort((a, b) => {
    const rank = (it) => (isFrameElement(it) ? 0 : isArrowElement(it) || isPinElement(it) ? 2 : 1);
    return rank(a) - rank(b);
  });

  const payloads = ordered.map((it) => buildClonePayload(it, 28, 28, idRemap));

  if (payloads.length === 1) {
    await commitElement(payloads[0], true);
    return;
  }

  try {
    const res = await fetch('/api/elements/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ elements: payloads }),
    });
    const data = await res.json();
    if (!res.ok) {
      toast(formatApiErrorToast(data, 'Duplicate failed'), 'err', 4500);
      return;
    }

    const nextIds = new Set();
    for (const elItem of data.applied ?? []) {
      markLocalWrite(elItem.element_id);
      state.elements.set(compKey(elItem.tile_key, elItem.range_key), elItem);
      nextIds.add(elItem.element_id);
    }
    for (const p of data.pending ?? []) {
      state.pending.set(p.mutation_id, {
        mutation_id: p.mutation_id,
        submission_sequence: 0,
        created_at_ms: Date.now(),
        status: 'pending',
        action: 'create',
        element: p.element,
      });
    }
    rebuildElementIndexes();
    if (nextIds.size > 0) state.selectedIds = nextIds;
    renderElements();

    const okCount = (data.applied ?? []).length;
    const pendCount = (data.pending ?? []).length;
    if (pendCount > 0) {
      toast(`Duplicated ${pendCount} proposal${pendCount === 1 ? '' : 's'} — awaiting owner settlement…`, 'pending', 3200);
    } else {
      toast(`Duplicated ${okCount} element${okCount === 1 ? '' : 's'}.`, 'ok', 2200);
    }
  } catch (err) {
    toast(`Duplicate failed: ${err instanceof Error ? err.message : String(err)}`, 'err', 4500);
  }
}

async function deleteSelected() {
  const selected = getSelectedElements();
  if (selected.length === 0) return;
  if (!canMutate()) {
    toast('Read-only replica: cannot delete elements on this node.', 'err');
    return;
  }

  if (selected.length === 1) {
    const item = selected[0];
    const q = new URLSearchParams({ tile: item.tile_key, range: item.range_key });
    const res = await fetch(`/api/elements?${q.toString()}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) {
      toast(formatApiErrorToast(data, 'Delete failed'), 'err', 5000);
      return;
    }
    if (data.status === 'applied') {
      state.elements.delete(compKey(item.tile_key, item.range_key));
      state.selectedIds.delete(item.element_id);
      rebuildElementIndexes();
      renderElements();
      toast('Deleted from local LastDB.', 'ok', 2000);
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
      toast('Delete proposal signed — awaiting owner settlement…', 'pending', 3200);
    }
    return;
  }

  try {
    const targets = selected.map((it) => ({ tile_key: it.tile_key, range_key: it.range_key }));
    const res = await fetch('/api/elements/batch', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targets }),
    });
    const data = await res.json();

    for (const del of data.deleted ?? []) {
      const key = compKey(del.tile_key, del.range_key);
      const removed = state.elements.get(key);
      if (removed) state.selectedIds.delete(removed.element_id);
      state.elements.delete(key);
    }
    for (const p of data.pending ?? []) {
      state.pending.set(p.mutation_id, {
        mutation_id: p.mutation_id,
        submission_sequence: 0,
        created_at_ms: Date.now(),
        status: 'pending',
        action: 'delete',
        element: p.element,
      });
    }
    rebuildElementIndexes();
    renderElements();

    const delCount = (data.deleted ?? []).length;
    const pendCount = (data.pending ?? []).length;
    const errCount = (data.errors ?? []).length;

    if (res.status === 207 || data.status === 'partial') {
      toast(`Deleted ${delCount}; ${errCount} protected by LastDB Layer 2.`, 'pending', 4600);
    } else if (res.status === 403 || data.status === 'refused') {
      toast(formatApiErrorToast({ error: (data.errors ?? [])[0] }, 'Delete refused'), 'err', 5000);
    } else if (res.status === 202 || data.status === 'pending') {
      toast(`Delete proposals (${pendCount}) signed — awaiting owner settlement…`, 'pending', 3200);
    } else {
      toast(`Deleted ${delCount} elements.`, 'ok', 2200);
    }
  } catch (err) {
    toast(`Delete failed: ${err instanceof Error ? err.message : String(err)}`, 'err', 4500);
  }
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

async function toggleMute(authorKey) {
  const res = await fetch('/api/mute', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ author: authorKey }),
  });
  const data = await res.json();
  state.muted = new Set(data.muted_authors ?? []);
  renderElements();
  renderDiffDigestUi();
  toast(
    data.muted
      ? `Muted ${shortKey(authorKey)} locally (only on your node).`
      : `Unmuted ${shortKey(authorKey)}.`,
    'ok',
  );
}

// ============================================================================
// STANDALONE SVG EXPORT (THEME-AWARE + LIVE ORTHOGONAL ROUTING)
// ============================================================================

async function exportItemsAsSvg(items, label, filenameBase, downloadDirectly = false) {
  const allItems = visibleElementsOrdered();
  const svgStr = buildStandaloneSvg(items, {
    theme: state.theme,
    title: label,
    allItems,
    resolveBoundArrow: (arrowItem) => resolveBoundArrowGeometry(arrowItem, 0),
  });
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
  const selected = getSelectedElements();
  if (selected.length === 0) return;
  if (selected.length === 1 && isFrameElement(selected[0])) {
    const frame = selected[0];
    const title = getElementDisplayLabel(frame) || 'frame';
    const items = getItemsForFrame(frame, visibleElementsOrdered());
    await exportItemsAsSvg(items, title, `frame-${title}`, false);
    return;
  }
  const label = selected.length === 1 ? getElementDisplayLabel(selected[0]) : `${selected.length} elements`;
  await exportItemsAsSvg(selected, label, selected.length === 1 ? label : 'selection', false);
}

// ============================================================================
// TOOL SWITCHING & CONNECT MODE
// ============================================================================

function cancelConnectMode() {
  if (!state.connectFromId) return;
  state.connectFromId = null;
  updateStatusBanner();
  updateCursor();
  renderGuides();
  updateSelectionBarContent();
}

function setTool(tool, openStampDrawer = false) {
  if (!tool) return;
  state.tool = tool;
  state.arrowHoverSnap = null;
  cancelConnectMode();
  closeShapesFlyout();
  for (const btn of document.querySelectorAll('.tool-btn[data-tool]')) {
    btn.classList.toggle('active', btn.dataset.tool === tool);
  }

  const isSecondary = SECONDARY_TOOLS.has(tool);
  if (toolShapesBtn) {
    toolShapesBtn.classList.toggle('active', isSecondary);
  }
  if (isSecondary) {
    const sourceBtn =
      shapesFlyout?.querySelector(`[data-tool="${tool}"]`) ||
      document.querySelector(`.tool-btn[data-tool="${tool}"]`);
    const sourceSvg = sourceBtn?.querySelector('svg');
    if (toolShapesIcon && sourceSvg) {
      const cloned = sourceSvg.cloneNode(true);
      if (toolShapesIcon.tagName.toLowerCase() === 'svg') {
        toolShapesIcon.replaceChildren(...cloned.childNodes);
        const vb = sourceSvg.getAttribute('viewBox');
        if (vb) toolShapesIcon.setAttribute('viewBox', vb);
      } else {
        toolShapesIcon.replaceChildren(cloned);
      }
    }
    if (toolShapesKey && TOOL_SHORTCUT_KEYS[tool]) {
      toolShapesKey.textContent = TOOL_SHORTCUT_KEYS[tool];
    }
  }

  state.stampDrawerOpen = tool === 'stamp' ? openStampDrawer : false;
  stampDrawer?.classList.toggle('hidden', !state.stampDrawerOpen);
  dismissInlineEditors();
  hideHoverPill();
  updateStyleBarVisibility();
  updateCursor();
  renderDraft();
}

function setActiveTool(tool, openStampDrawer = false) {
  setTool(tool, openStampDrawer);
}

function updateCursor() {
  viewport.className = 'viewport';
  if (state.isPanning || state.dragging?.moved) {
    viewport.classList.add('cursor-panning');
  } else if (state.spaceDown || state.tool === 'pan') {
    viewport.classList.add('cursor-pan');
  } else if (state.connectFromId) {
    viewport.classList.add('cursor-draw');
  } else if (state.tool === 'text') {
    viewport.classList.add('cursor-text');
  } else if (state.tool === 'pin') {
    viewport.classList.add('cursor-pin');
  } else if (state.tool !== 'select') {
    viewport.classList.add('cursor-draw');
  }
}

function jumpToElement(item) {
  if (!item) return;
  hideHoverPill();
  state.selectedIds = new Set([item.element_id]);
  renderSelection();
  if (isFrameElement(item)) {
    animateCameraToRect(item.bounds_left, item.bounds_top, item.bounds_width, item.bounds_height, 90);
  } else if (isPinElement(item)) {
    const pc = resolvePinCenter(item);
    focusWorldPoint(pc.cx, pc.cy, state.zoom < 0.75 ? 1 : null);
  } else {
    const b = getDisplayBoundsForItem(item);
    focusWorldPoint(b.cx, b.cy, state.zoom < 0.7 ? 1 : null);
  }
  spawnBloom(item, false);
}

// ============================================================================
// TIME-LAPSE REPLAY
// ============================================================================

function startReplay() {
  const ordered = visibleElementsOrdered();
  if (ordered.length === 0) {
    toast('Nothing on the canvas yet to replay.', 'err');
    return;
  }
  if (state.presenting) exitPresentMode();
  state.replayActive = true;
  state.replayOrdered = ordered;
  state.replayIndex = 0;
  state.replayPlaying = true;
  state.selectedIds.clear();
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
  if (current) spawnBloom(current, false);
  replayMeta.textContent = current
    ? `${current.author_label || shortKey(current.created_by)} · ${getElementDisplayLabel(current)}`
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

// ============================================================================
// MODALS & ⌘K COMMAND PALETTE WIRING
// ============================================================================

async function handleMermaidImported(data, hint) {
  for (const elItem of data?.applied ?? []) {
    markLocalWrite(elItem.element_id);
  }
  const prevIds = new Set(state.elementsById.keys());
  try {
    const elRes = await fetch('/api/elements').then((r) => r.json());
    state.elements.clear();
    for (const item of elRes.elements ?? []) {
      state.elements.set(compKey(item.tile_key, item.range_key), item);
      if (!prevIds.has(item.element_id)) markLocalWrite(item.element_id);
    }
    rebuildElementIndexes();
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
    // SSE delta also delivers imported records.
  }

  const added = [];
  for (const [id, item] of state.elementsById.entries()) {
    if (!prevIds.has(id)) added.push(item);
  }
  const newFrame = added.find(isFrameElement);
  if (newFrame) {
    state.selectedIds = new Set([newFrame.element_id]);
    renderSelection();
    animateCameraToRect(
      newFrame.bounds_left,
      newFrame.bounds_top,
      newFrame.bounds_width,
      newFrame.bounds_height,
      96,
    );
    spawnBloom(newFrame, false);
  } else if (added.length > 0) {
    const u = getUnionBounds(added);
    if (u) animateCameraToRect(u.left, u.top, u.width, u.height, 96);
    for (const it of added.slice(0, 6)) spawnBloom(it, false);
  } else if (hint) {
    focusWorldPoint(hint.origin_x + 360, hint.origin_y + 190);
  }

  const summary =
    data.status === 'pending'
      ? `Mermaid diagram proposed (${data.node_count} cards, ${data.edge_count} connectors) — awaiting owner settlement.`
      : `Imported Mermaid: ${data.node_count} cards & ${data.edge_count} connectors placed!`;
  toast(summary, data.status === 'pending' ? 'pending' : 'ok', 4000);
}

function handleCanvasSwitched(result, message) {
  hideHoverPill();
  if (state.replayActive) stopReplay();
  if (state.presenting) exitPresentMode();
  state.selectedIds.clear();
  state.activeStatusFilter = null;
  state.draftPrimitives = [];
  state.blueprintDirty = false;
  closeInspector(false);
  cancelConnectMode();
  dismissInlineEditors();
  closeAllPopovers();

  if (result.info) {
    state.info = result.info;
    state.muted = new Set(result.info.muted_authors ?? []);
  }
  state.elements.clear();
  for (const item of result.elements ?? []) {
    state.elements.set(compKey(item.tile_key, item.range_key), item);
  }
  rebuildElementIndexes();
  state.pending.clear();
  for (const prop of result.pending ?? []) {
    state.pending.set(prop.mutation_id, prop);
  }

  initDiffDigestForCurrentCanvas();
  updateHud();
  renderElements();
  renderDraft();
  fitToContent(false);
  void refreshCanvasesCache();
  toast(message || 'Canvas switched.', 'ok', 3000);
}

async function refreshCanvasesCache() {
  try {
    const res = await fetch('/api/canvases');
    if (res.ok) {
      const data = await res.json();
      state.canvasesCache = data.canvases ?? [];
    }
  } catch {
    // Non-fatal.
  }
}

const modals = createModals({
  canMutate,
  getInfo: () => state.info,
  getMeta: getElementMeta,
  shortKey,
  toast,
  getViewportCenterWorld,
  onElementPatched: (prevItem, data, verb) => applyPatchedResult(prevItem, data, verb),
  onMermaidImported: handleMermaidImported,
  onCanvasSwitched: handleCanvasSwitched,
});

const palette = createCommandPalette({
  getElements: visibleElementsOrdered,
  getNodeInfo: () => state.info,
  getCanvases: () => state.canvasesCache,
  canMutate,
  getMeta: getElementMeta,
  isFrame: isFrameElement,
  authorColor,
  shortKey,
  onSelectElement: (item) => jumpToElement(item),
  onFocusFrame: (frame) => jumpToElement(frame),
  onSelectPin: (pin) => {
    openReviewsDrawer();
    jumpToElement(pin);
    setTimeout(() => {
      const card = reviewsList.querySelector(`[data-pin-id="${CSS.escape(pin.element_id)}"]`);
      card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 60);
  },
  onSwitchCanvas: async (databaseId) => {
    try {
      const res = await fetch('/api/canvases/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ database: databaseId }),
      });
      const data = await res.json();
      if (res.ok) handleCanvasSwitched(data, `Switched to "${data.info?.database_name || databaseId}"`);
      else toast(data?.error?.message || 'Failed to switch canvas.', 'err');
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'err');
    }
  },
  setLens,
  toggleTilesOverlay,
  isTilesOverlayActive: () => state.tilesOverlay,
  toggleTheme,
  togglePresentMode,
  toggleRail,
  openReviewsDrawer,
  markDiffSeen,
  getTheme: () => state.theme,
  getLens: () => state.lens,
  isPresenting: () => state.presenting,
  getUnseenCount: () => state.unseenChanges.size,
  getCommands: () => [
    {
      id: 'mermaid',
      title: 'Import Mermaid Blueprint',
      subtitle: 'Generate editable Service Cards, bound arrows & a Frame from Mermaid syntax',
      keywords: 'flowchart diagram import architecture cards blueprint',
      icon: '⑂',
      disabled: !canMutate(),
      run: () => modals.openMermaidModal(),
    },
    {
      id: 'copy-svg',
      title: 'Copy Canvas as SVG',
      subtitle: 'Copy clean standalone vector SVG matching the active theme',
      keywords: 'export vector clipboard image svg',
      icon: '⎘',
      run: () => void exportVisibleCanvasSvg(false),
    },
    {
      id: 'download-svg',
      title: 'Download Canvas .svg',
      subtitle: 'Save clean standalone SVG file to disk',
      keywords: 'export save file vector svg',
      icon: '↓',
      run: () => void exportVisibleCanvasSvg(true),
    },
    {
      id: 'canvases',
      title: 'Switch / Create / Join Canvas',
      subtitle: 'Manage local LastDB databases on this node',
      keywords: 'database switch multi canvas create join',
      icon: '◈',
      run: () => modals.openCanvasModal('list'),
    },
    {
      id: 'share',
      title: 'Share Canvas & Manage Grants',
      subtitle: 'Copy read link and issue read / submit / write grants',
      keywords: 'share link grant permissions roster',
      icon: '↗',
      run: () => modals.openCanvasModal('share'),
    },
    {
      id: 'fit',
      title: 'Fit All Content',
      subtitle: 'Zoom and pan to frame every element on this canvas',
      keywords: 'zoom reset view center fit',
      icon: '⊡',
      shortcut: '0',
      run: () => fitToContent(),
    },
    {
      id: 'replay',
      title: state.replayActive ? 'Stop Time-Lapse Replay' : 'Start Time-Lapse Replay',
      subtitle: 'Watch chronological creation order across authors',
      keywords: 'history timeline playback replay',
      icon: '▶',
      run: () => {
        if (state.replayActive) stopReplay();
        else startReplay();
      },
    },
  ],
});

// ============================================================================
// INLINE EDITOR CHIP INITIALIZATION
// ============================================================================

function initInlineEditorControls() {
  // Sticky colors
  inlineStickyColors.replaceChildren();
  for (const c of modals.STICKY_COLORS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `chip-swatch${c.hex === state.stickyColor ? ' active' : ''}`;
    b.style.background = c.hex;
    b.title = c.name;
    b.onclick = () => {
      state.stickyColor = c.hex;
      for (const s of inlineStickyColors.children) s.classList.remove('active');
      b.classList.add('active');
    };
    inlineStickyColors.appendChild(b);
  }

  // Card status pills
  inlineCardStatuses.replaceChildren();
  for (const st of modals.CARD_STATUSES) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `status-pill-btn${st.id === state.cardStatus ? ' active' : ''}`;
    b.title = st.label;
    const dot = document.createElement('span');
    dot.className = 'status-pill-dot';
    dot.style.background = st.dot;
    b.appendChild(dot);
    b.onclick = () => {
      state.cardStatus = st.id;
      for (const s of inlineCardStatuses.children) s.classList.remove('active');
      b.classList.add('active');
    };
    inlineCardStatuses.appendChild(b);
  }

  // Card colors
  inlineCardColors.replaceChildren();
  for (const c of modals.BLOCK_COLORS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `chip-swatch${c.hex === state.cardColor ? ' active' : ''}`;
    b.style.background = c.hex;
    b.title = c.name;
    b.onclick = () => {
      state.cardColor = c.hex;
      for (const s of inlineCardColors.children) s.classList.remove('active');
      b.classList.add('active');
    };
    inlineCardColors.appendChild(b);
  }

  // Frame colors
  inlineFrameColors.replaceChildren();
  for (const c of modals.BLOCK_COLORS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `chip-swatch${c.hex === state.frameColor ? ' active' : ''}`;
    b.style.background = c.hex;
    b.dataset.color = c.hex;
    b.title = c.name;
    b.onclick = () => {
      state.frameColor = c.hex;
      for (const s of inlineFrameColors.children) s.classList.remove('active');
      b.classList.add('active');
      renderDraft();
    };
    inlineFrameColors.appendChild(b);
  }
}

// ============================================================================
// CANVAS POINTER INTERACTIONS (RESIZE, MARQUEE, MULTI-DRAG, ARROW, DRAW, PIN)
// ============================================================================

function findCardOrStickyAtPoint(world, excludeId = null) {
  const ordered = visibleElementsOrdered();
  for (let i = ordered.length - 1; i >= 0; i--) {
    const cand = ordered[i];
    if (excludeId && cand.element_id === excludeId) continue;
    if (isFrameElement(cand) || isPinElement(cand) || isArrowElement(cand)) continue;
    const b = getLiveBounds(cand);
    if (world.x >= b.left && world.x <= b.right && world.y >= b.top && world.y <= b.bottom) {
      return cand;
    }
  }
  return null;
}

function snapArrowPoint(world, excludeId = null) {
  const thresh = Math.max(18, Math.min(44, 28 / state.zoom));
  const near = findNearestPort(world, visibleElementsOrdered(), thresh, {
    excludeId,
    boundsMap: state.liveBounds,
  });
  if (near) return near;

  // If pointer is inside a card/sticky, pick its closest port seamlessly
  const inside = findCardOrStickyAtPoint(world, excludeId);
  if (inside) {
    const b = getLiveBounds(inside);
    let bestPort = 'right';
    let bestDist = Infinity;
    let bestPt = getPortPoint(b, 'right');
    for (const side of ['top', 'right', 'bottom', 'left']) {
      const pt = getPortPoint(b, side);
      const dist = Math.hypot(pt.x - world.x, pt.y - world.y);
      if (dist < bestDist) {
        bestDist = dist;
        bestPort = side;
        bestPt = pt;
      }
    }
    return { element: inside, port: bestPort, x: bestPt.x, y: bestPt.y, dist: bestDist };
  }
  return null;
}

function buildArrowPreview(d, world) {
  if (d.startSnap && d.endSnap) {
    const fb = getLiveBounds(d.startSnap.element);
    const tb = getLiveBounds(d.endSnap.element);
    const selfLoop = d.startSnap.element.element_id === d.endSnap.element.element_id;
    const routed = routeOrthogonalConnector(fb, tb, {
      fromPort: d.startSnap.port,
      toPort: d.endSnap.port,
      stub: 22,
      cornerRadius: 10,
      selfLoop,
    });
    return {
      t: 'path',
      d: routed.pathD,
      stroke: state.color,
      fill: 'none',
      sw: Math.max(2, Math.min(4, state.strokeWidth * 0.6)),
      dashed: state.dashedEnabled,
      arrow: true,
    };
  }

  if (d.startSnap) {
    const fb = getLiveBounds(d.startSnap.element);
    const virtualEnd = { left: world.x - 1, top: world.y - 1, width: 2, height: 2 };
    const routed = routeOrthogonalConnector(fb, virtualEnd, {
      fromPort: d.startSnap.port,
      stub: 20,
      cornerRadius: 10,
    });
    return {
      t: 'path',
      d: routed.pathD,
      stroke: state.color,
      fill: 'none',
      sw: Math.max(2, Math.min(4, state.strokeWidth * 0.6)),
      dashed: state.dashedEnabled,
      arrow: true,
    };
  }

  const endPt = d.endSnap ? { x: d.endSnap.x, y: d.endSnap.y } : world;
  return {
    t: 'line',
    x1: d.start.x,
    y1: d.start.y,
    x2: endPt.x,
    y2: endPt.y,
    stroke: state.color,
    sw: state.strokeWidth,
    dashed: state.dashedEnabled,
    arrow: true,
  };
}

svg.addEventListener('pointerdown', (e) => {
  hideHoverPill();
  cancelCameraAnimation();
  closeAllPopovers();
  dismissInlineEditors();

  // Track multi-touch pointers for pinch-to-zoom / two-finger pan
  if (e.pointerType === 'touch') {
    state.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (state.activePointers.size === 2) {
      const pts = [...state.activePointers.values()];
      state.pinchState = {
        dist: Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y),
        midX: (pts[0].x + pts[1].x) / 2,
        midY: (pts[0].y + pts[1].y) / 2,
        camX: state.camX,
        camY: state.camY,
        zoom: state.zoom,
      };
      state.drawing = null;
      state.marquee = null;
      state.dragging = null;
      renderDraft();
      return;
    }
  }

  // Panning via middle-click, Space+drag, Hand tool, or in Presentation Mode
  if (e.button === 1 || state.spaceDown || state.tool === 'pan' || state.presenting) {
    state.isPanning = true;
    state.panStart = { x: e.clientX, y: e.clientY, camX: state.camX, camY: state.camY };
    svg.setPointerCapture(e.pointerId);
    hideHoverPill();
    updateCursor();
    return;
  }
  if (e.button !== 0) return;

  const world = screenToWorld(e.clientX, e.clientY);

  // One-click Connect-from-card mode
  if (state.connectFromId) {
    const fromId = state.connectFromId;
    const hitGroup = e.target.closest?.('.element-group');
    const hitId = hitGroup?.getAttribute('data-id');
    const target =
      (hitId && hitId !== fromId ? getElementById(hitId) : null) ||
      findCardOrStickyAtPoint(world, fromId);
    cancelConnectMode();
    if (target && !isPinElement(target) && !isArrowElement(target) && !isFrameElement(target)) {
      const fromEl = getElementById(fromId);
      if (fromEl) {
        const ports = chooseBestPorts(getLiveBounds(fromEl), getLiveBounds(target));
        void commitElement(
          {
            block: 'arrow',
            from_id: fromEl.element_id,
            from_port: ports.fromPort,
            to_id: target.element_id,
            to_port: ports.toPort,
            color: state.color,
            dashed: state.dashedEnabled,
            sw: 2.2,
          },
          true,
        );
      }
    }
    return;
  }

  // 1. Check 4-corner Resize Handle first
  const resizeHandleEl = e.target.closest?.('.resize-handle');
  if (resizeHandleEl && state.tool === 'select' && canMutate() && !state.replayActive) {
    const primary = getPrimarySelected();
    const handle = resizeHandleEl.getAttribute('data-handle');
    if (primary && isResizableBlock(primary) && handle) {
      const origBounds = getElementBounds(primary);
      const kind = isFrameElement(primary)
        ? 'frame'
        : isCardElement(primary)
          ? 'card'
          : isStickyElement(primary)
            ? 'sticky'
            : primary.element_kind;
      state.resizing = {
        item: primary,
        kind,
        handle,
        origBounds,
        startClientX: e.clientX,
        startClientY: e.clientY,
        curBounds: {
          bounds_left: origBounds.left,
          bounds_top: origBounds.top,
          w: origBounds.width,
          h: origBounds.height,
        },
        moved: false,
      };
      svg.setPointerCapture(e.pointerId);
      positionSelectionBar();
      return;
    }
  }

  // 2. Select Tool: Element click / multi-select / group drag / marquee
  if (state.tool === 'select') {
    const targetGroup = e.target.closest?.('.element-group');
    const hitId = targetGroup?.getAttribute('data-id') || null;
    const hitItem = hitId ? state.elementsById.get(hitId) : null;

    if (hitItem) {
      state.pendingCardClickId = null;
      if (e.shiftKey) {
        if (state.selectedIds.has(hitItem.element_id)) {
          state.selectedIds.delete(hitItem.element_id);
        } else {
          state.selectedIds.add(hitItem.element_id);
        }
      } else if (!state.selectedIds.has(hitItem.element_id)) {
        state.selectedIds = new Set([hitItem.element_id]);
        if (state.inspectorClosedId && state.inspectorClosedId !== hitItem.element_id) {
          state.inspectorClosedId = null;
        }
      }

      renderSelection();

      // Clicking a Review Pin opens the Review Threads drawer and highlights its card
      if (isPinElement(hitItem) && !e.shiftKey) {
        openReviewsDrawer();
        setTimeout(() => {
          const card = reviewsList.querySelector(`[data-pin-id="${CSS.escape(hitItem.element_id)}"]`);
          card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }, 40);
      }

      // Auto-open Inspector on single Service Card click in Architecture or Live Status lens
      const eligibleCardAutoInspect =
        !e.shiftKey &&
        !state.presenting &&
        (state.lens === 'arch' || state.lens === 'status') &&
        isCardElement(hitItem) &&
        state.selectedIds.size === 1 &&
        state.selectedIds.has(hitItem.element_id);

      // Start dragging selected items (bound arrows follow endpoints automatically)
      if (canMutate() && !state.replayActive && !isBoundArrow(hitItem) && state.selectedIds.has(hitItem.element_id)) {
        if (eligibleCardAutoInspect) {
          state.pendingCardClickId = hitItem.element_id;
        }
        let dragItems = getSelectedElements().filter((it) => !isBoundArrow(it));
        const selectedIdSet = new Set(dragItems.map((it) => it.element_id));
        // Skip anchored pins whose target card is already being dragged (they ride along via rel_x/rel_y)
        dragItems = dragItems.filter((it) => {
          if (!isPinElement(it)) return true;
          const tid = getElementMeta(it)?.target_id;
          return !tid || !selectedIdSet.has(tid);
        });

        // Smart Frame Move: dragging a single Frame (without Alt) carries enclosed elements
        if (dragItems.length === 1 && isFrameElement(dragItems[0]) && !e.altKey) {
          const frame = dragItems[0];
          const enclosed = getItemsForFrame(frame, visibleElementsOrdered());
          const seen = new Set([frame.element_id]);
          for (const inner of enclosed) {
            if (!inner || seen.has(inner.element_id)) continue;
            if (isBoundArrow(inner)) continue;
            if (isPinElement(inner) && getElementMeta(inner)?.target_id) continue;
            seen.add(inner.element_id);
            dragItems.push(inner);
          }
        }

        const dragIdSet = new Set(dragItems.map((it) => it.element_id));
        const otherBounds = visibleElementsOrdered()
          .filter(
            (it) =>
              !dragIdSet.has(it.element_id) &&
              !isBoundArrow(it) &&
              !isPinElement(it),
          )
          .map((it) => getElementBounds(it));

        const entries = dragItems.map((item) => {
          const domGroup =
            svg.querySelector(`.element-group[data-id="${CSS.escape(item.element_id)}"]`) || null;
          let anchoredTarget = null;
          let origRelX = 0;
          let origRelY = 0;
          let origLeft = item.bounds_left;
          let origTop = item.bounds_top;
          if (isPinElement(item)) {
            const pc = resolvePinCenter(item);
            if (pc.target) {
              anchoredTarget = pc.target;
              origRelX = pc.cx - pc.target.bounds_left;
              origRelY = pc.cy - pc.target.bounds_top;
              origLeft = pc.cx - 16;
              origTop = pc.cy - 16;
            }
          }
          return {
            item,
            domGroup,
            anchoredTarget,
            origRelX,
            origRelY,
            curRelX: origRelX,
            curRelY: origRelY,
            origLeft,
            origTop,
            curLeft: origLeft,
            curTop: origTop,
          };
        });

        const unionOrig = getUnionBounds(dragItems);
        state.dragging = {
          entries,
          unionOrig,
          otherBounds,
          startClientX: e.clientX,
          startClientY: e.clientY,
          moved: false,
        };
        svg.setPointerCapture(e.pointerId);
      } else if (eligibleCardAutoInspect && state.inspectorClosedId !== hitItem.element_id) {
        // Read-only / replay node: no drag possible, open Inspector immediately
        openInspector(hitItem);
      }
      return;
    }

    // Empty canvas click/drag -> Marquee Multi-Select & close Inspector
    state.pendingCardClickId = null;
    if (!e.shiftKey) {
      state.selectedIds.clear();
      closeInspector(false);
      renderSelection();
    }
    state.marquee = {
      startWorld: world,
      curWorld: world,
      additive: e.shiftKey,
      baseIds: new Set(state.selectedIds),
      moved: false,
    };
    svg.setPointerCapture(e.pointerId);
    return;
  }

  // 3. Mutation tools require write/propose grant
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
    positionInlineEditor(textPopover, world.x, world.y, 310, 48);
    textPopover.classList.remove('hidden');
    textInput.value = '';
    setTimeout(() => textInput.focus(), 10);
    return;
  }

  if (state.tool === 'sticky') {
    openInlineStickyAt(world.x, world.y);
    return;
  }

  if (state.tool === 'card') {
    openInlineCardAt(world.x, world.y);
    return;
  }

  if (state.tool === 'pin') {
    openInlinePinAt(world.x, world.y);
    return;
  }

  // Drag-based tools: pen, rect, circle, arrow, frame
  svg.setPointerCapture(e.pointerId);
  if (state.tool === 'pen') {
    state.drawing = {
      kind: 'pen',
      points: [world],
      preview: {
        t: 'path',
        d: `M ${world.x} ${world.y}`,
        stroke: state.color,
        fill: 'none',
        sw: state.strokeWidth,
        dashed: state.dashedEnabled,
      },
    };
  } else if (state.tool === 'arrow') {
    const startSnap = snapArrowPoint(world);
    const startPt = startSnap ? { x: startSnap.x, y: startSnap.y } : world;
    state.drawing = {
      kind: 'arrow',
      start: startPt,
      startSnap,
      endSnap: null,
      leftStartEl: false,
      preview: null,
    };
    renderDraft();
  } else if (state.tool === 'frame') {
    state.drawing = {
      kind: 'frame',
      start: world,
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
  // Touch pinch-to-zoom / two-finger pan
  if (e.pointerType === 'touch' && state.activePointers.has(e.pointerId)) {
    state.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (state.activePointers.size === 2 && state.pinchState) {
      const pts = [...state.activePointers.values()];
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      const ps = state.pinchState;
      const ratio = ps.dist > 4 ? dist / ps.dist : 1;
      const nextZoom = Math.max(0.15, Math.min(4, ps.zoom * ratio));
      const rect = svg.getBoundingClientRect();
      const worldMidX = ps.camX + (ps.midX - rect.left) / ps.zoom;
      const worldMidY = ps.camY + (ps.midY - rect.top) / ps.zoom;
      state.zoom = nextZoom;
      state.camX = worldMidX - (midX - rect.left) / nextZoom;
      state.camY = worldMidY - (midY - rect.top) / nextZoom;
      updateCameraTransform();
      return;
    }
  }

  const world = screenToWorld(e.clientX, e.clientY);
  state.hoverWorld = world;
  const ts = state.config.tile_size || 1024;
  const col = Math.floor(world.x / ts);
  const row = Math.floor(world.y / ts);
  coordReadout.textContent = `t:${col}:${row} · ${Math.round(world.x)}, ${Math.round(world.y)}`;

  if (state.isPanning && state.panStart) {
    state.camX = state.panStart.camX - (e.clientX - state.panStart.x) / state.zoom;
    state.camY = state.panStart.camY - (e.clientY - state.panStart.y) / state.zoom;
    updateCameraTransform();
    return;
  }

  // 1. Live 4-Corner Resize
  if (state.resizing) {
    const rz = state.resizing;
    const dx = (e.clientX - rz.startClientX) / state.zoom;
    const dy = (e.clientY - rz.startClientY) / state.zoom;
    if (!rz.moved && Math.hypot(e.clientX - rz.startClientX, e.clientY - rz.startClientY) > 3) {
      rz.moved = true;
      hideHoverPill();
    }
    if (rz.moved) {
      const clamped = clampResizeBounds(rz.origBounds, rz.handle, dx, dy, rz.kind);
      rz.curBounds = clamped;
      state.liveBounds.set(rz.item.element_id, {
        left: clamped.bounds_left,
        top: clamped.bounds_top,
        right: clamped.bounds_left + clamped.w,
        bottom: clamped.bounds_top + clamped.h,
        width: clamped.w,
        height: clamped.h,
        cx: clamped.bounds_left + clamped.w / 2,
        cy: clamped.bounds_top + clamped.h / 2,
      });

      const domGroup = svg.querySelector(`.element-group[data-id="${CSS.escape(rz.item.element_id)}"]`);
      if (domGroup) {
        domGroup.setAttribute('transform', `translate(${clamped.bounds_left} ${clamped.bounds_top})`);
        domGroup.replaceChildren();
        renderElementContent(rz.item, domGroup, clamped.w, clamped.h);
      }

      renderConnectors();
      renderPins();
      renderSelectionOverlay();
      if (state.inspectorOpen) {
        document.getElementById('insp-bounds').textContent =
          `${clamped.bounds_left}, ${clamped.bounds_top} · ${clamped.w}×${clamped.h}`;
      }
    }
    return;
  }

  // 2. Real-time Multi-Drag / Frame-Contents Drag with Snap Guides
  if (state.dragging) {
    const d = state.dragging;
    if (!d.moved && Math.hypot(e.clientX - d.startClientX, e.clientY - d.startClientY) > 4) {
      d.moved = true;
      state.pendingCardClickId = null;
      for (const en of d.entries) en.domGroup?.classList.add('dragging');
      hideHoverPill();
      positionSelectionBar();
      updateCursor();
    }
    if (d.moved) {
      let dx = (e.clientX - d.startClientX) / state.zoom;
      let dy = (e.clientY - d.startClientY) / state.zoom;

      if (e.shiftKey) {
        dx = Math.round(dx / 16) * 16;
        dy = Math.round(dy / 16) * 16;
        state.snapGuides = [];
      } else if (d.unionOrig && d.otherBounds.length > 0) {
        const candidateUnion = {
          left: d.unionOrig.left + dx,
          top: d.unionOrig.top + dy,
          width: d.unionOrig.width,
          height: d.unionOrig.height,
        };
        const thresh = Math.max(4, Math.min(12, 7 / state.zoom));
        const snapped = computeSnapGuides(candidateUnion, d.otherBounds, thresh);
        dx += snapped.dx;
        dy += snapped.dy;
        state.snapGuides = snapped.guides;
      } else {
        state.snapGuides = [];
      }

      for (const en of d.entries) {
        en.curLeft = Math.round(en.origLeft + dx);
        en.curTop = Math.round(en.origTop + dy);
        if (en.anchoredTarget) {
          en.curRelX = Math.round(en.origRelX + dx);
          en.curRelY = Math.round(en.origRelY + dy);
          state.livePinCenters.set(en.item.element_id, {
            cx: en.anchoredTarget.bounds_left + en.curRelX,
            cy: en.anchoredTarget.bounds_top + en.curRelY,
            target: en.anchoredTarget,
          });
        }
        state.liveBounds.set(en.item.element_id, {
          left: en.curLeft,
          top: en.curTop,
          right: en.curLeft + en.item.bounds_width,
          bottom: en.curTop + en.item.bounds_height,
          width: en.item.bounds_width,
          height: en.item.bounds_height,
          cx: en.curLeft + en.item.bounds_width / 2,
          cy: en.curTop + en.item.bounds_height / 2,
        });
        if (en.domGroup) {
          if (isPinElement(en.item)) {
            const pc = resolvePinCenter(en.item);
            en.domGroup.setAttribute('transform', `translate(${pc.cx} ${pc.cy})`);
          } else {
            en.domGroup.setAttribute('transform', `translate(${en.curLeft} ${en.curTop})`);
          }
        }
      }

      renderConnectors();
      renderPins();
      renderSelectionOverlay();
      renderGuides();
      if (state.inspectorOpen && d.entries.length === 1) {
        const en = d.entries[0];
        document.getElementById('insp-bounds').textContent =
          `${en.curLeft}, ${en.curTop} · ${Math.round(en.item.bounds_width)}×${Math.round(en.item.bounds_height)}`;
      }
    }
    return;
  }

  // 3. Marquee Multi-Select Box
  if (state.marquee) {
    const mq = state.marquee;
    mq.curWorld = world;
    if (!mq.moved && Math.hypot(world.x - mq.startWorld.x, world.y - mq.startWorld.y) > 4 / state.zoom) {
      mq.moved = true;
      hideHoverPill();
      positionSelectionBar();
    }
    if (mq.moved) {
      const rect = {
        left: Math.min(mq.startWorld.x, mq.curWorld.x),
        right: Math.max(mq.startWorld.x, mq.curWorld.x),
        top: Math.min(mq.startWorld.y, mq.curWorld.y),
        bottom: Math.max(mq.startWorld.y, mq.curWorld.y),
      };
      const matched = computeMarqueeSelection(rect, visibleElementsOrdered(), {
        connectorBoundsMap: state.connectorBounds,
      });
      state.selectedIds = mq.additive ? new Set([...mq.baseIds, ...matched]) : new Set(matched);
      renderSelectionOverlay();
      renderGuides();
    }
    return;
  }

  // 4. Active Drawing Tool
  if (state.drawing) {
    hideHoverPill();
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
          dashed: state.dashedEnabled,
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
        dashed: state.dashedEnabled,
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
      const startId = d.startSnap?.element?.element_id || null;
      if (startId && !d.leftStartEl) {
        const sb = getLiveBounds(d.startSnap.element);
        if (world.x < sb.left - 14 || world.x > sb.right + 14 || world.y < sb.top - 14 || world.y > sb.bottom + 14) {
          d.leftStartEl = true;
        }
      }
      const endSnap = snapArrowPoint(world, d.leftStartEl ? null : startId);
      d.endSnap = endSnap;
      d.preview = buildArrowPreview(d, world);
    } else if (d.kind === 'frame') {
      const maxFrame = state.config.max_frame_span ?? 1600;
      const x = Math.min(d.start.x, world.x);
      const y = Math.min(d.start.y, world.y);
      const width = Math.min(maxFrame, Math.max(16, Math.abs(world.x - d.start.x)));
      const height = Math.min(maxFrame, Math.max(16, Math.abs(world.y - d.start.y)));
      d.previewRect = { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
    }
    renderDraft();
    return;
  }

  // 5. Hover Magnetic Port Snap for Arrow Tool
  if (state.tool === 'arrow' && canMutate()) {
    const snap = snapArrowPoint(world);
    const prev = state.arrowHoverSnap;
    const changed =
      Boolean(snap) !== Boolean(prev) ||
      (snap && prev && (snap.element.element_id !== prev.element.element_id || snap.port !== prev.port));
    state.arrowHoverSnap = snap;
    if (changed) renderGuides();
  }

  // 6. Hover Attribution Pill in Select Tool (strictly clamped inside #viewport)
  if (
    state.tool === 'select' &&
    !state.presenting &&
    !state.railResizing &&
    !modals.isAnyOpen() &&
    !palette.isOpen()
  ) {
    const targetGroup = e.target.closest?.('.element-group');
    const hitId = targetGroup?.getAttribute('data-id');
    const item = hitId ? state.elementsById.get(hitId) : null;
    if (item && !state.selectedIds.has(item.element_id)) {
      hoverPill.replaceChildren();
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.style.background = authorColor(item.created_by);
      const author = document.createElement('span');
      author.textContent = item.author_label || shortKey(item.created_by);
      hoverPill.appendChild(dot);
      hoverPill.appendChild(author);
      const label = getElementDisplayLabel(item);
      if (label) {
        const sub = document.createElement('span');
        sub.className = 'sub';
        sub.textContent = `· ${truncateText(label, 38)}`;
        hoverPill.appendChild(sub);
      }
      positionHoverPill(e.clientX, e.clientY);
    } else {
      hideHoverPill();
    }
  } else {
    hideHoverPill();
  }

  if (state.tool === 'stamp') {
    renderDraft();
  }
});

svg.addEventListener('pointerleave', hideHoverPill);
viewport?.addEventListener('pointerleave', hideHoverPill);
window.addEventListener('blur', hideHoverPill);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hideHoverPill();
});

function finishPointerInteraction(e) {
  if (e?.pointerType === 'touch') {
    state.activePointers.delete(e.pointerId);
    if (state.activePointers.size < 2) state.pinchState = null;
  }

  if (state.isPanning) {
    state.pendingCardClickId = null;
    state.isPanning = false;
    state.panStart = null;
    updateCursor();
    positionSelectionBar();
    return;
  }

  if (state.resizing) {
    state.pendingCardClickId = null;
    const rz = state.resizing;
    state.resizing = null;
    state.liveBounds.clear();
    if (rz.moved) {
      void commitResize(rz);
    } else {
      renderSelection();
    }
    return;
  }

  if (state.dragging) {
    const d = state.dragging;
    const pendingCardId = state.pendingCardClickId;
    state.dragging = null;
    state.pendingCardClickId = null;
    state.snapGuides = [];
    state.liveBounds.clear();
    state.livePinCenters.clear();
    for (const en of d.entries) en.domGroup?.classList.remove('dragging');
    renderGuides();
    updateCursor();
    if (d.moved) {
      void commitDragMove(d);
    } else if (
      pendingCardId &&
      !state.presenting &&
      (state.lens === 'arch' || state.lens === 'status') &&
      state.selectedIds.size === 1 &&
      state.selectedIds.has(pendingCardId) &&
      state.inspectorClosedId !== pendingCardId
    ) {
      const card = state.elementsById.get(pendingCardId);
      if (card && isCardElement(card)) {
        openInspector(card);
      }
    }
    positionSelectionBar();
    return;
  }

  if (state.marquee) {
    state.pendingCardClickId = null;
    state.marquee = null;
    renderGuides();
    renderSelection();
    return;
  }

  if (!state.drawing) return;
  const d = state.drawing;
  state.drawing = null;

  if (d.kind === 'frame') {
    const maxFrame = state.config.max_frame_span ?? 1600;
    let rect;
    if (!d.previewRect || (d.previewRect.width < 24 && d.previewRect.height < 24)) {
      rect = {
        x: Math.round(d.start.x - 320),
        y: Math.round(d.start.y - 210),
        width: 640,
        height: 420,
      };
    } else {
      rect = {
        x: d.previewRect.x,
        y: d.previewRect.y,
        width: Math.min(maxFrame, Math.max(240, d.previewRect.width)),
        height: Math.min(1200, Math.max(160, d.previewRect.height)),
      };
    }
    state.frameColor = modals.BLOCK_COLORS.some((c) => c.hex === state.color)
      ? state.color
      : state.frameColor;
    for (const chip of inlineFrameColors.children) {
      chip.classList.toggle('active', chip.dataset.color === state.frameColor);
    }
    openInlineFrameForRect(rect);
    return;
  }

  if (d.kind === 'arrow') {
    const world = e ? screenToWorld(e.clientX, e.clientY) : state.hoverWorld;
    renderDraft();
    // Bound orthogonal connector when snapped to card(s)
    if (d.startSnap && d.endSnap) {
      void commitElement(
        {
          block: 'arrow',
          from_id: d.startSnap.element.element_id,
          from_port: d.startSnap.port,
          to_id: d.endSnap.element.element_id,
          to_port: d.endSnap.port,
          color: state.color,
          dashed: state.dashedEnabled,
          sw: Math.max(2, Math.min(4, state.strokeWidth * 0.6)),
        },
        true,
      );
      return;
    }

    const endPt = d.endSnap ? { x: d.endSnap.x, y: d.endSnap.y } : world;
    if (Math.hypot(endPt.x - d.start.x, endPt.y - d.start.y) < 10) return;

    if (state.batchMode && !d.startSnap && !d.endSnap) {
      state.draftPrimitives.push({
        t: 'line',
        x1: d.start.x,
        y1: d.start.y,
        x2: endPt.x,
        y2: endPt.y,
        stroke: state.color,
        sw: state.strokeWidth,
        dashed: state.dashedEnabled,
        arrow: true,
      });
      renderDraft();
      updateStyleBarVisibility();
      return;
    }

    void commitElement(
      {
        block: 'arrow',
        x1: d.start.x,
        y1: d.start.y,
        x2: endPt.x,
        y2: endPt.y,
        ...(d.startSnap ? { from_id: d.startSnap.element.element_id, from_port: d.startSnap.port } : {}),
        ...(d.endSnap ? { to_id: d.endSnap.element.element_id, to_port: d.endSnap.port } : {}),
        color: state.color,
        dashed: state.dashedEnabled,
        sw: Math.max(2, Math.min(4, state.strokeWidth * 0.6)),
      },
      true,
    );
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
      ...(state.dashedEnabled ? { dashed: true } : {}),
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
    const kind = d.kind === 'rect' || d.kind === 'circle' ? 'diagram' : 'sketch';
    void commitWorldPrimitives([finalized], kind, '');
  }
}

svg.addEventListener('pointerup', finishPointerInteraction);
svg.addEventListener('pointercancel', finishPointerInteraction);

// Double-click to edit structured blocks, connectors, pins & text labels
// (Preserves world-coordinate fallback since setPointerCapture redirects dblclick targets to #canvas-svg!)
svg.addEventListener('dblclick', (e) => {
  if (state.presenting) return;
  if (state.tool !== 'select' && state.tool !== 'pan') return;

  let hitId = e.target.closest?.('.element-group')?.getAttribute('data-id') || null;

  if (!hitId) {
    const world = screenToWorld(e.clientX, e.clientY);
    const ordered = visibleElementsOrdered();

    // 1. Check pins first (topmost layer)
    for (let i = ordered.length - 1; i >= 0; i--) {
      const cand = ordered[i];
      if (!isPinElement(cand)) continue;
      const pc = resolvePinCenter(cand);
      if (Math.hypot(world.x - pc.cx, world.y - pc.cy) <= 18) {
        hitId = cand.element_id;
        break;
      }
    }

    // 2. Check non-frame foreground editable blocks (cards, stickies, text)
    if (!hitId) {
      for (let i = ordered.length - 1; i >= 0; i--) {
        const cand = ordered[i];
        if (!isEditableBlock(cand) || isFrameElement(cand) || isPinElement(cand) || isBoundArrow(cand)) {
          continue;
        }
        const inBox =
          world.x >= cand.bounds_left - 6 &&
          world.x <= cand.bounds_left + cand.bounds_width + 6 &&
          world.y >= cand.bounds_top - 6 &&
          world.y <= cand.bounds_top + cand.bounds_height + 6;
        if (inBox) {
          hitId = cand.element_id;
          break;
        }
      }
    }

    // 3. Check bound connectors (distance to routed polyline)
    if (!hitId) {
      for (let i = ordered.length - 1; i >= 0; i--) {
        const cand = ordered[i];
        if (!isBoundArrow(cand)) continue;
        const resolved = resolveBoundArrowGeometry(cand, 0);
        if (!resolved?.points) continue;
        for (let pi = 0; pi < resolved.points.length - 1; pi++) {
          if (pointSegDist(world, resolved.points[pi], resolved.points[pi + 1]) <= 12) {
            hitId = cand.element_id;
            break;
          }
        }
        if (hitId) break;
      }
    }

    // 4. Check frames last (header strip or border perimeter)
    if (!hitId) {
      for (let i = ordered.length - 1; i >= 0; i--) {
        const cand = ordered[i];
        if (!isFrameElement(cand)) continue;
        const inBox =
          world.x >= cand.bounds_left - 6 &&
          world.x <= cand.bounds_left + cand.bounds_width + 6 &&
          world.y >= cand.bounds_top - 6 &&
          world.y <= cand.bounds_top + cand.bounds_height + 6;
        if (inBox) {
          hitId = cand.element_id;
          break;
        }
      }
    }
  }

  if (!hitId) return;
  const item = state.elementsById.get(hitId);
  if (!item || !isEditableBlock(item)) return;
  if (!canMutate()) {
    toast('Read-only replica: switch to a write or submit node to edit blocks.', 'err');
    return;
  }
  state.selectedIds = new Set([item.element_id]);
  renderSelection();
  modals.openBlockEditor(item);
});

svg.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    hideHoverPill();
    cancelCameraAnimation();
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

// ============================================================================
// MINIMAP NAVIGATION & GLOBAL HOVER-PILL BOUNDARY GUARD
// ============================================================================

let minimapDragging = false;
function jumpMinimap(e) {
  if (!minimap._map) return;
  const r = minimap.getBoundingClientRect();
  const mx = e.clientX - r.left;
  const my = e.clientY - r.top;
  const { scale, ox, oy } = minimap._map;
  focusWorldPoint((mx - ox) / scale, (my - oy) / scale, null, false);
}
minimap.addEventListener('pointerdown', (e) => {
  hideHoverPill();
  minimapDragging = true;
  jumpMinimap(e);
});
window.addEventListener('pointermove', (e) => {
  if (minimapDragging) jumpMinimap(e);
  if (hoverPill && !hoverPill.classList.contains('hidden')) {
    const vpRect = viewport?.getBoundingClientRect();
    if (
      !vpRect ||
      e.clientX < vpRect.left ||
      e.clientX > vpRect.right ||
      e.clientY < vpRect.top ||
      e.clientY > vpRect.bottom ||
      !svg.contains(e.target)
    ) {
      hideHoverPill();
    }
  }
});
window.addEventListener('pointerup', () => {
  minimapDragging = false;
});

// ============================================================================
// KEYBOARD SHORTCUTS
// ============================================================================

window.addEventListener('keydown', (e) => {
  // Presentation Mode navigation
  if (state.presenting) {
    if (e.key === 'Escape') {
      e.preventDefault();
      exitPresentMode();
      return;
    }
    if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown') {
      e.preventDefault();
      focusPresentSlide(state.presentIndex + 1);
      return;
    }
    if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
      e.preventDefault();
      focusPresentSlide(state.presentIndex - 1);
      return;
    }
    return;
  }

  // ⌘K / Ctrl+K toggles instant search & command palette from anywhere
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    modals.closeAll();
    dismissInlineEditors();
    closeAllPopovers();
    palette.toggle();
    return;
  }

  if (e.key === 'Escape') {
    hideHoverPill();
    if (palette.isOpen()) {
      palette.close();
      return;
    }
    if (modals.isAnyOpen()) {
      modals.closeAll();
      return;
    }
    if (state.connectFromId) {
      cancelConnectMode();
      return;
    }
    const hadStatusFilter = Boolean(state.activeStatusFilter);
    if (hadStatusFilter) {
      state.activeStatusFilter = null;
    }
    state.selectedIds.clear();
    state.stampDrawerOpen = false;
    stampDrawer?.classList.add('hidden');
    dismissInlineEditors();
    closeAllPopovers();
    closeInspector(false);
    if (hadStatusFilter) {
      renderElements();
    } else {
      renderSelection();
    }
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

  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'd' && state.selectedIds.size > 0) {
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

  if (e.metaKey || e.ctrlKey || e.altKey) return;

  if (e.key === '[') {
    e.preventDefault();
    toggleRail();
    return;
  }

  if (e.key.toLowerCase() === 'g') {
    e.preventDefault();
    toggleTilesOverlay();
    return;
  }

  if (e.key === '0') {
    fitToContent();
    return;
  }

  if (e.key === '?') {
    helpPopover.classList.toggle('hidden');
    return;
  }

  const toolMap = {
    v: 'select',
    h: 'pan',
    b: 'card',
    a: 'arrow',
    n: 'sticky',
    m: 'pin',
    p: 'pen',
    r: 'rect',
    c: 'circle',
    t: 'text',
    f: 'frame',
    s: 'stamp',
  };
  const mapped = toolMap[e.key.toLowerCase()];
  if (mapped) {
    if (!MUTATION_TOOLS.has(mapped) || canMutate()) {
      setTool(mapped, mapped === 'stamp' ? !state.stampDrawerOpen : false);
    }
    return;
  }

  if ((e.key === 'Delete' || e.key === 'Backspace') && state.selectedIds.size > 0 && canMutate()) {
    e.preventDefault();
    void deleteSelected();
  }
});

window.addEventListener('keyup', (e) => {
  if (e.code === 'Space') {
    state.spaceDown = false;
    updateCursor();
  }
});

// ============================================================================
// UI CONTROL WIRING
// ============================================================================

// Unified Header
brandBtn.addEventListener('click', () => fitToContent());
btnCanvasSwitcher.addEventListener('click', () => {
  hideHoverPill();
  modals.openCanvasModal('list');
});
btnToggleRail.addEventListener('click', toggleRail);
btnToggleTiles?.addEventListener('click', toggleTilesOverlay);
btnPalette.addEventListener('click', () => {
  hideHoverPill();
  modals.closeAll();
  dismissInlineEditors();
  closeAllPopovers();
  palette.toggle();
});
if (dockCmdBtn) {
  dockCmdBtn.addEventListener('click', () => {
    hideHoverPill();
    modals.closeAll();
    dismissInlineEditors();
    closeAllPopovers();
    palette.open();
  });
}
btnTheme.addEventListener('click', toggleTheme);
btnPresent.addEventListener('click', togglePresentMode);
btnShare.addEventListener('click', () => {
  hideHoverPill();
  modals.openCanvasModal('share');
});

for (const btn of lensSwitcher.querySelectorAll('.lens-btn')) {
  btn.addEventListener('click', () => setLens(btn.dataset.lens));
}

function toggleNodePopover() {
  const willOpen = nodePopover.classList.contains('hidden');
  closeAllPopovers();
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
  closeAllPopovers();
  modals.openCanvasModal('list');
});
document.getElementById('btn-open-share').addEventListener('click', () => {
  closeAllPopovers();
  modals.openCanvasModal('share');
});

// Diff Digest Popover
btnDiffDigest.addEventListener('click', () => {
  const willOpen = diffPopover.classList.contains('hidden');
  closeAllPopovers();
  diffPopover.classList.toggle('hidden', !willOpen);
  btnDiffDigest.classList.toggle('active', willOpen);
  if (willOpen) renderDiffDigestUi();
});
diffPopoverClose.addEventListener('click', () => {
  diffPopover.classList.add('hidden');
  btnDiffDigest.classList.remove('active');
});
btnDiffHighlight.addEventListener('change', () => {
  state.diffHighlightEnabled = btnDiffHighlight.checked;
  renderDiffHighlights();
  renderLiveStatusSummary();
});
btnDiffClear.addEventListener('click', markDiffSeen);

syncBtn.addEventListener('click', async () => {
  pulseSyncDot();
  try {
    const res = await fetch('/api/sync', { method: 'POST' });
    if (res.ok) {
      const data = await res.json();
      if (data.info) {
        state.info = data.info;
        updateHud();
      }
      if ((data.upserted?.length || 0) > 0 || (data.deleted?.length || 0) > 0) {
        toast(`Synced ${data.upserted?.length || 0} update(s) from local LastDB.`, 'ok', 2200);
      }
    }
  } catch {
    toast('Sync request failed.', 'err', 3000);
  }
});

// Left Rail Controls
for (const tab of leftRail.querySelectorAll('.rail-tab')) {
  tab.addEventListener('click', () => setRailTab(tab.dataset.railTab));
}
if (railResizer && leftRail) {
  railResizer.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || state.railCollapsed) return;
    e.preventDefault();
    hideHoverPill();
    const startW = leftRail.getBoundingClientRect().width;
    state.railResizing = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startW,
      tab: state.railTab,
    };
    leftRail.classList.add('resizing');
    railResizer.classList.add('resizing', 'dragging');
    document.body.style.cursor = 'col-resize';
    railResizer.setPointerCapture?.(e.pointerId);
  });

  railResizer.addEventListener('pointermove', (e) => {
    const rr = state.railResizing;
    if (!rr) return;
    const nextW = Math.max(240, Math.min(520, Math.round(rr.startW + (e.clientX - rr.startX))));
    leftRail.style.width = `${nextW}px`;
    if (rr.tab === 'blueprint') {
      state.railBlueprintWidth = nextW;
    } else {
      state.railOutlineWidth = nextW;
    }
    positionSelectionBar();
    renderMinimap();
  });

  const finishRailResize = () => {
    if (!state.railResizing) return;
    state.railResizing = null;
    leftRail.classList.remove('resizing');
    railResizer.classList.remove('resizing', 'dragging');
    document.body.style.cursor = '';
    updateCameraTransform();
    positionSelectionBar();
  };

  railResizer.addEventListener('pointerup', finishRailResize);
  railResizer.addEventListener('pointercancel', finishRailResize);
  railResizer.addEventListener('dblclick', () => {
    if (state.railTab === 'blueprint') state.railBlueprintWidth = null;
    else state.railOutlineWidth = null;
    applyRailWidthForTab();
    setTimeout(() => {
      updateCameraTransform();
      positionSelectionBar();
    }, 190);
  });
}
btnRailNewFrame.addEventListener('click', () => {
  if (!canMutate()) {
    toast('Read-only replica: cannot create frames on this node.', 'err');
    return;
  }
  setTool('frame');
  toast('Click or drag on canvas to place a Named Frame.', 'ok', 2400);
});
btnBpFromCanvas.addEventListener('click', () => syncBlueprintFromCanvas(true));
btnBpApply.addEventListener('click', () => void applyBlueprintToCanvas());
bpMermaidInput.addEventListener('input', () => {
  state.blueprintDirty = true;
});
bpMermaidInput.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    void applyBlueprintToCanvas();
  }
});

// Reviews Drawer Controls
reviewsDrawerClose.addEventListener('click', closeReviewsDrawer);
for (const btn of reviewsDrawer.querySelectorAll('.drawer-filter-btn')) {
  btn.addEventListener('click', () => {
    state.reviewFilter = btn.dataset.reviewFilter || 'open';
    renderReviewsDrawer();
  });
}
btnDropPin.addEventListener('click', () => {
  if (!canMutate()) {
    toast('Read-only replica: switch to a submit or write node to drop pins.', 'err');
    return;
  }
  setTool('pin');
  toast('Click any card or area on the canvas to attach a Review Pin.', 'ok', 2600);
});

// Contextual Selection Bar Controls
function openMetricEditorForSelected() {
  const card = getPrimarySelected();
  if (!card || !isCardElement(card) || !canMutate()) return;
  hideHoverPill();
  closeSelMorePopover();
  modals.openBlockEditor(card);
  setTimeout(() => {
    const m = document.getElementById('be-metric');
    m?.focus();
    m?.select?.();
  }, 30);
}

selStatusBtn?.addEventListener('click', () => void cycleSelectedCardStatus());
selMetricBtn?.addEventListener('click', openMetricEditorForSelected);
selOpenUrl?.addEventListener('click', () => closeSelMorePopover());
selConnectBtn?.addEventListener('click', () => {
  const primary = getPrimarySelected();
  if (!primary || !canMutate()) return;
  closeSelMorePopover();
  if (state.connectFromId === primary.element_id) {
    cancelConnectMode();
    return;
  }
  state.connectFromId = primary.element_id;
  updateStatusBanner();
  updateCursor();
  renderGuides();
  updateSelectionBarContent();
});
selPinBtn?.addEventListener('click', () => {
  const primary = getPrimarySelected();
  if (!primary || !canMutate()) return;
  closeSelMorePopover();
  openInlinePinAt(primary.bounds_left + primary.bounds_width - 8, primary.bounds_top - 8, primary);
});
selMoreBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  hideHoverPill();
  if (!selMorePopover) return;
  const willOpen = selMorePopover.classList.contains('hidden');
  reactPopover?.classList.add('hidden');
  if (willOpen && viewport) {
    const vpRect = viewport.getBoundingClientRect();
    const btnRect = selMoreBtn.getBoundingClientRect();
    const spaceBelow = vpRect.bottom - btnRect.bottom;
    selMorePopover.classList.toggle('open-up', spaceBelow < 220);
  }
  selMorePopover.classList.toggle('hidden', !willOpen);
  selMoreBtn.classList.toggle('active', willOpen);
  selMoreBtn.setAttribute('aria-expanded', String(willOpen));
});
selReactBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  reactPopover?.classList.toggle('hidden');
});
document.addEventListener('click', (e) => {
  if (reactPopover && !reactPopover.classList.contains('hidden') && !e.target.closest?.('.sel-react-wrap')) {
    reactPopover.classList.add('hidden');
  }
  if (
    selMorePopover &&
    !selMorePopover.classList.contains('hidden') &&
    !e.target.closest?.('.sel-more-wrap') &&
    e.target !== selMoreBtn &&
    !selMorePopover.contains(e.target)
  ) {
    closeSelMorePopover();
  }
  if (
    shapesFlyout &&
    !shapesFlyout.classList.contains('hidden') &&
    !e.target.closest?.('.dock-shapes-wrap') &&
    e.target !== toolShapesBtn &&
    !shapesFlyout.contains(e.target)
  ) {
    closeShapesFlyout();
  }
});
if (reactPopover) {
  for (const opt of reactPopover.querySelectorAll('.react-opt')) {
    opt.addEventListener('click', (e) => {
      e.stopPropagation();
      const emoji = opt.dataset.reaction;
      closeSelMorePopover();
      const primary = getPrimarySelected();
      if (primary && emoji) {
        void patchElementBlock(primary, { add_reaction: emoji }, `Reacted ${emoji}`);
      }
    });
  }
}
selEditBtn?.addEventListener('click', () => {
  const primary = getPrimarySelected();
  if (primary && isEditableBlock(primary) && canMutate()) {
    hideHoverPill();
    closeSelMorePopover();
    modals.openBlockEditor(primary);
  }
});
selDupBtn?.addEventListener('click', () => {
  closeSelMorePopover();
  void duplicateSelected();
});
selSvgBtn?.addEventListener('click', () => {
  closeSelMorePopover();
  void exportSelectedSvg();
});
selDelBtn?.addEventListener('click', () => {
  closeSelMorePopover();
  void deleteSelected();
});
selInspectBtn?.addEventListener('click', () => {
  closeSelMorePopover();
  if (state.inspectorOpen) {
    closeInspector(true);
  } else {
    openInspector();
  }
});

// Inspector Drawer Controls
document.getElementById('insp-close')?.addEventListener('click', () => {
  closeInspector(true);
});
document.getElementById('insp-metric-edit')?.addEventListener('click', openMetricEditorForSelected);
document.getElementById('insp-add-pin')?.addEventListener('click', () => {
  const primary = getPrimarySelected();
  if (!primary || !canMutate()) return;
  hideHoverPill();
  openInlinePinAt(primary.bounds_left + primary.bounds_width - 8, primary.bounds_top - 8, primary);
});
document.getElementById('insp-copy-cli')?.addEventListener('click', async () => {
  const primary = getPrimarySelected();
  if (!primary) return;
  const cmd = buildCliCommandForElement(primary);
  if (!cmd) return;
  const ok = await copyPlainText(cmd);
  toast(ok ? 'Copied CLI command to clipboard.' : 'Copy failed — check clipboard permissions.', ok ? 'ok' : 'err', 2600);
});
document.getElementById('insp-edit')?.addEventListener('click', () => {
  const primary = getPrimarySelected();
  if (primary && isEditableBlock(primary) && canMutate()) {
    hideHoverPill();
    modals.openBlockEditor(primary);
  }
});
document.getElementById('insp-duplicate')?.addEventListener('click', () => void duplicateSelected());
document.getElementById('insp-copy-svg')?.addEventListener('click', () => void exportSelectedSvg());
document.getElementById('insp-delete')?.addEventListener('click', () => void deleteSelected());
document.getElementById('insp-mute')?.addEventListener('click', () => {
  const primary = getPrimarySelected();
  if (primary?.created_by) void toggleMute(primary.created_by);
});

// Inline Editors Wiring
inlineStickySave.addEventListener('click', () => void submitInlineSticky(false));
inlineStickyCancel.addEventListener('click', dismissInlineEditors);
inlineStickyTitle.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    inlineStickyBody.focus();
  } else if (e.key === 'Escape') {
    dismissInlineEditors();
  }
});
inlineStickyBody.addEventListener('keydown', (e) => {
  if (e.key === 'Tab' && !e.shiftKey) {
    e.preventDefault();
    void submitInlineSticky(true);
  } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    void submitInlineSticky(false);
  } else if (e.key === 'Escape') {
    dismissInlineEditors();
  }
});

inlineCardSave.addEventListener('click', () => void submitInlineCard());
inlineCardCancel.addEventListener('click', dismissInlineEditors);
for (const inp of [inlineCardTitle, inlineCardSubtitle, inlineCardMetric, inlineCardUrl].filter(Boolean)) {
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void submitInlineCard();
    } else if (e.key === 'Escape') {
      dismissInlineEditors();
    }
  });
}

inlineFrameSave.addEventListener('click', () => void submitInlineFrame());
inlineFrameCancel.addEventListener('click', dismissInlineEditors);
inlineFrameTitle.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    void submitInlineFrame();
  } else if (e.key === 'Escape') {
    dismissInlineEditors();
  }
});

inlinePinSave.addEventListener('click', () => void submitInlinePin());
inlinePinCancel.addEventListener('click', dismissInlineEditors);
inlinePinBody.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    void submitInlinePin();
  } else if (e.key === 'Escape') {
    dismissInlineEditors();
  }
});

textCommitBtn.addEventListener('click', () => void submitTextLabel());
textInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    void submitTextLabel();
  } else if (e.key === 'Escape') {
    dismissInlineEditors();
  }
});

// Welcome Overlay Buttons
document.getElementById('welcome-mermaid')?.addEventListener('click', () => modals.openMermaidModal());
document.getElementById('welcome-card')?.addEventListener('click', () => setTool('card'));
document.getElementById('welcome-sticky')?.addEventListener('click', () => setTool('sticky'));
document.getElementById('welcome-canvases')?.addEventListener('click', () => modals.openCanvasModal('list'));

// Bottom Tool Dock, Shapes Flyout & Style Bar
toolShapesBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  hideHoverPill();
  if (!canMutate()) {
    toast('Read-only replica: drawing tools require write or submit access.', 'err');
    return;
  }
  if (!shapesFlyout) return;
  const willOpen = shapesFlyout.classList.contains('hidden');
  closeAllPopovers();
  shapesFlyout.classList.toggle('hidden', !willOpen);
  toolShapesBtn.setAttribute('aria-expanded', String(willOpen));
  toolShapesBtn.classList.toggle('open', willOpen);
});

for (const btn of document.querySelectorAll('.tool-btn[data-tool]')) {
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const t = btn.dataset.tool;
    if (!t) return;
    if (t === 'stamp') {
      setActiveTool('stamp', state.tool === 'stamp' ? !state.stampDrawerOpen : true);
    } else {
      setActiveTool(t);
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
  b.type = 'button';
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

btnFill.addEventListener('click', () => {
  state.fillEnabled = !state.fillEnabled;
  btnFill.classList.toggle('active', state.fillEnabled);
});
btnDashed.addEventListener('click', () => {
  state.dashedEnabled = !state.dashedEnabled;
  btnDashed.classList.toggle('active', state.dashedEnabled);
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

// Presentation Bar Controls
presentPrevBtn.addEventListener('click', () => focusPresentSlide(state.presentIndex - 1));
presentNextBtn.addEventListener('click', () => focusPresentSlide(state.presentIndex + 1));
presentExitBtn.addEventListener('click', exitPresentMode);

// Zoom, Coords, Replay, Help Controls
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
document.getElementById('btn-fit').addEventListener('click', () => fitToContent());
document.getElementById('btn-help').addEventListener('click', () => {
  helpPopover.classList.toggle('hidden');
});
document.getElementById('help-close').addEventListener('click', () => helpPopover.classList.add('hidden'));

document.getElementById('btn-replay').addEventListener('click', () => {
  if (state.replayActive) stopReplay();
  else startReplay();
});
replayPlayBtn.addEventListener('click', () => {
  if (state.replayIndex >= state.replayOrdered.length) state.replayIndex = 0;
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

function buildStampDrawer() {
  stampGrid.replaceChildren();
  for (const s of state.stamps) {
    const card = document.createElement('button');
    card.type = 'button';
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

// ============================================================================
// LIVE SSE SYNC STREAM (/api/events -> /app/x/changes)
// ============================================================================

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
      for (const item of ev.elements ?? []) {
        state.elements.set(compKey(item.tile_key, item.range_key), item);
      }
      rebuildElementIndexes();
      pulseSyncDot();
      renderElements();
      renderDiffDigestUi();
    } else if (ev.type === 'delta') {
      const newlySynced = [];
      let changed = false;

      for (const item of ev.upserted ?? []) {
        const k = compKey(item.tile_key, item.range_key);
        const prevByKey = state.elements.get(k);
        const prevById = state.elementsById.get(item.element_id);
        const prev = prevByKey || prevById || null;
        const existed = Boolean(prev);
        const sameRev = prev && prev.revision && prev.revision === item.revision;
        if (prevById && compKey(prevById.tile_key, prevById.range_key) !== k) {
          state.elements.delete(compKey(prevById.tile_key, prevById.range_key));
        }
        state.elements.set(k, item);
        changed = true;
        if (!sameRev) {
          recordUnseenChange(item, existed, prev);
        }
        if (!existed) newlySynced.push(item);
      }

      for (const d of ev.deleted ?? []) {
        const k = compKey(d.tile_key, d.range_key);
        const old = state.elements.get(k);
        if (state.elements.delete(k)) {
          changed = true;
          if (old) state.unseenChanges.delete(old.element_id);
        }
      }

      if (changed) {
        rebuildElementIndexes();
        pulseSyncDot();
        renderElements();
        renderDiffDigestUi();

        for (const item of newlySynced) {
          if (state.muted.has(item.created_by)) continue;
          const isRemote = !isRecentLocalWrite(item.element_id) && (!state.info || item.created_by !== state.info.user_hash);
          spawnBloom(item, isRemote);
          if (
            isRemote &&
            !state.presenting &&
            !isWorldRectVisible(item.bounds_left, item.bounds_top, item.bounds_width, item.bounds_height)
          ) {
            toast(
              `${item.author_label || shortKey(item.created_by)} placed on ${item.tile_key}`,
              'ok',
              4200,
              {
                label: 'Jump →',
                onClick: () => jumpToElement(item),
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
      renderReviewsDrawer();
      updateCounts();
    }
  };
}

// ============================================================================
// BOOTSTRAP
// ============================================================================

async function boot() {
  // Restore persisted theme & left rail preference
  let savedTheme = 'dark';
  let savedRail = null;
  try {
    savedTheme = localStorage.getItem('vectorplace.theme') || 'dark';
    savedRail = localStorage.getItem('vectorplace.railCollapsed');
  } catch {
    // Ignore storage errors.
  }
  document.body.dataset.lens = state.lens;
  document.body.classList.add(`lens-${state.lens}`);
  applyTheme(savedTheme, false);
  const initialCollapsed = savedRail !== null ? savedRail === '1' : true;
  // Apply initial rail layout without CSS transition so viewport bounds are exact before fitToContent()
  if (leftRail) {
    leftRail.classList.add('resizing');
    applyRailCollapsed(initialCollapsed, false);
    void leftRail.offsetWidth;
    leftRail.classList.remove('resizing');
  } else {
    applyRailCollapsed(initialCollapsed, false);
  }

  initInlineEditorControls();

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
  rebuildElementIndexes();
  for (const prop of elRes.pending ?? []) {
    state.pending.set(prop.mutation_id, prop);
  }

  buildStampDrawer();
  initDiffDigestForCurrentCanvas();
  updateHud();
  setTool('select', false);
  renderElements();
  fitToContent(false);
  connectEvents();
  void refreshCanvasesCache();
}

window.addEventListener('resize', () => {
  updateCameraTransform();
  positionSelectionBar();
});

if (typeof ResizeObserver !== 'undefined') {
  const vpObserver = new ResizeObserver(() => {
    positionSelectionBar();
  });
  vpObserver.observe(viewport);
}

void boot();
