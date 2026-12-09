// Pure geometry, orthogonal connector routing, alignment snapping, marquee hit-testing,
// and 4-corner resize math for VectorPlace v0.2.

const VALID_PORTS = new Set(['top', 'right', 'bottom', 'left']);

function round1(n) {
  return Math.round(n * 10) / 10;
}

function isValidPort(port) {
  return typeof port === 'string' && VALID_PORTS.has(port);
}

function getMeta(el) {
  if (!el) return null;
  if (el.meta && typeof el.meta === 'object') return el.meta;
  if (Array.isArray(el.primitives)) {
    for (const p of el.primitives) {
      if (p && p.t === 'meta') return p;
    }
  }
  return null;
}

function isFrameLike(el) {
  if (!el) return false;
  if (el.element_kind === 'frame') return true;
  return getMeta(el)?.block === 'frame';
}

function isPinLike(el) {
  if (!el) return false;
  if (el.element_kind === 'pin') return true;
  return getMeta(el)?.block === 'pin';
}

function isArrowLike(el) {
  if (!el) return false;
  return getMeta(el)?.block === 'arrow';
}

function normalizeRawBounds(raw) {
  const left = Number(raw.bounds_left ?? raw.left ?? raw.minX ?? 0) || 0;
  const top = Number(raw.bounds_top ?? raw.top ?? raw.minY ?? 0) || 0;
  let width = Number(raw.bounds_width ?? raw.width ?? raw.w);
  let height = Number(raw.bounds_height ?? raw.height ?? raw.h);

  if (!Number.isFinite(width)) {
    const right = Number(raw.right ?? raw.maxX);
    width = Number.isFinite(right) ? Math.max(0, right - left) : 0;
  }
  if (!Number.isFinite(height)) {
    const bottom = Number(raw.bottom ?? raw.maxY);
    height = Number.isFinite(bottom) ? Math.max(0, bottom - top) : 0;
  }

  width = Math.max(0, width);
  height = Math.max(0, height);
  const right = left + width;
  const bottom = top + height;
  return {
    left,
    top,
    right,
    bottom,
    width,
    height,
    cx: left + width / 2,
    cy: top + height / 2,
  };
}

/**
 * Resolve element bounds with optional live transient drag/resize overrides.
 */
export function getElementBounds(el, boundsMap = null) {
  if (!el) {
    return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, cx: 0, cy: 0 };
  }

  if (boundsMap && typeof boundsMap.get === 'function') {
    let override = null;
    if (el.element_id && boundsMap.has(el.element_id)) {
      override = boundsMap.get(el.element_id);
    } else if (el.tile_key && el.range_key) {
      const ck = `${el.tile_key}\u0000${el.range_key}`;
      if (boundsMap.has(ck)) override = boundsMap.get(ck);
    } else if (boundsMap.has(el)) {
      override = boundsMap.get(el);
    }
    if (override) {
      return normalizeRawBounds(override);
    }
  }

  return normalizeRawBounds(el);
}

/**
 * Return the anchor point on the requested side of a bounding box.
 */
export function getPortPoint(bounds, port) {
  const b = normalizeRawBounds(bounds);
  switch (port) {
    case 'top':
      return { x: b.cx, y: b.top };
    case 'bottom':
      return { x: b.cx, y: b.bottom };
    case 'left':
      return { x: b.left, y: b.cy };
    case 'right':
    default:
      return { x: b.right, y: b.cy };
  }
}

/**
 * Pick the cleanest facing port pair while honoring any valid preferred ports.
 */
export function chooseBestPorts(fromBounds, toBounds, preferredFrom, preferredTo) {
  const fb = normalizeRawBounds(fromBounds);
  const tb = normalizeRawBounds(toBounds);
  const dx = tb.cx - fb.cx;
  const dy = tb.cy - fb.cy;

  let autoFrom;
  let autoTo;
  if (Math.abs(dx) >= Math.abs(dy)) {
    autoFrom = dx >= 0 ? 'right' : 'left';
    autoTo = dx >= 0 ? 'left' : 'right';
  } else {
    autoFrom = dy >= 0 ? 'bottom' : 'top';
    autoTo = dy >= 0 ? 'top' : 'bottom';
  }

  return {
    fromPort: isValidPort(preferredFrom) ? preferredFrom : autoFrom,
    toPort: isValidPort(preferredTo) ? preferredTo : autoTo,
  };
}

function portNormal(port) {
  switch (port) {
    case 'top':
      return { x: 0, y: -1 };
    case 'bottom':
      return { x: 0, y: 1 };
    case 'left':
      return { x: -1, y: 0 };
    case 'right':
    default:
      return { x: 1, y: 0 };
  }
}

function isHorizontalPort(port) {
  return port === 'left' || port === 'right';
}

function offsetPortPoint(bounds, port, offset) {
  const pt = getPortPoint(bounds, port);
  if (!offset) return pt;
  const margin = 14;
  if (isHorizontalPort(port)) {
    const minY = bounds.top + Math.min(margin, bounds.height / 2);
    const maxY = bounds.bottom - Math.min(margin, bounds.height / 2);
    return { x: pt.x, y: Math.max(minY, Math.min(maxY, pt.y + offset)) };
  }
  const minX = bounds.left + Math.min(margin, bounds.width / 2);
  const maxX = bounds.right - Math.min(margin, bounds.width / 2);
  return { x: Math.max(minX, Math.min(maxX, pt.x + offset)), y: pt.y };
}

function segmentIntersectsBox(a, b, box, pad = 2) {
  const minX = box.left - pad;
  const maxX = box.right + pad;
  const minY = box.top - pad;
  const maxY = box.bottom + pad;

  if (Math.abs(a.x - b.x) < 0.01) {
    // Vertical segment
    const x = a.x;
    if (x <= minX || x >= maxX) return false;
    const segMinY = Math.min(a.y, b.y);
    const segMaxY = Math.max(a.y, b.y);
    return segMaxY > minY && segMinY < maxY;
  }
  if (Math.abs(a.y - b.y) < 0.01) {
    // Horizontal segment
    const y = a.y;
    if (y <= minY || y >= maxY) return false;
    const segMinX = Math.min(a.x, b.x);
    const segMaxX = Math.max(a.x, b.x);
    return segMaxX > minX && segMinX < maxX;
  }
  return false;
}

function pathHitsBoxes(pts, boxA, boxB) {
  for (let i = 1; i < pts.length - 2; i++) {
    if (segmentIntersectsBox(pts[i], pts[i + 1], boxA, 1)) return true;
    if (segmentIntersectsBox(pts[i], pts[i + 1], boxB, 1)) return true;
  }
  return false;
}

function manhattanLength(pts) {
  let total = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    total += Math.abs(pts[i + 1].x - pts[i].x) + Math.abs(pts[i + 1].y - pts[i].y);
  }
  return total;
}

function simplifyOrthogonalPoints(rawPts) {
  const deduped = [];
  for (const pt of rawPts) {
    const prev = deduped[deduped.length - 1];
    if (!prev || Math.hypot(pt.x - prev.x, pt.y - prev.y) > 0.4) {
      deduped.push({ x: round1(pt.x), y: round1(pt.y) });
    }
  }
  if (deduped.length <= 2) return deduped;

  const clean = [deduped[0]];
  for (let i = 1; i < deduped.length - 1; i++) {
    const a = clean[clean.length - 1];
    const b = deduped[i];
    const c = deduped[i + 1];
    const sameX = Math.abs(a.x - b.x) < 0.5 && Math.abs(b.x - c.x) < 0.5;
    const sameY = Math.abs(a.y - b.y) < 0.5 && Math.abs(b.y - c.y) < 0.5;
    if (sameX || sameY) continue;
    clean.push(b);
  }
  clean.push(deduped[deduped.length - 1]);
  return clean;
}

function buildRoundedPathD(points, cornerRadius) {
  if (points.length === 0) return '';
  if (points.length === 1) return `M ${round1(points[0].x)} ${round1(points[0].y)}`;
  if (points.length === 2 || cornerRadius <= 0) {
    return points
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${round1(p.x)} ${round1(p.y)}`)
      .join(' ');
  }

  let d = `M ${round1(points[0].x)} ${round1(points[0].y)}`;
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const next = points[i + 1];

    const v1x = curr.x - prev.x;
    const v1y = curr.y - prev.y;
    const len1 = Math.hypot(v1x, v1y);

    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const len2 = Math.hypot(v2x, v2y);

    const r = Math.min(cornerRadius, len1 / 2, len2 / 2);
    if (r <= 0.5 || len1 < 0.5 || len2 < 0.5) {
      d += ` L ${round1(curr.x)} ${round1(curr.y)}`;
      continue;
    }

    const bx = curr.x - (v1x / len1) * r;
    const by = curr.y - (v1y / len1) * r;
    const ax = curr.x + (v2x / len2) * r;
    const ay = curr.y + (v2y / len2) * r;

    d += ` L ${round1(bx)} ${round1(by)} Q ${round1(curr.x)} ${round1(curr.y)} ${round1(ax)} ${round1(ay)}`;
  }
  const last = points[points.length - 1];
  d += ` L ${round1(last.x)} ${round1(last.y)}`;
  return d;
}

function computeLabelPoint(points) {
  if (points.length === 0) return { labelX: 0, labelY: 0 };
  if (points.length === 1) return { labelX: round1(points[0].x), labelY: round1(points[0].y) };

  // Prefer interior segments so labels sit cleanly off card edges.
  const startIdx = points.length >= 4 ? 1 : 0;
  const endIdx = points.length >= 4 ? points.length - 3 : points.length - 2;

  let bestIdx = startIdx;
  let bestLen = -1;
  for (let i = startIdx; i <= endIdx; i++) {
    const len = Math.hypot(points[i + 1].x - points[i].x, points[i + 1].y - points[i].y);
    if (len > bestLen) {
      bestLen = len;
      bestIdx = i;
    }
  }

  // Fallback to overall longest segment if interior segments are very short.
  if (bestLen < 24 && points.length >= 4) {
    for (let i = 0; i < points.length - 1; i++) {
      const len = Math.hypot(points[i + 1].x - points[i].x, points[i + 1].y - points[i].y);
      if (len > bestLen) {
        bestLen = len;
        bestIdx = i;
      }
    }
  }

  const a = points[bestIdx];
  const b = points[bestIdx + 1] ?? a;
  return {
    labelX: round1((a.x + b.x) / 2),
    labelY: round1((a.y + b.y) / 2),
  };
}

function computePointsBounds(points) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 0;
    maxY = 0;
  }
  const pad = 4;
  const rMinX = round1(minX - pad);
  const rMinY = round1(minY - pad);
  const rMaxX = round1(maxX + pad);
  const rMaxY = round1(maxY + pad);
  return {
    minX: rMinX,
    minY: rMinY,
    maxX: rMaxX,
    maxY: rMaxY,
    left: rMinX,
    top: rMinY,
    right: rMaxX,
    bottom: rMaxY,
    width: round1(rMaxX - rMinX),
    height: round1(rMaxY - rMinY),
  };
}

/**
 * Route a clean orthogonal elbow connector with rounded corners between two boxes.
 */
export function routeOrthogonalConnector(fromBounds, toBounds, opts = {}) {
  const fb = normalizeRawBounds(fromBounds);
  const tb = normalizeRawBounds(toBounds);
  const stub = Number.isFinite(opts.stub) ? Math.max(8, opts.stub) : 22;
  const cornerRadius = Number.isFinite(opts.cornerRadius) ? Math.max(0, opts.cornerRadius) : 10;
  const offset = Number.isFinite(opts.offset) ? opts.offset : 0;

  const sameBox =
    Math.abs(fb.left - tb.left) < 0.5 &&
    Math.abs(fb.top - tb.top) < 0.5 &&
    Math.abs(fb.width - tb.width) < 0.5 &&
    Math.abs(fb.height - tb.height) < 0.5;
  const selfLoop = Boolean(opts.selfLoop) || sameBox;

  if (selfLoop) {
    const loopOut = stub + 14;
    const xStart = round1(fb.left + fb.width * 0.68);
    const yEnd = round1(fb.top + fb.height * 0.34);
    const rawPts = [
      { x: xStart, y: fb.top },
      { x: xStart, y: fb.top - loopOut },
      { x: fb.right + loopOut, y: fb.top - loopOut },
      { x: fb.right + loopOut, y: yEnd },
      { x: fb.right, y: yEnd },
    ];
    const points = simplifyOrthogonalPoints(rawPts);
    const pathD = buildRoundedPathD(points, cornerRadius);
    const { labelX, labelY } = computeLabelPoint(points);
    const bounds = computePointsBounds(points);
    return {
      pathD,
      points,
      fromPort: 'top',
      toPort: 'right',
      labelX,
      labelY,
      bounds,
    };
  }

  const { fromPort, toPort } = chooseBestPorts(fb, tb, opts.fromPort, opts.toPort);
  const pStart = offsetPortPoint(fb, fromPort, offset);
  const pEnd = offsetPortPoint(tb, toPort, offset);
  const n1 = portNormal(fromPort);
  const n2 = portNormal(toPort);

  const s1 = { x: pStart.x + n1.x * stub, y: pStart.y + n1.y * stub };
  const s2 = { x: pEnd.x + n2.x * stub, y: pEnd.y + n2.y * stub };

  const horiz1 = isHorizontalPort(fromPort);
  const horiz2 = isHorizontalPort(toPort);
  let rawPts;

  if (horiz1 && horiz2) {
    if (n1.x === -n2.x) {
      // Facing horizontal ports (right -> left or left -> right)
      const forwardDist = (pEnd.x - pStart.x) * n1.x;
      if (forwardDist >= 8) {
        if (Math.abs(pStart.y - pEnd.y) <= 1.5) {
          rawPts = [pStart, pEnd];
        } else {
          const midX = (pStart.x + pEnd.x) / 2;
          rawPts = [pStart, { x: midX, y: pStart.y }, { x: midX, y: pEnd.y }, pEnd];
        }
      } else {
        // Reversed/opposing horizontal ports: U-turn around the cleanest vertical lane
        const candidates = [];
        if (fb.bottom + stub < tb.top) {
          candidates.push((fb.bottom + tb.top) / 2);
        } else if (tb.bottom + stub < fb.top) {
          candidates.push((tb.bottom + fb.top) / 2);
        }
        candidates.push(Math.min(fb.top, tb.top) - stub);
        candidates.push(Math.max(fb.bottom, tb.bottom) + stub);

        let bestPts = null;
        let bestLen = Infinity;
        for (const laneY of candidates) {
          const cand = [pStart, s1, { x: s1.x, y: laneY }, { x: s2.x, y: laneY }, s2, pEnd];
          const len = manhattanLength(cand);
          if (len < bestLen) {
            bestLen = len;
            bestPts = cand;
          }
        }
        rawPts = bestPts;
      }
    } else {
      // Same-side horizontal ports (right -> right or left -> left)
      const outerX = n1.x > 0 ? Math.max(s1.x, s2.x) : Math.min(s1.x, s2.x);
      rawPts = [pStart, { x: outerX, y: pStart.y }, { x: outerX, y: pEnd.y }, pEnd];
    }
  } else if (!horiz1 && !horiz2) {
    if (n1.y === -n2.y) {
      // Facing vertical ports (bottom -> top or top -> bottom)
      const forwardDist = (pEnd.y - pStart.y) * n1.y;
      if (forwardDist >= 8) {
        if (Math.abs(pStart.x - pEnd.x) <= 1.5) {
          rawPts = [pStart, pEnd];
        } else {
          const midY = (pStart.y + pEnd.y) / 2;
          rawPts = [pStart, { x: pStart.x, y: midY }, { x: pEnd.x, y: midY }, pEnd];
        }
      } else {
        // Reversed/opposing vertical ports: U-turn around the cleanest horizontal lane
        const candidates = [];
        if (fb.right + stub < tb.left) {
          candidates.push((fb.right + tb.left) / 2);
        } else if (tb.right + stub < fb.left) {
          candidates.push((tb.right + fb.left) / 2);
        }
        candidates.push(Math.min(fb.left, tb.left) - stub);
        candidates.push(Math.max(fb.right, tb.right) + stub);

        let bestPts = null;
        let bestLen = Infinity;
        for (const laneX of candidates) {
          const cand = [pStart, s1, { x: laneX, y: s1.y }, { x: laneX, y: s2.y }, s2, pEnd];
          const len = manhattanLength(cand);
          if (len < bestLen) {
            bestLen = len;
            bestPts = cand;
          }
        }
        rawPts = bestPts;
      }
    } else {
      // Same-side vertical ports (bottom -> bottom or top -> top)
      const outerY = n1.y > 0 ? Math.max(s1.y, s2.y) : Math.min(s1.y, s2.y);
      rawPts = [pStart, { x: pStart.x, y: outerY }, { x: pEnd.x, y: outerY }, pEnd];
    }
  } else if (horiz1 && !horiz2) {
    // Horizontal start -> vertical end (e.g. right -> top)
    const corner = { x: pEnd.x, y: pStart.y };
    const aheadStart = (corner.x - pStart.x) * n1.x >= 6;
    const aheadEnd = (corner.y - pEnd.y) * n2.y >= 6;
    if (
      aheadStart &&
      aheadEnd &&
      !segmentIntersectsBox(pStart, corner, tb, 1) &&
      !segmentIntersectsBox(corner, pEnd, fb, 1)
    ) {
      rawPts = [pStart, corner, pEnd];
    } else {
      const candidates = [
        [pStart, s1, { x: s1.x, y: s2.y }, s2, pEnd],
        [pStart, s1, { x: s2.x, y: s1.y }, s2, pEnd],
      ];
      const topLane = Math.min(fb.top, tb.top) - stub;
      const botLane = Math.max(fb.bottom, tb.bottom) + stub;
      candidates.push(
        [pStart, s1, { x: s1.x, y: topLane }, { x: s2.x, y: topLane }, s2, pEnd],
        [pStart, s1, { x: s1.x, y: botLane }, { x: s2.x, y: botLane }, s2, pEnd],
      );
      let bestPts = candidates[0];
      let bestScore = Infinity;
      for (const cand of candidates) {
        const penalty = pathHitsBoxes(cand, fb, tb) ? 100_000 : 0;
        const score = manhattanLength(cand) + penalty;
        if (score < bestScore) {
          bestScore = score;
          bestPts = cand;
        }
      }
      rawPts = bestPts;
    }
  } else {
    // Vertical start -> horizontal end (e.g. bottom -> left)
    const corner = { x: pStart.x, y: pEnd.y };
    const aheadStart = (corner.y - pStart.y) * n1.y >= 6;
    const aheadEnd = (corner.x - pEnd.x) * n2.x >= 6;
    if (
      aheadStart &&
      aheadEnd &&
      !segmentIntersectsBox(pStart, corner, tb, 1) &&
      !segmentIntersectsBox(corner, pEnd, fb, 1)
    ) {
      rawPts = [pStart, corner, pEnd];
    } else {
      const candidates = [
        [pStart, s1, { x: s2.x, y: s1.y }, s2, pEnd],
        [pStart, s1, { x: s1.x, y: s2.y }, s2, pEnd],
      ];
      const leftLane = Math.min(fb.left, tb.left) - stub;
      const rightLane = Math.max(fb.right, tb.right) + stub;
      candidates.push(
        [pStart, s1, { x: leftLane, y: s1.y }, { x: leftLane, y: s2.y }, s2, pEnd],
        [pStart, s1, { x: rightLane, y: s1.y }, { x: rightLane, y: s2.y }, s2, pEnd],
      );
      let bestPts = candidates[0];
      let bestScore = Infinity;
      for (const cand of candidates) {
        const penalty = pathHitsBoxes(cand, fb, tb) ? 100_000 : 0;
        const score = manhattanLength(cand) + penalty;
        if (score < bestScore) {
          bestScore = score;
          bestPts = cand;
        }
      }
      rawPts = bestPts;
    }
  }

  const points = simplifyOrthogonalPoints(rawPts);
  const pathD = buildRoundedPathD(points, cornerRadius);
  const { labelX, labelY } = computeLabelPoint(points);
  const bounds = computePointsBounds(points);

  return {
    pathD,
    points,
    fromPort,
    toPort,
    labelX,
    labelY,
    bounds,
  };
}

/**
 * Find the closest snap port on visible non-arrow, non-pin elements (and frame edges).
 */
export function findNearestPort(worldPt, elements, maxWorldDist = 28, opts = {}) {
  if (!worldPt || !elements) return null;
  const list = Array.isArray(elements) ? elements : Array.from(elements);
  const excludeId = opts.excludeId || null;
  const boundsMap = opts.boundsMap || null;
  const ports = ['top', 'right', 'bottom', 'left'];

  let bestNonFrame = null;
  let bestNonFrameDist = maxWorldDist;
  let bestFrame = null;
  let bestFrameDist = maxWorldDist * 0.8;

  for (const el of list) {
    if (!el) continue;
    if (excludeId && el.element_id === excludeId) continue;
    if (isArrowLike(el) || isPinLike(el)) continue;

    const frame = isFrameLike(el);
    const b = getElementBounds(el, boundsMap);
    if (b.width <= 0 || b.height <= 0) continue;

    for (const port of ports) {
      const pt = getPortPoint(b, port);
      const dist = Math.hypot(pt.x - worldPt.x, pt.y - worldPt.y);
      if (frame) {
        if (dist <= bestFrameDist) {
          bestFrameDist = dist;
          bestFrame = { element: el, port, x: round1(pt.x), y: round1(pt.y), dist };
        }
      } else if (dist <= bestNonFrameDist) {
        bestNonFrameDist = dist;
        bestNonFrame = { element: el, port, x: round1(pt.x), y: round1(pt.y), dist };
      }
    }
  }

  return bestNonFrame || bestFrame;
}

/**
 * Compute magnetic alignment snap deltas and visual guide lines for dragging elements.
 */
export function computeSnapGuides(movingBounds, otherBoundsList, thresholdWorld = 7) {
  const m = normalizeRawBounds(movingBounds);
  const others = Array.isArray(otherBoundsList)
    ? otherBoundsList.map(normalizeRawBounds)
    : [];

  let bestDx = null;
  let bestAbsDx = thresholdWorld + 0.001;
  let bestDy = null;
  let bestAbsDy = thresholdWorld + 0.001;

  const mXs = [m.left, m.cx, m.right];
  const mYs = [m.top, m.cy, m.bottom];

  for (const o of others) {
    const oXs = [o.left, o.cx, o.right];
    for (const mx of mXs) {
      for (const ox of oXs) {
        const diff = ox - mx;
        const absDiff = Math.abs(diff);
        if (absDiff < bestAbsDx) {
          bestAbsDx = absDiff;
          bestDx = diff;
        }
      }
    }

    const oYs = [o.top, o.cy, o.bottom];
    for (const my of mYs) {
      for (const oy of oYs) {
        const diff = oy - my;
        const absDiff = Math.abs(diff);
        if (absDiff < bestAbsDy) {
          bestAbsDy = absDiff;
          bestDy = diff;
        }
      }
    }
  }

  const dx = bestDx !== null ? bestDx : 0;
  const dy = bestDy !== null ? bestDy : 0;

  const snapped = {
    left: m.left + dx,
    right: m.right + dx,
    cx: m.cx + dx,
    top: m.top + dy,
    bottom: m.bottom + dy,
    cy: m.cy + dy,
  };

  const guides = [];
  const pad = 20;

  if (bestDx !== null) {
    const sXs = [snapped.left, snapped.cx, snapped.right];
    const xBuckets = new Map();
    for (const o of others) {
      const oXs = [o.left, o.cx, o.right];
      for (const sx of sXs) {
        for (const ox of oXs) {
          if (Math.abs(ox - sx) < 0.75) {
            const key = Math.round(ox * 2) / 2;
            const cur = xBuckets.get(key) ?? {
              pos: round1(ox),
              start: Math.min(snapped.top, o.top) - pad,
              end: Math.max(snapped.bottom, o.bottom) + pad,
            };
            cur.start = Math.min(cur.start, snapped.top - pad, o.top - pad);
            cur.end = Math.max(cur.end, snapped.bottom + pad, o.bottom + pad);
            xBuckets.set(key, cur);
          }
        }
      }
    }
    for (const g of xBuckets.values()) {
      guides.push({ axis: 'x', pos: g.pos, start: round1(g.start), end: round1(g.end) });
    }
  }

  if (bestDy !== null) {
    const sYs = [snapped.top, snapped.cy, snapped.bottom];
    const yBuckets = new Map();
    for (const o of others) {
      const oYs = [o.top, o.cy, o.bottom];
      for (const sy of sYs) {
        for (const oy of oYs) {
          if (Math.abs(oy - sy) < 0.75) {
            const key = Math.round(oy * 2) / 2;
            const cur = yBuckets.get(key) ?? {
              pos: round1(oy),
              start: Math.min(snapped.left, o.left) - pad,
              end: Math.max(snapped.right, o.right) + pad,
            };
            cur.start = Math.min(cur.start, snapped.left - pad, o.left - pad);
            cur.end = Math.max(cur.end, snapped.right + pad, o.right + pad);
            yBuckets.set(key, cur);
          }
        }
      }
    }
    for (const g of yBuckets.values()) {
      guides.push({ axis: 'y', pos: g.pos, start: round1(g.start), end: round1(g.end) });
    }
  }

  return {
    dx: round1(dx),
    dy: round1(dy),
    guides,
  };
}

function rectsOverlap(a, b) {
  return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
}

/**
 * Return element_ids intersecting a marquee drag box, using smart frame selection so
 * dragging inside a frame selects inner cards/stickies rather than hijacking the frame.
 */
export function computeMarqueeSelection(marqueeRect, elements, opts = {}) {
  if (!marqueeRect || !elements) return [];
  const left = Math.min(marqueeRect.left, marqueeRect.right);
  const right = Math.max(marqueeRect.left, marqueeRect.right);
  const top = Math.min(marqueeRect.top, marqueeRect.bottom);
  const bottom = Math.max(marqueeRect.top, marqueeRect.bottom);
  const m = { left, top, right, bottom };

  const list = Array.isArray(elements) ? elements : Array.from(elements);
  const boundsMap = opts.boundsMap || null;
  const connectorBoundsMap = opts.connectorBoundsMap || null;
  const matched = [];

  for (const el of list) {
    if (!el || !el.element_id) continue;

    let b;
    if (isArrowLike(el) && connectorBoundsMap && connectorBoundsMap.has(el.element_id)) {
      b = normalizeRawBounds(connectorBoundsMap.get(el.element_id));
    } else {
      b = getElementBounds(el, boundsMap);
    }

    if (isFrameLike(el)) {
      const encloses =
        m.left <= b.left && m.right >= b.right && m.top <= b.top && m.bottom >= b.bottom;
      const headerStrip = {
        left: b.left,
        right: b.right,
        top: b.top,
        bottom: b.top + Math.min(36, b.height),
      };
      if (encloses || rectsOverlap(m, headerStrip)) {
        matched.push(el.element_id);
      }
    } else if (rectsOverlap(m, b)) {
      matched.push(el.element_id);
    }
  }

  return matched;
}

/**
 * Clamp 4-corner resize bounds while keeping the opposite corner strictly anchored.
 */
export function clampResizeBounds(origBounds, handle, dx, dy, kind) {
  const b = normalizeRawBounds(origBounds);

  let minW = 64;
  let maxW = 512;
  let minH = 48;
  let maxH = 512;

  if (kind === 'frame') {
    minW = 240;
    maxW = 1600;
    minH = 160;
    maxH = 1200;
  } else if (kind === 'card') {
    minW = 180;
    maxW = 512;
    minH = 88;
    maxH = 512;
  } else if (kind === 'sticky') {
    minW = 150;
    maxW = 512;
    minH = 110;
    maxH = 512;
  }

  const clampVal = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  let left = b.left;
  let top = b.top;
  let w = b.width;
  let h = b.height;

  if (handle === 'se') {
    w = clampVal(b.width + dx, minW, maxW);
    h = clampVal(b.height + dy, minH, maxH);
    left = b.left;
    top = b.top;
  } else if (handle === 'ne') {
    w = clampVal(b.width + dx, minW, maxW);
    h = clampVal(b.height - dy, minH, maxH);
    left = b.left;
    top = b.bottom - h;
  } else if (handle === 'sw') {
    w = clampVal(b.width - dx, minW, maxW);
    h = clampVal(b.height + dy, minH, maxH);
    left = b.right - w;
    top = b.top;
  } else if (handle === 'nw') {
    w = clampVal(b.width - dx, minW, maxW);
    h = clampVal(b.height - dy, minH, maxH);
    left = b.right - w;
    top = b.bottom - h;
  }

  return {
    bounds_left: Math.round(left),
    bounds_top: Math.round(top),
    w: Math.round(w),
    h: Math.round(h),
  };
}

/**
 * Compute camera (camX, camY, zoom) that fits a world-space content rect inside
 * the visible viewport using screen-pixel margins so floating dock/header chrome
 * stays clear without reserving phantom space for closed side rails.
 */
export function computeFitCamera(contentBounds, viewportSize, opts = {}) {
  const b = normalizeRawBounds(contentBounds);
  const vpW = Math.max(1, Number(viewportSize?.width) || 1);
  const vpH = Math.max(1, Number(viewportSize?.height) || 1);

  const padLeft = Number.isFinite(opts.padLeft) ? opts.padLeft : 48;
  const padRight = Number.isFinite(opts.padRight) ? opts.padRight : 48;
  const padTop = Number.isFinite(opts.padTop) ? opts.padTop : 58;
  const padBottom = Number.isFinite(opts.padBottom) ? opts.padBottom : 86;
  const minZoom = Number.isFinite(opts.minZoom) ? opts.minZoom : 0.22;
  const maxZoom = Number.isFinite(opts.maxZoom) ? opts.maxZoom : 1.0;

  const availW = Math.max(120, vpW - padLeft - padRight);
  const availH = Math.max(100, vpH - padTop - padBottom);
  const contentW = Math.max(120, b.width);
  const contentH = Math.max(80, b.height);

  const rawZoom = Math.min(availW / contentW, availH / contentH);
  const zoom = Math.max(minZoom, Math.min(maxZoom, rawZoom));

  const centerScreenX = padLeft + availW / 2;
  const centerScreenY = padTop + availH / 2;

  return {
    camX: b.cx - centerScreenX / zoom,
    camY: b.cy - centerScreenY / zoom,
    zoom,
  };
}
