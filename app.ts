import { readFileSync } from 'node:fs';
import { AppApiError, connectApp } from '@lastdb/app-sdk';
import manifest from './lastdb-app.json';
import {
  buildCardElement,
  buildFrameElement,
  buildPinElement,
  buildStickyElement,
  extractBlockMeta,
} from './src/blocks.ts';
import { parseAndLayoutMermaid } from './src/mermaid.ts';
import {
  APP_ID,
  ELEMENT_SCHEMA,
  getStampPreset,
  sanitizeHttpUrl,
  STAMP_PRESETS,
  type CardStatus,
} from './src/model.ts';
import { isLoopbackHost, startServer } from './src/server.ts';
import { VectorPlaceInvitations } from './src/invitations.ts';
import {
  VectorPlaceStore,
  type BlockPatch,
  type UpdateElementInput,
} from './src/store.ts';

const BOOLEAN_FLAGS = new Set([
  'json',
  'stdin',
  'help',
  'open',
  'no-open',
  'resolve',
  'reopen',
]);
const VALID_CARD_STATUSES = new Set<CardStatus>(['healthy', 'warn', 'degraded', 'neutral']);

function parseFlags(args: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = args[i + 1];
        if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

function strFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const v = flags[name];
  return typeof v === 'string' ? v : undefined;
}

function numFlag(flags: Record<string, string | boolean>, name: string, fallback: number): number {
  const v = flags[name];
  if (typeof v === 'string') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function optNumFlag(flags: Record<string, string | boolean>, name: string): number | undefined {
  const v = flags[name];
  if (typeof v === 'string') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function parseCardStatusFlag(raw: string | undefined): CardStatus | undefined {
  if (raw === undefined) return undefined;
  if (!VALID_CARD_STATUSES.has(raw as CardStatus)) {
    console.error(`Invalid --status "${raw}". Choose one of: healthy, warn, degraded, neutral`);
    process.exit(2);
  }
  return raw as CardStatus;
}

function handleCliError(err: unknown, asJson: boolean): never {
  if (err instanceof AppApiError) {
    const latest = (err as AppApiError & { latest?: unknown }).latest;
    if (asJson) {
      console.log(
        JSON.stringify(
          {
            error: {
              status: err.status,
              code: err.code,
              reason: err.error.reason,
              message: err.message,
              ...(latest !== undefined ? { latest } : {}),
            },
          },
          null,
          2,
        ),
      );
    } else {
      console.error(`REFUSED (${err.code}${err.error.reason ? `/${err.error.reason}` : ''}): ${err.message}`);
    }
    process.exit(1);
  }
  if (asJson) {
    console.log(
      JSON.stringify(
        { error: { code: 'error', message: err instanceof Error ? err.message : String(err) } },
        null,
        2,
      ),
    );
    process.exit(1);
  }
  throw err;
}

function usage(): void {
  console.log(`VectorPlace ${manifest.version} — massively multiplayer vector canvas over LastDB

Commands:
  vectorplace [--port 3100] [--no-open]   (launches UI and opens browser)
  vectorplace --version
  vectorplace serve [--port 3100] [--host 127.0.0.1] [--db <id>] [--label "Name"] [--open] [--no-open]
  vectorplace status [--db <id>] [--json]
  vectorplace list [--db <id>] [--json]
  vectorplace canvases [--json]
  vectorplace place --stamp <id> [--x 0] [--y 0] [--title "..."] [--color "#38bdf8"] [--label "..."] [--db <id>] [--json]
  vectorplace sticky --text "..." [--title "..."] [--x 0] [--y 0] [--color "#facc15"] [--label "..."] [--db <id>] [--json]
  vectorplace card --title "..." [--subtitle "..."] [--metric "..."] [--url "https://..."] [--status healthy|warn|degraded|neutral] [--x 0] [--y 0] [--color "#38bdf8"] [--label "..."] [--db <id>] [--json]
  vectorplace frame --title "..." [--x 0] [--y 0] [--w 760] [--h 440] [--color "#38bdf8"] [--label "..."] [--db <id>] [--json]
  vectorplace pin --text "..." [--title "..."] [--target <element_id>] [--x 0] [--y 0] [--color "#8b5cf6"] [--label "..."] [--db <id>] [--json]
  vectorplace update --tile <t:c:r> --range <range> [--x <n>] [--y <n>] [--w <n>] [--h <n>] [--title "..."] [--subtitle "..."] [--body "..."] [--metric "..."] [--url "https://..."] [--status healthy|warn|degraded|neutral] [--color "#..."] [--reply "..."] [--resolve | --reopen] [--label "..."] [--db <id>] [--json]
  vectorplace import-mermaid [<file> | --stdin | --source "..."] [--x 0] [--y 0] [--frame "Title"] [--label "..."] [--db <id>] [--json]
  vectorplace delete --tile <t:c:r> --range <range> [--db <id>] [--json]
  vectorplace roundtrip <text>

Available stamps: ${STAMP_PRESETS.map((s) => s.id).join(', ')}
`);
}

function startServerWithFallback(
  store: VectorPlaceStore,
  options: { host: string; port: number; explicitPort: boolean; invitations?: VectorPlaceInvitations },
) {
  const maxTries = options.explicitPort ? 1 : 20;
  let lastErr: unknown;
  for (let offset = 0; offset < maxTries; offset++) {
    const candidate = options.port + offset;
    try {
      return startServer(store, { host: options.host, port: candidate, invitations: options.invitations });
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (options.explicitPort || (!msg.includes('EADDRINUSE') && !msg.includes('in use'))) {
        throw err;
      }
    }
  }
  throw lastErr;
}

function tryOpenBrowser(url: string): void {
  const opener = process.platform === 'darwin' ? 'open' : process.platform === 'linux' ? 'xdg-open' : null;
  if (!opener) return;
  try {
    Bun.spawn([opener, url], { stdout: 'ignore', stderr: 'ignore' });
  } catch {
    // Non-fatal in headless environments.
  }
}

const rawArgs = process.argv.slice(2);
const isBareInvocation = rawArgs.length === 0;
const [command, ...rest] = isBareInvocation ? ['serve', '--open'] : rawArgs;
const { positional, flags } = parseFlags(rest);

if (command === '--help' || command === '-h') {
  usage();
  process.exit(0);
}

if (command === '--version') {
  console.log(`${APP_ID} ${manifest.version}`);
  process.exit(0);
}

if (command === 'roundtrip') {
  const text = positional[0] ?? 'Hello VectorPlace';
  const socketPath = process.env.LASTDB_SOCKET_PATH;
  if (!socketPath || process.env.LASTDB_APP !== APP_ID) {
    throw new Error(`Run as ${APP_ID} through lastdb dev exec or install it from the registry.`);
  }
  const store = new VectorPlaceStore({
    socketPath,
    database: strFlag(flags, 'db'),
  });
  await store.init();
  const created = await store.createElement({
    element_kind: 'text',
    element_title: text,
    bounds_left: 0,
    bounds_top: 0,
    bounds_width: 220,
    bounds_height: 48,
    primitives: [{ t: 'text', x: 8, y: 30, text, color: '#38bdf8', size: 18, mono: true }],
  });

  if (created.status === 'applied') {
    const db = connectApp({ appId: APP_ID, socketPath });
    await db.checkVersion();
    const {
      results: [result],
    } = await db.read({
      reads: [
      {
        kind: 'key',
        schema: ELEMENT_SCHEMA,
        key: { hash: created.element.tile_key, range: created.element.range_key },
        ...(strFlag(flags, 'db')
          ? { database: strFlag(flags, 'db') }
          : process.env.LASTDB_DEV_DATABASE_ID
            ? { database: process.env.LASTDB_DEV_DATABASE_ID }
            : {}),
      },
      ],
    });
    if (!result || 'error' in result || !('records' in result) || !result.records[0]) {
      throw new Error('Failed to read back created vector element.');
    }
    console.log(String(result.records[0].record.element_title));
  } else {
    console.log(`pending:${created.mutation_id}`);
  }
  process.exit(0);
}

if (command === 'serve') {
  const explicitPort = flags.port !== undefined;
  const port = numFlag(flags, 'port', 3100);
  const host = strFlag(flags, 'host') ?? '127.0.0.1';
  const shouldOpen = Boolean(flags.open) && !Boolean(flags['no-open']);
  if (!isLoopbackHost(host)) {
    console.error(`Refusing --host ${host}: VectorPlace only listens on localhost, 127.0.0.1 or ::1.`);
    process.exit(2);
  }
  const store = new VectorPlaceStore({
    database: strFlag(flags, 'db'),
    nodeLabel: strFlag(flags, 'label'),
    pollIntervalMs: numFlag(flags, 'poll-ms', 700),
  });
  await store.init();
  let invitations: VectorPlaceInvitations | undefined;
  try { invitations = new VectorPlaceInvitations(store); }
  catch { console.warn('People invitations need the current LastDB launcher and People 5.x. Local canvases and older links remain available.'); }
  const server = startServerWithFallback(store, { host, port, explicitPort, invitations });
  invitations?.start();
  const info = store.getInfo();
  const url = `http://${server.hostname}:${server.port}`;
  console.log(
    `VectorPlace listening at ${url} ` +
      `[role=${info.role} label="${info.node_label}" db=${info.database_id.slice(0, 12)} ` +
      `elements=${info.element_count} user=${info.user_hash.slice(0, 10)}]`,
  );
  if (shouldOpen) {
    tryOpenBrowser(url);
  }

  const shutdown = () => {
    invitations?.stop();
    store.stopPolling();
    server.stop(true);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGHUP', shutdown);
} else if (command === 'status') {
  const store = new VectorPlaceStore({
    database: strFlag(flags, 'db'),
    nodeLabel: strFlag(flags, 'label'),
  });
  await store.init();
  const info = store.getInfo();
  if (flags.json) {
    console.log(JSON.stringify(info, null, 2));
  } else {
    console.log(`Role:        ${info.role} (${info.node_label})`);
    console.log(`User key:    ${info.user_hash}`);
    console.log(`Database:    ${info.database_name} (${info.database_id})`);
    console.log(`State:       ${info.connection_state}`);
    console.log(`Elements:    ${info.element_count} across ${info.tile_count} tiles`);
    console.log(`Changes head:${info.changes_head}`);
    if (info.last_error) console.log(`Last error:  ${info.last_error}`);
  }
} else if (command === 'list') {
  const store = new VectorPlaceStore({ database: strFlag(flags, 'db') });
  await store.init();
  const elements = store.getAllElements();
  if (flags.json) {
    console.log(JSON.stringify(elements, null, 2));
  } else {
    for (const el of elements) {
      console.log(
        `${el.tile_key}\t${el.range_key}\t${el.element_kind}\t(${el.bounds_left},${el.bounds_top})\t` +
          `by=${el.created_by.slice(0, 10)}\t"${el.element_title || el.author_label}"`,
      );
    }
    console.log(`Total: ${elements.length} elements`);
  }
} else if (command === 'place') {
  const stampId = strFlag(flags, 'stamp') ?? 'database';
  const preset = getStampPreset(stampId);
  if (!preset) {
    console.error(`Unknown stamp "${stampId}". Choose one of: ${STAMP_PRESETS.map((s) => s.id).join(', ')}`);
    process.exit(2);
  }
  const color = strFlag(flags, 'color') ?? preset.defaultColor;
  const x = numFlag(flags, 'x', 0);
  const y = numFlag(flags, 'y', 0);
  const title = strFlag(flags, 'title') ?? preset.name;

  const store = new VectorPlaceStore({
    database: strFlag(flags, 'db'),
    nodeLabel: strFlag(flags, 'label'),
  });
  await store.init();
  try {
    const res = await store.createElement({
      element_kind: 'stamp',
      element_title: title,
      bounds_left: x,
      bounds_top: y,
      bounds_width: preset.width,
      bounds_height: preset.height,
      primitives: preset.build(color),
      author_label: strFlag(flags, 'label'),
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `${res.status.toUpperCase()} tile=${res.element.tile_key} range=${res.element.range_key} ` +
          (res.mutation_id ? `mutation_id=${res.mutation_id}` : `rev=${res.element.revision.slice(0, 10)}`),
      );
    }
  } catch (err) {
    if (err instanceof AppApiError && flags.json) {
      console.log(JSON.stringify({ error: { status: err.status, code: err.code, message: err.message } }, null, 2));
      process.exit(1);
    }
    throw err;
  }
} else if (command === 'sticky') {
  const text = strFlag(flags, 'text') ?? strFlag(flags, 'body') ?? positional[0];
  if (!text) {
    console.error('Usage: vectorplace sticky --text "..." [--title "..."] [--x 0] [--y 0] [--color "#facc15"] [--label "..."] [--db <id>] [--json]');
    process.exit(2);
  }
  const store = new VectorPlaceStore({
    database: strFlag(flags, 'db'),
    nodeLabel: strFlag(flags, 'label'),
  });
  await store.init();
  try {
    const input = buildStickyElement({
      x: numFlag(flags, 'x', 0),
      y: numFlag(flags, 'y', 0),
      body: text,
      title: strFlag(flags, 'title'),
      color: strFlag(flags, 'color') ?? '#facc15',
      width: optNumFlag(flags, 'w') ?? optNumFlag(flags, 'width'),
      author_label: strFlag(flags, 'label'),
    });
    const res = await store.createElement(input);
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `${res.status.toUpperCase()} sticky tile=${res.element.tile_key} range=${res.element.range_key} ` +
          (res.mutation_id ? `mutation_id=${res.mutation_id}` : `rev=${res.element.revision.slice(0, 10)}`),
      );
    }
  } catch (err) {
    handleCliError(err, Boolean(flags.json));
  }
} else if (command === 'card') {
  const title = strFlag(flags, 'title') ?? positional[0];
  if (!title) {
    console.error('Usage: vectorplace card --title "..." [--subtitle "..."] [--metric "..."] [--url "https://..."] [--status healthy|warn|degraded|neutral] [--x 0] [--y 0] [--color "#38bdf8"] [--label "..."] [--db <id>] [--json]');
    process.exit(2);
  }
  const status = parseCardStatusFlag(strFlag(flags, 'status'));
  const metric = strFlag(flags, 'metric');
  const rawUrl = strFlag(flags, 'url');
  let url: string | undefined;
  if (rawUrl !== undefined && rawUrl.trim().length > 0) {
    url = sanitizeHttpUrl(rawUrl);
    if (!url) {
      console.error(`Invalid --url "${rawUrl}". Must be an http:// or https:// URL.`);
      process.exit(2);
    }
  }
  const store = new VectorPlaceStore({
    database: strFlag(flags, 'db'),
    nodeLabel: strFlag(flags, 'label'),
  });
  await store.init();
  try {
    const input = buildCardElement({
      x: numFlag(flags, 'x', 0),
      y: numFlag(flags, 'y', 0),
      title,
      subtitle: strFlag(flags, 'subtitle') ?? strFlag(flags, 'body'),
      ...(metric !== undefined ? { metric } : {}),
      ...(url !== undefined ? { url } : {}),
      status,
      color: strFlag(flags, 'color') ?? '#38bdf8',
      width: optNumFlag(flags, 'w') ?? optNumFlag(flags, 'width'),
      height: optNumFlag(flags, 'h') ?? optNumFlag(flags, 'height'),
      author_label: strFlag(flags, 'label'),
    });
    const res = await store.createElement(input);
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `${res.status.toUpperCase()} card tile=${res.element.tile_key} range=${res.element.range_key} ` +
          (res.mutation_id ? `mutation_id=${res.mutation_id}` : `rev=${res.element.revision.slice(0, 10)}`),
      );
    }
  } catch (err) {
    handleCliError(err, Boolean(flags.json));
  }
} else if (command === 'frame') {
  const title = strFlag(flags, 'title') ?? positional[0];
  if (!title) {
    console.error('Usage: vectorplace frame --title "..." [--x 0] [--y 0] [--w 760] [--h 440] [--color "#38bdf8"] [--label "..."] [--db <id>] [--json]');
    process.exit(2);
  }
  const store = new VectorPlaceStore({
    database: strFlag(flags, 'db'),
    nodeLabel: strFlag(flags, 'label'),
  });
  await store.init();
  try {
    const input = buildFrameElement({
      x: numFlag(flags, 'x', 0),
      y: numFlag(flags, 'y', 0),
      width: optNumFlag(flags, 'w') ?? optNumFlag(flags, 'width') ?? 760,
      height: optNumFlag(flags, 'h') ?? optNumFlag(flags, 'height') ?? 440,
      title,
      color: strFlag(flags, 'color') ?? '#38bdf8',
      author_label: strFlag(flags, 'label'),
    });
    const res = await store.createElement(input);
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `${res.status.toUpperCase()} frame tile=${res.element.tile_key} range=${res.element.range_key} ` +
          (res.mutation_id ? `mutation_id=${res.mutation_id}` : `rev=${res.element.revision.slice(0, 10)}`),
      );
    }
  } catch (err) {
    handleCliError(err, Boolean(flags.json));
  }
} else if (command === 'pin') {
  const text = strFlag(flags, 'text') ?? strFlag(flags, 'body') ?? positional[0];
  if (!text) {
    console.error('Usage: vectorplace pin --text "..." [--title "..."] [--target <element_id>] [--x 0] [--y 0] [--color "#8b5cf6"] [--label "..."] [--db <id>] [--json]');
    process.exit(2);
  }
  const store = new VectorPlaceStore({
    database: strFlag(flags, 'db'),
    nodeLabel: strFlag(flags, 'label'),
  });
  await store.init();
  try {
    const targetArg = strFlag(flags, 'target')?.trim();
    const explicitX = optNumFlag(flags, 'x');
    const explicitY = optNumFlag(flags, 'y');
    let targetId = targetArg || undefined;
    let x = explicitX ?? 0;
    let y = explicitY ?? 0;
    let relX: number | undefined;
    let relY: number | undefined;

    if (targetArg) {
      const targetEl =
        store.getElementById(targetArg) ??
        store.getAllElements().find((el) => extractBlockMeta(el.primitives)?.node_id === targetArg);
      if (targetEl) {
        targetId = targetEl.element_id;
        x = explicitX ?? targetEl.bounds_left + targetEl.bounds_width - 14;
        y = explicitY ?? targetEl.bounds_top - 14;
        relX = Math.round((x - targetEl.bounds_left) * 100) / 100;
        relY = Math.round((y - targetEl.bounds_top) * 100) / 100;
      }
    }

    const input = buildPinElement({
      x,
      y,
      body: text,
      title: strFlag(flags, 'title'),
      color: strFlag(flags, 'color') ?? '#8b5cf6',
      ...(targetId !== undefined ? { target_id: targetId } : {}),
      ...(relX !== undefined ? { rel_x: relX } : {}),
      ...(relY !== undefined ? { rel_y: relY } : {}),
      author_label: strFlag(flags, 'label') ?? store.getInfo().node_label,
    });
    const res = await store.createElement(input);
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `${res.status.toUpperCase()} pin tile=${res.element.tile_key} range=${res.element.range_key} ` +
          `id=${res.element.element_id} ` +
          (res.mutation_id ? `mutation_id=${res.mutation_id}` : `rev=${res.element.revision.slice(0, 10)}`),
      );
    }
  } catch (err) {
    handleCliError(err, Boolean(flags.json));
  }
} else if (command === 'update') {
  const targetId = strFlag(flags, 'id') ?? positional[0];
  let tile = strFlag(flags, 'tile');
  let range = strFlag(flags, 'range');
  if ((!tile || !range) && !targetId) {
    console.error('Usage: vectorplace update (--id <element_id|node_id> | --tile <t:c:r> --range <range>) [--x <n>] [--y <n>] [--title "..."] [--subtitle "..."] [--body "..."] [--metric "..."] [--url "https://..."] [--status healthy|warn|degraded|neutral] [--color "#..."] [--reply "..."] [--resolve | --reopen] [--label "..."] [--db <id>] [--json]');
    process.exit(2);
  }
  if (flags.resolve && flags.reopen) {
    console.error('Cannot combine --resolve and --reopen in the same update.');
    process.exit(2);
  }
  const status = parseCardStatusFlag(strFlag(flags, 'status'));
  const title = strFlag(flags, 'title');
  const subtitle = strFlag(flags, 'subtitle');
  const body = strFlag(flags, 'body');
  const text = strFlag(flags, 'text');
  const metric = strFlag(flags, 'metric');
  const rawUrl = strFlag(flags, 'url');
  let url: string | undefined;
  if (rawUrl !== undefined) {
    if (rawUrl.trim().length === 0) {
      url = '';
    } else {
      const sanitized = sanitizeHttpUrl(rawUrl);
      if (!sanitized) {
        console.error(`Invalid --url "${rawUrl}". Must be an http:// or https:// URL (or empty string to clear).`);
        process.exit(2);
      }
      url = sanitized;
    }
  }
  const color = strFlag(flags, 'color');
  const reply = strFlag(flags, 'reply');
  const label = strFlag(flags, 'label');

  const patch: BlockPatch = {};
  if (title !== undefined) patch.title = title;
  if (subtitle !== undefined) patch.subtitle = subtitle;
  if (body !== undefined) patch.body = body;
  if (text !== undefined) patch.text = text;
  if (metric !== undefined) patch.metric = metric;
  if (url !== undefined) patch.url = url;
  if (status !== undefined) patch.status = status;
  if (color !== undefined) patch.color = color;
  if (reply !== undefined) {
    patch.add_reply = {
      text: reply,
      ...(label ? { author: label } : {}),
    };
  }
  if (flags.resolve) patch.resolved = true;
  if (flags.reopen) patch.resolved = false;

  const store = new VectorPlaceStore({
    database: strFlag(flags, 'db'),
    nodeLabel: label,
  });
  await store.init();
  try {
    if ((!tile || !range) && targetId) {
      const match =
        store.getElementById(targetId) ??
        store.getAllElements().find((el) => extractBlockMeta(el.primitives)?.node_id === targetId);
      if (!match) {
        console.error(`Element not found for --id "${targetId}".`);
        process.exit(1);
      }
      tile = match.tile_key;
      range = match.range_key;
    }

    const updateInput: UpdateElementInput = {
      tile_key: tile!,
      range_key: range!,
      ...(optNumFlag(flags, 'x') !== undefined ? { bounds_left: optNumFlag(flags, 'x') } : {}),
      ...(optNumFlag(flags, 'y') !== undefined ? { bounds_top: optNumFlag(flags, 'y') } : {}),
      ...(optNumFlag(flags, 'w') !== undefined || optNumFlag(flags, 'width') !== undefined
        ? { bounds_width: optNumFlag(flags, 'w') ?? optNumFlag(flags, 'width') }
        : {}),
      ...(optNumFlag(flags, 'h') !== undefined || optNumFlag(flags, 'height') !== undefined
        ? { bounds_height: optNumFlag(flags, 'h') ?? optNumFlag(flags, 'height') }
        : {}),
      ...(title !== undefined ? { element_title: title } : {}),
      ...(Object.keys(patch).length > 0 ? { block_patch: patch } : {}),
    };

    const res = await store.updateElement(updateInput);
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      const movedNote = res.moved_from ? ` moved_from=${res.moved_from.tile_key}` : '';
      console.log(
        `${res.status.toUpperCase()} tile=${res.element.tile_key} range=${res.element.range_key}${movedNote} ` +
          (res.mutation_id ? `mutation_id=${res.mutation_id}` : `rev=${res.element.revision.slice(0, 10)}`),
      );
    }
  } catch (err) {
    handleCliError(err, Boolean(flags.json));
  }
} else if (command === 'import-mermaid') {
  let source = strFlag(flags, 'source');
  if (!source) {
    if (flags.stdin || positional[0] === '-') {
      source = await new Response(Bun.stdin.stream()).text();
    } else if (positional[0]) {
      source = readFileSync(positional[0], 'utf8');
    }
  }
  if (!source || source.trim().length === 0) {
    console.error('Usage: vectorplace import-mermaid [<file> | --stdin | --source "..."] [--x 0] [--y 0] [--frame "Title"] [--label "..."] [--db <id>] [--json]');
    process.exit(2);
  }
  const store = new VectorPlaceStore({
    database: strFlag(flags, 'db'),
    nodeLabel: strFlag(flags, 'label'),
  });
  await store.init();
  try {
    const plan = parseAndLayoutMermaid(source, {
      originX: numFlag(flags, 'x', 0),
      originY: numFlag(flags, 'y', 0),
      frameTitle: strFlag(flags, 'frame'),
      authorLabel: strFlag(flags, 'label'),
    });
    const batchRes = await store.createElementsBatch(plan.elements);
    const out = {
      ok: true,
      direction: plan.direction,
      node_count: plan.nodeCount,
      edge_count: plan.edgeCount,
      ...batchRes,
    };
    if (flags.json) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(
        `${batchRes.status.toUpperCase()} mermaid direction=${plan.direction} ` +
          `nodes=${plan.nodeCount} edges=${plan.edgeCount} ` +
          `applied=${batchRes.applied.length} pending=${batchRes.pending.length}`,
      );
    }
  } catch (err) {
    handleCliError(err, Boolean(flags.json));
  }
} else if (command === 'canvases') {
  const store = new VectorPlaceStore({ database: strFlag(flags, 'db') });
  await store.init();
  try {
    const res = await store.listCanvases();
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      for (const c of res.canvases) {
        const activeMark = c.id === res.active_id ? '*' : ' ';
        const defMark = c.default ? ' (default)' : '';
        console.log(`${activeMark} ${c.name}${defMark}\t${c.role}\t${c.id}`);
      }
      console.log(`Total: ${res.canvases.length} canvases`);
    }
  } catch (err) {
    handleCliError(err, Boolean(flags.json));
  }
} else if (command === 'delete') {
  const tile = strFlag(flags, 'tile');
  const range = strFlag(flags, 'range');
  if (!tile || !range) {
    console.error('Usage: vectorplace delete --tile <t:c:r> --range <range>');
    process.exit(2);
  }
  const store = new VectorPlaceStore({ database: strFlag(flags, 'db') });
  await store.init();
  try {
    const res = await store.deleteElement(tile, range);
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`${res.status.toUpperCase()} deleted ${tile} ${range}`);
    }
  } catch (err) {
    if (err instanceof AppApiError) {
      if (flags.json) {
        console.log(JSON.stringify({ error: { status: err.status, code: err.code, reason: err.error.reason, message: err.message } }, null, 2));
      } else {
        console.error(`REFUSED (${err.code}): ${err.message}`);
      }
      process.exit(1);
    }
    throw err;
  }
} else if (command === 'wait-sync') {
  const targetRange = strFlag(flags, 'range');
  const timeoutMs = numFlag(flags, 'timeout-ms', 20_000);
  const store = new VectorPlaceStore({ database: strFlag(flags, 'db') });
  await store.init();
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (targetRange) {
      const found = store.getAllElements().find((e) => e.range_key === targetRange);
      if (found) {
        console.log(JSON.stringify({ synced: true, elapsed_ms: Date.now() - start, element: found }, null, 2));
        process.exit(0);
      }
    }
    await store.pollOnce(true);
    await Bun.sleep(250);
  }
  console.log(JSON.stringify({ synced: false, elapsed_ms: Date.now() - start }, null, 2));
  process.exit(1);
} else {
  console.error(`Unknown command: ${command}`);
  usage();
  process.exit(2);
}
