// Instant local search & command palette (⌘K / Ctrl+K) for VectorPlace v0.2.

function isPinElement(item, meta) {
  if (!item) return false;
  return item.element_kind === 'pin' || meta?.block === 'pin';
}

function isPinResolved(meta) {
  return Boolean(
    meta?.resolved || meta?.pin_status === 'resolved' || meta?.status === 'resolved',
  );
}

function resolveTargetCardTitle(meta, elementById) {
  if (!meta) return '';
  if (meta.target_title) return String(meta.target_title);
  if (meta.target_id) {
    const target = elementById.get(String(meta.target_id));
    if (target) {
      const tMeta = Array.isArray(target.primitives)
        ? target.primitives.find((p) => p && p.t === 'meta')
        : null;
      return tMeta?.title || target.element_title || '';
    }
  }
  return '';
}

function extractSearchText(item, meta, elementById) {
  const parts = [
    item.element_title || '',
    item.element_kind || '',
    item.author_label || '',
    item.created_by || '',
    item.tile_key || '',
  ];
  if (meta) {
    if (meta.block) parts.push(meta.block);
    if (meta.title) parts.push(meta.title);
    if (meta.subtitle) parts.push(meta.subtitle);
    if (meta.metric) parts.push(meta.metric);
    if (meta.body) parts.push(meta.body);
    if (meta.status) parts.push(meta.status);
    if (meta.label) parts.push(meta.label);

    if (isPinElement(item, meta)) {
      parts.push('pin', 'review', 'comment', isPinResolved(meta) ? 'resolved' : 'open');
      if (meta.pin_number !== undefined) parts.push(`#${meta.pin_number}`);
      const targetTitle = resolveTargetCardTitle(meta, elementById);
      if (targetTitle) parts.push(targetTitle);
      if (Array.isArray(meta.replies)) {
        for (const r of meta.replies) {
          if (!r) continue;
          if (typeof r === 'string') {
            parts.push(r);
          } else {
            if (r.body) parts.push(r.body);
            if (r.text) parts.push(r.text);
            if (r.author_label) parts.push(r.author_label);
            if (r.author) parts.push(r.author);
          }
        }
      }
    }
  }
  for (const p of item.primitives ?? []) {
    if (p && p.t === 'text' && p.text) {
      parts.push(p.text);
    }
  }
  return parts.join(' ').toLowerCase();
}

function elementPrimaryLabel(item, meta) {
  if (meta?.title) return meta.title;
  if (item.element_title) return item.element_title;
  if (meta?.body) return meta.body.split('\n')[0].slice(0, 68);
  for (const p of item.primitives ?? []) {
    if (p && p.t === 'text' && p.text) return p.text.slice(0, 68);
  }
  return `${item.element_kind || 'element'} (${item.primitives?.length ?? 0} ops)`;
}

function elementSnippet(item, meta) {
  if (meta?.metric && meta?.subtitle) return `${meta.subtitle} · ${meta.metric}`;
  if (meta?.metric) return meta.metric;
  if (meta?.subtitle) return meta.subtitle;
  if (meta?.body) {
    const clean = meta.body.replace(/\s+/g, ' ').trim();
    if (clean && clean !== meta.title) {
      return clean.length > 72 ? `${clean.slice(0, 72)}…` : clean;
    }
  }
  if (meta?.status) return `status: ${meta.status}`;
  return '';
}

function countItemsInFrame(frame, allItems, isFrame) {
  const l = frame.bounds_left;
  const t = frame.bounds_top;
  const r = l + frame.bounds_width;
  const b = t + frame.bounds_height;
  let count = 0;
  for (const it of allItems) {
    if (it === frame || isFrame(it)) continue;
    const cx = it.bounds_left + it.bounds_width / 2;
    const cy = it.bounds_top + it.bounds_height / 2;
    if (cx >= l && cx <= r && cy >= t && cy <= b) count += 1;
  }
  return count;
}

function isTilesOverlayActive(ctx) {
  return Boolean(
    ctx.isTilesOverlayActive
      ? ctx.isTilesOverlayActive()
      : document.body.classList.contains('tiles-overlay') || document.body.dataset.lens === 'tiles',
  );
}

function buildBuiltinPrismCommands(ctx) {
  const clickEl = (selector) => {
    const el = document.querySelector(selector);
    if (el && typeof el.click === 'function') el.click();
  };

  const isPresenting = Boolean(
    ctx.isPresenting ? ctx.isPresenting() : document.body.classList.contains('present-mode'),
  );
  const isLight = Boolean(
    ctx.getTheme ? ctx.getTheme() === 'light' : document.body.classList.contains('theme-light'),
  );
  const unseenCount = typeof ctx.getUnseenCount === 'function' ? ctx.getUnseenCount() : null;

  return [
    {
      id: 'lens-arch',
      title: 'Switch Lens: Architecture',
      subtitle: 'Clean structural view of cards, frames, and bound connectors',
      keywords: 'lens view architecture diagram default',
      icon: '◈',
      run: () => (ctx.setLens ? ctx.setLens('arch') : clickEl('#lens-switcher [data-lens="arch"]')),
    },
    {
      id: 'lens-status',
      title: 'Switch Lens: Live Status',
      subtitle: 'Highlight service health rings and live latency / warm-set metric strips',
      keywords: 'lens view live status ops metrics telemetry health',
      icon: '●',
      run: () => (ctx.setLens ? ctx.setLens('status') : clickEl('#lens-switcher [data-lens="status"]')),
    },
    {
      id: 'lens-reviews',
      title: 'Switch Lens: Reviews',
      subtitle: 'Spotlight spatial review pins and open RFC review threads drawer',
      keywords: 'lens view reviews rfc pins comments feedback',
      icon: '◉',
      run: () => (ctx.setLens ? ctx.setLens('reviews') : clickEl('#lens-switcher [data-lens="reviews"]')),
    },
    {
      id: 'lens-tiles',
      title: isTilesOverlayActive(ctx) ? 'Hide Spatial Tiles Overlay' : 'Show Spatial Tiles Overlay',
      subtitle: 'Toggle LastDB HashRange spatial tile boundaries (t:col:row)',
      keywords: 'lens view tiles grid overlay hashrange lastdb partitions',
      icon: '#',
      shortcut: 'G',
      run: () => (ctx.toggleTilesOverlay ? ctx.toggleTilesOverlay() : clickEl('#btn-toggle-tiles')),
    },
    {
      id: 'theme',
      title: isLight ? 'Switch to Warm Graphite Theme' : 'Switch to Warm Paper Theme',
      subtitle: 'Toggle canvas surface between Warm Paper and Warm Graphite',
      keywords: 'theme light dark warm paper graphite appearance mode',
      icon: '◐',
      run: () => (ctx.toggleTheme ? ctx.toggleTheme() : clickEl('#btn-theme')),
    },
    {
      id: 'present',
      title: isPresenting ? 'Exit Presentation Mode' : 'Enter Presentation Mode',
      subtitle: 'Present Named Frames step-by-step with distraction-free slide controls',
      keywords: 'present presentation slides frames deck keynote',
      icon: '▶',
      run: () => (ctx.togglePresentMode ? ctx.togglePresentMode() : clickEl('#btn-present')),
    },
    {
      id: 'toggle-rail',
      title: 'Toggle Outline / Blueprint Rail',
      subtitle: 'Show or collapse the left Frame Outline & Mermaid Blueprint sidebar',
      keywords: 'rail sidebar outline blueprint frames mermaid collapse toggle',
      icon: '◧',
      shortcut: '[',
      run: () => (ctx.toggleRail ? ctx.toggleRail() : clickEl('#btn-toggle-rail')),
    },
    {
      id: 'reviews-drawer',
      title: 'Open Review Threads',
      subtitle: 'Inspect Open / Resolved spatial review pins and reply to RFC threads',
      keywords: 'reviews threads comments drawer inbox pins rfc',
      icon: '✎',
      run: () =>
        ctx.openReviewsDrawer
          ? ctx.openReviewsDrawer()
          : clickEl('#lens-switcher [data-lens="reviews"]'),
    },
    {
      id: 'mark-diff-seen',
      title: 'Mark Updates Seen',
      subtitle:
        unseenCount !== null && unseenCount > 0
          ? `Clear ${unseenCount} unseen change highlight${unseenCount === 1 ? '' : 's'} from /app/x/changes`
          : 'Acknowledge recent collaborator updates and clear amber highlights',
      keywords: 'diff digest updates seen clear away notifications',
      icon: '✦',
      disabled: unseenCount === 0,
      run: () => (ctx.markDiffSeen ? ctx.markDiffSeen() : clickEl('#btn-diff-clear')),
    },
  ];
}

export function createCommandPalette(ctx) {
  const backdrop = document.getElementById('palette-backdrop');
  const input = document.getElementById('palette-input');
  const listEl = document.getElementById('palette-list');
  const countBadge = document.getElementById('palette-count');

  let openState = false;
  let flatItems = [];
  let activeIndex = 0;

  function collectCommands() {
    const custom = typeof ctx.getCommands === 'function' ? ctx.getCommands() : [];
    const merged = [];
    const seenIds = new Set();

    for (const cmd of custom) {
      if (!cmd) continue;
      if (cmd.id) seenIds.add(cmd.id);
      merged.push(cmd);
    }
    for (const builtin of buildBuiltinPrismCommands(ctx)) {
      if (!seenIds.has(builtin.id)) {
        seenIds.add(builtin.id);
        merged.push(builtin);
      }
    }
    return merged;
  }

  function buildResults(query) {
    const q = query.trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
    const matchesTokens = (haystack) => tokens.every((tok) => haystack.includes(tok));

    const allElements = ctx.getElements();
    const elementById = new Map();
    for (const el of allElements) {
      if (!el) continue;
      if (el.element_id) elementById.set(String(el.element_id), el);
      if (el.tile_key && el.range_key) {
        elementById.set(`${el.tile_key}\0${el.range_key}`, el);
      }
    }

    const frames = [];
    const pins = [];
    const elements = [];
    let pinSeq = 0;

    for (const item of allElements) {
      const meta = ctx.getMeta(item);
      const isPin = isPinElement(item, meta);
      const assignedNum = isPin ? (meta?.pin_number ?? ++pinSeq) : null;
      const hay = extractSearchText(item, meta, elementById);
      if (tokens.length > 0 && !matchesTokens(hay)) continue;

      if (ctx.isFrame(item)) {
        frames.push({ item, meta });
      } else if (isPin) {
        pins.push({ item, meta, pinNum: assignedNum });
      } else {
        elements.push({ item, meta });
      }
    }

    frames.sort((a, b) => {
      const aLabel = String(elementPrimaryLabel(a.item, a.meta));
      const bLabel = String(elementPrimaryLabel(b.item, b.meta));
      const cmp = aLabel.localeCompare(bLabel, undefined, {
        numeric: true,
        sensitivity: 'base',
      });
      if (cmp !== 0) return cmp;
      return (a.item.created_ms ?? 0) - (b.item.created_ms ?? 0);
    });
    pins.sort((a, b) => {
      const aRes = isPinResolved(a.meta) ? 1 : 0;
      const bRes = isPinResolved(b.meta) ? 1 : 0;
      if (aRes !== bRes) return aRes - bRes;
      return (b.item.created_ms ?? 0) - (a.item.created_ms ?? 0);
    });
    elements.sort((a, b) => (b.item.created_ms ?? 0) - (a.item.created_ms ?? 0));

    const commands = collectCommands().filter((cmd) => {
      if (tokens.length === 0) return true;
      const hay = `${cmd.title} ${cmd.subtitle || ''} ${cmd.keywords || ''}`.toLowerCase();
      return matchesTokens(hay);
    });

    const sections = [];
    const showTiles = isTilesOverlayActive(ctx);

    if (frames.length > 0) {
      const shownFrames = tokens.length === 0 ? frames.slice(0, 6) : frames.slice(0, 16);
      sections.push({
        label: `Frames (${frames.length})`,
        entries: shownFrames.map(({ item, meta }) => {
          const count = countItemsInFrame(item, allElements, ctx.isFrame);
          return {
            type: 'frame',
            item,
            meta,
            title: elementPrimaryLabel(item, meta),
            subtitle: `${count} ${count === 1 ? 'item' : 'items'}${showTiles && item.tile_key ? ` · ${item.tile_key}` : ''}`,
            accent: meta?.color || ctx.authorColor(item.created_by),
            badge: 'frame',
            rightText: item.author_label || ctx.shortKey(item.created_by),
            run: () => {
              close();
              ctx.onSelectElement(item);
            },
          };
        }),
      });
    }

    if (pins.length > 0) {
      const shownPins = tokens.length === 0 ? pins.slice(0, 6) : pins.slice(0, 16);
      sections.push({
        label: `Review Pins (${pins.length})`,
        entries: shownPins.map(({ item, meta, pinNum }) => {
          const resolved = isPinResolved(meta);
          const targetTitle = resolveTargetCardTitle(meta, elementById);
          const replyCount = Array.isArray(meta?.replies) ? meta.replies.length : 0;
          const author = item.author_label || ctx.shortKey(item.created_by);
          const subParts = [];
          if (targetTitle) subParts.push(`on ${targetTitle}`);
          if (replyCount > 0) subParts.push(`${replyCount} ${replyCount === 1 ? 'reply' : 'replies'}`);
          subParts.push(author);

          return {
            type: 'pin',
            item,
            meta,
            title: `#${pinNum} · ${elementPrimaryLabel(item, meta)}`,
            subtitle: subParts.join(' · '),
            accent: resolved ? '#10b981' : meta?.color || '#8b5cf6',
            badge: 'pin',
            rightText: resolved ? 'Resolved' : 'Open',
            run: () => {
              close();
              if (typeof ctx.onSelectPin === 'function') {
                ctx.onSelectPin(item);
              } else {
                ctx.onSelectElement(item);
              }
            },
          };
        }),
      });
    }

    if (tokens.length === 0 && commands.length > 0) {
      sections.push({
        label: 'Quick Commands',
        entries: commands.map((cmd) => ({
          type: 'command',
          title: cmd.title,
          subtitle: cmd.subtitle || '',
          icon: cmd.icon || '⌘',
          shortcut: cmd.shortcut || '',
          disabled: Boolean(cmd.disabled),
          run: () => {
            if (cmd.disabled) return;
            close();
            cmd.run();
          },
        })),
      });
    }

    if (elements.length > 0) {
      const shownEls = tokens.length === 0 ? elements.slice(0, 10) : elements.slice(0, 24);
      sections.push({
        label: tokens.length === 0 ? `Recent Elements (${elements.length})` : `Elements (${elements.length})`,
        entries: shownEls.map(({ item, meta }) => {
          const kind = meta?.block || item.element_kind || 'element';
          const rawSnippet = elementSnippet(item, meta);
          const author = item.author_label || ctx.shortKey(item.created_by);
          const status = meta?.status ? String(meta.status) : '';

          let subtitle = '';
          let rightText = '';
          if (showTiles) {
            subtitle = rawSnippet && author ? `${rawSnippet} · ${author}` : rawSnippet || author;
            rightText = item.tile_key || '';
          } else if (status) {
            const cleanSnippet = rawSnippet === `status: ${status}` ? '' : rawSnippet;
            subtitle = cleanSnippet && author ? `${cleanSnippet} · ${author}` : cleanSnippet || author;
            rightText = status;
          } else {
            subtitle = rawSnippet;
            rightText = author;
          }

          return {
            type: 'element',
            item,
            meta,
            title: elementPrimaryLabel(item, meta),
            subtitle,
            accent: meta?.color || ctx.authorColor(item.created_by),
            badge: kind,
            rightText,
            run: () => {
              close();
              ctx.onSelectElement(item);
            },
          };
        }),
      });
    }

    if (tokens.length > 0 && commands.length > 0) {
      sections.push({
        label: 'Commands',
        entries: commands.map((cmd) => ({
          type: 'command',
          title: cmd.title,
          subtitle: cmd.subtitle || '',
          icon: cmd.icon || '⌘',
          shortcut: cmd.shortcut || '',
          disabled: Boolean(cmd.disabled),
          run: () => {
            if (cmd.disabled) return;
            close();
            cmd.run();
          },
        })),
      });
    }

    return { sections, totalElements: allElements.length };
  }

  function render() {
    const t0 = performance.now();
    const { sections, totalElements } = buildResults(input.value);
    listEl.replaceChildren();
    flatItems = [];

    for (const sec of sections) {
      const heading = document.createElement('div');
      heading.className = 'palette-section-label';
      heading.textContent = sec.label;
      listEl.appendChild(heading);

      for (const entry of sec.entries) {
        const idx = flatItems.length;
        flatItems.push(entry);

        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'palette-item';
        if (entry.disabled) row.classList.add('disabled');
        row.dataset.index = String(idx);

        const left = document.createElement('div');
        left.className = 'palette-item-left';

        if (entry.type === 'command') {
          const icon = document.createElement('span');
          icon.className = 'palette-cmd-icon';
          icon.textContent = entry.icon;
          left.appendChild(icon);
        } else {
          const dot = document.createElement('span');
          dot.className = 'palette-color-dot';
          dot.style.background = entry.accent;
          left.appendChild(dot);

          const badge = document.createElement('span');
          badge.className = `palette-kind-badge kind-${entry.badge}`;
          badge.textContent = entry.badge;
          left.appendChild(badge);
        }

        const textWrap = document.createElement('div');
        textWrap.className = 'palette-item-text';

        const titleEl = document.createElement('div');
        titleEl.className = 'palette-item-title';
        titleEl.textContent = entry.title;
        textWrap.appendChild(titleEl);

        if (entry.subtitle) {
          const subEl = document.createElement('div');
          subEl.className = 'palette-item-sub';
          subEl.textContent = entry.subtitle;
          textWrap.appendChild(subEl);
        }

        left.appendChild(textWrap);
        row.appendChild(left);

        const right = document.createElement('div');
        right.className = 'palette-item-right';
        if (entry.shortcut) {
          const kbd = document.createElement('kbd');
          kbd.textContent = entry.shortcut;
          right.appendChild(kbd);
        } else if (entry.rightText) {
          const tag = document.createElement('span');
          tag.className = 'mono muted-hint';
          tag.textContent = entry.rightText;
          right.appendChild(tag);
        }
        row.appendChild(right);

        row.addEventListener('mouseenter', () => {
          activeIndex = idx;
          updateActiveHighlight(false);
        });
        row.addEventListener('click', () => entry.run());

        listEl.appendChild(row);
      }
    }

    if (flatItems.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'palette-empty';
      empty.textContent = `No frames, review pins, elements, or commands match "${input.value.trim()}".`;
      listEl.appendChild(empty);
    }

    activeIndex = flatItems.length > 0 ? Math.min(activeIndex, flatItems.length - 1) : 0;
    updateActiveHighlight(false);

    const elapsed = Math.max(0.1, performance.now() - t0);
    countBadge.textContent = `${totalElements} local · ${elapsed.toFixed(1)}ms`;
  }

  function updateActiveHighlight(scrollIntoView = true) {
    const nodes = listEl.querySelectorAll('.palette-item');
    for (const node of nodes) {
      const isAct = Number(node.dataset.index) === activeIndex;
      node.classList.toggle('active', isAct);
      if (isAct && scrollIntoView) {
        node.scrollIntoView({ block: 'nearest' });
      }
    }
  }

  function open() {
    openState = true;
    activeIndex = 0;
    input.value = '';
    backdrop.classList.remove('hidden');
    render();
    setTimeout(() => input.focus(), 10);
  }

  function close() {
    openState = false;
    backdrop.classList.add('hidden');
  }

  function toggle() {
    if (openState) close();
    else open();
  }

  input.addEventListener('input', () => {
    activeIndex = 0;
    render();
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (flatItems.length > 0) {
        activeIndex = (activeIndex + 1) % flatItems.length;
        updateActiveHighlight(true);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (flatItems.length > 0) {
        activeIndex = (activeIndex - 1 + flatItems.length) % flatItems.length;
        updateActiveHighlight(true);
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = flatItems[activeIndex];
      if (target) target.run();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  });

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });

  return {
    open,
    close,
    toggle,
    isOpen: () => openState,
  };
}
