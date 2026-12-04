// Instant local search & command palette (⌘K / Ctrl+K) for VectorPlace.

function extractSearchText(item, meta) {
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
    if (meta.body) parts.push(meta.body);
    if (meta.status) parts.push(meta.status);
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
  if (meta?.body) return meta.body.split('\n')[0].slice(0, 64);
  for (const p of item.primitives ?? []) {
    if (p && p.t === 'text' && p.text) return p.text.slice(0, 64);
  }
  return `${item.element_kind || 'element'} (${item.primitives?.length ?? 0} ops)`;
}

function elementSnippet(item, meta) {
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

export function createCommandPalette(ctx) {
  const backdrop = document.getElementById('palette-backdrop');
  const input = document.getElementById('palette-input');
  const listEl = document.getElementById('palette-list');
  const countBadge = document.getElementById('palette-count');

  let openState = false;
  let flatItems = [];
  let activeIndex = 0;

  function buildResults(query) {
    const q = query.trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
    const matchesTokens = (haystack) => tokens.every((tok) => haystack.includes(tok));

    const allElements = ctx.getElements();
    const frames = [];
    const elements = [];

    for (const item of allElements) {
      const meta = ctx.getMeta(item);
      const hay = extractSearchText(item, meta);
      if (tokens.length > 0 && !matchesTokens(hay)) continue;

      if (ctx.isFrame(item)) {
        frames.push({ item, meta });
      } else {
        elements.push({ item, meta });
      }
    }

    // Sort frames alphabetically/newest, elements newest-first
    frames.sort((a, b) => (b.item.created_ms ?? 0) - (a.item.created_ms ?? 0));
    elements.sort((a, b) => (b.item.created_ms ?? 0) - (a.item.created_ms ?? 0));

    const commands = ctx.getCommands().filter((cmd) => {
      if (tokens.length === 0) return true;
      const hay = `${cmd.title} ${cmd.subtitle || ''} ${cmd.keywords || ''}`.toLowerCase();
      return matchesTokens(hay);
    });

    const sections = [];

    if (frames.length > 0) {
      const shownFrames = tokens.length === 0 ? frames.slice(0, 8) : frames.slice(0, 16);
      sections.push({
        label: `Frames (${frames.length})`,
        entries: shownFrames.map(({ item, meta }) => ({
          type: 'frame',
          item,
          meta,
          title: elementPrimaryLabel(item, meta),
          subtitle: `${countItemsInFrame(item, allElements, ctx.isFrame)} items · ${item.tile_key}`,
          accent: meta?.color || ctx.authorColor(item.created_by),
          badge: 'frame',
          rightText: item.author_label || ctx.shortKey(item.created_by),
          run: () => {
            close();
            ctx.onSelectElement(item);
          },
        })),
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
          const snippet = elementSnippet(item, meta);
          const author = item.author_label || ctx.shortKey(item.created_by);
          return {
            type: 'element',
            item,
            meta,
            title: elementPrimaryLabel(item, meta),
            subtitle: snippet ? `${snippet} · ${author}` : `${author} · ${item.tile_key}`,
            accent: meta?.color || ctx.authorColor(item.created_by),
            badge: kind,
            rightText: item.tile_key,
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
      empty.textContent = `No frames, elements, or commands match "${input.value.trim()}".`;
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
