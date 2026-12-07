// Standalone XSS-safe SVG & Mermaid exporter for VectorPlace v0.2 canvases & frames.

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeNum(n, fallback = 0) {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.round(v * 100) / 100;
}

function hex8ToRgba(hex) {
  const h = hex.slice(1);
  if (h.length === 8) {
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    const a = Math.round((parseInt(h.slice(6, 8), 16) / 255) * 1000) / 1000;
    return `rgba(${r}, ${g}, ${b}, ${a})`;
  }
  if (h.length === 4) {
    const r = parseInt(h[0] + h[0], 16);
    const g = parseInt(h[1] + h[1], 16);
    const b = parseInt(h[2] + h[2], 16);
    const a = Math.round((parseInt(h[3] + h[3], 16) / 255) * 1000) / 1000;
    return `rgba(${r}, ${g}, ${b}, ${a})`;
  }
  return hex;
}

function safeColor(c, fallback = '#38bdf8') {
  if (typeof c !== 'string') return fallback;
  const trimmed = c.trim();
  if (/^#[0-9a-fA-F]{4}$/.test(trimmed) || /^#[0-9a-fA-F]{8}$/.test(trimmed)) {
    return hex8ToRgba(trimmed);
  }
  if (
    trimmed === 'none' ||
    trimmed === 'transparent' ||
    /^#[0-9a-fA-F]{3}$/.test(trimmed) ||
    /^#[0-9a-fA-F]{6}$/.test(trimmed) ||
    /^rgba?\(\s*[\d.%\s,]+\)$/.test(trimmed) ||
    /^hsla?\(\s*[\d.%\s,deg]+\)$/.test(trimmed) ||
    /^[a-zA-Z]{3,20}$/.test(trimmed)
  ) {
    return trimmed;
  }
  return fallback;
}

function safePathD(d) {
  if (typeof d !== 'string') return '';
  return /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,+\-\s]+$/.test(d) ? d : '';
}

function getItemMeta(item) {
  if (!item) return null;
  if (item.meta && typeof item.meta === 'object') return item.meta;
  if (Array.isArray(item.primitives)) {
    return item.primitives.find((p) => p && p.t === 'meta') ?? null;
  }
  return null;
}

function isFrameItem(item) {
  if (!item) return false;
  if (item.element_kind === 'frame') return true;
  return getItemMeta(item)?.block === 'frame';
}

export function isCardItem(item) {
  if (!item) return false;
  if (item.element_kind === 'card') return true;
  return getItemMeta(item)?.block === 'card';
}

function isPinItem(item) {
  if (!item) return false;
  if (item.element_kind === 'pin') return true;
  return getItemMeta(item)?.block === 'pin';
}

function isBoundArrowItem(item) {
  if (!item) return false;
  const meta = getItemMeta(item);
  return Boolean(meta && meta.from_id && meta.to_id);
}

function buildElementLookup(items) {
  const map = new Map();
  for (const item of items) {
    if (!item) continue;
    if (item.element_id) map.set(String(item.element_id), item);
    if (item.tile_key && item.range_key) {
      map.set(`${item.tile_key}\0${item.range_key}`, item);
    }
    const meta = getItemMeta(item);
    if (meta?.node_id) {
      const nid = String(meta.node_id);
      if (!map.has(nid)) map.set(nid, item);
    }
  }
  return map;
}

function getAnchorPort(el, side) {
  const l = safeNum(el.bounds_left);
  const t = safeNum(el.bounds_top);
  const w = safeNum(el.bounds_width);
  const h = safeNum(el.bounds_height);
  if (side === 'top') return { x: l + w / 2, y: t, side: 'top' };
  if (side === 'bottom') return { x: l + w / 2, y: t + h, side: 'bottom' };
  if (side === 'left') return { x: l, y: t + h / 2, side: 'left' };
  return { x: l + w, y: t + h / 2, side: 'right' };
}

function pickOptimalPorts(fromEl, toEl, preferredFrom, preferredTo) {
  const fCx = safeNum(fromEl.bounds_left) + safeNum(fromEl.bounds_width) / 2;
  const fCy = safeNum(fromEl.bounds_top) + safeNum(fromEl.bounds_height) / 2;
  const tCx = safeNum(toEl.bounds_left) + safeNum(toEl.bounds_width) / 2;
  const tCy = safeNum(toEl.bounds_top) + safeNum(toEl.bounds_height) / 2;
  const dx = tCx - fCx;
  const dy = tCy - fCy;

  let fromSide = preferredFrom;
  let toSide = preferredTo;

  if (!fromSide || !toSide) {
    if (Math.abs(dx) >= Math.abs(dy)) {
      fromSide = fromSide || (dx >= 0 ? 'right' : 'left');
      toSide = toSide || (dx >= 0 ? 'left' : 'right');
    } else {
      fromSide = fromSide || (dy >= 0 ? 'bottom' : 'top');
      toSide = toSide || (dy >= 0 ? 'top' : 'bottom');
    }
  }

  return {
    start: getAnchorPort(fromEl, fromSide),
    end: getAnchorPort(toEl, toSide),
  };
}

function buildOrthogonalPath(start, end) {
  const x1 = safeNum(start.x);
  const y1 = safeNum(start.y);
  const x2 = safeNum(end.x);
  const y2 = safeNum(end.y);

  const horizStart = start.side === 'left' || start.side === 'right';
  const horizEnd = end.side === 'left' || end.side === 'right';

  let pts;
  if (horizStart && horizEnd) {
    if (Math.abs(y1 - y2) <= 2) {
      pts = [
        { x: x1, y: y1 },
        { x: x2, y: y2 },
      ];
    } else {
      const mx = safeNum((x1 + x2) / 2);
      pts = [
        { x: x1, y: y1 },
        { x: mx, y: y1 },
        { x: mx, y: y2 },
        { x: x2, y: y2 },
      ];
    }
  } else if (!horizStart && !horizEnd) {
    if (Math.abs(x1 - x2) <= 2) {
      pts = [
        { x: x1, y: y1 },
        { x: x2, y: y2 },
      ];
    } else {
      const my = safeNum((y1 + y2) / 2);
      pts = [
        { x: x1, y: y1 },
        { x: x1, y: my },
        { x: x2, y: my },
        { x: x2, y: y2 },
      ];
    }
  } else if (horizStart) {
    pts = [
      { x: x1, y: y1 },
      { x: x2, y: y1 },
      { x: x2, y: y2 },
    ];
  } else {
    pts = [
      { x: x1, y: y1 },
      { x: x1, y: y2 },
      { x: x2, y: y2 },
    ];
  }

  const d = pts
    .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${safeNum(pt.x)} ${safeNum(pt.y)}`)
    .join(' ');

  // Label point at midpoint of middle segment
  const midIdx = Math.floor((pts.length - 1) / 2);
  const pA = pts[midIdx];
  const pB = pts[midIdx + 1] ?? pts[midIdx];
  const labelX = safeNum((pA.x + pB.x) / 2);
  const labelY = safeNum((pA.y + pB.y) / 2);

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pt of pts) {
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  }

  return { pathD: d, labelX, labelY, bounds: { minX, minY, maxX, maxY } };
}

function extractArrowLabel(item, meta) {
  if (typeof meta?.label === 'string' && meta.label.trim()) {
    return meta.label.trim();
  }
  for (const p of item.primitives ?? []) {
    if (p && p.t === 'text' && typeof p.text === 'string' && p.text.trim()) {
      return p.text.trim();
    }
  }
  return '';
}

function extractArrowStyle(item, meta, defaultStroke) {
  let stroke = meta?.color || defaultStroke;
  let sw = 2;
  let dashed = Boolean(meta?.dashed);
  let arrow = meta?.arrow !== false;

  for (const p of item.primitives ?? []) {
    if (!p) continue;
    if (p.t === 'line' || p.t === 'path') {
      if (!meta?.color && p.stroke && p.stroke !== 'none') stroke = p.stroke;
      if (p.sw !== undefined) sw = safeNum(p.sw, 2);
      if (p.dashed) dashed = true;
      if (p.t === 'line' && p.arrow === false) arrow = false;
      break;
    }
  }
  return { stroke: safeColor(stroke, defaultStroke), sw, dashed, arrow };
}

function normalizeConnectorStroke(rawStroke, theme) {
  const quietSlate = theme === 'light' ? '#9ca3af' : '#4b505c';
  const lower = String(rawStroke ?? '').trim().toLowerCase();
  if (!lower || lower === '#60a5fa' || lower === '#38bdf8') {
    return quietSlate;
  }
  return safeColor(rawStroke, quietSlate);
}

function resolveBoundArrowFallback(item, lookupMap, theme) {
  const meta = getItemMeta(item);
  if (!meta?.from_id || !meta?.to_id) return null;
  const fromEl = lookupMap.get(String(meta.from_id));
  const toEl = lookupMap.get(String(meta.to_id));
  if (!fromEl || !toEl) return null;

  const { start, end } = pickOptimalPorts(fromEl, toEl, meta.from_port, meta.to_port);
  const geom = buildOrthogonalPath(start, end);
  const defaultStroke = theme === 'light' ? '#9ca3af' : '#4b505c';
  const style = extractArrowStyle(item, meta, defaultStroke);
  const label = extractArrowLabel(item, meta);

  return {
    pathD: geom.pathD,
    stroke: normalizeConnectorStroke(style.stroke, theme),
    sw: style.sw,
    dashed: style.dashed,
    arrow: style.arrow,
    label,
    labelX: geom.labelX,
    labelY: geom.labelY,
    bounds: geom.bounds,
  };
}

function normalizeResolvedArrow(raw, item, theme) {
  if (!raw || typeof raw !== 'object') return null;
  const meta = getItemMeta(item);
  const defaultStroke = theme === 'light' ? '#9ca3af' : '#4b505c';
  let pathD = typeof raw.pathD === 'string' ? raw.pathD : typeof raw.d === 'string' ? raw.d : '';

  if (!pathD && Array.isArray(raw.points) && raw.points.length >= 2) {
    pathD = raw.points
      .map((pt, i) => `${i === 0 ? 'M' : 'L'} ${safeNum(pt.x)} ${safeNum(pt.y)}`)
      .join(' ');
  }

  pathD = safePathD(pathD);
  if (!pathD) return null;

  const style = extractArrowStyle(item, meta, defaultStroke);
  return {
    pathD,
    stroke: normalizeConnectorStroke(raw.stroke ?? style.stroke, theme),
    sw: safeNum(raw.sw ?? style.sw, 2),
    dashed: raw.dashed !== undefined ? Boolean(raw.dashed) : style.dashed,
    arrow: raw.arrow !== undefined ? Boolean(raw.arrow) : style.arrow,
    label: raw.label !== undefined ? String(raw.label ?? '').trim() : extractArrowLabel(item, meta),
    labelX: raw.labelX !== undefined ? safeNum(raw.labelX) : null,
    labelY: raw.labelY !== undefined ? safeNum(raw.labelY) : null,
    bounds: raw.bounds ?? null,
  };
}

export function getItemsForFrame(frameItem, allItems) {
  if (!frameItem) return [];
  const fLeft = safeNum(frameItem.bounds_left);
  const fTop = safeNum(frameItem.bounds_top);
  const fRight = fLeft + safeNum(frameItem.bounds_width);
  const fBottom = fTop + safeNum(frameItem.bounds_height);
  const frameArea = safeNum(frameItem.bounds_width) * safeNum(frameItem.bounds_height);

  const included = [frameItem];
  const includedIds = new Set();
  if (frameItem.element_id) includedIds.add(String(frameItem.element_id));

  for (const item of allItems) {
    if (!item) continue;
    if (item.tile_key === frameItem.tile_key && item.range_key === frameItem.range_key) {
      continue;
    }
    const cx = safeNum(item.bounds_left) + safeNum(item.bounds_width) / 2;
    const cy = safeNum(item.bounds_top) + safeNum(item.bounds_height) / 2;
    if (cx >= fLeft && cx <= fRight && cy >= fTop && cy <= fBottom) {
      if (isFrameItem(item)) {
        const area = safeNum(item.bounds_width) * safeNum(item.bounds_height);
        if (area >= frameArea) continue;
      }
      included.push(item);
      if (item.element_id) includedIds.add(String(item.element_id));
    }
  }

  // Also include bound arrows connecting two elements inside the frame even if arrow bounds lag
  for (const item of allItems) {
    if (!item || included.includes(item) || !isBoundArrowItem(item)) continue;
    const meta = getItemMeta(item);
    if (includedIds.has(String(meta.from_id)) && includedIds.has(String(meta.to_id))) {
      included.push(item);
    }
  }

  return included;
}

function adaptPrimitiveForTheme(p, blockKind, theme) {
  if (!p || p.t === 'meta') return p;
  const copy = { ...p };

  if (theme === 'dark') {
    if (blockKind === 'card' && copy.t === 'rect') {
      const f = String(copy.fill || '').toLowerCase();
      if (f === '#0f172a' || f === '#0f172af5') copy.fill = '#191d23';
    }
    return copy;
  }

  // Warm Paper (light) theme adaptation for Prism cards, stickies & frames
  if (blockKind === 'card') {
    if (copy.t === 'rect') {
      const f = String(copy.fill || '').toLowerCase();
      if (f === '#0f172a' || f === '#191d23' || f === '#0f172af5') {
        copy.fill = '#ffffff';
      }
    } else if (copy.t === 'text') {
      const c = String(copy.color || '').toLowerCase();
      if (c === '#f8fafc' || c === '#f1f5f9' || c === '#ffffff') {
        copy.color = '#14171c';
      } else if (c === '#94a3b8') {
        copy.color = '#64748b';
      }
    }
  } else if (blockKind === 'frame') {
    if (copy.t === 'rect') {
      const f = String(copy.fill || '').toLowerCase();
      if (f.startsWith('#0f172a') || f.startsWith('#191d23')) {
        copy.fill = '#ffffff';
      }
    } else if (copy.t === 'text') {
      const c = String(copy.color || '').toLowerCase();
      if (c === '#f8fafc' || c === '#f1f5f9' || c === '#ffffff') {
        copy.color = '#14171c';
      }
    }
  } else if (blockKind === 'sticky') {
    if (copy.t === 'rect') {
      const f = String(copy.fill || '').toLowerCase();
      if (f.startsWith('#0f172a') || f.startsWith('#191d23')) {
        copy.fill = '#ffffff';
      }
    } else if (copy.t === 'text') {
      const c = String(copy.color || '').toLowerCase();
      if (c === '#f8fafc' || c === '#f1f5f9' || c === '#ffffff') {
        copy.color = '#14171c';
      }
    }
  } else if (copy.t === 'text') {
    const c = String(copy.color || '').toLowerCase();
    if (c === '#f8fafc' || c === '#f1f5f9' || c === '#e2e8f0') {
      copy.color = '#14171c';
    }
  }

  return copy;
}

function serializePrimitive(p, getMarkerId, defaultTextColor) {
  if (!p || p.t === 'meta') return '';

  if (p.t === 'path') {
    const d = safePathD(p.d);
    if (!d) return '';
    const rawColor = safeColor(p.stroke, '#38bdf8');
    const stroke = escapeXml(rawColor);
    const fill = escapeXml(safeColor(p.fill, 'none'));
    const sw = safeNum(p.sw ?? 2.5, 2.5);
    const op = p.op !== undefined ? ` opacity="${safeNum(p.op, 1)}"` : '';
    const dash = p.dashed ? ' stroke-dasharray="6 5"' : '';
    const marker = p.arrow ? ` marker-end="url(#${getMarkerId(rawColor)})"` : '';
    return `<path d="${escapeXml(d)}" stroke="${stroke}" fill="${fill}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"${dash}${marker}${op} />`;
  }

  if (p.t === 'rect') {
    const x = safeNum(p.x);
    const y = safeNum(p.y);
    const w = safeNum(p.w);
    const h = safeNum(p.h);
    const rx = safeNum(p.rx ?? 0);
    const stroke = escapeXml(safeColor(p.stroke, '#38bdf8'));
    const fill = escapeXml(safeColor(p.fill, 'none'));
    const sw = safeNum(p.sw ?? 2, 2);
    const op = p.op !== undefined ? ` opacity="${safeNum(p.op, 1)}"` : '';
    const dash = p.dashed ? ' stroke-dasharray="6 5"' : '';
    const rxAttr = rx > 0 ? ` rx="${rx}"` : '';
    return `<rect x="${x}" y="${y}" width="${w}" height="${h}"${rxAttr} stroke="${stroke}" fill="${fill}" stroke-width="${sw}"${dash}${op} />`;
  }

  if (p.t === 'circle') {
    const cx = safeNum(p.cx);
    const cy = safeNum(p.cy);
    const r = safeNum(p.r);
    const stroke = escapeXml(safeColor(p.stroke, '#38bdf8'));
    const fill = escapeXml(safeColor(p.fill, 'none'));
    const sw = safeNum(p.sw ?? 2, 2);
    const op = p.op !== undefined ? ` opacity="${safeNum(p.op, 1)}"` : '';
    return `<circle cx="${cx}" cy="${cy}" r="${r}" stroke="${stroke}" fill="${fill}" stroke-width="${sw}"${op} />`;
  }

  if (p.t === 'line') {
    const x1 = safeNum(p.x1);
    const y1 = safeNum(p.y1);
    const x2 = safeNum(p.x2);
    const y2 = safeNum(p.y2);
    const rawColor = safeColor(p.stroke, '#38bdf8');
    const stroke = escapeXml(rawColor);
    const sw = safeNum(p.sw ?? 2, 2);
    const op = p.op !== undefined ? ` opacity="${safeNum(p.op, 1)}"` : '';
    const dash = p.dashed ? ' stroke-dasharray="6 5"' : '';
    const marker = p.arrow ? ` marker-end="url(#${getMarkerId(rawColor)})"` : '';
    return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="${sw}" stroke-linecap="round"${dash}${marker}${op} />`;
  }

  if (p.t === 'text') {
    const x = safeNum(p.x);
    const y = safeNum(p.y);
    const fill = escapeXml(safeColor(p.color, defaultTextColor));
    const size = safeNum(p.size ?? 16, 16);
    const family = p.mono
      ? 'ui-monospace, SFMono-Regular, Menlo, monospace'
      : '-apple-system, BlinkMacSystemFont, Inter, Segoe UI, sans-serif';
    const weight = p.weight ? escapeXml(String(p.weight)) : '600';
    const anchor =
      p.anchor === 'middle' || p.anchor === 'end' || p.anchor === 'start'
        ? ` text-anchor="${p.anchor}"`
        : '';
    const op = p.op !== undefined ? ` opacity="${safeNum(p.op, 1)}"` : '';
    return `<text x="${x}" y="${y}" fill="${fill}" font-size="${size}" font-family="${escapeXml(family)}" font-weight="${weight}"${anchor}${op}>${escapeXml(p.text ?? '')}</text>`;
  }

  return '';
}

function resolvePinCenter(item, lookupMap) {
  const meta = getItemMeta(item) || {};
  if (meta.target_id && Number.isFinite(Number(meta.rel_x)) && Number.isFinite(Number(meta.rel_y))) {
    const target = lookupMap?.get(String(meta.target_id));
    if (target) {
      return {
        cx: safeNum(target.bounds_left) + safeNum(meta.rel_x),
        cy: safeNum(target.bounds_top) + safeNum(meta.rel_y),
      };
    }
  }
  return {
    cx: safeNum(item.bounds_left) + safeNum(item.bounds_width, 28) / 2,
    cy: safeNum(item.bounds_top) + safeNum(item.bounds_height, 28) / 2,
  };
}

const CARD_STATUS_STYLES = {
  healthy: {
    symbol: '●',
    badge: 'HEALTHY',
    dot: '#22c55e',
    lightDot: '#16a34a',
    darkText: '#4ade80',
    lightText: '#15803d',
    darkBg: '#181c20',
    lightBg: '#ffffff',
    darkMetric: '#86efac',
    lightMetric: '#15803d',
  },
  warn: {
    symbol: '▲',
    badge: 'WARN',
    dot: '#f59e0b',
    lightDot: '#d97706',
    darkText: '#fbbf24',
    lightText: '#b45309',
    darkBg: '#221c13',
    lightBg: '#fffbeb',
    darkMetric: '#fbbf24',
    lightMetric: '#b45309',
  },
  degraded: {
    symbol: '✕',
    badge: 'DEGRADED',
    dot: '#f43f5e',
    lightDot: '#e11d48',
    darkText: '#fb7185',
    lightText: '#be123c',
    darkBg: '#26141a',
    lightBg: '#fff1f2',
    darkMetric: '#fb7185',
    lightMetric: '#be123c',
  },
  neutral: {
    symbol: '?',
    badge: 'UNKNOWN',
    dot: '#71717a',
    lightDot: '#71717a',
    darkText: '#a1a1aa',
    lightText: '#52525b',
    darkBg: '#1a1a1f',
    lightBg: '#ffffff',
    darkMetric: '#a1a1aa',
    lightMetric: '#52525b',
  },
};

function hexToRgba(hex, alpha) {
  if (typeof hex !== 'string') return `rgba(56, 189, 248, ${alpha})`;
  const clean = hex.trim().replace(/^#/, '');
  let r = 56;
  let g = 189;
  let b = 248;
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

function truncateCardText(text, maxChars) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (maxChars <= 1) return clean.slice(0, 1);
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

function wrapCardLines(text, maxChars, maxLines) {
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
    for (const word of words) {
      if (word.length > limit) {
        if (cur) {
          if (!push(cur)) break;
          cur = '';
        }
        let off = 0;
        while (off < word.length) {
          const chunk = word.slice(off, off + limit);
          off += limit;
          if (off < word.length) {
            if (!push(chunk)) break;
          } else {
            cur = chunk;
          }
        }
        if (truncated) break;
        continue;
      }
      const cand = cur ? `${cur} ${word}` : word;
      if (cand.length <= limit) {
        cur = cand;
      } else {
        if (!push(cur)) {
          cur = '';
          break;
        }
        cur = word;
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

export function serializeCardItem(item, theme = 'dark') {
  const isLight = theme === 'light';
  const meta = getItemMeta(item) || {};
  const statusId = CARD_STATUS_STYLES[meta.status] ? meta.status : 'healthy';
  const st = CARD_STATUS_STYLES[statusId];
  const spineColor = isLight ? st.lightDot : st.dot;

  const tx = safeNum(item.bounds_left);
  const ty = safeNum(item.bounds_top);
  const w = Math.max(80, safeNum(item.bounds_width, 220));
  const h = Math.max(60, safeNum(item.bounds_height, 118));

  const title = meta.title || item.element_title || 'Service';
  const subtitle = meta.subtitle || '';
  const metric = meta.metric || '';
  const nodeId = meta.node_id || '';

  const cardFill = isLight ? st.lightBg : st.darkBg;
  let cardStroke;
  let cardStrokeWidth = 1.15;
  if (statusId === 'degraded') {
    cardStroke = hexToRgba(spineColor, 0.72);
    cardStrokeWidth = 1.5;
  } else if (statusId === 'warn') {
    cardStroke = hexToRgba(spineColor, 0.52);
    cardStrokeWidth = 1.3;
  } else if (statusId === 'healthy') {
    cardStroke = hexToRgba(spineColor, isLight ? 0.42 : 0.36);
    cardStrokeWidth = 1.25;
  } else {
    cardStroke = isLight ? '#dcdce0' : '#2c2c34';
  }

  const inner = [
    `      <rect x="0" y="0" width="${w}" height="${h}" rx="10" fill="${escapeXml(cardFill)}" stroke="${escapeXml(cardStroke)}" stroke-width="${cardStrokeWidth}" />`,
    `      <path d="M 4.5 0.5 L 1 0.5 Q 0.5 0.5 0.5 10 L 0.5 ${safeNum(Math.max(10, h - 10))} Q 0.5 ${safeNum(h - 0.5)} 4.5 ${safeNum(h - 0.5)} L 4.5 0.5 Z" fill="${escapeXml(spineColor)}" />`,
  ];

  // Top-right tinted status badge pill (● HEALTHY / ▲ WARN / ✕ DEGRADED / ○ NEUTRAL)
  const badgeLabel = `${st.symbol} ${st.badge}`;
  const pillW = Math.round(badgeLabel.length * 6.0 + 14);
  const pillH = 18;
  const pillX = safeNum(Math.max(14, w - 10 - pillW));
  const pillY = 8;
  const pillFill = hexToRgba(spineColor, isLight ? 0.12 : statusId === 'neutral' ? 0.14 : 0.16);
  const pillStroke = hexToRgba(spineColor, isLight ? 0.3 : 0.34);
  const badgeTextFill = isLight ? st.lightText : st.darkText;

  inner.push(
    `      <rect x="${pillX}" y="${pillY}" width="${pillW}" height="${pillH}" rx="5" fill="${escapeXml(pillFill)}" stroke="${escapeXml(pillStroke)}" stroke-width="0.9" />`,
    `      <text x="${safeNum(pillX + pillW / 2)}" y="${safeNum(pillY + 12.2)}" text-anchor="middle" fill="${escapeXml(badgeTextFill)}" font-size="9.2" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-weight="700" letter-spacing="0.03em">${escapeXml(badgeLabel)}</text>`,
  );

  // Optional uppercase node_id top-left
  if (nodeId) {
    const avail = pillX - 20;
    const maxNodeChars = Math.floor(avail / 6.2);
    if (maxNodeChars >= 3) {
      const nidText = truncateCardText(String(nodeId).toUpperCase(), Math.min(20, maxNodeChars));
      const nidFill = isLight ? '#71717a' : '#8e8e9a';
      inner.push(
        `      <text x="15" y="20" fill="${nidFill}" font-size="9.5" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-weight="600" letter-spacing="0.04em">${escapeXml(nidText)}</text>`,
      );
    }
  }

  // Body layout: bold title + wrapped subtitle + optional bottom metric strip
  const stripH = metric ? (h < 92 ? 22 : 28) : 0;
  const ruleY = metric ? safeNum(h - stripH) : h;
  const headerBottom = 28;
  const bodyBottom = metric ? ruleY - 4 : h - 10;

  const maxTitleChars = Math.max(10, Math.floor((w - 28) / 8.3));
  const titleY = subtitle
    ? Math.max(44, Math.min(bodyBottom - 16, Math.round(headerBottom + (bodyBottom - headerBottom) * 0.36)))
    : Math.max(46, Math.min(bodyBottom - 4, Math.round(headerBottom + (bodyBottom - headerBottom) * 0.56)));
  const titleFill = isLight ? '#141417' : '#f4f4f5';

  inner.push(
    `      <text x="15" y="${safeNum(titleY)}" fill="${titleFill}" font-size="14.5" font-family="-apple-system, BlinkMacSystemFont, Inter, Segoe UI, sans-serif" font-weight="700">${escapeXml(truncateCardText(title, maxTitleChars))}</text>`,
  );

  if (subtitle && titleY + 14 <= bodyBottom) {
    const subChars = Math.max(12, Math.floor((w - 28) / 6.9));
    const maxSubLines = Math.max(1, Math.min(4, Math.floor((bodyBottom - titleY - 2) / 14)));
    const lines =
      maxSubLines === 1
        ? [truncateCardText(subtitle, subChars)]
        : wrapCardLines(subtitle, subChars, maxSubLines);
    const subStartY = Math.min(bodyBottom, titleY + (bodyBottom - titleY <= 18 ? 15 : 17));
    const subFill = isLight ? '#6b7280' : '#94a3b8';
    for (let i = 0; i < lines.length; i++) {
      const y = subStartY + i * 14;
      if (y > bodyBottom) break;
      inner.push(
        `      <text x="15" y="${safeNum(y)}" fill="${subFill}" font-size="11" font-family="-apple-system, BlinkMacSystemFont, Inter, Segoe UI, sans-serif" font-weight="500">${escapeXml(lines[i])}</text>`,
      );
    }
  }

  if (metric) {
    const metricMidY = safeNum(ruleY + stripH * 0.52);
    const stripTint = hexToRgba(
      spineColor,
      isLight ? 0.08 : statusId === 'healthy' ? 0.08 : statusId === 'neutral' ? 0.07 : 0.13,
    );
    const dividerStroke = isLight ? '#ececef' : '#282832';
    const metricFill = isLight ? st.lightMetric : st.darkMetric;
    const maxMetricChars = Math.max(10, Math.floor((w - 30) / 6.3));

    inner.push(
      `      <rect x="11" y="${safeNum(ruleY + 3)}" width="${safeNum(Math.max(16, w - 22))}" height="${safeNum(Math.max(12, stripH - 6))}" rx="5" fill="${escapeXml(stripTint)}" />`,
      `      <line x1="14" y1="${ruleY}" x2="${safeNum(w - 12)}" y2="${ruleY}" stroke="${dividerStroke}" stroke-width="1" />`,
      `      <text x="15" y="${safeNum(metricMidY + 3.5)}" fill="${escapeXml(metricFill)}" font-size="10.5" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-weight="600">${escapeXml(truncateCardText(metric, maxMetricChars))}</text>`,
    );
  }

  const titleAttr = item.element_title ? ` data-title="${escapeXml(item.element_title)}"` : '';
  return `    <g transform="translate(${tx} ${ty})"${titleAttr}>\n${inner.join('\n')}\n    </g>`;
}

function serializePinItem(item, seqNum, bgColor, lookupMap) {
  const meta = getItemMeta(item) || {};
  const { cx, cy } = resolvePinCenter(item, lookupMap);
  const resolved = Boolean(
    meta.resolved || meta.pin_status === 'resolved' || meta.status === 'resolved',
  );
  const pending = meta.pin_status === 'pending' || meta.status === 'pending';
  const fill = resolved ? '#22c55e' : pending ? '#fbbf24' : safeColor(meta.color, '#a78bfa');
  const textFill = resolved || pending || fill === '#a78bfa' ? '#121215' : '#ffffff';
  const numText = resolved ? '✓' : String(meta.pin_number ?? seqNum);
  const dashAttr = pending ? ' stroke-dasharray="4 3"' : '';
  const titleAttr = item.element_title ? ` data-title="${escapeXml(item.element_title)}"` : '';

  return [
    `    <g transform="translate(${cx} ${cy})"${titleAttr}>`,
    `      <rect x="-12" y="-12" width="24" height="24" rx="7" fill="${escapeXml(fill)}" stroke="${escapeXml(bgColor)}" stroke-width="2"${dashAttr} />`,
    `      <text x="0" y="4" text-anchor="middle" fill="${textFill}" font-size="11" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-weight="800">${escapeXml(numText)}</text>`,
    `    </g>`,
  ].join('\n');
}

function serializeBoundConnector(item, resolved, getMarkerId, theme) {
  const stroke = escapeXml(resolved.stroke);
  const sw = safeNum(resolved.sw ?? 2, 2);
  const dash = resolved.dashed ? ' stroke-dasharray="6 5"' : '';
  const marker = resolved.arrow ? ` marker-end="url(#${getMarkerId(resolved.stroke)})"` : '';
  const titleAttr = item.element_title ? ` data-title="${escapeXml(item.element_title)}"` : '';

  const inner = [
    `      <path d="${escapeXml(resolved.pathD)}" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"${dash}${marker} />`,
  ];

  if (resolved.label && resolved.labelX !== null && resolved.labelY !== null) {
    const labelText = resolved.label.slice(0, 48);
    const pillW = Math.max(38, Math.round(labelText.length * 6.8 + 16));
    const pillH = 20;
    const rx = safeNum(resolved.labelX - pillW / 2);
    const ry = safeNum(resolved.labelY - pillH / 2);
    const pillFill = theme === 'light' ? '#ffffff' : '#1a1a1f';
    const pillStroke = theme === 'light' ? '#dcdce0' : '#2c2c34';
    const textFill = theme === 'light' ? '#52525b' : '#cbd5e1';

    inner.push(
      `      <rect x="${rx}" y="${ry}" width="${pillW}" height="${pillH}" rx="5" fill="${pillFill}" stroke="${pillStroke}" stroke-width="1" />`,
      `      <text x="${safeNum(resolved.labelX)}" y="${safeNum(resolved.labelY + 4)}" text-anchor="middle" fill="${textFill}" font-size="11" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-weight="600">${escapeXml(labelText)}</text>`,
    );
  }

  return `    <g${titleAttr}>\n${inner.join('\n')}\n    </g>`;
}

export function buildStandaloneSvg(items, options = {}) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (list.length === 0) return null;

  const theme = options.theme === 'light' ? 'light' : 'dark';
  const pad = safeNum(options.padding ?? 36, 36);
  const includeBg = options.background !== false;
  const includePins = options.includePins !== false;
  const bgColor = theme === 'light' ? '#f4f4f1' : '#121215';
  const dotColor = theme === 'light' ? 'rgba(20, 20, 23, 0.14)' : 'rgba(255, 255, 255, 0.105)';
  const defaultTextColor = theme === 'light' ? '#141417' : '#f4f4f5';

  const lookupPool =
    Array.isArray(options.allItems) && options.allItems.length > 0 ? options.allItems : list;
  const lookupMap = buildElementLookup(lookupPool);
  const customResolver =
    typeof options.resolveBoundArrow === 'function' ? options.resolveBoundArrow : null;

  // Resolve bound connectors up front so viewBox accounts for live routed geometry.
  const resolvedArrows = new Map();
  for (const item of list) {
    if (!isBoundArrowItem(item)) continue;
    let resolved = null;
    if (customResolver) {
      resolved = normalizeResolvedArrow(customResolver(item, lookupPool), item, theme);
    }
    if (!resolved) {
      resolved = resolveBoundArrowFallback(item, lookupMap, theme);
    }
    if (resolved) {
      resolvedArrows.set(item, resolved);
    }
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const item of list) {
    if (isPinItem(item)) {
      if (!includePins) continue;
      const { cx, cy } = resolvePinCenter(item, lookupMap);
      if (cx - 16 < minX) minX = cx - 16;
      if (cy - 16 < minY) minY = cy - 16;
      if (cx + 16 > maxX) maxX = cx + 16;
      if (cy + 16 > maxY) maxY = cy + 16;
      continue;
    }
    const arrowRes = resolvedArrows.get(item);
    if (arrowRes?.bounds) {
      if (arrowRes.bounds.minX < minX) minX = arrowRes.bounds.minX;
      if (arrowRes.bounds.minY < minY) minY = arrowRes.bounds.minY;
      if (arrowRes.bounds.maxX > maxX) maxX = arrowRes.bounds.maxX;
      if (arrowRes.bounds.maxY > maxY) maxY = arrowRes.bounds.maxY;
      continue;
    }
    const l = safeNum(item.bounds_left);
    const t = safeNum(item.bounds_top);
    const w = safeNum(item.bounds_width);
    const h = safeNum(item.bounds_height);
    if (l < minX) minX = l;
    if (t < minY) minY = t;
    if (l + w > maxX) maxX = l + w;
    if (t + h > maxY) maxY = t + h;
  }

  if (!Number.isFinite(minX)) return null;

  const vbX = safeNum(minX - pad);
  const vbY = safeNum(minY - pad);
  const vbW = Math.max(64, safeNum(maxX - minX + pad * 2));
  const vbH = Math.max(64, safeNum(maxY - minY + pad * 2));

  const markerIds = new Map();
  const getMarkerId = (color) => {
    let id = markerIds.get(color);
    if (!id) {
      id = `vp-arrow-${markerIds.size}`;
      markerIds.set(color, id);
    }
    return id;
  };

  const sortFn = (a, b) =>
    (a.created_ms ?? 0) - (b.created_ms ?? 0) ||
    String(a.range_key ?? '').localeCompare(String(b.range_key ?? ''));

  const frames = list.filter(isFrameItem).sort(sortFn);
  const boundConnectors = list.filter((it) => !isFrameItem(it) && resolvedArrows.has(it)).sort(sortFn);
  const pins = includePins ? list.filter((it) => isPinItem(it)).sort(sortFn) : [];
  const foreground = list
    .filter((it) => !isFrameItem(it) && !isPinItem(it) && !resolvedArrows.has(it))
    .sort(sortFn);

  const renderGroup = (item) => {
    if (isCardItem(item)) {
      return serializeCardItem(item, theme);
    }
    const meta = getItemMeta(item);
    const blockKind = meta?.block || item.element_kind || '';
    const primLines = [];
    for (const p of item.primitives ?? []) {
      const adapted = adaptPrimitiveForTheme(p, blockKind, theme);
      const s = serializePrimitive(adapted, getMarkerId, defaultTextColor);
      if (s) primLines.push(`      ${s}`);
    }
    if (primLines.length === 0) return '';
    const tx = safeNum(item.bounds_left);
    const ty = safeNum(item.bounds_top);
    const titleAttr = item.element_title ? ` data-title="${escapeXml(item.element_title)}"` : '';
    return `    <g transform="translate(${tx} ${ty})"${titleAttr}>\n${primLines.join('\n')}\n    </g>`;
  };

  const frameGroups = frames.map(renderGroup).filter(Boolean);
  const connectorGroups = boundConnectors.map((it) =>
    serializeBoundConnector(it, resolvedArrows.get(it), getMarkerId, theme),
  );
  const fgGroups = foreground.map(renderGroup).filter(Boolean);
  const pinGroups = pins.map((it, idx) => serializePinItem(it, idx + 1, bgColor, lookupMap));

  const defsLines = [
    `    <pattern id="vp-export-grid" width="22" height="22" patternUnits="userSpaceOnUse">`,
    `      <circle cx="1" cy="1" r="1.05" fill="${dotColor}" />`,
    `    </pattern>`,
  ];

  for (const [color, id] of markerIds.entries()) {
    defsLines.push(
      `    <marker id="${id}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">`,
      `      <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="${escapeXml(color)}" />`,
      `    </marker>`,
    );
  }

  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vbX} ${vbY} ${vbW} ${vbH}" width="${Math.round(vbW)}" height="${Math.round(vbH)}">`,
  ];

  if (options.title) {
    lines.push(`  <title>${escapeXml(options.title)}</title>`);
  }

  lines.push(`  <defs>`);
  lines.push(...defsLines);
  lines.push(`  </defs>`);

  if (includeBg) {
    lines.push(`  <rect x="${vbX}" y="${vbY}" width="${vbW}" height="${vbH}" fill="${bgColor}" />`);
    lines.push(`  <rect x="${vbX}" y="${vbY}" width="${vbW}" height="${vbH}" fill="url(#vp-export-grid)" />`);
  }

  if (frameGroups.length > 0) {
    lines.push(`  <g id="frames">`);
    lines.push(...frameGroups);
    lines.push(`  </g>`);
  }

  if (connectorGroups.length > 0) {
    lines.push(`  <g id="connectors">`);
    lines.push(...connectorGroups);
    lines.push(`  </g>`);
  }

  if (fgGroups.length > 0) {
    lines.push(`  <g id="elements">`);
    lines.push(...fgGroups);
    lines.push(`  </g>`);
  }

  if (pinGroups.length > 0) {
    lines.push(`  <g id="pins">`);
    lines.push(...pinGroups);
    lines.push(`  </g>`);
  }

  lines.push(`</svg>`);
  return lines.join('\n');
}

function sanitizeMermaidId(raw, fallback) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 28);
  if (!cleaned) return fallback;
  return /^[a-z_]/.test(cleaned) ? cleaned : `n_${cleaned}`;
}

function sanitizeMermaidText(raw) {
  return String(raw ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/"/g, "'")
    .replace(/[[\]]/g, '')
    .trim();
}

function findCardNearPoint(cards, wx, wy, tolerance = 32) {
  let best = null;
  let bestDist = tolerance;
  for (const card of cards) {
    const l = safeNum(card.bounds_left);
    const t = safeNum(card.bounds_top);
    const r = l + safeNum(card.bounds_width);
    const b = t + safeNum(card.bounds_height);
    const clampedX = Math.max(l, Math.min(r, wx));
    const clampedY = Math.max(t, Math.min(b, wy));
    const dist = Math.hypot(wx - clampedX, wy - clampedY);
    if (dist <= bestDist) {
      bestDist = dist;
      best = card;
    }
  }
  return best;
}

export function exportElementsToMermaid(elements, options = {}) {
  const rawList =
    elements && typeof elements.values === 'function'
      ? Array.from(elements.values())
      : Array.isArray(elements)
        ? elements
        : [];
  const list = rawList.filter(Boolean);
  const direction = options.direction === 'TD' ? 'TD' : 'LR';

  const cards = list
    .filter(isCardItem)
    .sort(
      (a, b) =>
        Math.round(safeNum(a.bounds_left) / 80) - Math.round(safeNum(b.bounds_left) / 80) ||
        safeNum(a.bounds_top) - safeNum(b.bounds_top),
    );

  if (cards.length === 0) {
    return [
      `flowchart ${direction}`,
      `  %% Place Service Cards (B) and bound Arrows (A) on the canvas, or paste Mermaid here`,
    ].join('\n');
  }

  const usedIds = new Set();
  const cardToId = new Map();
  const keyToMermaidId = new Map();

  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    const meta = getItemMeta(card) || {};
    const title = meta.title || card.element_title || `Service ${i + 1}`;
    const baseId = sanitizeMermaidId(meta.node_id || title, `node_${i + 1}`);
    let id = baseId;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${baseId}_${suffix++}`;
    }
    usedIds.add(id);
    cardToId.set(card, id);

    if (card.element_id) keyToMermaidId.set(String(card.element_id), id);
    if (card.tile_key && card.range_key) {
      keyToMermaidId.set(`${card.tile_key}\0${card.range_key}`, id);
    }
    if (meta.node_id && !keyToMermaidId.has(String(meta.node_id))) {
      keyToMermaidId.set(String(meta.node_id), id);
    }
  }

  const lines = [`flowchart ${direction}`];

  // Emit node declarations cleanly (round-trippable with src/mermaid.ts)
  for (const card of cards) {
    const id = cardToId.get(card);
    const meta = getItemMeta(card) || {};
    const title = sanitizeMermaidText(meta.title || card.element_title || id);
    const subtitle = sanitizeMermaidText(meta.subtitle || '');
    const status = meta.status && meta.status !== 'healthy' ? ` [${meta.status}]` : '';
    const inner = subtitle ? `${title} | ${subtitle}${status}` : `${title}${status}`;
    const needsQuotes = /[^a-zA-Z0-9 _-]/.test(inner);
    lines.push(`  ${id}[${needsQuotes ? `"${inner}"` : inner}]`);
  }

  // Collect bound connectors first, plus geometric arrows between cards
  const edgeKeys = new Set();
  const edgeLines = [];

  const pushEdge = (fromId, toId, label, dashed) => {
    if (!fromId || !toId || fromId === toId) return;
    const cleanLabel = sanitizeMermaidText(label).replace(/\|/g, '/').slice(0, 48);
    const dedupeKey = `${fromId}\0${toId}\0${cleanLabel}\0${dashed ? 1 : 0}`;
    if (edgeKeys.has(dedupeKey)) return;
    edgeKeys.add(dedupeKey);

    const op = dashed ? '-.->' : '-->';
    if (cleanLabel) {
      edgeLines.push(`  ${fromId} ${op}|${cleanLabel}| ${toId}`);
    } else {
      edgeLines.push(`  ${fromId} ${op} ${toId}`);
    }
  };

  for (const item of list) {
    if (isCardItem(item) || isFrameItem(item) || isPinItem(item)) continue;
    const meta = getItemMeta(item);

    if (meta?.from_id && meta?.to_id) {
      const fromId = keyToMermaidId.get(String(meta.from_id));
      const toId = keyToMermaidId.get(String(meta.to_id));
      const style = extractArrowStyle(item, meta, '#94a3b8');
      const label = extractArrowLabel(item, meta);
      pushEdge(fromId, toId, label, style.dashed);
      continue;
    }

    // Fallback for unbound geometric line arrows connecting two cards
    const linePrim = (item.primitives ?? []).find((p) => p && p.t === 'line' && p.arrow);
    if (linePrim) {
      const ox = safeNum(item.bounds_left);
      const oy = safeNum(item.bounds_top);
      const fromCard = findCardNearPoint(cards, ox + safeNum(linePrim.x1), oy + safeNum(linePrim.y1));
      const toCard = findCardNearPoint(cards, ox + safeNum(linePrim.x2), oy + safeNum(linePrim.y2));
      if (fromCard && toCard && fromCard !== toCard) {
        const label = extractArrowLabel(item, meta);
        pushEdge(cardToId.get(fromCard), cardToId.get(toCard), label, Boolean(linePrim.dashed));
      }
    }
  }

  if (edgeLines.length > 0) {
    lines.push('');
    lines.push(...edgeLines);
  }

  return lines.join('\n');
}

export async function copySvgToClipboard(svgString) {
  if (!svgString) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(svgString);
      return true;
    }
  } catch {
    // Fallback below.
  }

  try {
    const ta = document.createElement('textarea');
    ta.value = svgString;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export function sanitizeFilename(name) {
  const base = String(name || 'vectorplace')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `${base || 'vectorplace'}.svg`;
}

export function downloadSvgFile(svgString, filename = 'vectorplace-canvas.svg') {
  if (!svgString) return;
  const blob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename.endsWith('.svg') ? filename : `${filename}.svg`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
