import { buildCardElement, buildFrameElement } from './blocks.ts';
import {
  MAX_ELEMENT_SPAN,
  MAX_FRAME_SPAN,
  MAX_LABEL_LEN,
  MAX_TITLE_LEN,
  type CardStatus,
  type LinePrimitive,
  type NewElementInput,
  type VectorPrimitive,
} from './model.ts';

export interface MermaidImportOptions {
  originX?: number;
  originY?: number;
  frameTitle?: string;
  authorLabel?: string;
}

export interface MermaidImportPlan {
  direction: 'LR' | 'TD';
  nodeCount: number;
  edgeCount: number;
  elements: NewElementInput[]; // [frame, ...cards, ...arrows]
}

const MAX_NODES = 24;
const MAX_EDGES = 48;

type NodeShape = 'bare' | 'rect' | 'database' | 'process' | 'decision';

interface ParsedNode {
  id: string;
  order: number;
  title: string;
  subtitle?: string;
  shape: NodeShape;
  status: CardStatus;
  color: string;
  explicit: boolean;
}

interface ParsedEdge {
  from: string;
  to: string;
  label?: string;
  dashed: boolean;
  thick: boolean;
  arrow: boolean;
}

interface PositionedNode {
  node: ParsedNode;
  layer: number;
  slot: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

const SHAPE_COLORS: Record<NodeShape, string> = {
  bare: '#38bdf8',
  rect: '#38bdf8',
  database: '#38bdf8',
  process: '#a78bfa',
  decision: '#facc15',
};

const HEADER_RE = /^(?:graph|flowchart)\s+(LR|RL|TD|TB|BT)\b/i;
const DIRECTION_RE = /^direction\s+(LR|RL|TD|TB|BT)\b/i;
const IGNORED_DIRECTIVE_RE = /^(?:subgraph\b|end$|classDef\b|class\b|style\b|linkStyle\b|click\b|accTitle\b|accDescr\b)/i;
const STATUS_TAG_RE = /[ \t]*\[(ok|healthy|warn|warning|err|error|degraded|neutral|idle)\][ \t]*/i;

function normalizeDirection(dir: string): 'LR' | 'TD' {
  const upper = dir.toUpperCase();
  if (upper === 'TD' || upper === 'TB' || upper === 'BT') return 'TD';
  return 'LR';
}

function stripComment(line: string): string {
  let inQuotes = false;
  let quoteChar = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '\\' && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === quoteChar) {
        inQuotes = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuotes = true;
      quoteChar = ch;
      continue;
    }
    if (ch === '%' && line[i + 1] === '%') {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitStatements(line: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let inQuotes = false;
  let quoteChar = '';
  let inPipe = false;
  let squareDepth = 0;
  let parenDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '\\' && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === quoteChar) inQuotes = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuotes = true;
      quoteChar = ch;
      continue;
    }
    if (ch === '|' && squareDepth === 0 && parenDepth === 0 && braceDepth === 0) {
      inPipe = !inPipe;
      continue;
    }
    if (!inPipe) {
      if (ch === '[') squareDepth++;
      else if (ch === ']' && squareDepth > 0) squareDepth--;
      else if (ch === '(') parenDepth++;
      else if (ch === ')' && parenDepth > 0) parenDepth--;
      else if (ch === '{') braceDepth++;
      else if (ch === '}' && braceDepth > 0) braceDepth--;
      else if (ch === ';' && squareDepth === 0 && parenDepth === 0 && braceDepth === 0) {
        const piece = line.slice(start, i).trim();
        if (piece) parts.push(piece);
        start = i + 1;
      }
    }
  }

  const tail = line.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function unquoteText(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed
      .slice(1, -1)
      .replace(/\\n/g, '\n')
      .replace(/\\"/g, '"')
      .replace(/\\'/g, "'")
      .replace(/\\\\/g, '\\');
  }
  return trimmed.replace(/\\n/g, '\n');
}

function mapStatusTag(tag: string): CardStatus {
  const lower = tag.toLowerCase();
  if (lower === 'warn' || lower === 'warning') return 'warn';
  if (lower === 'err' || lower === 'error' || lower === 'degraded') return 'degraded';
  if (lower === 'neutral' || lower === 'idle') return 'neutral';
  return 'healthy';
}

function parseNodeLabel(
  rawContent: string,
  shape: NodeShape,
  fallbackId: string,
): { title: string; subtitle?: string; status: CardStatus; color: string } {
  let text = unquoteText(rawContent).replace(/<br\s*\/?>/gi, '\n');
  let status: CardStatus = 'healthy';

  const statusMatch = STATUS_TAG_RE.exec(text);
  if (statusMatch) {
    status = mapStatusTag(statusMatch[1]);
    text = text
      .replace(STATUS_TAG_RE, (match, _tag, offset: number, full: string) => {
        const hasLeft = offset > 0 && full[offset - 1] !== '\n';
        const end = offset + match.length;
        const hasRight = end < full.length && full[end] !== '\n';
        return hasLeft && hasRight ? ' ' : '';
      })
      .trim();
  }

  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  let title = '';
  let subtitle: string | undefined;

  if (lines.length >= 2) {
    title = lines[0];
    subtitle = lines.slice(1).join(' · ');
  } else if (lines.length === 1) {
    const pipeIdx = lines[0].indexOf('|');
    if (pipeIdx >= 0) {
      title = lines[0].slice(0, pipeIdx).trim();
      const sub = lines[0].slice(pipeIdx + 1).trim();
      if (sub) subtitle = sub;
    } else {
      title = lines[0];
    }
  }

  if (!title) title = fallbackId;
  if (shape === 'database' && !subtitle) {
    subtitle = 'Database';
  }

  return {
    title: title.slice(0, MAX_TITLE_LEN),
    subtitle: subtitle ? subtitle.slice(0, MAX_TITLE_LEN) : undefined,
    status,
    color: SHAPE_COLORS[shape],
  };
}

function skipWs(s: string, pos: number): number {
  let i = pos;
  while (i < s.length && /\s/.test(s[i])) i++;
  return i;
}

function startsEdgeOperator(s: string, pos: number): boolean {
  const rest = s.slice(pos);
  if (/^(?:-\.+->|-\.+-|={2,}>|={3,}|-{1,}>|-{3,})/.test(rest)) return true;
  if (/^(?:--|-\.|==)(?:\s|["'])/.test(rest)) return true;
  return false;
}

function readDelimited(
  s: string,
  pos: number,
  openSeq: string,
  closeSeq: string,
  allowNestedChar?: [string, string],
): { content: string; nextPos: number } | null {
  if (!s.startsWith(openSeq, pos)) return null;
  let i = pos + openSeq.length;
  let inQuotes = false;
  let quoteChar = '';
  let depth = 1;

  while (i < s.length) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '\\' && i + 1 < s.length) {
        i += 2;
        continue;
      }
      if (ch === quoteChar) inQuotes = false;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuotes = true;
      quoteChar = ch;
      i++;
      continue;
    }
    if (allowNestedChar) {
      const [openCh, closeCh] = allowNestedChar;
      if (ch === openCh) {
        depth++;
        i++;
        continue;
      }
      if (ch === closeCh) {
        depth--;
        if (depth === 0) {
          return {
            content: s.slice(pos + openSeq.length, i),
            nextPos: i + 1,
          };
        }
        i++;
        continue;
      }
    } else if (s.startsWith(closeSeq, i)) {
      return {
        content: s.slice(pos + openSeq.length, i),
        nextPos: i + closeSeq.length,
      };
    }
    i++;
  }

  return null;
}

interface NodeDeclToken {
  id: string;
  shape: NodeShape;
  rawLabel?: string;
  explicit: boolean;
}

function readNodeDecl(
  s: string,
  startPos: number,
  lineNo: number,
): { token: NodeDeclToken; nextPos: number } | null {
  let i = skipWs(s, startPos);
  if (i >= s.length) return null;

  const idStart = i;
  if (!/[A-Za-z0-9_]/.test(s[i])) return null;

  while (i < s.length && /[A-Za-z0-9_.-]/.test(s[i])) {
    if ((s[i] === '-' || s[i] === '.') && startsEdgeOperator(s, i)) {
      break;
    }
    i++;
  }

  const id = s.slice(idStart, i);
  if (!id) return null;

  // Check for immediately attached shape brackets.
  const shapeSpecs: Array<{
    open: string;
    close: string;
    shape: NodeShape;
    nest?: [string, string];
  }> = [
    { open: '[(', close: ')]', shape: 'database' },
    { open: '([', close: '])', shape: 'process' },
    { open: '(((', close: ')))', shape: 'process' },
    { open: '((', close: '))', shape: 'process' },
    { open: '[[', close: ']]', shape: 'rect' },
    { open: '{{', close: '}}', shape: 'decision' },
    { open: '[', close: ']', shape: 'rect', nest: ['[', ']'] },
    { open: '(', close: ')', shape: 'process', nest: ['(', ')'] },
    { open: '{', close: '}', shape: 'decision', nest: ['{', '}'] },
  ];

  for (const spec of shapeSpecs) {
    if (s.startsWith(spec.open, i)) {
      const matched = readDelimited(s, i, spec.open, spec.close, spec.nest);
      if (!matched) {
        throw new Error(`Unclosed node label for "${id}" on line ${lineNo}`);
      }
      return {
        token: {
          id,
          shape: spec.shape,
          rawLabel: matched.content,
          explicit: true,
        },
        nextPos: matched.nextPos,
      };
    }
  }

  return {
    token: {
      id,
      shape: 'bare',
      explicit: false,
    },
    nextPos: i,
  };
}

function readNodeGroup(
  s: string,
  startPos: number,
  lineNo: number,
): { tokens: NodeDeclToken[]; nextPos: number } | null {
  const first = readNodeDecl(s, startPos, lineNo);
  if (!first) return null;

  const tokens = [first.token];
  let pos = first.nextPos;

  while (true) {
    const wsPos = skipWs(s, pos);
    if (s[wsPos] !== '&') break;
    const next = readNodeDecl(s, wsPos + 1, lineNo);
    if (!next) {
      throw new Error(`Expected node after "&" on line ${lineNo}`);
    }
    tokens.push(next.token);
    pos = next.nextPos;
  }

  return { tokens, nextPos: pos };
}

interface EdgeOpToken {
  dashed: boolean;
  thick: boolean;
  arrow: boolean;
  label?: string;
}

function readEdgeOp(
  s: string,
  startPos: number,
  lineNo: number,
): { op: EdgeOpToken; nextPos: number } | null {
  const pos = skipWs(s, startPos);
  if (pos >= s.length) return null;
  const rest = s.slice(pos);

  // Standard edge operators first so chained edges (e.g. A --> B --> C) never match inline labels.
  let op: EdgeOpToken | null = null;
  let nextPos = pos;

  const dashedMatch = /^(-\.+->|-\.+-)/.exec(rest);
  if (dashedMatch) {
    op = {
      dashed: true,
      thick: false,
      arrow: dashedMatch[1].endsWith('>'),
    };
    nextPos = pos + dashedMatch[0].length;
  } else {
    const thickMatch = /^(={2,}>|={3,})/.exec(rest);
    if (thickMatch) {
      op = {
        dashed: false,
        thick: true,
        arrow: thickMatch[1].endsWith('>'),
      };
      nextPos = pos + thickMatch[0].length;
    } else {
      const solidMatch = /^(-{1,}>|-{3,})/.exec(rest);
      if (solidMatch) {
        op = {
          dashed: false,
          thick: false,
          arrow: solidMatch[1].endsWith('>'),
        };
        nextPos = pos + solidMatch[0].length;
      }
    }
  }

  if (op) {
    // Optional pipe edge label immediately after operator: |label|
    const pipePos = skipWs(s, nextPos);
    if (s[pipePos] === '|') {
      const matched = readDelimited(s, pipePos, '|', '|');
      if (!matched) {
        throw new Error(`Unclosed edge label "|...|" on line ${lineNo}`);
      }
      const cleanLabel = unquoteText(matched.content).replace(/\s+/g, ' ').trim();
      if (cleanLabel) {
        op.label = cleanLabel.slice(0, 64);
      }
      nextPos = matched.nextPos;
    }
    return { op, nextPos };
  }

  // Inline dashed label: -. label .-> or -. "label" .->
  const inlineDashed =
    /^-\.\s+("(?:\\.|[^"])*"|'(?:\\.|[^'])*'|(?:(?!\.(?:->|-)).)+?)\s*\.(->|-)/.exec(rest);
  if (inlineDashed) {
    const label = unquoteText(inlineDashed[1]).replace(/\s+/g, ' ').trim().slice(0, 64);
    return {
      op: {
        dashed: true,
        thick: false,
        arrow: inlineDashed[2].endsWith('>'),
        label: label || undefined,
      },
      nextPos: pos + inlineDashed[0].length,
    };
  }

  // Inline thick label: == label ==> or == "label" ==>
  const inlineThick =
    /^==\s+("(?:\\.|[^"])*"|'(?:\\.|[^'])*'|(?:(?!==[>=]).)+?)\s*==(>|=)/.exec(rest);
  if (inlineThick) {
    const label = unquoteText(inlineThick[1]).replace(/\s+/g, ' ').trim().slice(0, 64);
    return {
      op: {
        dashed: false,
        thick: true,
        arrow: inlineThick[2] === '>',
        label: label || undefined,
      },
      nextPos: pos + inlineThick[0].length,
    };
  }

  // Inline solid label: -- label --> or -- "label" -->
  const inlineSolid =
    /^--\s+("(?:\\.|[^"])*"|'(?:\\.|[^'])*'|(?:(?!--[>-]).)+?)\s*--(>|-)/.exec(rest);
  if (inlineSolid) {
    const label = unquoteText(inlineSolid[1]).replace(/\s+/g, ' ').trim().slice(0, 64);
    return {
      op: {
        dashed: false,
        thick: false,
        arrow: inlineSolid[2] === '>',
        label: label || undefined,
      },
      nextPos: pos + inlineSolid[0].length,
    };
  }

  return null;
}

function parseMermaidSource(source: string): {
  direction: 'LR' | 'TD';
  nodes: ParsedNode[];
  edges: ParsedEdge[];
} {
  if (typeof source !== 'string') {
    throw new Error('Mermaid source must be a string');
  }
  const cleanedSource = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!cleanedSource.trim()) {
    throw new Error('Mermaid source is empty');
  }

  let direction: 'LR' | 'TD' = 'LR';
  let sawHeader = false;
  const nodeMap = new Map<string, ParsedNode>();
  const edges: ParsedEdge[] = [];

  const registerNode = (tok: NodeDeclToken): ParsedNode => {
    const existing = nodeMap.get(tok.id);
    if (existing) {
      if (tok.explicit) {
        const parsed = parseNodeLabel(tok.rawLabel ?? '', tok.shape, tok.id);
        existing.title = parsed.title;
        existing.subtitle = parsed.subtitle;
        existing.shape = tok.shape;
        existing.status = parsed.status;
        existing.color = parsed.color;
        existing.explicit = true;
      }
      return existing;
    }

    const parsed = tok.explicit
      ? parseNodeLabel(tok.rawLabel ?? '', tok.shape, tok.id)
      : {
          title: tok.id.slice(0, MAX_TITLE_LEN),
          subtitle: undefined,
          status: 'healthy' as CardStatus,
          color: SHAPE_COLORS.bare,
        };

    const node: ParsedNode = {
      id: tok.id,
      order: nodeMap.size,
      title: parsed.title,
      subtitle: parsed.subtitle,
      shape: tok.shape,
      status: parsed.status,
      color: parsed.color,
      explicit: tok.explicit,
    };
    nodeMap.set(tok.id, node);
    return node;
  };

  const rawLines = cleanedSource.split('\n');
  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const lineNo = lineIdx + 1;
    const uncommented = stripComment(rawLines[lineIdx]).trim();
    if (!uncommented) continue;

    const statements = splitStatements(uncommented);
    for (const stmt of statements) {
      if (!sawHeader && nodeMap.size === 0 && edges.length === 0) {
        const headerMatch = HEADER_RE.exec(stmt);
        if (headerMatch) {
          direction = normalizeDirection(headerMatch[1]);
          sawHeader = true;
          continue;
        }
      }

      const dirMatch = DIRECTION_RE.exec(stmt);
      if (dirMatch) {
        if (edges.length === 0 && nodeMap.size === 0) {
          direction = normalizeDirection(dirMatch[1]);
        }
        continue;
      }

      if (IGNORED_DIRECTIVE_RE.test(stmt)) {
        continue;
      }

      const firstGroup = readNodeGroup(stmt, 0, lineNo);
      if (!firstGroup) {
        throw new Error(`Invalid Mermaid syntax on line ${lineNo}: "${stmt.slice(0, 60)}"`);
      }

      let leftNodes = firstGroup.tokens.map(registerNode);
      let pos = firstGroup.nextPos;

      while (true) {
        const edgeMatch = readEdgeOp(stmt, pos, lineNo);
        if (!edgeMatch) break;

        const rightGroup = readNodeGroup(stmt, edgeMatch.nextPos, lineNo);
        if (!rightGroup) {
          throw new Error(`Expected target node after edge on line ${lineNo}`);
        }
        const rightNodes = rightGroup.tokens.map(registerNode);

        for (const fromNode of leftNodes) {
          for (const toNode of rightNodes) {
            edges.push({
              from: fromNode.id,
              to: toNode.id,
              label: edgeMatch.op.label,
              dashed: edgeMatch.op.dashed,
              thick: edgeMatch.op.thick,
              arrow: edgeMatch.op.arrow,
            });
          }
        }

        leftNodes = rightNodes;
        pos = rightGroup.nextPos;
      }

      const trailing = skipWs(stmt, pos);
      if (trailing < stmt.length) {
        throw new Error(
          `Unexpected token "${stmt.slice(trailing, trailing + 24)}" on line ${lineNo}`,
        );
      }
    }
  }

  const nodes = [...nodeMap.values()];
  if (nodes.length === 0) {
    throw new Error('No Mermaid nodes or edges found in diagram');
  }
  if (nodes.length > MAX_NODES) {
    throw new Error(`Mermaid diagram exceeds limit of ${MAX_NODES} nodes (found ${nodes.length})`);
  }
  if (edges.length > MAX_EDGES) {
    throw new Error(`Mermaid diagram exceeds limit of ${MAX_EDGES} edges (found ${edges.length})`);
  }

  return { direction, nodes, edges };
}

function computeLayers(nodes: ParsedNode[], edges: ParsedEdge[]): ParsedNode[][] {
  const byId = new Map<string, ParsedNode>();
  const outgoing = new Map<string, string[]>();
  const rawInDegree = new Map<string, number>();

  for (const n of nodes) {
    byId.set(n.id, n);
    outgoing.set(n.id, []);
    rawInDegree.set(n.id, 0);
  }

  for (const e of edges) {
    if (e.from === e.to) continue;
    outgoing.get(e.from)?.push(e.to);
    rawInDegree.set(e.to, (rawInDegree.get(e.to) ?? 0) + 1);
  }

  // 1. Cycle-safe back-edge filtering via 3-color DFS (roots first).
  const state = new Map<string, 0 | 1 | 2>();
  const dagOut = new Map<string, Set<string>>();
  const dagIn = new Map<string, Set<string>>();
  for (const n of nodes) {
    state.set(n.id, 0);
    dagOut.set(n.id, new Set());
    dagIn.set(n.id, new Set());
  }

  const dfs = (u: string) => {
    state.set(u, 1);
    for (const v of outgoing.get(u) ?? []) {
      const vState = state.get(v) ?? 0;
      if (vState === 1) {
        // Back-edge creating a cycle: exclude from layering DAG, keep for rendering.
        continue;
      }
      dagOut.get(u)!.add(v);
      dagIn.get(v)!.add(u);
      if (vState === 0) {
        dfs(v);
      }
    }
    state.set(u, 2);
  };

  // Start from root nodes (in-degree 0), then remaining nodes in declaration order.
  for (const n of nodes) {
    if ((rawInDegree.get(n.id) ?? 0) === 0 && state.get(n.id) === 0) {
      dfs(n.id);
    }
  }
  for (const n of nodes) {
    if (state.get(n.id) === 0) {
      dfs(n.id);
    }
  }

  // 2. Longest-path layering on the DAG via Kahn's topological BFS.
  const inDeg = new Map<string, number>();
  const layerOf = new Map<string, number>();
  const queue: string[] = [];

  for (const n of nodes) {
    const deg = dagIn.get(n.id)!.size;
    inDeg.set(n.id, deg);
    layerOf.set(n.id, 0);
    if (deg === 0) queue.push(n.id);
  }

  let head = 0;
  while (head < queue.length) {
    const u = queue[head++];
    const uLayer = layerOf.get(u) ?? 0;
    for (const v of dagOut.get(u)!) {
      if (uLayer + 1 > (layerOf.get(v) ?? 0)) {
        layerOf.set(v, uLayer + 1);
      }
      const nextDeg = (inDeg.get(v) ?? 1) - 1;
      inDeg.set(v, nextDeg);
      if (nextDeg === 0) {
        queue.push(v);
      }
    }
  }

  // 3. Bucket into layers and apply barycenter ordering to reduce crossings.
  let maxLayer = 0;
  for (const l of layerOf.values()) {
    if (l > maxLayer) maxLayer = l;
  }

  const layers: ParsedNode[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const n of nodes) {
    layers[layerOf.get(n.id) ?? 0].push(n);
  }

  const slotIndex = new Map<string, number>();
  layers[0].sort((a, b) => a.order - b.order);
  layers[0].forEach((n, idx) => slotIndex.set(n.id, idx));

  for (let l = 1; l < layers.length; l++) {
    const barycenter = new Map<string, number>();
    for (const n of layers[l]) {
      const parents = [...dagIn.get(n.id)!].filter((p) => slotIndex.has(p));
      if (parents.length === 0) {
        barycenter.set(n.id, n.order);
      } else {
        const sum = parents.reduce((acc, p) => acc + (slotIndex.get(p) ?? 0), 0);
        barycenter.set(n.id, sum / parents.length);
      }
    }
    layers[l].sort((a, b) => {
      const diff = (barycenter.get(a.id) ?? 0) - (barycenter.get(b.id) ?? 0);
      return Math.abs(diff) > 0.001 ? diff : a.order - b.order;
    });
    layers[l].forEach((n, idx) => slotIndex.set(n.id, idx));
  }

  return layers;
}

function truncateEdgeLabel(label: string, maxChars: number): string {
  const clean = label.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

function makeArrowElement(params: {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  stroke: string;
  sw: number;
  arrow: boolean;
  dashed: boolean;
  label?: string;
  title: string;
  authorLabel?: string;
}): NewElementInput {
  const { x1, y1, x2, y2, stroke, sw, arrow, dashed, label, title, authorLabel } = params;
  const pad = 16;

  let labelText = '';
  let pillW = 0;
  const pillH = 20;
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;

  if (label) {
    labelText = truncateEdgeLabel(label, 28);
    pillW = Math.round(labelText.length * 6.8 + 16);
  }

  const minX = Math.floor(
    labelText ? Math.min(x1 - pad, x2 - pad, mx - pillW / 2 - 4) : Math.min(x1 - pad, x2 - pad),
  );
  const minY = Math.floor(
    labelText ? Math.min(y1 - pad, y2 - pad, my - pillH / 2 - 4) : Math.min(y1 - pad, y2 - pad),
  );
  const maxX = Math.ceil(
    labelText ? Math.max(x1 + pad, x2 + pad, mx + pillW / 2 + 4) : Math.max(x1 + pad, x2 + pad),
  );
  const maxY = Math.ceil(
    labelText ? Math.max(y1 + pad, y2 + pad, my + pillH / 2 + 4) : Math.max(y1 + pad, y2 + pad),
  );

  const boundsWidth = Math.min(MAX_ELEMENT_SPAN, Math.max(24, maxX - minX));
  const boundsHeight = Math.min(MAX_ELEMENT_SPAN, Math.max(24, maxY - minY));

  const lx1 = Math.round((x1 - minX) * 100) / 100;
  const ly1 = Math.round((y1 - minY) * 100) / 100;
  const lx2 = Math.round((x2 - minX) * 100) / 100;
  const ly2 = Math.round((y2 - minY) * 100) / 100;

  const linePrim: LinePrimitive = {
    t: 'line',
    x1: lx1,
    y1: ly1,
    x2: lx2,
    y2: ly2,
    stroke,
    sw,
    op: 0.92,
    arrow,
    ...(dashed ? { dashed: true } : {}),
  };

  const primitives: VectorPrimitive[] = [linePrim];

  if (labelText) {
    const lmx = Math.round((mx - minX) * 100) / 100;
    const lmy = Math.round((my - minY) * 100) / 100;
    const pillX = Math.round((lmx - pillW / 2) * 100) / 100;
    const pillY = Math.round((lmy - pillH / 2) * 100) / 100;
    const textX = Math.round((lmx - (labelText.length * 6.8) / 2) * 100) / 100;

    primitives.push(
      {
        t: 'rect',
        x: pillX,
        y: pillY,
        w: pillW,
        h: pillH,
        rx: 10,
        stroke: `${stroke}88`,
        fill: '#0f172ae8',
        sw: 1,
        op: 1,
      },
      {
        t: 'text',
        x: textX,
        y: Math.round((lmy + 4) * 100) / 100,
        text: labelText,
        color: '#e2e8f0',
        size: 11,
        mono: true,
      },
    );
  }

  return {
    element_kind: 'diagram',
    element_title: title.slice(0, MAX_TITLE_LEN),
    bounds_left: minX,
    bounds_top: minY,
    bounds_width: boundsWidth,
    bounds_height: boundsHeight,
    primitives,
    ...(authorLabel ? { author_label: authorLabel } : {}),
  };
}

function makeSelfLoopElement(params: {
  node: PositionedNode;
  stroke: string;
  sw: number;
  arrow: boolean;
  dashed: boolean;
  label?: string;
  authorLabel?: string;
}): NewElementInput {
  const { node, stroke, sw, arrow, dashed, label, authorLabel } = params;
  const loopW = 54;
  const loopH = 44;
  const left = Math.round(node.x + node.w - 38);
  const top = Math.round(node.y - loopH + 4);

  const labelText = label ? truncateEdgeLabel(label, 22) : '';
  const pillW = labelText ? Math.round(labelText.length * 6.8 + 16) : 0;
  const boundsWidth = Math.min(MAX_ELEMENT_SPAN, Math.max(loopW + 32, pillW + 24));
  const boundsHeight = Math.min(MAX_ELEMENT_SPAN, loopH + 24);

  const primitives: VectorPrimitive[] = [
    {
      t: 'path',
      d: `M 14 ${loopH} C 14 8 ${loopW + 10} 8 ${loopW + 10} ${loopH - 12}`,
      stroke,
      fill: 'none',
      sw,
      op: 0.9,
    },
    {
      t: 'line',
      x1: loopW + 10,
      y1: loopH - 14,
      x2: loopW - 4,
      y2: loopH,
      stroke,
      sw,
      op: 0.9,
      arrow,
      ...(dashed ? { dashed: true } : {}),
    },
  ];

  if (labelText) {
    const pillX = Math.max(4, Math.round((boundsWidth - pillW) / 2));
    primitives.push(
      {
        t: 'rect',
        x: pillX,
        y: 0,
        w: pillW,
        h: 20,
        rx: 10,
        stroke: `${stroke}88`,
        fill: '#0f172ae8',
        sw: 1,
        op: 1,
      },
      {
        t: 'text',
        x: Math.round((pillX + 8) * 100) / 100,
        y: 14,
        text: labelText,
        color: '#e2e8f0',
        size: 11,
        mono: true,
      },
    );
  }

  return {
    element_kind: 'diagram',
    element_title: `${node.node.id} → ${node.node.id}`.slice(0, MAX_TITLE_LEN),
    bounds_left: left,
    bounds_top: top,
    bounds_width: boundsWidth,
    bounds_height: boundsHeight,
    primitives,
    ...(authorLabel ? { author_label: authorLabel } : {}),
  };
}

function buildEdgeElements(
  edge: ParsedEdge,
  src: PositionedNode,
  dst: PositionedNode,
  direction: 'LR' | 'TD',
  perpOffset: number,
  authorLabel?: string,
): NewElementInput[] {
  const stroke = edge.thick ? '#38bdf8' : edge.dashed ? '#94a3b8' : '#60a5fa';
  const sw = edge.thick ? 3.4 : edge.dashed ? 2 : 2.2;
  const title = edge.label
    ? `${edge.from} → ${edge.to}: ${edge.label}`
    : `${edge.from} → ${edge.to}`;

  if (src.node.id === dst.node.id) {
    return [
      makeSelfLoopElement({
        node: src,
        stroke,
        sw,
        arrow: edge.arrow,
        dashed: edge.dashed,
        label: edge.label,
        authorLabel,
      }),
    ];
  }

  let sx = 0;
  let sy = 0;
  let tx = 0;
  let ty = 0;
  const gap = 3;

  if (direction === 'LR') {
    if (dst.layer > src.layer) {
      // Forward LR: right-center -> left-center.
      sx = src.x + src.w + gap;
      sy = src.y + src.h / 2 + perpOffset;
      tx = dst.x - gap;
      ty = dst.y + dst.h / 2 + perpOffset;
    } else if (dst.layer < src.layer) {
      // Backward cycle edge LR: left-center -> right-center.
      sx = src.x - gap;
      sy = src.y + src.h / 2 + perpOffset;
      tx = dst.x + dst.w + gap;
      ty = dst.y + dst.h / 2 + perpOffset;
    } else if (dst.y >= src.y) {
      // Same layer downward: bottom-center -> top-center.
      sx = src.x + src.w / 2 + perpOffset;
      sy = src.y + src.h + gap;
      tx = dst.x + dst.w / 2 + perpOffset;
      ty = dst.y - gap;
    } else {
      // Same layer upward: top-center -> bottom-center.
      sx = src.x + src.w / 2 + perpOffset;
      sy = src.y - gap;
      tx = dst.x + dst.w / 2 + perpOffset;
      ty = dst.y + dst.h + gap;
    }
  } else {
    if (dst.layer > src.layer) {
      // Forward TD: bottom-center -> top-center.
      sx = src.x + src.w / 2 + perpOffset;
      sy = src.y + src.h + gap;
      tx = dst.x + dst.w / 2 + perpOffset;
      ty = dst.y - gap;
    } else if (dst.layer < src.layer) {
      // Backward cycle edge TD: top-center -> bottom-center.
      sx = src.x + src.w / 2 + perpOffset;
      sy = src.y - gap;
      tx = dst.x + dst.w / 2 + perpOffset;
      ty = dst.y + dst.h + gap;
    } else if (dst.x >= src.x) {
      // Same layer rightward: right-center -> left-center.
      sx = src.x + src.w + gap;
      sy = src.y + src.h / 2 + perpOffset;
      tx = dst.x - gap;
      ty = dst.y + dst.h / 2 + perpOffset;
    } else {
      // Same layer leftward: left-center -> right-center.
      sx = src.x - gap;
      sy = src.y + src.h / 2 + perpOffset;
      tx = dst.x + dst.w + gap;
      ty = dst.y + dst.h / 2 + perpOffset;
    }
  }

  // Keep every arrow segment cleanly within MAX_ELEMENT_SPAN (512px) by splitting long spans.
  const maxSegmentSpan = 430;
  const span = Math.max(Math.abs(tx - sx), Math.abs(ty - sy));
  const segments = Math.max(1, Math.ceil(span / maxSegmentSpan));
  const labelSegmentIdx = Math.floor(segments / 2);

  const elements: NewElementInput[] = [];
  for (let i = 0; i < segments; i++) {
    const t0 = i / segments;
    const t1 = (i + 1) / segments;
    const segX1 = sx + (tx - sx) * t0;
    const segY1 = sy + (ty - sy) * t0;
    const segX2 = sx + (tx - sx) * t1;
    const segY2 = sy + (ty - sy) * t1;

    elements.push(
      makeArrowElement({
        x1: segX1,
        y1: segY1,
        x2: segX2,
        y2: segY2,
        stroke,
        sw,
        arrow: i === segments - 1 ? edge.arrow : false,
        dashed: edge.dashed,
        label: i === labelSegmentIdx ? edge.label : undefined,
        title,
        authorLabel,
      }),
    );
  }

  return elements;
}

export function parseAndLayoutMermaid(
  source: string,
  options?: MermaidImportOptions,
): MermaidImportPlan {
  const { direction, nodes, edges } = parseMermaidSource(source);

  const originX =
    typeof options?.originX === 'number' && Number.isFinite(options.originX)
      ? Math.round(options.originX)
      : 0;
  const originY =
    typeof options?.originY === 'number' && Number.isFinite(options.originY)
      ? Math.round(options.originY)
      : 0;
  const frameTitle =
    (typeof options?.frameTitle === 'string' ? options.frameTitle.trim() : '') ||
    'Architecture Diagram';
  const authorLabel =
    typeof options?.authorLabel === 'string'
      ? options.authorLabel.trim().slice(0, MAX_LABEL_LEN) || undefined
      : undefined;

  const layers = computeLayers(nodes, edges);
  const numLayers = layers.length;
  const maxPerLayer = Math.max(...layers.map((l) => l.length));

  const padLeft = 48;
  const padRight = 48;
  const padTop = 60; // 48px + extra room for the frame's top-left header pill badge.
  const padBottom = 48;

  let cardW = 220;
  let cardH = 96;
  let stepX = direction === 'LR' ? 310 : 270;
  let stepY = direction === 'LR' ? 150 : 170;

  const availW = MAX_FRAME_SPAN - padLeft - padRight;
  const availH = MAX_FRAME_SPAN - padTop - padBottom;

  const numCols = direction === 'LR' ? numLayers : maxPerLayer;
  const numRows = direction === 'LR' ? maxPerLayer : numLayers;

  // Compact layout gently if needed so cards fit comfortably within MAX_FRAME_SPAN.
  if (numCols > 1 && (numCols - 1) * stepX + cardW > availW) {
    const minGapX = 44;
    const fitStep = Math.floor((availW - cardW) / (numCols - 1));
    if (fitStep >= cardW + minGapX) {
      stepX = fitStep;
    } else {
      cardW = Math.max(164, Math.floor((availW - (numCols - 1) * minGapX) / numCols));
      stepX = Math.max(cardW + minGapX, Math.floor((availW - cardW) / (numCols - 1)));
    }
  }

  if (numRows > 1 && (numRows - 1) * stepY + cardH > availH) {
    const minGapY = 38;
    const fitStep = Math.floor((availH - cardH) / (numRows - 1));
    if (fitStep >= cardH + minGapY) {
      stepY = fitStep;
    } else {
      cardH = Math.max(78, Math.floor((availH - (numRows - 1) * minGapY) / numRows));
      stepY = Math.max(cardH + minGapY, Math.floor((availH - cardH) / (numRows - 1)));
    }
  }

  const contentW = numCols > 1 ? (numCols - 1) * stepX + cardW : cardW;
  const contentH = numRows > 1 ? (numRows - 1) * stepY + cardH : cardH;

  const frameWidth = Math.min(MAX_FRAME_SPAN, Math.max(240, contentW + padLeft + padRight));
  const frameHeight = Math.min(MAX_FRAME_SPAN, Math.max(180, contentH + padTop + padBottom));

  const positioned = new Map<string, PositionedNode>();
  const cardElements: NewElementInput[] = [];

  for (let lIdx = 0; lIdx < layers.length; lIdx++) {
    const layerNodes = layers[lIdx];
    const count = layerNodes.length;

    if (direction === 'LR') {
      const layerSpanH = count > 1 ? (count - 1) * stepY + cardH : cardH;
      const offsetY = Math.round((contentH - layerSpanH) / 2);

      for (let sIdx = 0; sIdx < count; sIdx++) {
        const node = layerNodes[sIdx];
        const x = originX + padLeft + lIdx * stepX;
        const y = originY + padTop + offsetY + sIdx * stepY;

        positioned.set(node.id, { node, layer: lIdx, slot: sIdx, x, y, w: cardW, h: cardH });
        cardElements.push(
          buildCardElement({
            x,
            y,
            width: cardW,
            height: cardH,
            title: node.title,
            subtitle: node.subtitle,
            status: node.status,
            color: node.color,
            node_id: node.id,
            author_label: authorLabel,
          }),
        );
      }
    } else {
      const layerSpanW = count > 1 ? (count - 1) * stepX + cardW : cardW;
      const offsetX = Math.round((contentW - layerSpanW) / 2);

      for (let sIdx = 0; sIdx < count; sIdx++) {
        const node = layerNodes[sIdx];
        const x = originX + padLeft + offsetX + sIdx * stepX;
        const y = originY + padTop + lIdx * stepY;

        positioned.set(node.id, { node, layer: lIdx, slot: sIdx, x, y, w: cardW, h: cardH });
        cardElements.push(
          buildCardElement({
            x,
            y,
            width: cardW,
            height: cardH,
            title: node.title,
            subtitle: node.subtitle,
            status: node.status,
            color: node.color,
            node_id: node.id,
            author_label: authorLabel,
          }),
        );
      }
    }
  }

  // Assign gentle perpendicular port offsets when multiple/bidirectional edges share a node pair.
  const pairBuckets = new Map<string, number[]>();
  edges.forEach((e, idx) => {
    const pairKey = e.from < e.to ? `${e.from}\u0000${e.to}` : `${e.to}\u0000${e.from}`;
    const list = pairBuckets.get(pairKey);
    if (list) list.push(idx);
    else pairBuckets.set(pairKey, [idx]);
  });

  const edgeOffsets = new Map<number, number>();
  for (const idxs of pairBuckets.values()) {
    if (idxs.length <= 1) {
      edgeOffsets.set(idxs[0], 0);
      continue;
    }
    const maxOffset = direction === 'LR' ? Math.max(24, cardH / 2 - 10) : Math.max(28, cardW / 2 - 20);
    const step = Math.min(34, (maxOffset * 2) / (idxs.length - 1));
    idxs.forEach((edgeIdx, k) => {
      const offset = (k - (idxs.length - 1) / 2) * step;
      edgeOffsets.set(edgeIdx, Math.round(offset * 100) / 100);
    });
  }

  const arrowElements: NewElementInput[] = [];
  edges.forEach((edge, idx) => {
    const src = positioned.get(edge.from);
    const dst = positioned.get(edge.to);
    if (!src || !dst) return;
    const offset = edgeOffsets.get(idx) ?? 0;
    arrowElements.push(...buildEdgeElements(edge, src, dst, direction, offset, authorLabel));
  });

  const frameElement = buildFrameElement({
    x: originX,
    y: originY,
    width: frameWidth,
    height: frameHeight,
    title: frameTitle,
    color: '#38bdf8',
    author_label: authorLabel,
  });

  return {
    direction,
    nodeCount: nodes.length,
    edgeCount: edges.length,
    elements: [frameElement, ...cardElements, ...arrowElements],
  };
}
