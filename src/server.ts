import { existsSync, readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { AppApiError } from '@lastdb/app-sdk';
import {
  buildCardElement,
  buildFrameElement,
  buildStickyElement,
} from './blocks.ts';
import { parseAndLayoutMermaid } from './mermaid.ts';
import {
  MAX_ELEMENT_SPAN,
  MAX_FRAME_SPAN,
  MAX_PRIMITIVES_BYTES,
  STAMP_PRESETS,
  TILE_SIZE,
  type CardStatus,
  type NewElementInput,
} from './model.ts';
import type { CanvasEvent, UpdateElementInput, VectorPlaceStore } from './store.ts';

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
          reason: err.reason,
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

function normalizeElementPayload(raw: unknown): NewElementInput {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Element payload must be a JSON object.');
  }
  const body = raw as Record<string, unknown>;
  if (body.block !== undefined) {
    const block = String(body.block);
    const x = asFiniteNumber(body.x) ?? asFiniteNumber(body.bounds_left) ?? 0;
    const y = asFiniteNumber(body.y) ?? asFiniteNumber(body.bounds_top) ?? 0;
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

    if (block === 'sticky') {
      return buildStickyElement({
        x,
        y,
        ...(width !== undefined ? { width } : {}),
        body: asOptionalString(body.body) ?? asOptionalString(body.text) ?? '',
        ...(title !== undefined ? { title } : {}),
        ...(color !== undefined ? { color } : {}),
        ...(author_label !== undefined ? { author_label } : {}),
      });
    }
    if (block === 'card') {
      const subtitle = asOptionalString(body.subtitle) ?? asOptionalString(body.body);
      const node_id = asOptionalString(body.node_id);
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
        ...(author_label !== undefined ? { author_label } : {}),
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
        ...(author_label !== undefined ? { author_label } : {}),
      });
    }
    throw new Error(`Unsupported block type: ${block}`);
  }
  return body as unknown as NewElementInput;
}

export interface ServerOptions {
  host?: string;
  port?: number;
}

export function startServer(store: VectorPlaceStore, options: ServerOptions = {}) {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 3100;

  store.startPolling();

  const server = Bun.serve({
    hostname: host,
    port,
    idleTimeout: 120,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;

      try {
        if (req.method === 'GET' && path === '/api/info') {
          return json({
            info: store.getInfo(),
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
          const input = normalizeElementPayload(body);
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
          const items = body.elements.map((entry) => normalizeElementPayload(entry));
          const result = await store.createElementsBatch(items);
          return json(result, result.status === 'applied' ? 201 : 202);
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
