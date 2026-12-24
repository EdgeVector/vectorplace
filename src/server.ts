import { existsSync, readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { AppApiError } from '@lastdb/app-sdk';
import {
  buildArrowElement,
  buildCardElement,
  buildFrameElement,
  buildPinElement,
  buildStickyElement,
} from './blocks.ts';
import { parseAndLayoutMermaid } from './mermaid.ts';
import type { VectorPlaceInvitations } from './invitations.ts';
import {
  isPortSide,
  MAX_ELEMENT_SPAN,
  MAX_FRAME_SPAN,
  MAX_PRIMITIVES_BYTES,
  sanitizePinReplies,
  sanitizeReactions,
  STAMP_PRESETS,
  TILE_SIZE,
  type CanvasElement,
  type CardStatus,
  type NewElementInput,
  type PortSide,
} from './model.ts';
import type {
  BatchDeleteTarget,
  BatchErrorItem,
  CanvasEvent,
  UpdateElementInput,
  VectorPlaceStore,
} from './store.ts';

const PUBLIC_DIR = resolve(import.meta.dir, '../public');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function errorResponse(err: unknown): Response {
  if (err instanceof AppApiError) {
    const latest = (err as AppApiError & { latest?: unknown }).latest;
    return json(
      {
        error: {
          code: err.code,
          reason: err.error.reason,
          message: err.message,
          retry_after: err.retryAfter,
          ...(latest !== undefined ? { latest } : {}),
        },
      },
      err.status >= 400 && err.status < 600 ? err.status : 400,
    );
  }
  const message = err instanceof Error ? err.message : String(err);
  return json({ error: { code: 'invalid_request', message } }, 400);
}

function asFiniteNumber(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim().length > 0) {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function asOptionalString(val: unknown): string | undefined {
  return typeof val === 'string' ? val : undefined;
}

function asOptionalBoolean(val: unknown): boolean | undefined {
  if (typeof val === 'boolean') return val;
  return undefined;
}

function asOptionalPort(val: unknown): PortSide | undefined {
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (isPortSide(trimmed)) return trimmed;
  }
  return undefined;
}

function portCoords(el: CanvasElement, side: PortSide): { x: number; y: number } {
  switch (side) {
    case 'top':
      return { x: el.bounds_left + el.bounds_width / 2, y: el.bounds_top };
    case 'bottom':
      return { x: el.bounds_left + el.bounds_width / 2, y: el.bounds_top + el.bounds_height };
    case 'left':
      return { x: el.bounds_left, y: el.bounds_top + el.bounds_height / 2 };
    case 'right':
      return { x: el.bounds_left + el.bounds_width, y: el.bounds_top + el.bounds_height / 2 };
  }
}

function inferPorts(
  fromEl: CanvasElement,
  toEl: CanvasElement,
  fromPort?: PortSide,
  toPort?: PortSide,
): { fromPort: PortSide; toPort: PortSide } {
  const fcx = fromEl.bounds_left + fromEl.bounds_width / 2;
  const fcy = fromEl.bounds_top + fromEl.bounds_height / 2;
  const tcx = toEl.bounds_left + toEl.bounds_width / 2;
  const tcy = toEl.bounds_top + toEl.bounds_height / 2;
  const dx = tcx - fcx;
  const dy = tcy - fcy;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return {
      fromPort: fromPort ?? (dx >= 0 ? 'right' : 'left'),
      toPort: toPort ?? (dx >= 0 ? 'left' : 'right'),
    };
  }
  return {
    fromPort: fromPort ?? (dy >= 0 ? 'bottom' : 'top'),
    toPort: toPort ?? (dy >= 0 ? 'top' : 'bottom'),
  };
}

function batchResultHttpStatus(
  status: 'applied' | 'pending' | 'partial' | 'refused',
  errors: BatchErrorItem[],
): number {
  if (status === 'applied') return 200;
  if (status === 'pending') return 202;
  if (status === 'partial') return 207;
  const hasForbidden = errors.some(
    (e) => e.status === 403 || e.code === 'permission_denied' || e.code === 'not_record_creator',
  );
  if (hasForbidden) return 403;
  const hasConflict = errors.some((e) => e.status === 409 || e.code === 'conflict');
  if (hasConflict) return 409;
  const hasNotFound = errors.some((e) => e.status === 404 || e.code === 'not_found');
  if (hasNotFound) return 404;
  return 400;
}

function normalizeElementPayload(raw: unknown, store: VectorPlaceStore): NewElementInput {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Element payload must be a JSON object.');
  }
  const body = raw as Record<string, unknown>;
  if (body.block !== undefined) {
    const block = String(body.block);
    const rawX = asFiniteNumber(body.x) ?? asFiniteNumber(body.bounds_left);
    const rawY = asFiniteNumber(body.y) ?? asFiniteNumber(body.bounds_top);
    const x = rawX ?? 0;
    const y = rawY ?? 0;
    const width =
      asFiniteNumber(body.width) ??
      asFiniteNumber(body.w) ??
      asFiniteNumber(body.bounds_width);
    const height =
      asFiniteNumber(body.height) ??
      asFiniteNumber(body.h) ??
      asFiniteNumber(body.bounds_height);
    const title = asOptionalString(body.title) ?? asOptionalString(body.element_title);
    const color = asOptionalString(body.color);
    const author_label = asOptionalString(body.author_label);
    const element_id = asOptionalString(body.element_id);
    const updated_ms = asFiniteNumber(body.updated_ms);

    if (block === 'sticky') {
      const reactions = sanitizeReactions(body.reactions);
      return buildStickyElement({
        x,
        y,
        ...(width !== undefined ? { width } : {}),
        body: asOptionalString(body.body) ?? asOptionalString(body.text) ?? '',
        ...(title !== undefined ? { title } : {}),
        ...(color !== undefined ? { color } : {}),
        ...(updated_ms !== undefined ? { updated_ms } : {}),
        ...(reactions !== undefined ? { reactions } : {}),
        ...(author_label !== undefined ? { author_label } : {}),
        ...(element_id !== undefined ? { element_id } : {}),
      });
    }
    if (block === 'card') {
      const subtitle = asOptionalString(body.subtitle) ?? asOptionalString(body.body);
      const node_id = asOptionalString(body.node_id);
      const metric = asOptionalString(body.metric);
      const url = asOptionalString(body.url);
      const reactions = sanitizeReactions(body.reactions);
      return buildCardElement({
        x,
        y,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        title: title ?? 'Card',
        ...(subtitle !== undefined ? { subtitle } : {}),
        ...(typeof body.status === 'string' ? { status: body.status as CardStatus } : {}),
        ...(color !== undefined ? { color } : {}),
        ...(node_id !== undefined ? { node_id } : {}),
        ...(metric !== undefined ? { metric } : {}),
        ...(url !== undefined ? { url } : {}),
        ...(updated_ms !== undefined ? { updated_ms } : {}),
        ...(reactions !== undefined ? { reactions } : {}),
        ...(author_label !== undefined ? { author_label } : {}),
        ...(element_id !== undefined ? { element_id } : {}),
      });
    }
    if (block === 'frame') {
      return buildFrameElement({
        x,
        y,
        width: width ?? 760,
        height: height ?? 440,
        title: title ?? 'Frame',
        ...(color !== undefined ? { color } : {}),
        ...(updated_ms !== undefined ? { updated_ms } : {}),
        ...(author_label !== undefined ? { author_label } : {}),
        ...(element_id !== undefined ? { element_id } : {}),
      });
    }
    if (block === 'pin') {
      const target_id = asOptionalString(body.target_id)?.trim() || undefined;
      let rel_x = asFiniteNumber(body.rel_x);
      let rel_y = asFiniteNumber(body.rel_y);
      let pinX = rawX;
      let pinY = rawY;
      if (target_id) {
        const targetEl = store.getElementById(target_id);
        if (targetEl) {
          if (pinX === undefined) {
            const defaultRelX = rel_x ?? targetEl.bounds_width - 14;
            pinX = targetEl.bounds_left + defaultRelX;
          }
          if (pinY === undefined) {
            const defaultRelY = rel_y ?? -14;
            pinY = targetEl.bounds_top + defaultRelY;
          }
          if (rel_x === undefined) rel_x = pinX - targetEl.bounds_left;
          if (rel_y === undefined) rel_y = pinY - targetEl.bounds_top;
        }
      }
      const pinAuthor =
        author_label && author_label.trim().length > 0
          ? author_label
          : store.getInfo().node_label;
      const resolved = asOptionalBoolean(body.resolved);
      const replies = Array.isArray(body.replies) ? sanitizePinReplies(body.replies) : undefined;
      return buildPinElement({
        x: pinX ?? 0,
        y: pinY ?? 0,
        body: asOptionalString(body.body) ?? asOptionalString(body.text) ?? '',
        ...(title !== undefined ? { title } : {}),
        ...(color !== undefined ? { color } : {}),
        ...(target_id !== undefined ? { target_id } : {}),
        ...(rel_x !== undefined ? { rel_x } : {}),
        ...(rel_y !== undefined ? { rel_y } : {}),
        ...(resolved !== undefined ? { resolved } : {}),
        ...(replies !== undefined ? { replies } : {}),
        ...(updated_ms !== undefined ? { updated_ms } : {}),
        author_label: pinAuthor,
        ...(element_id !== undefined ? { element_id } : {}),
      });
    }
    if (block === 'arrow') {
      const from_id = asOptionalString(body.from_id)?.trim() || undefined;
      const to_id = asOptionalString(body.to_id)?.trim() || undefined;
      let from_port = asOptionalPort(body.from_port);
      let to_port = asOptionalPort(body.to_port);
      let x1 = asFiniteNumber(body.x1);
      let y1 = asFiniteNumber(body.y1);
      let x2 = asFiniteNumber(body.x2);
      let y2 = asFiniteNumber(body.y2);

      const fromEl = from_id ? store.getElementById(from_id) : undefined;
      const toEl = to_id ? store.getElementById(to_id) : undefined;
      const needsCoords =
        x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined;
      if (needsCoords && fromEl && toEl) {
        const inferred = inferPorts(fromEl, toEl, from_port, to_port);
        from_port = inferred.fromPort;
        to_port = inferred.toPort;
      }
      if ((x1 === undefined || y1 === undefined) && fromEl) {
        const pt = portCoords(fromEl, from_port ?? 'right');
        x1 = x1 ?? pt.x;
        y1 = y1 ?? pt.y;
      }
      if ((x2 === undefined || y2 === undefined) && toEl) {
        const pt = portCoords(toEl, to_port ?? 'left');
        x2 = x2 ?? pt.x;
        y2 = y2 ?? pt.y;
      }

      const label = asOptionalString(body.label) ?? asOptionalString(body.text);
      const dashed = asOptionalBoolean(body.dashed);
      const sw = asFiniteNumber(body.sw);
      const arrow = asOptionalBoolean(body.arrow);
      return buildArrowElement({
        x1: x1 ?? x,
        y1: y1 ?? y,
        x2: x2 ?? (x1 ?? x) + 120,
        y2: y2 ?? (y1 ?? y),
        ...(from_id !== undefined ? { from_id } : {}),
        ...(from_port !== undefined ? { from_port } : {}),
        ...(to_id !== undefined ? { to_id } : {}),
        ...(to_port !== undefined ? { to_port } : {}),
        ...(label !== undefined ? { label } : {}),
        ...(color !== undefined ? { color } : {}),
        ...(dashed !== undefined ? { dashed } : {}),
        ...(sw !== undefined ? { sw } : {}),
        ...(arrow !== undefined ? { arrow } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(updated_ms !== undefined ? { updated_ms } : {}),
        ...(author_label !== undefined ? { author_label } : {}),
        ...(element_id !== undefined ? { element_id } : {}),
      });
    }
    throw new Error(`Unsupported block type: ${block}`);
  }
  return body as unknown as NewElementInput;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host);
}

/** Refuse requests that another web page could send. The Host check runs first, on every route. */
function isSameOriginRequest(req: Request, url: URL): boolean {
  const origin = req.headers.get('origin');
  return (!origin || origin === url.origin) &&
    req.headers.get('sec-fetch-site') !== 'cross-site';
}

export interface ServerOptions {
  host?: string;
  port?: number;
  invitations?: VectorPlaceInvitations;
}

export function startServer(store: VectorPlaceStore, options: ServerOptions = {}) {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 3100;
  // The API has no authentication, so it is only served to this computer.
  if (!isLoopbackHost(host)) throw new Error('VectorPlace only listens on localhost, 127.0.0.1 or ::1.');

  store.startPolling();

  const server = Bun.serve({
    hostname: host === '[::1]' ? '::1' : host,
    port,
    idleTimeout: 120,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;

      try {
        const invitationPath = path.startsWith('/api/invitations');
        const forbidden = () => {
          const message = invitationPath
            ? 'Open invitations from this VectorPlace window.'
            : 'Open VectorPlace from its own window.';
          return json({ error: { code: 'forbidden', message } }, 403);
        };
        // A name rebound to loopback must not read anything, so every route checks Host.
        if (!isLoopbackHost(url.hostname)) return forbidden();
        // Every route that changes data, the live event stream, and all of invitations.
        if ((req.method !== 'GET' || path === '/api/events' || invitationPath) && !isSameOriginRequest(req, url)) {
          return forbidden();
        }
        if (invitationPath) {
          const invitations = options.invitations;
          if (!invitations) return json({ error: { code: 'unavailable', message: 'People invitations are unavailable.' } }, 503);
          if (req.method === 'GET' && path === '/api/invitations') return json(await invitations.list());
          if (req.method === 'GET' && path === '/api/invitations/status') {
            return json(await invitations.status(url.searchParams.get('operation') ?? ''));
          }
          if (req.method === 'POST' && path === '/api/invitations/inspect') {
            const body = await req.json() as { invitation: string };
            return json(await invitations.inspect(body.invitation));
          }
          if (req.method === 'POST' && path === '/api/invitations/create') {
            const body = await req.json() as { requestId: string; name?: string; databaseId?: string; role?: 'read' | 'submit' | 'write' };
            return json(invitations.create(body), 202);
          }
          if (req.method === 'POST' && path === '/api/invitations/join') {
            const body = await req.json() as { requestId: string; invitation: string; name?: string };
            return json(await invitations.join(body), 202);
          }
          if (req.method === 'POST' && path === '/api/invitations/cancel') {
            const body = await req.json() as { operationId: string };
            return json(await invitations.cancel(body.operationId));
          }
        }
        if (req.method === 'GET' && path === '/api/info') {
          const info = store.getInfo();
          return json({
            version: info.version,
            info,
            config: {
              tile_size: TILE_SIZE,
              max_element_span: MAX_ELEMENT_SPAN,
              max_frame_span: MAX_FRAME_SPAN,
              max_primitives_bytes: MAX_PRIMITIVES_BYTES,
            },
            stamps: STAMP_PRESETS.map((s) => ({
              id: s.id,
              name: s.name,
              width: s.width,
              height: s.height,
              defaultColor: s.defaultColor,
              primitives: s.build(s.defaultColor),
            })),
          });
        }

        if (req.method === 'GET' && path === '/api/elements') {
          const tileParam = url.searchParams.get('tiles');
          if (tileParam) {
            const tiles = tileParam
              .split(',')
              .map((t) => t.trim())
              .filter(Boolean);
            const elements = await store.readTilesDirect(tiles);
            return json({
              elements,
              pending: store.getPendingProposals(),
              info: store.getInfo(),
            });
          }
          return json({
            elements: store.getAllElements(),
            pending: store.getPendingProposals(),
            info: store.getInfo(),
          });
        }

        if (req.method === 'POST' && path === '/api/elements') {
          const body = await req.json();
          const input = normalizeElementPayload(body, store);
          const result = await store.createElement(input);
          return json(result, result.status === 'pending' ? 202 : 201);
        }

        if (req.method === 'PATCH' && path === '/api/elements') {
          const raw = (await req.json()) as Partial<UpdateElementInput>;
          const tile_key = raw.tile_key ?? url.searchParams.get('tile') ?? '';
          const range_key = raw.range_key ?? url.searchParams.get('range') ?? '';
          const result = await store.updateElement({
            ...raw,
            tile_key,
            range_key,
          });
          return json(result, result.status === 'pending' ? 202 : 200);
        }

        if (req.method === 'POST' && path === '/api/elements/batch') {
          const body = (await req.json()) as { elements?: unknown[] };
          if (!body || !Array.isArray(body.elements)) {
            return json(
              { error: { code: 'invalid_request', message: 'elements array is required' } },
              400,
            );
          }
          const items = body.elements.map((entry) => normalizeElementPayload(entry, store));
          const result = await store.createElementsBatch(items);
          return json(result, result.status === 'applied' ? 201 : 202);
        }

        if (req.method === 'PATCH' && path === '/api/elements/batch') {
          const body = (await req.json()) as { updates?: UpdateElementInput[] };
          if (!body || !Array.isArray(body.updates)) {
            return json(
              { error: { code: 'invalid_request', message: 'updates array is required' } },
              400,
            );
          }
          const result = await store.updateElementsBatch(body.updates);
          return json(result, batchResultHttpStatus(result.status, result.errors));
        }

        if (req.method === 'DELETE' && path === '/api/elements/batch') {
          const body = (await req.json()) as { targets?: BatchDeleteTarget[] };
          if (!body || !Array.isArray(body.targets)) {
            return json(
              { error: { code: 'invalid_request', message: 'targets array is required' } },
              400,
            );
          }
          const result = await store.deleteElementsBatch(body.targets);
          return json(result, batchResultHttpStatus(result.status, result.errors));
        }

        if (req.method === 'POST' && path === '/api/import/mermaid') {
          const body = (await req.json()) as {
            source?: string;
            origin_x?: number;
            origin_y?: number;
            frame_title?: string;
            author_label?: string;
          };
          if (!body || typeof body.source !== 'string' || body.source.trim().length === 0) {
            return json(
              { error: { code: 'invalid_request', message: 'Mermaid source text is required' } },
              400,
            );
          }
          const plan = parseAndLayoutMermaid(body.source, {
            originX: asFiniteNumber(body.origin_x),
            originY: asFiniteNumber(body.origin_y),
            frameTitle: asOptionalString(body.frame_title),
            authorLabel: asOptionalString(body.author_label),
          });
          const batchRes = await store.createElementsBatch(plan.elements);
          return json(
            {
              ok: true,
              direction: plan.direction,
              node_count: plan.nodeCount,
              edge_count: plan.edgeCount,
              ...batchRes,
            },
            batchRes.status === 'applied' ? 201 : 202,
          );
        }

        if (req.method === 'GET' && path === '/api/canvases') {
          return json(await store.listCanvases());
        }

        if (req.method === 'POST' && path === '/api/canvases/select') {
          const body = (await req.json()) as { database?: string };
          const result = await store.selectCanvas(String(body?.database ?? ''));
          return json(result);
        }

        if (req.method === 'POST' && path === '/api/canvases/create') {
          const body = (await req.json()) as { name?: string };
          const result = await store.createCanvas(String(body?.name ?? ''));
          return json(result, 201);
        }

        if (req.method === 'POST' && path === '/api/canvases/accept') {
          const body = (await req.json()) as { link?: string; name?: string };
          const result = await store.acceptCanvasLink(
            String(body?.link ?? ''),
            asOptionalString(body?.name),
          );
          return json(result, 201);
        }

        if (req.method === 'GET' && path === '/api/canvases/share') {
          return json(await store.getShareInfo());
        }

        if (req.method === 'POST' && path === '/api/canvases/grant') {
          const body = (await req.json()) as {
            grantee?: string;
            role?: 'read' | 'submit' | 'write';
            period_ms?: number | string;
          };
          const periodMs = asFiniteNumber(body?.period_ms);
          const result = await store.grantMember(
            String(body?.grantee ?? ''),
            body?.role as 'read' | 'submit' | 'write',
            periodMs,
          );
          return json(result);
        }

        if (req.method === 'DELETE' && path === '/api/elements') {
          const tileKey = url.searchParams.get('tile') ?? '';
          const rangeKey = url.searchParams.get('range') ?? '';
          if (!tileKey || !rangeKey) {
            return json({ error: { code: 'invalid_request', message: 'tile and range are required' } }, 400);
          }
          const result = await store.deleteElement(tileKey, rangeKey);
          return json(result, result.status === 'pending' ? 202 : 200);
        }

        if (req.method === 'POST' && path === '/api/sync') {
          const delta = await store.pollOnce(true);
          return json({ ok: true, ...delta, info: store.getInfo() });
        }

        if (req.method === 'POST' && path === '/api/mute') {
          const body = (await req.json()) as { author?: string };
          const result = store.toggleMuteAuthor(String(body.author ?? ''));
          return json(result);
        }

        if (req.method === 'GET' && path === '/api/events') {
          let cleanup: (() => void) | null = null;
          let heartbeat: ReturnType<typeof setInterval> | null = null;

          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const enc = new TextEncoder();
              const send = (ev: CanvasEvent) => {
                controller.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`));
              };

              send({ type: 'status', info: store.getInfo() });
              cleanup = store.subscribe(send);
              heartbeat = setInterval(() => {
                try {
                  controller.enqueue(enc.encode(`: ping ${Date.now()}\n\n`));
                } catch {
                  // Stream closed.
                }
              }, 15_000);
            },
            cancel() {
              if (heartbeat) clearInterval(heartbeat);
              if (cleanup) cleanup();
            },
          });

          return new Response(stream, {
            headers: {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive',
            },
          });
        }

        if (req.method === 'GET') {
          const rel = path === '/' ? 'index.html' : path.replace(/^\/+/, '');
          const target = resolve(PUBLIC_DIR, rel);
          if (!target.startsWith(PUBLIC_DIR) || !existsSync(target)) {
            return new Response('Not found', { status: 404 });
          }
          const mime = MIME[extname(target)] ?? 'application/octet-stream';
          return new Response(readFileSync(target), {
            headers: {
              'Content-Type': mime,
              'Cache-Control': 'no-store',
            },
          });
        }

        return new Response('Method not allowed', { status: 405 });
      } catch (err) {
        return errorResponse(err);
      }
    },
  });

  return server;
}
