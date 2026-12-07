import {
  isPortSide,
  MAX_ARROW_LABEL_LEN,
  MAX_ELEMENT_SPAN,
  MAX_FRAME_SPAN,
  MAX_LABEL_LEN,
  MAX_METRIC_LEN,
  MAX_PIN_REPLIES,
  MAX_PIN_REPLY_LEN,
  MAX_REACTION_COUNT,
  MAX_REACTIONS_KEYS,
  MAX_TITLE_LEN,
  sanitizeElementId,
  sanitizeHttpUrl,
  sanitizePinReplies,
  sanitizeReactions,
  sanitizeUpdatedMs,
  type CardStatus,
  type ElementKind,
  type LinePrimitive,
  type MetaPrimitive,
  type NewElementInput,
  type PinReply,
  type PortSide,
  type VectorPrimitive,
} from './model.ts';

export interface StickyInput {
  x: number;
  y: number;
  body: string;
  title?: string;
  color?: string; // defaults to '#facc15'
  width?: number; // default 220, clamped 150..360
  updated_ms?: number;
  reactions?: Record<string, number>;
  author_label?: string;
  element_id?: string;
}

export interface CardInput {
  x: number;
  y: number;
  title: string;
  subtitle?: string;
  status?: CardStatus; // defaults to 'healthy'
  color?: string; // defaults to '#38bdf8'
  width?: number; // default 220, clamped 160..380
  height?: number; // default 116 when metric is present, else 96, clamped 76..220
  node_id?: string;
  metric?: string;
  url?: string;
  updated_ms?: number;
  reactions?: Record<string, number>;
  author_label?: string;
  element_id?: string;
}

export interface FrameInput {
  x: number;
  y: number;
  width: number; // clamped 240..MAX_FRAME_SPAN
  height: number; // clamped 180..MAX_FRAME_SPAN
  title: string;
  color?: string; // defaults to '#38bdf8'
  updated_ms?: number;
  reactions?: Record<string, number>;
  author_label?: string;
  element_id?: string;
}

export interface PinInput {
  x: number;
  y: number;
  body: string;
  title?: string;
  color?: string; // default '#8b5cf6'
  target_id?: string;
  rel_x?: number;
  rel_y?: number;
  resolved?: boolean;
  replies?: PinReply[];
  updated_ms?: number;
  author_label?: string;
  element_id?: string;
}

export interface ArrowInput {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  from_id?: string;
  from_port?: PortSide;
  to_id?: string;
  to_port?: PortSide;
  label?: string;
  color?: string;
  dashed?: boolean;
  sw?: number;
  arrow?: boolean;
  title?: string;
  updated_ms?: number;
  author_label?: string;
  element_id?: string;
}

const HEX3_RE = /^#([0-9a-fA-F]{3})$/;
const HEX6_RE = /^#([0-9a-fA-F]{6})$/;
const HEX8_RE = /^#([0-9a-fA-F]{6})[0-9a-fA-F]{2}$/;

export interface StatusStyleSpec {
  color: string;
  text: string;
  bg: string;
  border: string;
  symbol: string;
  label: string;
}

export const STATUS_STYLE: Record<CardStatus, StatusStyleSpec> = {
  healthy: {
    color: '#22c55e',
    text: '#4ade80',
    bg: '#181c20',
    border: '#22c55e5c',
    symbol: '●',
    label: 'HEALTHY',
  },
  warn: {
    color: '#f59e0b',
    text: '#fbbf24',
    bg: '#221c13',
    border: '#f59e0bb8',
    symbol: '▲',
    label: 'WARN',
  },
  degraded: {
    color: '#f43f5e',
    text: '#fb7185',
    bg: '#26141a',
    border: '#f43f5ee0',
    symbol: '✕',
    label: 'DEGRADED',
  },
  neutral: {
    color: '#71717a',
    text: '#a1a1aa',
    bg: '#1a1a1f',
    border: '#2c2c34',
    symbol: '?',
    label: 'UNKNOWN',
  },
};

function clamp(value: number | undefined, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.min(max, Math.max(min, n)) * 100) / 100;
}

function safeCoord(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;
}

function normalizeHex6(raw: string | undefined, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const s = raw.trim();
  const m6 = HEX6_RE.exec(s);
  if (m6) return `#${m6[1].toLowerCase()}`;
  const m3 = HEX3_RE.exec(s);
  if (m3) {
    const [r, g, b] = m3[1].toLowerCase().split('');
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  const m8 = HEX8_RE.exec(s);
  if (m8) return `#${m8[1].toLowerCase()}`;
  return fallback;
}

function withAlpha(hex6: string, alphaHex: string): string {
  return `${hex6}${alphaHex}`;
}

function normalizeStatus(raw: string | undefined, fallback: CardStatus = 'healthy'): CardStatus {
  if (raw === 'healthy' || raw === 'warn' || raw === 'degraded' || raw === 'neutral') {
    return raw;
  }
  return fallback;
}

function truncateText(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (maxChars <= 1) return clean.slice(0, 1);
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

function wrapText(text: string, maxChars: number, maxLines: number): string[] {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];

  const limit = Math.max(8, maxChars);
  const rawParagraphs = normalized.split('\n');
  const lines: string[] = [];
  let truncated = false;

  const pushLine = (line: string): boolean => {
    if (lines.length >= maxLines) {
      truncated = true;
      return false;
    }
    lines.push(line);
    return true;
  };

  for (let pIdx = 0; pIdx < rawParagraphs.length; pIdx++) {
    const para = rawParagraphs[pIdx].trim();
    if (!para) {
      // Preserve single paragraph spacing gap if we already have content and more remains.
      if (lines.length > 0 && lines[lines.length - 1] !== '' && pIdx < rawParagraphs.length - 1) {
        if (!pushLine('')) break;
      }
      continue;
    }

    const words = para.split(/\s+/);
    let current = '';

    for (const word of words) {
      if (word.length > limit) {
        if (current) {
          if (!pushLine(current)) break;
          current = '';
        }
        let offset = 0;
        while (offset < word.length) {
          const chunk = word.slice(offset, offset + limit);
          offset += limit;
          if (offset < word.length) {
            if (!pushLine(chunk)) break;
          } else {
            current = chunk;
          }
        }
        if (truncated) break;
        continue;
      }

      const candidate = current ? `${current} ${word}` : word;
      if (candidate.length <= limit) {
        current = candidate;
      } else {
        if (!pushLine(current)) {
          current = '';
          break;
        }
        current = word;
      }
    }

    if (truncated) break;
    if (current) {
      if (!pushLine(current)) break;
    }
  }

  // Trim any trailing spacer line.
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  if (truncated && lines.length > 0) {
    const lastIdx = lines.length - 1;
    const base = lines[lastIdx].replace(/…+$/, '').trimEnd();
    lines[lastIdx] = base.length >= limit ? `${base.slice(0, limit - 1).trimEnd()}…` : `${base}…`;
  }

  return lines;
}

const CTRL_CHARS_RE = /[\u0000-\u001f\u007f]/g;
const FORBIDDEN_REACTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function cleanAuthor(author_label?: string): string | undefined {
  if (typeof author_label !== 'string') return undefined;
  const trimmed = author_label.trim().slice(0, MAX_LABEL_LEN);
  return trimmed || undefined;
}

function cleanSingleLine(raw: string | undefined, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(CTRL_CHARS_RE, '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function cleanIdentifier(raw: string | undefined, maxLen = 64): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(CTRL_CHARS_RE, '').trim().slice(0, maxLen);
}

function applyReactionPatch(
  existing: Record<string, number> | undefined,
  patch: { reactions?: Record<string, number>; add_reaction?: string },
): Record<string, number> | undefined {
  const base =
    patch.reactions !== undefined
      ? (sanitizeReactions(patch.reactions) ?? {})
      : { ...(sanitizeReactions(existing) ?? {}) };

  if (typeof patch.add_reaction === 'string') {
    const badge = patch.add_reaction.replace(CTRL_CHARS_RE, '').trim().slice(0, 16);
    if (badge && !FORBIDDEN_REACTION_KEYS.has(badge)) {
      if (Object.prototype.hasOwnProperty.call(base, badge)) {
        base[badge] = Math.min(MAX_REACTION_COUNT, base[badge] + 1);
      } else if (Object.keys(base).length < MAX_REACTIONS_KEYS) {
        base[badge] = 1;
      }
    }
  }

  return Object.keys(base).length > 0 ? base : undefined;
}

export function buildStickyElement(input: StickyInput): NewElementInput {
  const w = clamp(input.width, 150, 360, 220);
  const color = normalizeHex6(input.color, '#facc15');
  const title = typeof input.title === 'string' ? input.title.trim().slice(0, MAX_TITLE_LEN) : '';
  const body =
    typeof input.body === 'string' ? input.body.replace(/\r\n?/g, '\n').trim().slice(0, 1000) : '';
  const reactions = sanitizeReactions(input.reactions);
  const updatedMs = sanitizeUpdatedMs(input.updated_ms);

  const charsPerLine = Math.max(16, Math.floor((w - 32) / 7.1));
  const wrappedLines = body ? wrapText(body, charsPerLine, 8) : [];
  const displayLines = !title && wrappedLines.length === 0 ? ['Note'] : wrappedLines;

  const lineHeight = 19;
  const bodyStartY = title ? 63 : 38;
  const contentBottom =
    displayLines.length > 0
      ? bodyStartY + (displayLines.length - 1) * lineHeight + 28
      : title
        ? 76
        : 84;
  const h = clamp(Math.ceil(contentBottom), 120, 320, 140);

  const meta: MetaPrimitive = {
    t: 'meta',
    block: 'sticky',
    ...(title ? { title } : {}),
    ...(body ? { body } : {}),
    color,
    ...(updatedMs !== undefined ? { updated_ms: updatedMs } : {}),
    ...(reactions ? { reactions } : {}),
  };

  const primitives: VectorPrimitive[] = [
    meta,
    // Dark-glass backing ensures high contrast on both dark and light themes.
    {
      t: 'rect',
      x: 0,
      y: 0,
      w,
      h,
      rx: 12,
      stroke: 'none',
      fill: '#0f172ae6',
      sw: 0,
      op: 1,
    },
    // Soft tinted surface + bright colored border.
    {
      t: 'rect',
      x: 0,
      y: 0,
      w,
      h,
      rx: 12,
      stroke: color,
      fill: withAlpha(color, '24'),
      sw: 2,
      op: 1,
    },
    // Subtle top accent strip inset cleanly inside rounded corners.
    {
      t: 'rect',
      x: 12,
      y: 9,
      w: w - 24,
      h: 4,
      rx: 2,
      stroke: 'none',
      fill: color,
      sw: 0,
      op: 0.9,
    },
  ];

  if (title) {
    const titleChars = Math.max(12, Math.floor((w - 32) / 8.2));
    primitives.push(
      {
        t: 'text',
        x: 16,
        y: 34,
        text: truncateText(title, titleChars),
        color,
        size: 14,
        mono: false,
      },
      {
        t: 'line',
        x1: 16,
        y1: 44,
        x2: w - 16,
        y2: 44,
        stroke: color,
        sw: 1,
        op: 0.35,
      },
    );
  }

  for (let i = 0; i < displayLines.length; i++) {
    const line = displayLines[i];
    if (!line) continue;
    primitives.push({
      t: 'text',
      x: 16,
      y: bodyStartY + i * lineHeight,
      text: line.slice(0, 140),
      color: '#f8fafc',
      size: 13,
      mono: false,
    });
  }

  // Folded-corner accent triangle meeting the straight bottom/right edges before the rx:12 arc.
  const fold = 20;
  primitives.push({
    t: 'path',
    d: `M ${w - fold} ${h} L ${w - fold} ${h - fold} L ${w} ${h - fold} Z`,
    stroke: color,
    fill: withAlpha(color, '38'),
    sw: 1.5,
    op: 0.9,
  });

  const firstLine = displayLines.find((l) => l.length > 0) ?? '';
  const elementTitle = (title || firstLine || 'Sticky Note').slice(0, MAX_TITLE_LEN);
  const author = cleanAuthor(input.author_label);
  const elementId = sanitizeElementId(input.element_id);

  return {
    ...(elementId ? { element_id: elementId } : {}),
    element_kind: 'sticky',
    element_title: elementTitle,
    bounds_left: safeCoord(input.x),
    bounds_top: safeCoord(input.y),
    bounds_width: w,
    bounds_height: h,
    primitives,
    ...(author ? { author_label: author } : {}),
  };
}

export function buildCardElement(input: CardInput): NewElementInput {
  const metric = cleanSingleLine(input.metric, MAX_METRIC_LEN);
  const defaultH = metric ? 116 : 96;
  const w = clamp(input.width, 160, 380, 220);
  const h = clamp(input.height, 76, 220, defaultH);
  const color = normalizeHex6(input.color, '#38bdf8');
  const status = normalizeStatus(input.status, 'healthy');
  const statusInfo = STATUS_STYLE[status];
  const reactions = sanitizeReactions(input.reactions);
  const url = sanitizeHttpUrl(input.url);
  const updatedMs = sanitizeUpdatedMs(input.updated_ms) ?? Date.now();

  const title =
    (typeof input.title === 'string' ? input.title.trim().slice(0, MAX_TITLE_LEN) : '') ||
    'Service';
  const subtitle =
    typeof input.subtitle === 'string' ? input.subtitle.trim().slice(0, MAX_TITLE_LEN) : '';
  const nodeId = cleanIdentifier(input.node_id, 64);

  const meta: MetaPrimitive = {
    t: 'meta',
    block: 'card',
    title,
    ...(subtitle ? { subtitle } : {}),
    status,
    color,
    ...(nodeId ? { node_id: nodeId } : {}),
    ...(metric ? { metric } : {}),
    ...(url ? { url } : {}),
    updated_ms: updatedMs,
    ...(reactions ? { reactions } : {}),
  };

  const r2 = (n: number) => Math.round(n * 100) / 100;

  // Top-right Kinetic War Room status pill with shape-coded symbol + uppercase label.
  const pillText = `${statusInfo.symbol} ${statusInfo.label}`;
  const pillFontSize = 9;
  const pillW = Math.round(pillText.length * 5.8 + 14);
  const pillH = 18;
  const pillX = r2(w - 11 - pillW);
  const pillY = 11;

  // Flush 4px left semantic spine following the rx:10 left corner curvature cleanly.
  const spinePath =
    `M 4 2 L 4 ${r2(h - 2)} ` +
    `C 1.48 ${r2(h - 3.89)} 0 ${r2(h - 6.85)} 0 ${r2(h - 10)} ` +
    `L 0 10 C 0 6.85 1.48 3.89 4 2 Z`;

  const containerStrokeWidth = status === 'degraded' ? 1.8 : status === 'warn' ? 1.6 : 1.3;

  const primitives: VectorPrimitive[] = [
    meta,
    // Kinetic War Room status-tinted surface and border.
    {
      t: 'rect',
      x: 0,
      y: 0,
      w,
      h,
      rx: 10,
      stroke: statusInfo.border,
      fill: statusInfo.bg,
      sw: containerStrokeWidth,
      op: 1,
    },
    // Flush left semantic spine.
    {
      t: 'path',
      d: spinePath,
      stroke: 'none',
      fill: statusInfo.color,
      sw: 0.5,
      op: 1,
    },
    // Status pill backdrop.
    {
      t: 'rect',
      x: pillX,
      y: pillY,
      w: pillW,
      h: pillH,
      rx: 9,
      stroke: withAlpha(statusInfo.color, '66'),
      fill: withAlpha(statusInfo.color, '1f'),
      sw: 1,
      op: 1,
    },
    // Status pill symbol + label.
    {
      t: 'text',
      x: r2(pillX + 7),
      y: pillY + 12.2,
      text: pillText,
      color: statusInfo.text,
      size: pillFontSize,
      mono: true,
    },
  ];

  // Optional subtle node_id badge on top-left when space permits.
  if (nodeId) {
    const availLeftPx = pillX - 22;
    const maxNodeChars = Math.floor(availLeftPx / 6.0);
    if (maxNodeChars >= 3) {
      primitives.push({
        t: 'text',
        x: 14,
        y: 23.5,
        text: truncateText(nodeId, Math.min(18, maxNodeChars)),
        color: '#a1a1aa',
        size: 9.5,
        mono: true,
      });
    }
  }

  // Reserve clean bottom monospace telemetry strip when metric is present.
  const stripH = metric ? (h < 92 ? 22 : 28) : 0;
  const ruleY = metric ? h - stripH : h;
  const headerBottom = 31;
  const bodyBottom = metric ? ruleY - 4 : h - 10;

  // Crisp title + monospace subtitle.
  const maxTitleChars = Math.max(10, Math.floor((w - 26) / 8.5));
  const titleY = subtitle
    ? Math.max(46, Math.min(bodyBottom - 16, Math.round(headerBottom + (bodyBottom - headerBottom) * 0.36)))
    : Math.max(48, Math.min(bodyBottom - 4, Math.round(headerBottom + (bodyBottom - headerBottom) * 0.56)));

  primitives.push({
    t: 'text',
    x: 14,
    y: titleY,
    text: truncateText(title, maxTitleChars),
    color: '#f4f4f5',
    size: 14.5,
    mono: false,
  });

  if (subtitle && titleY + 14 <= bodyBottom) {
    const subCharsPerLine = Math.max(12, Math.floor((w - 26) / 7.0));
    const maxSubLines = Math.max(1, Math.min(3, Math.floor((bodyBottom - titleY - 2) / 14)));
    const subLines =
      maxSubLines === 1
        ? [truncateText(subtitle, subCharsPerLine)]
        : wrapText(subtitle, subCharsPerLine, maxSubLines);

    const subStartY = Math.min(bodyBottom, titleY + (bodyBottom - titleY <= 18 ? 15 : 17));
    for (let i = 0; i < subLines.length; i++) {
      const line = subLines[i];
      if (!line) continue;
      const y = subStartY + i * 14;
      if (y > bodyBottom) break;
      primitives.push({
        t: 'text',
        x: 14,
        y,
        text: line.slice(0, 140),
        color: '#a1a1aa',
        size: 11,
        mono: true,
      });
    }
  }

  if (metric) {
    const maxMetricChars = Math.max(10, Math.floor((w - 38) / 6.5));
    const metricMidY = r2(ruleY + stripH * 0.52);
    const metricDividerColor =
      status === 'neutral' ? '#2c2c34' : withAlpha(statusInfo.color, '38');
    const metricTextColor =
      status === 'warn' || status === 'degraded' ? statusInfo.text : '#e4e4e7';
    primitives.push(
      {
        t: 'line',
        x1: 14,
        y1: ruleY,
        x2: w - 12,
        y2: ruleY,
        stroke: metricDividerColor,
        sw: 1,
        op: 0.85,
      },
      {
        t: 'circle',
        cx: 17,
        cy: metricMidY,
        r: 2.5,
        stroke: 'none',
        fill: statusInfo.color,
        sw: 0,
        op: 0.95,
      },
      {
        t: 'text',
        x: 25,
        y: r2(metricMidY + 3.5),
        text: truncateText(metric, maxMetricChars),
        color: metricTextColor,
        size: 10.5,
        mono: true,
      },
    );
  }

  const author = cleanAuthor(input.author_label);
  const elementId = sanitizeElementId(input.element_id);
  return {
    ...(elementId ? { element_id: elementId } : {}),
    element_kind: 'card',
    element_title: title,
    bounds_left: safeCoord(input.x),
    bounds_top: safeCoord(input.y),
    bounds_width: w,
    bounds_height: h,
    primitives,
    ...(author ? { author_label: author } : {}),
  };
}

export function buildFrameElement(input: FrameInput): NewElementInput {
  const w = clamp(input.width, 240, MAX_FRAME_SPAN, 640);
  const h = clamp(input.height, 180, MAX_FRAME_SPAN, 420);
  const color = normalizeHex6(input.color, '#38bdf8');
  const title =
    (typeof input.title === 'string' ? input.title.trim().slice(0, MAX_TITLE_LEN) : '') || 'Frame';

  const reactions = sanitizeReactions(input.reactions);
  const updatedMs = sanitizeUpdatedMs(input.updated_ms);

  const meta: MetaPrimitive = {
    t: 'meta',
    block: 'frame',
    title,
    color,
    ...(updatedMs !== undefined ? { updated_ms: updatedMs } : {}),
    ...(reactions ? { reactions } : {}),
  };

  const badgeX = 16;
  const badgeY = 14;
  const badgeH = 28;
  const maxBadgeChars = Math.max(8, Math.floor((w - 32 - 36) / 7.5));
  const badgeText = truncateText(title, maxBadgeChars);
  const badgeW = Math.min(w - 32, Math.max(84, Math.round(badgeText.length * 7.5 + 34)));

  const primitives: VectorPrimitive[] = [
    meta,
    // Translucent frame region.
    {
      t: 'rect',
      x: 0,
      y: 0,
      w,
      h,
      rx: 16,
      stroke: color,
      fill: withAlpha(color, '0a'),
      sw: 1.8,
      op: 0.6,
    },
    // Top-left header pill badge.
    {
      t: 'rect',
      x: badgeX,
      y: badgeY,
      w: badgeW,
      h: badgeH,
      rx: 14,
      stroke: color,
      fill: '#0f172ae8',
      sw: 1.5,
      op: 0.96,
    },
    // Accent dot inside header pill.
    {
      t: 'circle',
      cx: badgeX + 14,
      cy: badgeY + 14,
      r: 4,
      stroke: 'none',
      fill: color,
      sw: 0,
      op: 1,
    },
    // Monospace title label.
    {
      t: 'text',
      x: badgeX + 25,
      y: badgeY + 18,
      text: badgeText,
      color: '#f8fafc',
      size: 12,
      mono: true,
    },
  ];

  const author = cleanAuthor(input.author_label);
  const elementId = sanitizeElementId(input.element_id);
  return {
    ...(elementId ? { element_id: elementId } : {}),
    element_kind: 'frame',
    element_title: title,
    bounds_left: safeCoord(input.x),
    bounds_top: safeCoord(input.y),
    bounds_width: w,
    bounds_height: h,
    primitives,
    ...(author ? { author_label: author } : {}),
  };
}

export function buildPinElement(input: PinInput): NewElementInput {
  const color = normalizeHex6(input.color, '#8b5cf6');
  const title = typeof input.title === 'string' ? input.title.trim().slice(0, MAX_TITLE_LEN) : '';
  const body =
    typeof input.body === 'string' ? input.body.replace(/\r\n?/g, '\n').trim().slice(0, 1000) : '';
  const targetId = cleanIdentifier(input.target_id, 64);
  const relX =
    typeof input.rel_x === 'number' && Number.isFinite(input.rel_x)
      ? clamp(input.rel_x, -10_000, 10_000, 0)
      : undefined;
  const relY =
    typeof input.rel_y === 'number' && Number.isFinite(input.rel_y)
      ? clamp(input.rel_y, -10_000, 10_000, 0)
      : undefined;
  const resolved = Boolean(input.resolved);
  const replies = sanitizePinReplies(input.replies);
  const updatedMs = sanitizeUpdatedMs(input.updated_ms);

  const meta: MetaPrimitive = {
    t: 'meta',
    block: 'pin',
    ...(title ? { title } : {}),
    ...(body ? { body } : {}),
    color,
    ...(targetId ? { target_id: targetId } : {}),
    ...(relX !== undefined ? { rel_x: relX } : {}),
    ...(relY !== undefined ? { rel_y: relY } : {}),
    resolved,
    replies,
    ...(updatedMs !== undefined ? { updated_ms: updatedMs } : {}),
  };

  const badgeFill = resolved ? '#22c55e' : color;
  const primitives: VectorPrimitive[] = [
    meta,
    // Soft halo ring for spatial visibility on busy diagrams.
    {
      t: 'circle',
      cx: 16,
      cy: 16,
      r: 14,
      stroke: 'none',
      fill: withAlpha(badgeFill, resolved ? '22' : '30'),
      sw: 0,
      op: 1,
    },
    // Main circular pin badge with high-contrast outer ring.
    {
      t: 'circle',
      cx: 16,
      cy: 16,
      r: 11.5,
      stroke: '#f8fafc',
      fill: badgeFill,
      sw: 2,
      op: resolved ? 0.78 : 0.98,
    },
    resolved
      ? {
          t: 'path',
          d: 'M 11.5 16.5 L 14.5 19.5 L 20.5 13',
          stroke: '#f8fafc',
          fill: 'none',
          sw: 2.2,
          op: 1,
        }
      : {
          t: 'circle',
          cx: 16,
          cy: 16,
          r: 3.5,
          stroke: 'none',
          fill: '#f8fafc',
          sw: 0,
          op: 0.96,
        },
  ];

  const firstBodyLine = body.split('\n').find((l) => l.trim().length > 0)?.trim() ?? '';
  const elementTitle = (title || firstBodyLine || 'Review Pin').slice(0, MAX_TITLE_LEN);
  const author = cleanAuthor(input.author_label);
  const elementId = sanitizeElementId(input.element_id);

  return {
    ...(elementId ? { element_id: elementId } : {}),
    element_kind: 'pin',
    element_title: elementTitle,
    bounds_left: safeCoord(input.x),
    bounds_top: safeCoord(input.y),
    bounds_width: 32,
    bounds_height: 32,
    primitives,
    ...(author ? { author_label: author } : {}),
  };
}

export function buildArrowElement(input: ArrowInput): NewElementInput {
  const x1 = safeCoord(input.x1);
  const y1 = safeCoord(input.y1);
  const x2 = safeCoord(input.x2);
  const y2 = safeCoord(input.y2);
  const color = normalizeHex6(input.color, '#60a5fa');
  const sw = clamp(input.sw, 0.5, 32, 2.2);
  const dashed = Boolean(input.dashed);
  const showArrow = input.arrow !== undefined ? Boolean(input.arrow) : true;
  const label = cleanSingleLine(input.label, MAX_ARROW_LABEL_LEN);
  const fromId = cleanIdentifier(input.from_id, 64);
  const toId = cleanIdentifier(input.to_id, 64);
  const fromPort =
    typeof input.from_port === 'string' && isPortSide(input.from_port)
      ? input.from_port
      : undefined;
  const toPort =
    typeof input.to_port === 'string' && isPortSide(input.to_port) ? input.to_port : undefined;

  const pad = 16;
  // Leave 2px rounding headroom so floor/ceil bounds always stay <= MAX_ELEMENT_SPAN (512).
  const maxDelta = MAX_ELEMENT_SPAN - pad * 2 - 2;
  const dx = x2 - x1;
  const dy = y2 - y1;
  let fx1 = x1;
  let fy1 = y1;
  let fx2 = x2;
  let fy2 = y2;

  if (Math.abs(dx) > maxDelta || Math.abs(dy) > maxDelta) {
    const scale = Math.min(
      Math.abs(dx) > maxDelta ? maxDelta / Math.abs(dx) : 1,
      Math.abs(dy) > maxDelta ? maxDelta / Math.abs(dy) : 1,
    );
    const midX = (x1 + x2) / 2;
    const midY = (y1 + y2) / 2;
    fx1 = midX - (dx * scale) / 2;
    fy1 = midY - (dy * scale) / 2;
    fx2 = midX + (dx * scale) / 2;
    fy2 = midY + (dy * scale) / 2;
  }

  const displayLabel = label ? truncateText(label, 28) : '';
  const pillW = displayLabel
    ? Math.min(MAX_ELEMENT_SPAN - 16, Math.round(displayLabel.length * 6.8 + 16))
    : 0;
  const pillH = 20;
  const mx = (fx1 + fx2) / 2;
  const my = (fy1 + fy2) / 2;

  const minX = Math.floor(
    displayLabel ? Math.min(fx1 - pad, fx2 - pad, mx - pillW / 2 - 4) : Math.min(fx1 - pad, fx2 - pad),
  );
  const minY = Math.floor(
    displayLabel ? Math.min(fy1 - pad, fy2 - pad, my - pillH / 2 - 4) : Math.min(fy1 - pad, fy2 - pad),
  );
  const maxX = Math.ceil(
    displayLabel ? Math.max(fx1 + pad, fx2 + pad, mx + pillW / 2 + 4) : Math.max(fx1 + pad, fx2 + pad),
  );
  const maxY = Math.ceil(
    displayLabel ? Math.max(fy1 + pad, fy2 + pad, my + pillH / 2 + 4) : Math.max(fy1 + pad, fy2 + pad),
  );

  const boundsWidth = clamp(maxX - minX, 24, MAX_ELEMENT_SPAN, 48);
  const boundsHeight = clamp(maxY - minY, 24, MAX_ELEMENT_SPAN, 48);

  const lx1 = Math.round((fx1 - minX) * 100) / 100;
  const ly1 = Math.round((fy1 - minY) * 100) / 100;
  const lx2 = Math.round((fx2 - minX) * 100) / 100;
  const ly2 = Math.round((fy2 - minY) * 100) / 100;

  const updatedMs = sanitizeUpdatedMs(input.updated_ms);

  const meta: MetaPrimitive = {
    t: 'meta',
    block: 'arrow',
    ...(fromId ? { from_id: fromId } : {}),
    ...(fromPort ? { from_port: fromPort } : {}),
    ...(toId ? { to_id: toId } : {}),
    ...(toPort ? { to_port: toPort } : {}),
    ...(label ? { label } : {}),
    color,
    ...(dashed ? { dashed: true } : {}),
    ...(updatedMs !== undefined ? { updated_ms: updatedMs } : {}),
  };

  const linePrim: LinePrimitive = {
    t: 'line',
    x1: lx1,
    y1: ly1,
    x2: lx2,
    y2: ly2,
    stroke: color,
    sw,
    op: 0.92,
    arrow: showArrow,
    ...(dashed ? { dashed: true } : {}),
  };

  const primitives: VectorPrimitive[] = [meta, linePrim];

  if (displayLabel) {
    const lmx = Math.round((mx - minX) * 100) / 100;
    const lmy = Math.round((my - minY) * 100) / 100;
    const pillX = Math.round((lmx - pillW / 2) * 100) / 100;
    const pillY = Math.round((lmy - pillH / 2) * 100) / 100;
    const textX = Math.round((lmx - (displayLabel.length * 6.8) / 2) * 100) / 100;

    primitives.push(
      {
        t: 'rect',
        x: pillX,
        y: pillY,
        w: pillW,
        h: pillH,
        rx: 10,
        stroke: withAlpha(color, '88'),
        fill: '#0f172ae8',
        sw: 1,
        op: 1,
      },
      {
        t: 'text',
        x: textX,
        y: Math.round((lmy + 4) * 100) / 100,
        text: displayLabel,
        color: '#e2e8f0',
        size: 11,
        mono: true,
      },
    );
  }

  const fallbackTitle =
    fromId && toId
      ? label
        ? `${fromId} → ${toId}: ${label}`
        : `${fromId} → ${toId}`
      : label || 'Connector';
  const elementTitle = (
    typeof input.title === 'string' && input.title.trim() ? input.title.trim() : fallbackTitle
  ).slice(0, MAX_TITLE_LEN);
  const author = cleanAuthor(input.author_label);
  const elementId = sanitizeElementId(input.element_id);

  return {
    ...(elementId ? { element_id: elementId } : {}),
    element_kind: 'diagram',
    element_title: elementTitle,
    bounds_left: minX,
    bounds_top: minY,
    bounds_width: boundsWidth,
    bounds_height: boundsHeight,
    primitives,
    ...(author ? { author_label: author } : {}),
  };
}

export function extractBlockMeta(primitives: VectorPrimitive[]): MetaPrimitive | null {
  for (const p of primitives) {
    if (p.t === 'meta') {
      return p;
    }
  }
  return null;
}

function fallbackTextFromPrimitives(primitives: VectorPrimitive[]): string {
  const texts: string[] = [];
  for (const p of primitives) {
    if (p.t === 'text' && p.text.trim()) {
      texts.push(p.text.trim());
    }
  }
  return texts.join('\n');
}

function fallbackColorFromPrimitives(primitives: VectorPrimitive[], fallback: string): string {
  for (const p of primitives) {
    if ((p.t === 'rect' || p.t === 'path' || p.t === 'line') && p.stroke && p.stroke !== 'none') {
      return normalizeHex6(p.stroke, fallback);
    }
  }
  return fallback;
}

export function updateBlockPrimitives(
  kind: ElementKind,
  existingPrimitives: VectorPrimitive[],
  width: number,
  height: number,
  patch: {
    title?: string;
    subtitle?: string;
    body?: string;
    status?: CardStatus;
    color?: string;
    text?: string;
    metric?: string;
    url?: string;
    updated_ms?: number;
    reactions?: Record<string, number>;
    add_reaction?: string;
    resolved?: boolean;
    add_reply?: { author: string; key?: string; text: string };
    from_id?: string;
    from_port?: PortSide;
    to_id?: string;
    to_port?: PortSide;
    label?: string;
    dashed?: boolean;
    target_id?: string;
    rel_x?: number;
    rel_y?: number;
  },
): {
  primitives: VectorPrimitive[];
  element_title?: string;
  bounds_width?: number;
  bounds_height?: number;
} {
  const meta = extractBlockMeta(existingPrimitives);
  const updatedMs = sanitizeUpdatedMs(patch.updated_ms) ?? Date.now();

  if (kind === 'sticky') {
    const title = patch.title !== undefined ? patch.title : meta?.title;
    const body =
      patch.body !== undefined
        ? patch.body
        : patch.text !== undefined
          ? patch.text
          : (meta?.body ?? fallbackTextFromPrimitives(existingPrimitives));
    const color =
      patch.color !== undefined
        ? patch.color
        : (meta?.color ?? fallbackColorFromPrimitives(existingPrimitives, '#facc15'));
    const reactions = applyReactionPatch(meta?.reactions, patch);

    const built = buildStickyElement({
      x: 0,
      y: 0,
      width,
      title,
      body,
      color,
      updated_ms: updatedMs,
      reactions,
    });
    return {
      primitives: built.primitives,
      element_title: built.element_title,
      bounds_width: built.bounds_width,
      bounds_height: built.bounds_height,
    };
  }

  if (kind === 'card') {
    const title =
      patch.title !== undefined
        ? patch.title
        : patch.text !== undefined
          ? patch.text
          : (meta?.title ?? fallbackTextFromPrimitives(existingPrimitives).split('\n')[0] ?? 'Service');
    const subtitle = patch.subtitle !== undefined ? patch.subtitle : meta?.subtitle;
    const status = patch.status !== undefined ? patch.status : meta?.status;
    const color =
      patch.color !== undefined
        ? patch.color
        : (meta?.color ?? fallbackColorFromPrimitives(existingPrimitives, '#38bdf8'));
    const hadMetric = Boolean(meta?.metric);
    const nextMetric = patch.metric !== undefined ? patch.metric : meta?.metric;
    const hasMetric = Boolean(typeof nextMetric === 'string' && nextMetric.trim().length > 0);
    const nextUrl =
      patch.url === undefined
        ? sanitizeHttpUrl(meta?.url)
        : typeof patch.url === 'string' && patch.url.trim() === ''
          ? undefined
          : sanitizeHttpUrl(patch.url);
    const reactions = applyReactionPatch(meta?.reactions, patch);

    let nextHeight = height;
    if (!hadMetric && hasMetric && nextHeight < 116) {
      nextHeight = 116;
    } else if (hadMetric && !hasMetric && nextHeight === 116) {
      nextHeight = 96;
    }

    const built = buildCardElement({
      x: 0,
      y: 0,
      width,
      height: nextHeight,
      title,
      subtitle,
      status,
      color,
      node_id: meta?.node_id,
      metric: nextMetric,
      url: nextUrl,
      updated_ms: updatedMs,
      reactions,
    });
    return {
      primitives: built.primitives,
      element_title: built.element_title,
      bounds_width: built.bounds_width,
      bounds_height: built.bounds_height,
    };
  }

  if (kind === 'frame') {
    const title =
      patch.title !== undefined
        ? patch.title
        : patch.text !== undefined
          ? patch.text
          : (meta?.title ?? fallbackTextFromPrimitives(existingPrimitives).split('\n')[0] ?? 'Frame');
    const color =
      patch.color !== undefined
        ? patch.color
        : (meta?.color ?? fallbackColorFromPrimitives(existingPrimitives, '#38bdf8'));
    const reactions = applyReactionPatch(meta?.reactions, patch);

    const built = buildFrameElement({
      x: 0,
      y: 0,
      width,
      height,
      title,
      color,
      updated_ms: updatedMs,
      reactions,
    });
    return {
      primitives: built.primitives,
      element_title: built.element_title,
      bounds_width: built.bounds_width,
      bounds_height: built.bounds_height,
    };
  }

  if (kind === 'pin' || meta?.block === 'pin') {
    const title = patch.title !== undefined ? patch.title : meta?.title;
    const body =
      patch.body !== undefined
        ? patch.body
        : patch.text !== undefined
          ? patch.text
          : (meta?.body ?? '');
    const color = patch.color !== undefined ? patch.color : (meta?.color ?? '#8b5cf6');
    const unanchoring =
      patch.target_id !== undefined && cleanIdentifier(patch.target_id, 64).length === 0;
    const target_id =
      patch.target_id !== undefined
        ? cleanIdentifier(patch.target_id, 64) || undefined
        : meta?.target_id;
    const rel_x =
      patch.rel_x !== undefined ? patch.rel_x : unanchoring ? undefined : meta?.rel_x;
    const rel_y =
      patch.rel_y !== undefined ? patch.rel_y : unanchoring ? undefined : meta?.rel_y;
    const resolved =
      patch.resolved !== undefined ? Boolean(patch.resolved) : Boolean(meta?.resolved);

    const replies = sanitizePinReplies(meta?.replies);
    if (patch.add_reply && typeof patch.add_reply.text === 'string') {
      const replyText = patch.add_reply.text
        .replace(/\r\n?/g, '\n')
        .trim()
        .slice(0, MAX_PIN_REPLY_LEN);
      if (replyText) {
        const replyAuthor =
          (typeof patch.add_reply.author === 'string'
            ? patch.add_reply.author.replace(CTRL_CHARS_RE, '').trim().slice(0, MAX_LABEL_LEN)
            : '') || 'Anonymous';
        const replyKey = cleanIdentifier(patch.add_reply.key, 64);
        replies.push({
          author: replyAuthor,
          ...(replyKey ? { key: replyKey } : {}),
          text: replyText,
          at_ms: Date.now(),
        });
      }
    }
    const cappedReplies =
      replies.length > MAX_PIN_REPLIES ? replies.slice(replies.length - MAX_PIN_REPLIES) : replies;

    const built = buildPinElement({
      x: 0,
      y: 0,
      title,
      body,
      color,
      target_id,
      rel_x,
      rel_y,
      resolved,
      replies: cappedReplies,
      updated_ms: updatedMs,
    });
    return {
      primitives: built.primitives,
      element_title: built.element_title,
      bounds_width: built.bounds_width,
      bounds_height: built.bounds_height,
    };
  }

  const isArrowPatch =
    meta?.block === 'arrow' ||
    (kind === 'diagram' &&
      (patch.from_id !== undefined ||
        patch.from_port !== undefined ||
        patch.to_id !== undefined ||
        patch.to_port !== undefined ||
        patch.label !== undefined ||
        patch.dashed !== undefined));

  if (isArrowPatch) {
    const existingLine = existingPrimitives.find((p): p is LinePrimitive => p.t === 'line');
    const existingPath = existingPrimitives.find((p) => p.t === 'path');
    const nextW = clamp(width, 24, MAX_ELEMENT_SPAN, 120);
    const nextH = clamp(height, 24, MAX_ELEMENT_SPAN, 48);

    const color =
      patch.color !== undefined
        ? normalizeHex6(patch.color, meta?.color ?? '#60a5fa')
        : (meta?.color ?? fallbackColorFromPrimitives(existingPrimitives, '#60a5fa'));
    const fromId =
      patch.from_id !== undefined ? cleanIdentifier(patch.from_id, 64) || undefined : meta?.from_id;
    const toId =
      patch.to_id !== undefined ? cleanIdentifier(patch.to_id, 64) || undefined : meta?.to_id;
    const fromPort =
      patch.from_port !== undefined
        ? isPortSide(patch.from_port)
          ? patch.from_port
          : undefined
        : meta?.from_port;
    const toPort =
      patch.to_port !== undefined
        ? isPortSide(patch.to_port)
          ? patch.to_port
          : undefined
        : meta?.to_port;
    const label =
      patch.label !== undefined
        ? cleanSingleLine(patch.label, MAX_ARROW_LABEL_LEN)
        : patch.text !== undefined
          ? cleanSingleLine(patch.text, MAX_ARROW_LABEL_LEN)
          : (meta?.label ?? '');
    const dashed =
      patch.dashed !== undefined ? Boolean(patch.dashed) : Boolean(meta?.dashed ?? existingLine?.dashed);

    const nextMeta: MetaPrimitive = {
      t: 'meta',
      block: 'arrow',
      ...(fromId ? { from_id: fromId } : {}),
      ...(fromPort ? { from_port: fromPort } : {}),
      ...(toId ? { to_id: toId } : {}),
      ...(toPort ? { to_port: toPort } : {}),
      ...(label ? { label } : {}),
      color,
      ...(dashed ? { dashed: true } : {}),
      updated_ms: updatedMs,
    };

    const lx1 = existingLine ? existingLine.x1 : 16;
    const ly1 = existingLine ? existingLine.y1 : Math.round((nextH / 2) * 100) / 100;
    const lx2 = existingLine ? existingLine.x2 : Math.max(32, nextW - 16);
    const ly2 = existingLine ? existingLine.y2 : Math.round((nextH / 2) * 100) / 100;

    const linePrim: LinePrimitive = {
      t: 'line',
      x1: lx1,
      y1: ly1,
      x2: lx2,
      y2: ly2,
      stroke: color,
      sw: existingLine?.sw ?? 2.2,
      op: existingLine?.op ?? 0.92,
      arrow: existingLine?.arrow !== undefined ? existingLine.arrow : true,
      ...(dashed ? { dashed: true } : {}),
    };

    const primitives: VectorPrimitive[] = [nextMeta];
    if (existingPath && existingPath.t === 'path') {
      primitives.push({ ...existingPath, stroke: color });
    }
    primitives.push(linePrim);

    let outW = nextW;
    let outH = nextH;
    const displayLabel = label ? truncateText(label, 28) : '';
    if (displayLabel) {
      const pillW = Math.min(MAX_ELEMENT_SPAN - 16, Math.round(displayLabel.length * 6.8 + 16));
      const pillH = 20;
      outW = clamp(Math.max(outW, pillW + 8), 24, MAX_ELEMENT_SPAN, outW);
      outH = clamp(Math.max(outH, pillH + 8), 24, MAX_ELEMENT_SPAN, outH);
      const lmx = Math.round(((lx1 + lx2) / 2) * 100) / 100;
      const lmy = Math.round(((ly1 + ly2) / 2) * 100) / 100;
      const pillX = Math.round(Math.max(4, Math.min(outW - pillW - 4, lmx - pillW / 2)) * 100) / 100;
      const pillY = Math.round(Math.max(4, Math.min(outH - pillH - 4, lmy - pillH / 2)) * 100) / 100;
      const textX = Math.round((pillX + (pillW - displayLabel.length * 6.8) / 2) * 100) / 100;

      primitives.push(
        {
          t: 'rect',
          x: pillX,
          y: pillY,
          w: pillW,
          h: pillH,
          rx: 10,
          stroke: withAlpha(color, '88'),
          fill: '#0f172ae8',
          sw: 1,
          op: 1,
        },
        {
          t: 'text',
          x: textX,
          y: Math.round((pillY + 14) * 100) / 100,
          text: displayLabel,
          color: '#e2e8f0',
          size: 11,
          mono: true,
        },
      );
    }

    const fallbackTitle =
      fromId && toId
        ? label
          ? `${fromId} → ${toId}: ${label}`
          : `${fromId} → ${toId}`
        : label || undefined;
    const nextTitle =
      patch.title !== undefined
        ? patch.title.trim().slice(0, MAX_TITLE_LEN)
        : fallbackTitle?.slice(0, MAX_TITLE_LEN);

    return {
      primitives,
      ...(nextTitle ? { element_title: nextTitle } : {}),
      bounds_width: outW,
      bounds_height: outH,
    };
  }

  if (kind === 'text') {
    const cloned = existingPrimitives.map((p) => ({ ...p }));
    const textIdx = cloned.findIndex((p) => p.t === 'text');
    const nextTextCandidate =
      patch.text !== undefined
        ? patch.text
        : patch.title !== undefined
          ? patch.title
          : patch.body;

    if (textIdx >= 0) {
      const existing = cloned[textIdx];
      if (existing.t === 'text') {
        const updatedText =
          nextTextCandidate !== undefined
            ? nextTextCandidate.trim().slice(0, 140) || existing.text
            : existing.text;
        const updatedColor =
          patch.color !== undefined
            ? normalizeHex6(patch.color, existing.color ?? '#f8fafc')
            : existing.color;
        const size = existing.size ?? 18;
        const charWidth = existing.mono ? size * 0.62 : size * 0.58;
        const approxW = clamp(
          Math.ceil(updatedText.length * charWidth + 16),
          24,
          MAX_ELEMENT_SPAN,
          120,
        );
        const approxH = clamp(
          Math.max(height || 0, Math.ceil(size * 1.45)),
          24,
          MAX_ELEMENT_SPAN,
          36,
        );

        cloned[textIdx] = {
          ...existing,
          text: updatedText,
          ...(updatedColor ? { color: updatedColor } : {}),
        };
        return {
          primitives: cloned,
          element_title: updatedText.slice(0, MAX_TITLE_LEN),
          bounds_width: approxW,
          bounds_height: approxH,
        };
      }
    }

    const fallbackText = (nextTextCandidate ?? '').trim().slice(0, 140);
    if (fallbackText) {
      const color = normalizeHex6(patch.color, '#f8fafc');
      const size = 18;
      const approxW = clamp(
        Math.ceil(fallbackText.length * size * 0.58 + 16),
        24,
        MAX_ELEMENT_SPAN,
        120,
      );
      return {
        primitives: [{ t: 'text', x: 4, y: 22, text: fallbackText, color, size, mono: false }],
        element_title: fallbackText.slice(0, MAX_TITLE_LEN),
        bounds_width: approxW,
        bounds_height: 36,
      };
    }

    return { primitives: cloned };
  }

  const cloned = existingPrimitives.map((p) =>
    p.t === 'meta' ? { ...p, updated_ms: updatedMs } : { ...p },
  );
  const nextTitle =
    patch.title !== undefined ? patch.title.trim().slice(0, MAX_TITLE_LEN) : undefined;
  return {
    primitives: cloned,
    ...(nextTitle !== undefined ? { element_title: nextTitle } : {}),
  };
}
