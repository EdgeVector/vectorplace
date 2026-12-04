import {
  MAX_ELEMENT_SPAN,
  MAX_FRAME_SPAN,
  MAX_LABEL_LEN,
  MAX_TITLE_LEN,
  type CardStatus,
  type ElementKind,
  type MetaPrimitive,
  type NewElementInput,
  type VectorPrimitive,
} from './model.ts';

export interface StickyInput {
  x: number;
  y: number;
  body: string;
  title?: string;
  color?: string; // defaults to '#facc15'
  width?: number; // default 220, clamped 150..360
  author_label?: string;
}

export interface CardInput {
  x: number;
  y: number;
  title: string;
  subtitle?: string;
  status?: CardStatus; // defaults to 'healthy'
  color?: string; // defaults to '#38bdf8'
  width?: number; // default 220, clamped 160..380
  height?: number; // default 96, clamped 76..220
  node_id?: string;
  author_label?: string;
}

export interface FrameInput {
  x: number;
  y: number;
  width: number; // clamped 240..MAX_FRAME_SPAN
  height: number; // clamped 180..MAX_FRAME_SPAN
  title: string;
  color?: string; // defaults to '#38bdf8'
  author_label?: string;
}

const HEX3_RE = /^#([0-9a-fA-F]{3})$/;
const HEX6_RE = /^#([0-9a-fA-F]{6})$/;
const HEX8_RE = /^#([0-9a-fA-F]{6})[0-9a-fA-F]{2}$/;

const STATUS_STYLE: Record<CardStatus, { color: string; label: string }> = {
  healthy: { color: '#4ade80', label: 'HEALTHY' },
  warn: { color: '#facc15', label: 'WARN' },
  degraded: { color: '#fb7185', label: 'DEGRADED' },
  neutral: { color: '#94a3b8', label: 'NEUTRAL' },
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

function cleanAuthor(author_label?: string): string | undefined {
  if (typeof author_label !== 'string') return undefined;
  const trimmed = author_label.trim().slice(0, MAX_LABEL_LEN);
  return trimmed || undefined;
}

export function buildStickyElement(input: StickyInput): NewElementInput {
  const w = clamp(input.width, 150, 360, 220);
  const color = normalizeHex6(input.color, '#facc15');
  const title = typeof input.title === 'string' ? input.title.trim().slice(0, MAX_TITLE_LEN) : '';
  const body =
    typeof input.body === 'string' ? input.body.replace(/\r\n?/g, '\n').trim().slice(0, 1000) : '';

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

  return {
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
  const w = clamp(input.width, 160, 380, 220);
  const h = clamp(input.height, 76, 220, 96);
  const color = normalizeHex6(input.color, '#38bdf8');
  const status = normalizeStatus(input.status, 'healthy');
  const statusInfo = STATUS_STYLE[status];

  const title =
    (typeof input.title === 'string' ? input.title.trim().slice(0, MAX_TITLE_LEN) : '') ||
    'Service';
  const subtitle =
    typeof input.subtitle === 'string' ? input.subtitle.trim().slice(0, MAX_TITLE_LEN) : '';
  const nodeId = typeof input.node_id === 'string' ? input.node_id.trim().slice(0, 64) : '';

  const meta: MetaPrimitive = {
    t: 'meta',
    block: 'card',
    title,
    ...(subtitle ? { subtitle } : {}),
    status,
    color,
    ...(nodeId ? { node_id: nodeId } : {}),
  };

  // Top-right status pill geometry.
  const pillFontSize = 9.5;
  const pillW = Math.round(8 + 7 + 6 + statusInfo.label.length * 6.0 + 8);
  const pillH = 18;
  const pillX = Math.round((w - 14 - pillW) * 100) / 100;
  const pillY = 18;

  const primitives: VectorPrimitive[] = [
    meta,
    // Sleek dark card body with subtle colored stroke.
    {
      t: 'rect',
      x: 0,
      y: 0,
      w,
      h,
      rx: 12,
      stroke: color,
      fill: '#0f172a',
      sw: 1.8,
      op: 0.96,
    },
    // Top colored accent bar.
    {
      t: 'rect',
      x: 14,
      y: 8,
      w: w - 28,
      h: 4,
      rx: 2,
      stroke: 'none',
      fill: color,
      sw: 0,
      op: 0.95,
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
      fill: withAlpha(statusInfo.color, '1c'),
      sw: 1,
      op: 1,
    },
    // Live status dot.
    {
      t: 'circle',
      cx: Math.round((pillX + 11) * 100) / 100,
      cy: pillY + 9,
      r: 3.5,
      stroke: 'none',
      fill: statusInfo.color,
      sw: 0,
      op: 1,
    },
    // Status text.
    {
      t: 'text',
      x: Math.round((pillX + 20) * 100) / 100,
      y: pillY + 12.5,
      text: statusInfo.label,
      color: statusInfo.color,
      size: pillFontSize,
      mono: true,
    },
  ];

  // Optional subtle node_id badge on top-left when space permits.
  if (nodeId) {
    const availLeftPx = pillX - 24;
    const maxNodeChars = Math.floor(availLeftPx / 6.4);
    if (maxNodeChars >= 3) {
      primitives.push({
        t: 'text',
        x: 16,
        y: 31,
        text: truncateText(nodeId, Math.min(18, maxNodeChars)),
        color: withAlpha(color, 'cc'),
        size: 10,
        mono: true,
      });
    }
  }

  // Crisp bold title + monospace subtitle.
  const maxTitleChars = Math.max(10, Math.floor((w - 32) / 8.8));
  const titleY = subtitle
    ? Math.max(52, Math.min(h - 24, Math.round(36 + (h - 36) * 0.38)))
    : Math.max(54, Math.round(36 + (h - 36) * 0.56));

  primitives.push({
    t: 'text',
    x: 16,
    y: titleY,
    text: truncateText(title, maxTitleChars),
    color: '#f8fafc',
    size: 15,
    mono: false,
  });

  if (subtitle) {
    const subCharsPerLine = Math.max(12, Math.floor((w - 32) / 7.2));
    const maxSubLines = Math.max(1, Math.min(4, Math.floor((h - titleY - 10) / 16)));
    const subLines =
      maxSubLines === 1
        ? [truncateText(subtitle, subCharsPerLine)]
        : wrapText(subtitle, subCharsPerLine, maxSubLines);

    const subStartY = Math.min(h - 7, titleY + (h <= 80 ? 17 : 19));
    for (let i = 0; i < subLines.length; i++) {
      const line = subLines[i];
      if (!line) continue;
      const y = subStartY + i * 15;
      if (y > h - 6) break;
      primitives.push({
        t: 'text',
        x: 16,
        y,
        text: line.slice(0, 140),
        color: '#94a3b8',
        size: 11.5,
        mono: true,
      });
    }
  }

  const author = cleanAuthor(input.author_label);
  return {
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

  const meta: MetaPrimitive = {
    t: 'meta',
    block: 'frame',
    title,
    color,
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
  return {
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
  },
): {
  primitives: VectorPrimitive[];
  element_title?: string;
  bounds_width?: number;
  bounds_height?: number;
} {
  const meta = extractBlockMeta(existingPrimitives);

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

    const built = buildStickyElement({
      x: 0,
      y: 0,
      width,
      title,
      body,
      color,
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

    const built = buildCardElement({
      x: 0,
      y: 0,
      width,
      height,
      title,
      subtitle,
      status,
      color,
      node_id: meta?.node_id,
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

    const built = buildFrameElement({
      x: 0,
      y: 0,
      width,
      height,
      title,
      color,
    });
    return {
      primitives: built.primitives,
      element_title: built.element_title,
      bounds_width: built.bounds_width,
      bounds_height: built.bounds_height,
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

  const cloned = existingPrimitives.map((p) => ({ ...p }));
  const nextTitle =
    patch.title !== undefined ? patch.title.trim().slice(0, MAX_TITLE_LEN) : undefined;
  return {
    primitives: cloned,
    ...(nextTitle !== undefined ? { element_title: nextTitle } : {}),
  };
}
