import type { FieldValues, Record as LastDbRecord } from '@lastdb/app-sdk';

export const APP_ID = 'vectorplace';
export const ELEMENT_SCHEMA = `${APP_ID}/Element`;
export const TILE_SIZE = 1024;
export const MAX_ELEMENT_SPAN = 512;
export const MAX_FRAME_SPAN = 1600;
export const MAX_PRIMITIVES_BYTES = 48_000;
export const MAX_PRIMITIVES_COUNT = 200;
export const MAX_TITLE_LEN = 120;
export const MAX_LABEL_LEN = 48;

export type ElementKind = 'sketch' | 'stamp' | 'diagram' | 'text' | 'sticky' | 'card' | 'frame';
export type CardStatus = 'healthy' | 'warn' | 'degraded' | 'neutral';

const ALLOWED_ELEMENT_KINDS: readonly ElementKind[] = [
  'sketch',
  'stamp',
  'diagram',
  'text',
  'sticky',
  'card',
  'frame',
];
const ALLOWED_CARD_STATUSES: readonly CardStatus[] = ['healthy', 'warn', 'degraded', 'neutral'];
const ALLOWED_META_BLOCKS = ['sticky', 'card', 'frame'] as const;

function isElementKind(value: string): value is ElementKind {
  return (ALLOWED_ELEMENT_KINDS as readonly string[]).includes(value);
}

function isCardStatus(value: string): value is CardStatus {
  return (ALLOWED_CARD_STATUSES as readonly string[]).includes(value);
}

function isMetaBlock(value: string): value is MetaPrimitive['block'] {
  return (ALLOWED_META_BLOCKS as readonly string[]).includes(value);
}

export interface PathPrimitive {
  t: 'path';
  d: string;
  stroke?: string;
  fill?: string;
  sw?: number;
  op?: number;
}

export interface RectPrimitive {
  t: 'rect';
  x: number;
  y: number;
  w: number;
  h: number;
  rx?: number;
  stroke?: string;
  fill?: string;
  sw?: number;
  op?: number;
}

export interface CirclePrimitive {
  t: 'circle';
  cx: number;
  cy: number;
  r: number;
  stroke?: string;
  fill?: string;
  sw?: number;
  op?: number;
}

export interface LinePrimitive {
  t: 'line';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  stroke?: string;
  sw?: number;
  op?: number;
  arrow?: boolean;
  dashed?: boolean;
}

export interface TextPrimitive {
  t: 'text';
  x: number;
  y: number;
  text: string;
  color?: string;
  size?: number;
  mono?: boolean;
}

export interface MetaPrimitive {
  t: 'meta';
  block: 'sticky' | 'card' | 'frame';
  title?: string;
  subtitle?: string;
  body?: string;
  status?: CardStatus;
  color?: string;
  node_id?: string;
}

export type VectorPrimitive =
  | PathPrimitive
  | RectPrimitive
  | CirclePrimitive
  | LinePrimitive
  | TextPrimitive
  | MetaPrimitive;

export interface CanvasElement {
  element_id: string;
  tile_key: string;
  range_key: string;
  element_kind: ElementKind;
  element_title: string;
  bounds_left: number;
  bounds_top: number;
  bounds_width: number;
  bounds_height: number;
  primitives: VectorPrimitive[];
  author_label: string;
  created_ms: number;
  revision: string;
  created_by: string;
  updated_by: string;
  byte_size: number;
}

export interface NewElementInput {
  element_kind: ElementKind;
  element_title?: string;
  bounds_left: number;
  bounds_top: number;
  bounds_width: number;
  bounds_height: number;
  primitives: VectorPrimitive[];
  author_label?: string;
}

export function tileCoordFor(worldX: number, worldY: number): { col: number; row: number } {
  return {
    col: Math.floor(worldX / TILE_SIZE),
    row: Math.floor(worldY / TILE_SIZE),
  };
}

export function tileKeyFor(col: number, row: number): string {
  return `t:${col}:${row}`;
}

export function tileKeyFromWorld(worldX: number, worldY: number): string {
  const { col, row } = tileCoordFor(worldX, worldY);
  return tileKeyFor(col, row);
}

export function makeRangeKey(createdMs: number, elementId: string): string {
  const padded = String(Math.max(0, Math.floor(createdMs))).padStart(14, '0');
  return `${padded}#${elementId}`;
}

const COLOR_RE = /^(none|#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6}|#[0-9a-fA-F]{8})$/;
const PATH_D_RE = /^[MmLlHhVvCcSsQqTtAaZz0-9.,\s+-]+$/;

function sanitizeColor(value: unknown, fallback?: string): string | undefined {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!COLOR_RE.test(trimmed)) return fallback;
  return trimmed;
}

function clampNum(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.min(max, Math.max(min, n)) * 100) / 100;
}

export function sanitizePrimitives(
  raw: unknown,
  maxSpan: number = MAX_ELEMENT_SPAN,
): VectorPrimitive[] {
  if (!Array.isArray(raw)) {
    throw new Error('primitives must be an array');
  }
  if (raw.length === 0) {
    throw new Error('at least one vector primitive is required');
  }
  if (raw.length > MAX_PRIMITIVES_COUNT) {
    throw new Error(`too many primitives (max ${MAX_PRIMITIVES_COUNT})`);
  }

  const span = clampNum(maxSpan, 1, MAX_FRAME_SPAN, MAX_ELEMENT_SPAN);
  const out: VectorPrimitive[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      throw new Error('invalid primitive entry');
    }
    const obj = item as Record<string, unknown>;
    const t = obj.t;
    if (t === 'path') {
      if (typeof obj.d !== 'string' || obj.d.trim().length === 0 || obj.d.length > 16_000) {
        throw new Error('invalid path data length');
      }
      const d = obj.d.trim();
      if (!PATH_D_RE.test(d)) {
        throw new Error('path data contains disallowed characters');
      }
      out.push({
        t: 'path',
        d,
        stroke: sanitizeColor(obj.stroke, '#38bdf8'),
        fill: sanitizeColor(obj.fill, 'none'),
        sw: clampNum(obj.sw, 0.5, 40, 3),
        op: clampNum(obj.op, 0.05, 1, 1),
      });
    } else if (t === 'rect') {
      out.push({
        t: 'rect',
        x: clampNum(obj.x, -span, span * 2, 0),
        y: clampNum(obj.y, -span, span * 2, 0),
        w: clampNum(obj.w, 1, span, 32),
        h: clampNum(obj.h, 1, span, 32),
        rx: clampNum(obj.rx, 0, 128, 0),
        stroke: sanitizeColor(obj.stroke, '#38bdf8'),
        fill: sanitizeColor(obj.fill, 'none'),
        sw: clampNum(obj.sw, 0, 32, 2.5),
        op: clampNum(obj.op, 0.05, 1, 1),
      });
    } else if (t === 'circle') {
      out.push({
        t: 'circle',
        cx: clampNum(obj.cx, -span, span * 2, 0),
        cy: clampNum(obj.cy, -span, span * 2, 0),
        r: clampNum(obj.r, 1, span / 2, 16),
        stroke: sanitizeColor(obj.stroke, '#38bdf8'),
        fill: sanitizeColor(obj.fill, 'none'),
        sw: clampNum(obj.sw, 0, 32, 2.5),
        op: clampNum(obj.op, 0.05, 1, 1),
      });
    } else if (t === 'line') {
      const line: LinePrimitive = {
        t: 'line',
        x1: clampNum(obj.x1, -span, span * 2, 0),
        y1: clampNum(obj.y1, -span, span * 2, 0),
        x2: clampNum(obj.x2, -span, span * 2, 0),
        y2: clampNum(obj.y2, -span, span * 2, 0),
        stroke: sanitizeColor(obj.stroke, '#38bdf8'),
        sw: clampNum(obj.sw, 0.5, 32, 2.5),
        op: clampNum(obj.op, 0.05, 1, 1),
        arrow: Boolean(obj.arrow),
      };
      if (obj.dashed) {
        line.dashed = true;
      }
      out.push(line);
    } else if (t === 'text') {
      const text = typeof obj.text === 'string' ? obj.text.trim().slice(0, 140) : '';
      if (!text) continue;
      out.push({
        t: 'text',
        x: clampNum(obj.x, -span, span * 2, 0),
        y: clampNum(obj.y, -span, span * 2, 20),
        text,
        color: sanitizeColor(obj.color, '#f8fafc'),
        size: clampNum(obj.size, 8, 96, 18),
        mono: Boolean(obj.mono),
      });
    } else if (t === 'meta') {
      const blockRaw = typeof obj.block === 'string' ? obj.block.trim() : '';
      if (!isMetaBlock(blockRaw)) {
        throw new Error(`invalid meta block type: ${String(obj.block)}`);
      }
      const meta: MetaPrimitive = { t: 'meta', block: blockRaw };
      if (typeof obj.title === 'string') {
        const title = obj.title.trim().slice(0, MAX_TITLE_LEN);
        if (title) meta.title = title;
      }
      if (typeof obj.subtitle === 'string') {
        const subtitle = obj.subtitle.trim().slice(0, MAX_TITLE_LEN);
        if (subtitle) meta.subtitle = subtitle;
      }
      if (typeof obj.body === 'string') {
        const body = obj.body.replace(/\r\n?/g, '\n').trim().slice(0, 1000);
        if (body) meta.body = body;
      }
      if (typeof obj.status === 'string') {
        const statusRaw = obj.status.trim();
        if (isCardStatus(statusRaw)) {
          meta.status = statusRaw;
        }
      }
      const color = sanitizeColor(obj.color);
      if (color) {
        meta.color = color;
      }
      if (typeof obj.node_id === 'string') {
        const nodeId = obj.node_id.trim().slice(0, 64);
        if (nodeId) meta.node_id = nodeId;
      }
      out.push(meta);
    } else {
      throw new Error(`unknown primitive type: ${String(t)}`);
    }
  }

  if (out.length === 0) {
    throw new Error('no valid vector primitives remained after validation');
  }

  const encoded = JSON.stringify(out);
  if (Buffer.byteLength(encoded, 'utf8') > MAX_PRIMITIVES_BYTES) {
    throw new Error(`primitives payload exceeds ${MAX_PRIMITIVES_BYTES} bytes`);
  }
  return out;
}

export function validateNewElement(input: NewElementInput): {
  element_kind: ElementKind;
  element_title: string;
  bounds_left: number;
  bounds_top: number;
  bounds_width: number;
  bounds_height: number;
  primitives: VectorPrimitive[];
  primitives_json: string;
  author_label: string;
} {
  const element_kind: ElementKind = isElementKind(String(input.element_kind))
    ? input.element_kind
    : 'sketch';
  const maxSpan = element_kind === 'frame' ? MAX_FRAME_SPAN : MAX_ELEMENT_SPAN;
  const bounds_left = clampNum(input.bounds_left, -1_000_000, 1_000_000, 0);
  const bounds_top = clampNum(input.bounds_top, -1_000_000, 1_000_000, 0);
  const bounds_width = clampNum(input.bounds_width, 4, maxSpan, 120);
  const bounds_height = clampNum(input.bounds_height, 4, maxSpan, 120);
  const primitives = sanitizePrimitives(input.primitives, maxSpan);
  const primitives_json = JSON.stringify(primitives);
  const element_title = String(input.element_title ?? '').trim().slice(0, MAX_TITLE_LEN);
  const author_label = String(input.author_label ?? '').trim().slice(0, MAX_LABEL_LEN);

  return {
    element_kind,
    element_title,
    bounds_left,
    bounds_top,
    bounds_width,
    bounds_height,
    primitives,
    primitives_json,
    author_label,
  };
}

export function buildElementRecord(params: {
  element_id: string;
  tile_key: string;
  range_key: string;
  element_kind: ElementKind;
  element_title: string;
  bounds_left: number;
  bounds_top: number;
  bounds_width: number;
  bounds_height: number;
  primitives_json: string;
  author_label: string;
  created_ms: number;
}): FieldValues {
  return {
    element_id: params.element_id,
    tile_key: params.tile_key,
    range_key: params.range_key,
    element_kind: params.element_kind,
    element_title: params.element_title,
    bounds_left: String(params.bounds_left),
    bounds_top: String(params.bounds_top),
    bounds_width: String(params.bounds_width),
    bounds_height: String(params.bounds_height),
    primitives_json: params.primitives_json,
    author_label: params.author_label,
    created_ms: String(params.created_ms),
  };
}

export function parseElementRecord(rec: LastDbRecord): CanvasElement | null {
  const f = rec.record;
  const tile_key = String(rec.key.hash ?? f.tile_key ?? '');
  const range_key = String(rec.key.range ?? f.range_key ?? '');
  if (!tile_key || !range_key) return null;

  const kindRaw = String(f.element_kind ?? 'sketch');
  const element_kind: ElementKind = isElementKind(kindRaw) ? kindRaw : 'sketch';
  const maxSpan = element_kind === 'frame' ? MAX_FRAME_SPAN : MAX_ELEMENT_SPAN;

  const rawJson = typeof f.primitives_json === 'string' ? f.primitives_json : '[]';
  let primitives: VectorPrimitive[] = [];
  try {
    primitives = sanitizePrimitives(JSON.parse(rawJson), maxSpan);
  } catch {
    return null;
  }

  const element_id = String(f.element_id ?? range_key.split('#')[1] ?? range_key);
  const created_ms = Number(f.created_ms ?? 0) || 0;
  const byte_size = Buffer.byteLength(JSON.stringify(f), 'utf8');

  return {
    element_id,
    tile_key,
    range_key,
    element_kind,
    element_title: String(f.element_title ?? ''),
    bounds_left: Number(f.bounds_left ?? 0) || 0,
    bounds_top: Number(f.bounds_top ?? 0) || 0,
    bounds_width: Number(f.bounds_width ?? 120) || 120,
    bounds_height: Number(f.bounds_height ?? 120) || 120,
    primitives,
    author_label: String(f.author_label ?? ''),
    created_ms,
    revision: rec.revision,
    created_by: rec.created_by ?? '',
    updated_by: rec.updated_by ?? '',
    byte_size,
  };
}

export interface StampPreset {
  id: string;
  name: string;
  width: number;
  height: number;
  defaultColor: string;
  build: (color: string) => VectorPrimitive[];
}

export const STAMP_PRESETS: StampPreset[] = [
  {
    id: 'database',
    name: 'Local DB',
    width: 120,
    height: 128,
    defaultColor: '#38bdf8',
    build: (c) => [
      { t: 'path', d: 'M 20 34 C 20 20 100 20 100 34 L 100 94 C 100 108 20 108 20 94 Z', stroke: c, fill: `${c}22`, sw: 3 },
      { t: 'path', d: 'M 20 34 C 20 48 100 48 100 34', stroke: c, fill: 'none', sw: 3 },
      { t: 'path', d: 'M 20 64 C 20 78 100 78 100 64', stroke: c, fill: 'none', sw: 2.5, op: 0.8 },
      { t: 'circle', cx: 88, cy: 50, r: 4, stroke: 'none', fill: '#4ade80', sw: 0 },
      { t: 'text', x: 35, y: 122, text: 'LastDB', color: c, size: 13, mono: true },
    ],
  },
  {
    id: 'network',
    name: 'P2P Mesh',
    width: 140,
    height: 130,
    defaultColor: '#a78bfa',
    build: (c) => [
      { t: 'line', x1: 70, y1: 24, x2: 24, y2: 96, stroke: c, sw: 2.5, op: 0.7 },
      { t: 'line', x1: 70, y1: 24, x2: 116, y2: 96, stroke: c, sw: 2.5, op: 0.7 },
      { t: 'line', x1: 24, y1: 96, x2: 116, y2: 96, stroke: c, sw: 2.5, op: 0.7 },
      { t: 'line', x1: 70, y1: 68, x2: 70, y2: 24, stroke: '#38bdf8', sw: 2, op: 0.8 },
      { t: 'line', x1: 70, y1: 68, x2: 24, y2: 96, stroke: '#38bdf8', sw: 2, op: 0.8 },
      { t: 'line', x1: 70, y1: 68, x2: 116, y2: 96, stroke: '#38bdf8', sw: 2, op: 0.8 },
      { t: 'circle', cx: 70, cy: 24, r: 12, stroke: c, fill: '#0f172a', sw: 3 },
      { t: 'circle', cx: 24, cy: 96, r: 12, stroke: c, fill: '#0f172a', sw: 3 },
      { t: 'circle', cx: 116, cy: 96, r: 12, stroke: c, fill: '#0f172a', sw: 3 },
      { t: 'circle', cx: 70, cy: 68, r: 8, stroke: '#38bdf8', fill: '#38bdf8', sw: 2 },
    ],
  },
  {
    id: 'terminal',
    name: 'Terminal',
    width: 148,
    height: 112,
    defaultColor: '#4ade80',
    build: (c) => [
      { t: 'rect', x: 8, y: 10, w: 132, h: 92, rx: 12, stroke: c, fill: '#0b1120', sw: 3 },
      { t: 'line', x1: 8, y1: 32, x2: 140, y2: 32, stroke: c, sw: 2, op: 0.5 },
      { t: 'circle', cx: 24, cy: 21, r: 4, stroke: 'none', fill: '#f87171', sw: 0 },
      { t: 'circle', cx: 38, cy: 21, r: 4, stroke: 'none', fill: '#facc15', sw: 0 },
      { t: 'circle', cx: 52, cy: 21, r: 4, stroke: 'none', fill: '#4ade80', sw: 0 },
      { t: 'path', d: 'M 24 54 L 40 66 L 24 78', stroke: c, fill: 'none', sw: 3.5 },
      { t: 'line', x1: 48, y1: 78, x2: 76, y2: 78, stroke: c, sw: 3.5 },
      { t: 'text', x: 84, y: 78, text: 'sync', color: c, size: 15, mono: true },
    ],
  },
  {
    id: 'rocket',
    name: 'Rocket',
    width: 120,
    height: 140,
    defaultColor: '#fb7185',
    build: (c) => [
      { t: 'path', d: 'M 60 12 C 82 32 86 68 82 96 L 38 96 C 34 68 38 32 60 12 Z', stroke: c, fill: `${c}28`, sw: 3 },
      { t: 'path', d: 'M 38 72 L 16 98 L 38 96 Z', stroke: c, fill: `${c}44`, sw: 2.5 },
      { t: 'path', d: 'M 82 72 L 104 98 L 82 96 Z', stroke: c, fill: `${c}44`, sw: 2.5 },
      { t: 'circle', cx: 60, cy: 52, r: 12, stroke: '#38bdf8', fill: '#38bdf844', sw: 3 },
      { t: 'path', d: 'M 46 102 L 60 130 L 74 102', stroke: '#facc15', fill: '#f9731688', sw: 2.5 },
    ],
  },
  {
    id: 'chip',
    name: 'Silicon',
    width: 128,
    height: 128,
    defaultColor: '#facc15',
    build: (c) => [
      { t: 'rect', x: 30, y: 30, w: 68, h: 68, rx: 10, stroke: c, fill: `${c}20`, sw: 3 },
      { t: 'rect', x: 46, y: 46, w: 36, h: 36, rx: 4, stroke: c, fill: `${c}44`, sw: 2 },
      { t: 'line', x1: 46, y1: 12, x2: 46, y2: 30, stroke: c, sw: 3 },
      { t: 'line', x1: 64, y1: 12, x2: 64, y2: 30, stroke: c, sw: 3 },
      { t: 'line', x1: 82, y1: 12, x2: 82, y2: 30, stroke: c, sw: 3 },
      { t: 'line', x1: 46, y1: 98, x2: 46, y2: 116, stroke: c, sw: 3 },
      { t: 'line', x1: 64, y1: 98, x2: 64, y2: 116, stroke: c, sw: 3 },
      { t: 'line', x1: 82, y1: 98, x2: 82, y2: 116, stroke: c, sw: 3 },
      { t: 'line', x1: 12, y1: 46, x2: 30, y2: 46, stroke: c, sw: 3 },
      { t: 'line', x1: 12, y1: 64, x2: 30, y2: 64, stroke: c, sw: 3 },
      { t: 'line', x1: 12, y1: 82, x2: 30, y2: 82, stroke: c, sw: 3 },
      { t: 'line', x1: 98, y1: 46, x2: 116, y2: 46, stroke: c, sw: 3 },
      { t: 'line', x1: 98, y1: 64, x2: 116, y2: 64, stroke: c, sw: 3 },
      { t: 'line', x1: 98, y1: 82, x2: 116, y2: 82, stroke: c, sw: 3 },
    ],
  },
  {
    id: 'sparkles',
    name: 'Sparkles',
    width: 128,
    height: 128,
    defaultColor: '#38bdf8',
    build: (c) => [
      { t: 'path', d: 'M 64 12 L 75 50 L 114 62 L 75 74 L 64 114 L 53 74 L 14 62 L 53 50 Z', stroke: c, fill: `${c}33`, sw: 3 },
      { t: 'path', d: 'M 102 14 L 106 26 L 118 30 L 106 34 L 102 46 L 98 34 L 86 30 L 98 26 Z', stroke: '#facc15', fill: '#facc1555', sw: 2 },
      { t: 'circle', cx: 24, cy: 28, r: 5, stroke: 'none', fill: '#f472b6', sw: 0 },
    ],
  },
  {
    id: 'heart',
    name: 'Heart',
    width: 124,
    height: 116,
    defaultColor: '#f43f5e',
    build: (c) => [
      { t: 'path', d: 'M 62 104 C 24 78 12 52 16 32 C 20 14 44 10 62 28 C 80 10 104 14 108 32 C 112 52 100 78 62 104 Z', stroke: c, fill: `${c}38`, sw: 3.5 },
    ],
  },
  {
    id: 'ghost',
    name: 'Arcade Ghost',
    width: 116,
    height: 126,
    defaultColor: '#22d3ee',
    build: (c) => [
      { t: 'path', d: 'M 18 110 L 18 54 C 18 24 98 24 98 54 L 98 110 L 82 96 L 68 110 L 58 96 L 48 110 L 34 96 Z', stroke: c, fill: `${c}30`, sw: 3 },
      { t: 'circle', cx: 43, cy: 56, r: 9, stroke: '#f8fafc', fill: '#f8fafc', sw: 1 },
      { t: 'circle', cx: 73, cy: 56, r: 9, stroke: '#f8fafc', fill: '#f8fafc', sw: 1 },
      { t: 'circle', cx: 46, cy: 56, r: 4, stroke: 'none', fill: '#0f172a', sw: 0 },
      { t: 'circle', cx: 76, cy: 56, r: 4, stroke: 'none', fill: '#0f172a', sw: 0 },
    ],
  },
  {
    id: 'shield',
    name: 'Signed Key',
    width: 120,
    height: 132,
    defaultColor: '#34d399',
    build: (c) => [
      { t: 'path', d: 'M 60 12 L 104 28 L 100 76 C 96 100 78 114 60 122 C 42 114 24 100 20 76 L 16 28 Z', stroke: c, fill: `${c}24`, sw: 3 },
      { t: 'path', d: 'M 40 66 L 54 80 L 82 48', stroke: c, fill: 'none', sw: 4 },
    ],
  },
  {
    id: 'crown',
    name: 'Crown',
    width: 132,
    height: 104,
    defaultColor: '#fbbf24',
    build: (c) => [
      { t: 'path', d: 'M 14 86 L 20 34 L 46 58 L 66 20 L 86 58 L 112 34 L 118 86 Z', stroke: c, fill: `${c}30`, sw: 3 },
      { t: 'circle', cx: 20, cy: 26, r: 5, stroke: 'none', fill: c, sw: 0 },
      { t: 'circle', cx: 66, cy: 14, r: 6, stroke: 'none', fill: c, sw: 0 },
      { t: 'circle', cx: 112, cy: 26, r: 5, stroke: 'none', fill: c, sw: 0 },
    ],
  },
];

export function getStampPreset(id: string): StampPreset | undefined {
  return STAMP_PRESETS.find((s) => s.id === id);
}
