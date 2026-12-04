// Standalone XSS-safe SVG exporter for VectorPlace canvases & frames.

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
  // Allow only standard SVG path commands, digits, whitespace, commas, signs, dots, scientific notation.
  return /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,+\-\s]+$/.test(d) ? d : '';
}

function isFrameItem(item) {
  if (!item) return false;
  if (item.element_kind === 'frame') return true;
  return Boolean(item.primitives?.some((p) => p && p.t === 'meta' && p.block === 'frame'));
}

export function getItemsForFrame(frameItem, allItems) {
  if (!frameItem) return [];
  const fLeft = safeNum(frameItem.bounds_left);
  const fTop = safeNum(frameItem.bounds_top);
  const fRight = fLeft + safeNum(frameItem.bounds_width);
  const fBottom = fTop + safeNum(frameItem.bounds_height);
  const frameArea = safeNum(frameItem.bounds_width) * safeNum(frameItem.bounds_height);

  const included = [frameItem];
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
    }
  }
  return included;
}

function serializePrimitive(p, getMarkerId) {
  if (!p || p.t === 'meta') return '';

  if (p.t === 'path') {
    const d = safePathD(p.d);
    if (!d) return '';
    const stroke = escapeXml(safeColor(p.stroke, '#38bdf8'));
    const fill = escapeXml(safeColor(p.fill, 'none'));
    const sw = safeNum(p.sw ?? 3, 3);
    const op = p.op !== undefined ? ` opacity="${safeNum(p.op, 1)}"` : '';
    const dash = p.dashed ? ' stroke-dasharray="7 5"' : '';
    return `<path d="${escapeXml(d)}" stroke="${stroke}" fill="${fill}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"${dash}${op} />`;
  }

  if (p.t === 'rect') {
    const x = safeNum(p.x);
    const y = safeNum(p.y);
    const w = safeNum(p.w);
    const h = safeNum(p.h);
    const rx = safeNum(p.rx ?? 0);
    const stroke = escapeXml(safeColor(p.stroke, '#38bdf8'));
    const fill = escapeXml(safeColor(p.fill, 'none'));
    const sw = safeNum(p.sw ?? 2.5, 2.5);
    const op = p.op !== undefined ? ` opacity="${safeNum(p.op, 1)}"` : '';
    const dash = p.dashed ? ' stroke-dasharray="7 5"' : '';
    const rxAttr = rx > 0 ? ` rx="${rx}"` : '';
    return `<rect x="${x}" y="${y}" width="${w}" height="${h}"${rxAttr} stroke="${stroke}" fill="${fill}" stroke-width="${sw}"${dash}${op} />`;
  }

  if (p.t === 'circle') {
    const cx = safeNum(p.cx);
    const cy = safeNum(p.cy);
    const r = safeNum(p.r);
    const stroke = escapeXml(safeColor(p.stroke, '#38bdf8'));
    const fill = escapeXml(safeColor(p.fill, 'none'));
    const sw = safeNum(p.sw ?? 2.5, 2.5);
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
    const sw = safeNum(p.sw ?? 2.5, 2.5);
    const op = p.op !== undefined ? ` opacity="${safeNum(p.op, 1)}"` : '';
    const dash = p.dashed ? ' stroke-dasharray="7 5"' : '';
    const marker = p.arrow ? ` marker-end="url(#${getMarkerId(rawColor)})"` : '';
    return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="${sw}" stroke-linecap="round"${dash}${marker}${op} />`;
  }

  if (p.t === 'text') {
    const x = safeNum(p.x);
    const y = safeNum(p.y);
    const fill = escapeXml(safeColor(p.color, '#f8fafc'));
    const size = safeNum(p.size ?? 18, 18);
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

export function buildStandaloneSvg(items, options = {}) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (list.length === 0) return null;

  const theme = options.theme === 'light' ? 'light' : 'dark';
  const pad = safeNum(options.padding ?? 36, 36);
  const includeBg = options.background !== false;
  const bgColor = theme === 'light' ? '#f8fafc' : '#070b13';
  const dotColor = theme === 'light' ? 'rgba(15, 23, 42, 0.12)' : 'rgba(148, 163, 184, 0.14)';

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const item of list) {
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

  // Separate arrow markers per stroke color so exported SVG renders identically in Figma, Keynote, QuickLook, and browsers.
  const markerIds = new Map();
  const getMarkerId = (color) => {
    let id = markerIds.get(color);
    if (!id) {
      id = `vp-arrow-${markerIds.size}`;
      markerIds.set(color, id);
    }
    return id;
  };

  // Render frames behind all other elements, preserving chronological order within each bucket.
  const sortFn = (a, b) =>
    (a.created_ms ?? 0) - (b.created_ms ?? 0) ||
    String(a.range_key ?? '').localeCompare(String(b.range_key ?? ''));
  const frames = list.filter(isFrameItem).sort(sortFn);
  const foreground = list.filter((it) => !isFrameItem(it)).sort(sortFn);

  const renderGroup = (item) => {
    const primLines = [];
    for (const p of item.primitives ?? []) {
      const s = serializePrimitive(p, getMarkerId);
      if (s) primLines.push(`      ${s}`);
    }
    if (primLines.length === 0) return '';
    const tx = safeNum(item.bounds_left);
    const ty = safeNum(item.bounds_top);
    const titleAttr = item.element_title
      ? ` data-title="${escapeXml(item.element_title)}"`
      : '';
    return `    <g transform="translate(${tx} ${ty})"${titleAttr}>\n${primLines.join('\n')}\n    </g>`;
  };

  const frameGroups = frames.map(renderGroup).filter(Boolean);
  const fgGroups = foreground.map(renderGroup).filter(Boolean);

  const defsLines = [
    `    <pattern id="vp-export-grid" width="32" height="32" patternUnits="userSpaceOnUse">`,
    `      <circle cx="1" cy="1" r="1.1" fill="${dotColor}" />`,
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

  if (fgGroups.length > 0) {
    lines.push(`  <g id="elements">`);
    lines.push(...fgGroups);
    lines.push(`  </g>`);
  }

  lines.push(`</svg>`);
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
