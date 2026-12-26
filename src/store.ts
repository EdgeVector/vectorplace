import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AppApiError,
  connectApp,
  resolveSocketPath,
  TransportError,
  type ChangesReply,
  type ChangesRequest,
  type DatabasesSchema,
  type DatabasesGrantMember,
  type DatabasesGrantReply,
  type DatabasesGrantsReply,
  type DatabasesListItem,
  type DatabasesMay,
  type AppClient,
  type ReadItem,
  type ReadResult,
  type WriteCreate,
  type WriteDelete,
  type WriteItem,
} from '@lastdb/app-sdk';
import manifest from '../lastdb-app.json';
import { writePrivateJson } from './local-state.ts';
import { updateBlockPrimitives } from './blocks.ts';
import {
  APP_ID,
  buildElementRecord,
  ELEMENT_SCHEMA,
  makeRangeKey,
  parseElementRecord,
  tileKeyFromWorld,
  validateNewElement,
  type CanvasElement,
  type CardStatus,
  type NewElementInput,
  type PortSide,
  type VectorPrimitive,
} from './model.ts';

export type NodeRole = 'owner' | 'write' | 'submit' | 'read' | 'unknown';

export interface PendingProposal {
  mutation_id: string;
  submission_sequence: number;
  created_at_ms: number;
  status: 'pending' | 'published' | 'not_accepted' | 'unknown';
  action: 'create' | 'replace' | 'delete';
  element: CanvasElement;
}

export interface BlockPatch {
  title?: string;
  subtitle?: string;
  body?: string;
  status?: CardStatus;
  color?: string;
  text?: string;
  metric?: string;
  url?: string;
  updated_ms?: number;
  reactions?: Record<string, number>;
  add_reaction?: string;
  resolved?: boolean;
  add_reply?: { author?: string; key?: string; text: string };
  from_id?: string;
  from_port?: PortSide;
  to_id?: string;
  to_port?: PortSide;
  label?: string;
  dashed?: boolean;
  target_id?: string;
  rel_x?: number;
  rel_y?: number;
}

export interface UpdateElementInput {
  tile_key: string;
  range_key: string;
  bounds_left?: number;
  bounds_top?: number;
  bounds_width?: number;
  bounds_height?: number;
  element_title?: string;
  primitives?: VectorPrimitive[];
  block_patch?: BlockPatch;
}

export interface UpdateElementResult {
  status: 'applied' | 'pending';
  element: CanvasElement;
  mutation_id?: string;
  submission_sequence?: number;
  moved_from?: { tile_key: string; range_key: string };
}

export interface BatchCreateResult {
  applied: CanvasElement[];
  pending: Array<{ mutation_id: string; element: CanvasElement }>;
  status: 'applied' | 'pending' | 'partial';
}

export interface BatchErrorItem {
  index: number;
  tile_key: string;
  range_key: string;
  code: string;
  reason?: string;
  message: string;
  status?: number;
  latest?: CanvasElement | null;
}

export interface BatchMoveRecord {
  from: { tile_key: string; range_key: string };
  to: { tile_key: string; range_key: string };
}

export interface BatchUpdateResult {
  status: 'applied' | 'pending' | 'partial' | 'refused';
  updated: CanvasElement[];
  pending: Array<{
    mutation_id: string;
    submission_sequence?: number;
    element: CanvasElement;
  }>;
  moved: BatchMoveRecord[];
  errors: BatchErrorItem[];
}

export interface BatchDeleteTarget {
  tile_key: string;
  range_key: string;
}

export interface BatchDeleteResult {
  status: 'applied' | 'pending' | 'partial' | 'refused';
  deleted: Array<{ tile_key: string; range_key: string }>;
  pending: Array<{
    mutation_id: string;
    tile_key: string;
    range_key: string;
    element?: CanvasElement;
  }>;
  errors: BatchErrorItem[];
}

export interface CanvasSummary {
  id: string;
  name: string;
  role: NodeRole;
  default: boolean;
  may: DatabasesMay;
}

export interface CanvasListResult {
  active_id: string;
  user_hash: string;
  canvases: CanvasSummary[];
}

export interface NormalizedGrantMember extends DatabasesGrantMember {
  grantee: string;
  expires_at_ms: number;
}

export interface CanvasShareInfo {
  database_id: string;
  database_name: string;
  role: NodeRole;
  may: DatabasesMay;
  share_link: string | null;
  link: string | null;
  share_error: string | null;
  share_error_code: string | null;
  grants: (Omit<DatabasesGrantsReply, 'members'> & { members: NormalizedGrantMember[] }) | null;
  members: NormalizedGrantMember[];
  any_read: boolean;
  grants_error: string | null;
  grants_error_code: string | null;
}

export interface NodeInfo {
  app_id: string;
  version: string;
  database_id: string;
  database_name: string;
  user_hash: string;
  role: NodeRole;
  may: DatabasesMay;
  node_label: string;
  connection_state: 'ready' | 'waiting_schema' | 'reconnecting' | 'error';
  last_error: string | null;
  changes_head: number;
  last_sync_at_ms: number;
  last_sync_duration_ms: number;
  element_count: number;
  tile_count: number;
  pending_count: number;
  muted_authors: string[];
}

export type CanvasEvent =
  | {
      type: 'delta';
      upserted: CanvasElement[];
      deleted: Array<{ tile_key: string; range_key: string }>;
      head: number;
      sync_ms: number;
    }
  | {
      type: 'reset';
      elements: CanvasElement[];
      head: number;
    }
  | {
      type: 'proposal';
      proposal: PendingProposal;
      latency_ms?: number;
    }
  | {
      type: 'status';
      info: NodeInfo;
    };

export interface StoreOptions {
  socketPath?: string;
  database?: string;
  nodeLabel?: string;
  appDataDir?: string;
  pollIntervalMs?: number;
}

function keyComposite(tileKey: string, rangeKey: string): string {
  return `${tileKey}\u0000${rangeKey}`;
}

function defaultMay(): DatabasesMay {
  return {
    attach_files: false,
    cleanup: false,
    grant: false,
    propose: false,
    read: false,
    snapshot: false,
    write: false,
  };
}

const DATABASE_META_INTERVAL_MS = 3000;
const PROPOSAL_CHECK_CONCURRENCY = 8;

function isCanvasSchema(schema: { name?: unknown; schema_name?: unknown; owner_app_id?: unknown }): boolean {
  const name = String(schema.name ?? schema.schema_name ?? '');
  if (schema.owner_app_id !== undefined && schema.owner_app_id !== null) {
    return schema.owner_app_id === APP_ID && (name === 'Element' || name === ELEMENT_SCHEMA);
  }
  // Older metadata can use a canonical name, but a bare name proves no owner.
  return name === ELEMENT_SCHEMA;
}

/** A refusal, or one failed read item, with the code `schema_absent`. */
function isSchemaAbsent(value: unknown): boolean {
  if (value instanceof AppApiError) return value.code === 'schema_absent';
  if (typeof value !== 'object' || value === null || !('error' in value)) return false;
  return (value as ReadResult & { error: { code: string } }).error.code === 'schema_absent';
}

/** A refusal the node lifts later (busy, upgrading, ...); the client already retried it. */
function isRetryable(err: unknown): err is AppApiError {
  return err instanceof AppApiError && err.retryable;
}

export class VectorPlaceStore {
  private db!: AppClient;
  private socketPath: string;
  private databaseSelector?: string;
  private databaseId = '';
  private databaseName = 'personal';
  private userHash = '';
  private role: NodeRole = 'unknown';
  private may: DatabasesMay = defaultMay();
  private nodeLabel: string;
  private appDataDir: string;
  private pollIntervalMs: number;

  private connectionState: NodeInfo['connection_state'] = 'reconnecting';
  private lastError: string | null = null;
  private changesId = '';
  private changesCursor = 0;
  private lastSyncAtMs = 0;
  private lastSyncDurationMs = 0;
  private databaseMetaAtMs = 0;

  private elements = new Map<string, CanvasElement>();
  private tileToKeys = new Map<string, Set<string>>();
  private pendingProposals = new Map<string, PendingProposal>();
  private mutedAuthors = new Set<string>();
  private listeners = new Set<(ev: CanvasEvent) => void>();

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private switchEpoch = 0;
  private lastCreatedMs = 0;

  constructor(options: StoreOptions = {}) {
    this.socketPath =
      options.socketPath ??
      process.env.LASTDB_SOCKET_PATH ??
      '';
    this.databaseSelector =
      options.database ??
      (process.env.LASTDB_DEV_DATABASE_ID && process.env.LASTDB_DEV_DATABASE_ID.length > 0
        ? process.env.LASTDB_DEV_DATABASE_ID
        : undefined);
    this.nodeLabel = options.nodeLabel ?? process.env.VECTORPLACE_LABEL ?? '';
    this.appDataDir =
      options.appDataDir ??
      process.env.LASTDB_APP_DATA ??
      join(process.cwd(), '.vectorplace-data');
    this.pollIntervalMs = options.pollIntervalMs ?? 750;
  }

  async init(): Promise<void> {
    this.loadMutedAuthors();

    // The socket: the explicit path, else LASTDB_SOCKET_PATH, else the owner socket in LASTDB_HOME
    // (the SDK resolves the last two).
    this.db = connectApp({ appId: APP_ID, socketPath: this.socketPath || resolveSocketPath() });
    this.socketPath = this.db.socketPath;
    this.userHash = (await this.db.checkVersion()).signer;

    await this.refreshDatabaseMeta();
    await this.ensureSchemaIfOwner();
    await this.rebuildIndex();
  }

  private get muteFilePath(): string {
    return join(this.appDataDir, 'muted-authors.json');
  }

  private loadMutedAuthors(): void {
    try {
      if (existsSync(this.muteFilePath)) {
        const parsed = JSON.parse(readFileSync(this.muteFilePath, 'utf8'));
        if (Array.isArray(parsed)) {
          this.mutedAuthors = new Set(parsed.filter((v): v is string => typeof v === 'string' && v.length > 0));
        }
      }
    } catch {
      this.mutedAuthors = new Set();
    }
  }

  private saveMutedAuthors(): void {
    try {
      mkdirSync(this.appDataDir, { recursive: true });
      writeFileSync(this.muteFilePath, JSON.stringify([...this.mutedAuthors], null, 2));
    } catch {
      // Non-fatal if data dir is read-only.
    }
  }

  toggleMuteAuthor(authorKey: string): { muted: boolean; muted_authors: string[] } {
    const clean = authorKey.trim();
    if (!clean) {
      return { muted: false, muted_authors: [...this.mutedAuthors] };
    }
    let muted: boolean;
    if (this.mutedAuthors.has(clean)) {
      this.mutedAuthors.delete(clean);
      muted = false;
    } else {
      this.mutedAuthors.add(clean);
      muted = true;
    }
    this.saveMutedAuthors();
    this.emit({ type: 'status', info: this.getInfo() });
    return { muted, muted_authors: [...this.mutedAuthors] };
  }

  getInfo(): NodeInfo {
    return {
      app_id: APP_ID,
      version: manifest.version,
      database_id: this.databaseId || this.databaseSelector || 'personal',
      database_name: this.databaseName,
      user_hash: this.userHash,
      role: this.role,
      may: this.may,
      node_label: this.nodeLabel || this.defaultLabelForRole(),
      connection_state: this.connectionState,
      last_error: this.lastError,
      changes_head: this.changesCursor,
      last_sync_at_ms: this.lastSyncAtMs,
      last_sync_duration_ms: this.lastSyncDurationMs,
      element_count: this.elements.size,
      tile_count: this.tileToKeys.size,
      pending_count: this.pendingProposals.size,
      muted_authors: [...this.mutedAuthors],
    };
  }

  getRuntimePaths(): { home: string; appData: string } {
    const home = process.env.LASTDB_HOME;
    if (!home) throw new Error('People invitations need a LastDB launcher that supplies the selected home.');
    return { home, appData: this.appDataDir };
  }

  private canvasLabelPaths(databaseId: string): string[] {
    if (!/^[0-9a-f]{64}$/.test(databaseId) || !this.userHash) throw new Error('Canvas identity is unavailable.');
    const path = (scope: string) => join(this.appDataDir, 'canvas-labels',
      createHash('sha256').update(scope).digest('hex'), `${databaseId}.json`);
    const identity = path(`identity:${this.userHash}`);
    // Current launchers identify the selected home. Older runtimes can still
    // keep local-only labels by identity; read that file after an upgrade too.
    const home = process.env.LASTDB_HOME;
    return home ? [path(`home:${home}`), identity] : [identity];
  }

  private canvasLabel(databaseId: string, fallback: string): string {
    let paths: string[];
    try { paths = this.canvasLabelPaths(databaseId); } catch { return fallback; }
    for (const path of paths) {
      try {
        const value = JSON.parse(readFileSync(path, 'utf8'));
        if (typeof value.name === 'string' && value.name.trim() && value.name.length <= 128) return value.name;
      } catch { /* Older canvases use their native name until a local label is saved. */ }
    }
    return fallback;
  }

  rememberCanvasName(databaseId: string, name: string): void {
    const label = name.trim();
    if (!label || label.length > 128) throw new Error('Use a canvas name of 1 to 128 characters.');
    if (this.canvasLabel(databaseId, '') !== label) writePrivateJson(this.canvasLabelPaths(databaseId)[0]!, { name: label });
    if (this.databaseId === databaseId) this.databaseName = label;
  }

  private defaultLabelForRole(): string {
    switch (this.role) {
      case 'owner':
        return 'Owner';
      case 'write':
        return 'Writer';
      case 'submit':
        return 'Contributor';
      case 'read':
        return 'Spectator';
      default:
        return 'Node';
    }
  }

  private roleFromDatabaseItem(item: DatabasesListItem): NodeRole {
    const may = item.may;
    if (may?.grant) return 'owner';
    if (may?.write || item.role === 'write') return 'write';
    if (may?.propose || item.role === 'submit') return 'submit';
    if (may?.read || item.role === 'read') return 'read';
    return 'unknown';
  }

  async refreshDatabaseMeta(): Promise<boolean> {
    this.databaseMetaAtMs = Date.now();
    const previousRole = this.role;
    const previousMay = JSON.stringify(this.may);
    try {
      const reply = await this.db.databasesListAction({ action: 'list' });
      const dbs = reply.databases ?? [];

      let matched: DatabasesListItem | undefined;
      if (this.databaseSelector) {
        matched = dbs.find(
          (item) =>
            String(item.id ?? '') === this.databaseSelector ||
            String(item.name ?? '') === this.databaseSelector,
        );
      }
      if (!matched) {
        matched = dbs.find((item) => item.default === true) ?? dbs[0];
      }

      if (matched) {
        this.databaseId = String(matched.id ?? this.databaseSelector ?? 'personal');
        this.databaseName = this.canvasLabel(this.databaseId,
          String(matched.name ?? (matched.default ? 'Personal' : this.databaseId.slice(0, 12))));
        this.may = matched.may ?? defaultMay();
        this.role = this.roleFromDatabaseItem(matched);
      }
      return this.role !== previousRole || JSON.stringify(this.may) !== previousMay;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return false;
    }
  }

  async ensureSchemaIfOwner(): Promise<boolean> {
    if (!this.databaseSelector && this.connectionState !== 'waiting_schema') return true;
    try {
      const list = await this.db.databasesSchemasAction({
        action: 'schemas',
        ...(this.databaseSelector ? { database: this.databaseSelector } : {}),
      });
      const hasElement = (list.schemas ?? []).some(isCanvasSchema);
      if (hasElement) return true;

      if (!this.may.grant) {
        this.connectionState = 'waiting_schema';
        this.lastError = 'Waiting for canvas owner to declare vectorplace/Element schema on this shared database.';
        return false;
      }

      await this.declareCanvasSchema(this.databaseSelector);
      return true;
    } catch (err) {
      // Schema may already exist or owner may prepare via `lastdb --db ... app prepare`.
      this.lastError = err instanceof Error ? err.message : String(err);
      return false;
    }
  }

  private async declareCanvasSchema(database?: string): Promise<void> {
    const declarePayload = manifest.schemas[0] as DatabasesSchema;

    await this.db.databasesDeclareSchemaAction({
      action: 'declare_schema',
      app_id: APP_ID,
      ...(database ? { database } : {}),
      schema: declarePayload,
    });
  }

  private async fetchChanges(options: {
    after: number;
    limit: number;
    refresh?: boolean;
  }): Promise<ChangesReply> {
    const request: ChangesRequest = {
      after: options.after,
      limit: options.limit,
      schemas: [ELEMENT_SCHEMA],
      ...(this.databaseSelector ? { database: this.databaseSelector } : {}),
      ...(options.refresh ? { refresh: true } : {}),
    };
    return await this.db.changes(request);
  }

  private indexPut(el: CanvasElement): void {
    const k = keyComposite(el.tile_key, el.range_key);
    this.elements.set(k, el);
    let set = this.tileToKeys.get(el.tile_key);
    if (!set) {
      set = new Set();
      this.tileToKeys.set(el.tile_key, set);
    }
    set.add(k);
  }

  private indexDelete(tileKey: string, rangeKey: string): boolean {
    const k = keyComposite(tileKey, rangeKey);
    const existed = this.elements.delete(k);
    const set = this.tileToKeys.get(tileKey);
    if (set) {
      set.delete(k);
      if (set.size === 0) {
        this.tileToKeys.delete(tileKey);
      }
    }
    return existed;
  }

  async rebuildIndex(): Promise<CanvasElement[]> {
    const startMs = Date.now();
    try {
      const headReply = await this.fetchChanges({ after: 0, limit: 0 });

      const keys: Array<{ hash: string; range: string }> = [];
      let cursor: string | undefined;
      while (true) {
        const readItem: ReadItem = {
          schema: ELEMENT_SCHEMA,
          kind: 'key_list',
          limit: 1000,
          ...(this.databaseSelector ? { database: this.databaseSelector } : {}),
          ...(cursor ? { cursor } : {}),
        };
        const {
          results: [page],
        } = await this.db.read({ reads: [readItem] });
        if (!page) throw new Error('Incomplete schema key list.');
        if (page.kind === 'error') {
          if (isSchemaAbsent(page)) {
            this.connectionState = 'waiting_schema';
            this.lastError = page.error.message;
            return [];
          }
          throw new Error(`${page.error.code}: ${page.error.message}`);
        }
        if (page.kind === 'keys') {
          for (const k of page.keys) {
            if (!k.hash || !k.range) throw new Error('Invalid canvas primary key.');
            keys.push({ hash: k.hash, range: k.range });
          }
          if (!page.next_cursor) break;
          cursor = page.next_cursor;
        } else {
          throw new Error('Unexpected schema key list result.');
        }
      }

      const loaded = await this.batchFetchKeys(keys);

      this.elements.clear();
      this.tileToKeys.clear();
      for (const el of loaded) {
        this.indexPut(el);
      }

      this.changesId = headReply.id;
      this.changesCursor = headReply.head;
      this.connectionState = 'ready';
      this.lastError = null;
      this.lastSyncAtMs = Date.now();
      this.lastSyncDurationMs = Date.now() - startMs;

      return this.getAllElements();
    } catch (err) {
      if (isSchemaAbsent(err)) {
        this.connectionState = 'waiting_schema';
        this.lastError = 'Waiting for canvas owner to initialize schema on this database.';
        return [];
      }
      if (isRetryable(err) || err instanceof TransportError) {
        this.connectionState = 'reconnecting';
        this.lastError = err.message;
        return [];
      }
      this.connectionState = 'error';
      this.lastError = err instanceof Error ? err.message : String(err);
      return [];
    }
  }

  private async batchFetchKeys(
    keys: Array<{ hash: string; range: string }>,
  ): Promise<CanvasElement[]> {
    if (keys.length === 0) return [];
    const results: CanvasElement[] = [];

    const reads: ReadItem[] = keys.map((k) => ({
      kind: 'key',
      schema: ELEMENT_SCHEMA,
      key: { hash: k.hash, range: k.range },
      ...(this.databaseSelector ? { database: this.databaseSelector } : {}),
    }));
    const { results: reply } = await this.db.read({ reads });
    if (reply.length !== reads.length) throw new Error('Incomplete key read.');
    for (const item of reply) {
      if (item.kind === 'error') throw new Error(`${item.error.code}: ${item.error.message}`);
      if (item.kind !== 'records') throw new Error('Unexpected key read result.');
      for (const rec of item.records) {
        const parsed = parseElementRecord(rec);
        if (parsed) results.push(parsed);
      }
    }
    return results;
  }

  async readTilesDirect(tileKeys: string[]): Promise<CanvasElement[]> {
    const unique = [...new Set(tileKeys)];
    if (unique.length === 0) return [];
    const out: CanvasElement[] = [];

    // Range cursors are scoped to one tile hash. Keep every page before
    // reporting a tile as loaded.
    let pending = unique.map((hash) => ({ hash, cursor: undefined as string | undefined }));
    while (pending.length > 0) {
      const batch: ReadItem[] = pending.map(({ hash, cursor }) => ({
        kind: 'range',
        schema: ELEMENT_SCHEMA,
        range: { kind: 'all', hash },
        limit: 1000,
        ...(cursor ? { cursor } : {}),
        ...(this.databaseSelector ? { database: this.databaseSelector } : {}),
      }));
      const { results } = await this.db.read({ reads: batch });
      if (results.length !== pending.length) throw new Error('Incomplete tile read.');
      const next: typeof pending = [];
      for (const [index, page] of results.entries()) {
        if (page.kind === 'error') throw new Error(`${page.error.code}: ${page.error.message}`);
        if (page.kind !== 'records') throw new Error('Unexpected tile read result.');
        for (const rec of page.records) {
          const parsed = parseElementRecord(rec);
          if (parsed) out.push(parsed);
        }
        if (page.next_cursor) next.push({ hash: pending[index]!.hash, cursor: page.next_cursor });
      }
      pending = next;
    }
    for (const element of out) this.indexPut(element);
    out.sort((a, b) => a.created_ms - b.created_ms || a.range_key.localeCompare(b.range_key));
    return out;
  }

  getAllElements(): CanvasElement[] {
    const all = [...this.elements.values()];
    all.sort((a, b) => a.created_ms - b.created_ms || a.range_key.localeCompare(b.range_key));
    return all;
  }

  getElementById(elementId: string): CanvasElement | undefined {
    const clean = elementId.trim();
    if (!clean) return undefined;
    for (const el of this.elements.values()) {
      if (el.element_id === clean) return el;
    }
    return undefined;
  }

  getPendingProposals(): PendingProposal[] {
    return [...this.pendingProposals.values()];
  }

  async createElement(input: NewElementInput): Promise<{
    status: 'applied' | 'pending';
    element: CanvasElement;
    mutation_id?: string;
    submission_sequence?: number;
  }> {
    if (this.connectionState === 'waiting_schema') {
      await this.ensureSchemaIfOwner();
    }

    const valid = validateNewElement(input);
    const created_ms = Math.max(Date.now(), this.lastCreatedMs + 1);
    this.lastCreatedMs = created_ms;
    const element_id = valid.element_id ?? randomUUID().slice(0, 12);
    const tile_key = tileKeyFromWorld(valid.bounds_left, valid.bounds_top);
    const range_key = makeRangeKey(created_ms, element_id);
    const author_label = valid.author_label || this.nodeLabel || this.defaultLabelForRole();

    const record = buildElementRecord({
      element_id,
      tile_key,
      range_key,
      element_kind: valid.element_kind,
      element_title: valid.element_title,
      bounds_left: valid.bounds_left,
      bounds_top: valid.bounds_top,
      bounds_width: valid.bounds_width,
      bounds_height: valid.bounds_height,
      primitives_json: valid.primitives_json,
      author_label,
      created_ms,
    });

    const idempotencyKey = randomUUID();
    const writeRes = await this.db.write(
      {
        ...(this.databaseSelector ? { database: this.databaseSelector } : {}),
        mutations: [
          {
            schema: ELEMENT_SCHEMA,
            op: 'create',
            key: { hash: tile_key, range: range_key },
            record,
          },
        ],
      },
      { idempotencyKey },
    );

    const byte_size = Buffer.byteLength(JSON.stringify(record), 'utf8');

    if (writeRes.status === 'applied') {
      let element: CanvasElement | null = null;
      try {
        const {
          results: [readBack],
        } = await this.db.read({
          reads: [
            {
              kind: 'key',
              schema: ELEMENT_SCHEMA,
              key: { hash: tile_key, range: range_key },
              ...(this.databaseSelector ? { database: this.databaseSelector } : {}),
            },
          ],
        });
        if (readBack && 'records' in readBack && readBack.records[0]) {
          element = parseElementRecord(readBack.records[0]);
        }
      } catch {
        // Fallback to local construct below.
      }
      if (!element) {
        const revision = writeRes.revisions[0] ?? '';
        element = {
          element_id,
          tile_key,
          range_key,
          element_kind: valid.element_kind,
          element_title: valid.element_title,
          bounds_left: valid.bounds_left,
          bounds_top: valid.bounds_top,
          bounds_width: valid.bounds_width,
          bounds_height: valid.bounds_height,
          primitives: valid.primitives,
          author_label,
          created_ms,
          revision,
          created_by: this.userHash,
          updated_by: this.userHash,
          byte_size,
        };
      }
      this.indexPut(element);
      this.emit({
        type: 'delta',
        upserted: [element],
        deleted: [],
        head: this.changesCursor,
        sync_ms: 0,
      });
      return { status: 'applied', element };
    }

    const optimistic: CanvasElement = {
      element_id,
      tile_key,
      range_key,
      element_kind: valid.element_kind,
      element_title: valid.element_title,
      bounds_left: valid.bounds_left,
      bounds_top: valid.bounds_top,
      bounds_width: valid.bounds_width,
      bounds_height: valid.bounds_height,
      primitives: valid.primitives,
      author_label,
      created_ms,
      revision: 'pending',
      created_by: this.userHash,
      updated_by: this.userHash,
      byte_size,
    };

    const proposal: PendingProposal = {
      mutation_id: writeRes.mutation_id,
      submission_sequence: writeRes.submission_seq,
      created_at_ms: Date.now(),
      status: 'pending',
      action: 'create',
      element: optimistic,
    };
    this.pendingProposals.set(proposal.mutation_id, proposal);
    this.emit({ type: 'proposal', proposal });
    this.emit({ type: 'status', info: this.getInfo() });

    return {
      status: 'pending',
      element: optimistic,
      mutation_id: writeRes.mutation_id,
      submission_sequence: writeRes.submission_seq,
    };
  }

  private async readSingleElement(tileKey: string, rangeKey: string): Promise<CanvasElement | null> {
    const {
      results: [page],
    } = await this.db.read({
      reads: [
        {
          kind: 'key',
          schema: ELEMENT_SCHEMA,
          key: { hash: tileKey, range: rangeKey },
          ...(this.databaseSelector ? { database: this.databaseSelector } : {}),
        },
      ],
    });
    if (!page) throw new Error('Incomplete element read.');
    if (page.kind === 'error') throw new Error(`${page.error.code}: ${page.error.message}`);
    if (page.kind !== 'records') throw new Error('Unexpected element read result.');
    return page.records[0] ? parseElementRecord(page.records[0]) : null;
  }

  private async refreshOnConflict(tileKey: string, rangeKey: string, err: AppApiError): Promise<void> {
    try {
      const fresh = await this.readSingleElement(tileKey, rangeKey);
      if (fresh) {
        this.indexPut(fresh);
        this.emit({
          type: 'delta',
          upserted: [fresh],
          deleted: [],
          head: this.changesCursor,
          sync_ms: 0,
        });
        (err as AppApiError & { latest?: CanvasElement | null }).latest = fresh;
      } else if (err.error.reason === 'absent') {
        if (this.indexDelete(tileKey, rangeKey)) {
          this.emit({
            type: 'delta',
            upserted: [],
            deleted: [{ tile_key: tileKey, range_key: rangeKey }],
            head: this.changesCursor,
            sync_ms: 0,
          });
        }
        (err as AppApiError & { latest?: CanvasElement | null }).latest = null;
      }
    } catch {
      // Best-effort refresh; original conflict error is still thrown.
    }
  }

  private normalizeBlockPatch(
    patch?: BlockPatch,
  ): (Omit<BlockPatch, 'add_reply'> & { add_reply?: { author: string; key?: string; text: string } }) | undefined {
    if (!patch) return undefined;
    if (!patch.add_reply) {
      const { add_reply: _none, ...rest } = patch;
      return rest;
    }
    const rawReply = patch.add_reply;
    const text = typeof rawReply.text === 'string' ? rawReply.text.trim() : '';
    if (!text) {
      const { add_reply: _ignored, ...rest } = patch;
      return rest;
    }
    const author =
      typeof rawReply.author === 'string' && rawReply.author.trim().length > 0
        ? rawReply.author.trim()
        : this.nodeLabel || this.defaultLabelForRole();
    const key =
      typeof rawReply.key === 'string' && rawReply.key.trim().length > 0
        ? rawReply.key.trim()
        : this.userHash;
    return {
      ...patch,
      add_reply: {
        author,
        key,
        text,
      },
    };
  }

  private prepareElementUpdate(existing: CanvasElement, input: UpdateElementInput): {
    valid: ReturnType<typeof validateNewElement>;
    newTile: string;
  } {
    let nextPrimitives = input.primitives ?? existing.primitives;
    let nextTitle = input.element_title ?? existing.element_title;
    let nextWidth = input.bounds_width ?? existing.bounds_width;
    let nextHeight = input.bounds_height ?? existing.bounds_height;

    const isBlockKind =
      existing.element_kind === 'sticky' ||
      existing.element_kind === 'card' ||
      existing.element_kind === 'frame' ||
      existing.element_kind === 'pin';
    const isBlockResize =
      isBlockKind &&
      input.primitives === undefined &&
      (input.bounds_width !== undefined || input.bounds_height !== undefined);

    const normalizedPatch = this.normalizeBlockPatch(input.block_patch);

    if (normalizedPatch || isBlockResize) {
      const patched = updateBlockPrimitives(
        existing.element_kind,
        existing.primitives,
        nextWidth,
        nextHeight,
        normalizedPatch ?? {},
      );
      if (input.primitives === undefined) {
        nextPrimitives = patched.primitives;
      }
      if (input.element_title === undefined && patched.element_title !== undefined) {
        nextTitle = patched.element_title;
      }
      if (patched.bounds_width !== undefined) {
        nextWidth = patched.bounds_width;
      }
      if (patched.bounds_height !== undefined) {
        nextHeight = patched.bounds_height;
      }
    }

    const nextLeft = input.bounds_left ?? existing.bounds_left;
    const nextTop = input.bounds_top ?? existing.bounds_top;

    const valid = validateNewElement({
      element_kind: existing.element_kind,
      element_title: nextTitle,
      bounds_left: nextLeft,
      bounds_top: nextTop,
      bounds_width: nextWidth,
      bounds_height: nextHeight,
      primitives: nextPrimitives,
      author_label: existing.author_label,
    });

    const newTile = tileKeyFromWorld(valid.bounds_left, valid.bounds_top);
    return { valid, newTile };
  }

  private toBatchError(
    index: number,
    tileKey: string,
    rangeKey: string,
    err: unknown,
  ): BatchErrorItem {
    if (err instanceof AppApiError) {
      const latest = (err as AppApiError & { latest?: CanvasElement | null }).latest;
      return {
        index,
        tile_key: tileKey,
        range_key: rangeKey,
        code: err.code,
        ...(err.error.reason ? { reason: err.error.reason } : {}),
        message: err.message,
        status: err.status,
        ...(latest !== undefined ? { latest } : {}),
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    const isNotFound = message.toLowerCase().includes('not found');
    return {
      index,
      tile_key: tileKey,
      range_key: rangeKey,
      code: isNotFound ? 'not_found' : 'invalid_request',
      message,
      status: isNotFound ? 404 : 400,
    };
  }

  private computeBatchStatus(
    appliedCount: number,
    pendingCount: number,
    errorCount: number,
  ): 'applied' | 'pending' | 'partial' | 'refused' {
    if (appliedCount === 0 && pendingCount === 0 && errorCount > 0) return 'refused';
    if (errorCount > 0) return 'partial';
    if (pendingCount === 0) return 'applied';
    if (appliedCount === 0) return 'pending';
    return 'partial';
  }

  async updateElement(input: UpdateElementInput): Promise<UpdateElementResult> {
    if (this.connectionState === 'waiting_schema') {
      await this.ensureSchemaIfOwner();
    }

    const tileKey = String(input.tile_key ?? '').trim();
    const rangeKey = String(input.range_key ?? '').trim();
    if (!tileKey || !rangeKey) {
      throw new Error('tile_key and range_key are required');
    }

    let existing = this.elements.get(keyComposite(tileKey, rangeKey)) ?? null;
    if (!existing) {
      existing = await this.readSingleElement(tileKey, rangeKey);
      if (existing) {
        this.indexPut(existing);
      }
    }
    if (!existing) {
      throw new Error(`Element not found on this node (${tileKey} / ${rangeKey}).`);
    }

    const { valid, newTile } = this.prepareElementUpdate(existing, input);
    const shouldCrossTileMove =
      newTile !== existing.tile_key && this.may.write && this.role !== 'submit';

    if (shouldCrossTileMove) {
      const nextRecord = buildElementRecord({
        element_id: existing.element_id,
        tile_key: newTile,
        range_key: existing.range_key,
        element_kind: valid.element_kind,
        element_title: valid.element_title,
        bounds_left: valid.bounds_left,
        bounds_top: valid.bounds_top,
        bounds_width: valid.bounds_width,
        bounds_height: valid.bounds_height,
        primitives_json: valid.primitives_json,
        author_label: existing.author_label,
        created_ms: existing.created_ms,
      });

      const mutations: WriteItem[] = [
        {
          schema: ELEMENT_SCHEMA,
          op: 'delete',
          key: { hash: existing.tile_key, range: existing.range_key },
          revision: existing.revision,
        },
        {
          schema: ELEMENT_SCHEMA,
          op: 'create',
          key: { hash: newTile, range: existing.range_key },
          record: nextRecord,
        },
      ];

      let writeRes;
      try {
        writeRes = await this.db.write({ ...(this.databaseSelector ? { database: this.databaseSelector } : {}), mutations }, { idempotencyKey: randomUUID() });
      } catch (err) {
        if (err instanceof AppApiError && err.code === 'conflict') {
          await this.refreshOnConflict(existing.tile_key, existing.range_key, err);
        }
        throw err;
      }

      const byte_size = Buffer.byteLength(JSON.stringify(nextRecord), 'utf8');
      let newElement: CanvasElement | null = null;
      try {
        newElement = await this.readSingleElement(newTile, existing.range_key);
      } catch {
        // Fallback to local construct below.
      }
      if (!newElement) {
        const revision = writeRes.status === 'applied' ? (writeRes.revisions[1] ?? '') : '';
        newElement = {
          element_id: existing.element_id,
          tile_key: newTile,
          range_key: existing.range_key,
          element_kind: valid.element_kind,
          element_title: valid.element_title,
          bounds_left: valid.bounds_left,
          bounds_top: valid.bounds_top,
          bounds_width: valid.bounds_width,
          bounds_height: valid.bounds_height,
          primitives: valid.primitives,
          author_label: existing.author_label,
          created_ms: existing.created_ms,
          revision,
          created_by: this.userHash || existing.created_by,
          updated_by: this.userHash || existing.updated_by,
          byte_size,
        };
      }

      this.indexDelete(existing.tile_key, existing.range_key);
      this.indexPut(newElement);
      const moved_from = { tile_key: existing.tile_key, range_key: existing.range_key };
      this.emit({
        type: 'delta',
        upserted: [newElement],
        deleted: [moved_from],
        head: this.changesCursor,
        sync_ms: 0,
      });
      this.emit({ type: 'status', info: this.getInfo() });
      return { status: 'applied', element: newElement, moved_from };
    }

    // Same-tile replace OR submitter proposal (proposals allow 1 mutation per request).
    const nextRecord = buildElementRecord({
      element_id: existing.element_id,
      tile_key: existing.tile_key,
      range_key: existing.range_key,
      element_kind: valid.element_kind,
      element_title: valid.element_title,
      bounds_left: valid.bounds_left,
      bounds_top: valid.bounds_top,
      bounds_width: valid.bounds_width,
      bounds_height: valid.bounds_height,
      primitives_json: valid.primitives_json,
      author_label: existing.author_label,
      created_ms: existing.created_ms,
    });

    let writeRes;
    try {
      writeRes = await this.db.write(
        {
          ...(this.databaseSelector ? { database: this.databaseSelector } : {}),
          mutations: [
            {
              schema: ELEMENT_SCHEMA,
              op: 'replace',
              key: { hash: existing.tile_key, range: existing.range_key },
              revision: existing.revision,
              record: nextRecord,
            },
          ],
        },
        { idempotencyKey: randomUUID() },
      );
    } catch (err) {
      if (err instanceof AppApiError && err.code === 'conflict') {
        await this.refreshOnConflict(existing.tile_key, existing.range_key, err);
      }
      throw err;
    }

    const byte_size = Buffer.byteLength(JSON.stringify(nextRecord), 'utf8');

    if (writeRes.status === 'applied') {
      let element: CanvasElement | null = null;
      try {
        element = await this.readSingleElement(existing.tile_key, existing.range_key);
      } catch {
        // Fallback to local construct below.
      }
      if (!element) {
        element = {
          element_id: existing.element_id,
          tile_key: existing.tile_key,
          range_key: existing.range_key,
          element_kind: valid.element_kind,
          element_title: valid.element_title,
          bounds_left: valid.bounds_left,
          bounds_top: valid.bounds_top,
          bounds_width: valid.bounds_width,
          bounds_height: valid.bounds_height,
          primitives: valid.primitives,
          author_label: existing.author_label,
          created_ms: existing.created_ms,
          revision: writeRes.revisions[0] ?? existing.revision,
          created_by: existing.created_by,
          updated_by: this.userHash || existing.updated_by,
          byte_size,
        };
      }
      this.indexPut(element);
      this.emit({
        type: 'delta',
        upserted: [element],
        deleted: [],
        head: this.changesCursor,
        sync_ms: 0,
      });
      return { status: 'applied', element };
    }

    const optimistic: CanvasElement = {
      element_id: existing.element_id,
      tile_key: existing.tile_key,
      range_key: existing.range_key,
      element_kind: valid.element_kind,
      element_title: valid.element_title,
      bounds_left: valid.bounds_left,
      bounds_top: valid.bounds_top,
      bounds_width: valid.bounds_width,
      bounds_height: valid.bounds_height,
      primitives: valid.primitives,
      author_label: existing.author_label,
      created_ms: existing.created_ms,
      revision: 'pending',
      created_by: existing.created_by,
      updated_by: this.userHash,
      byte_size,
    };

    const proposal: PendingProposal = {
      mutation_id: writeRes.mutation_id,
      submission_sequence: writeRes.submission_seq,
      created_at_ms: Date.now(),
      status: 'pending',
      action: 'replace',
      element: optimistic,
    };
    this.pendingProposals.set(proposal.mutation_id, proposal);
    this.emit({ type: 'proposal', proposal });
    this.emit({ type: 'status', info: this.getInfo() });

    return {
      status: 'pending',
      element: optimistic,
      mutation_id: writeRes.mutation_id,
      submission_sequence: writeRes.submission_seq,
    };
  }

  async createElementsBatch(inputs: NewElementInput[]): Promise<BatchCreateResult> {
    if (!Array.isArray(inputs)) {
      throw new Error('elements must be an array');
    }
    if (inputs.length === 0) {
      return { applied: [], pending: [], status: 'applied' };
    }

    if (this.connectionState === 'waiting_schema') {
      await this.ensureSchemaIfOwner();
    }

    // Validate all inputs up front so a bad item fails cleanly before any writes.
    const baseMs = Math.max(Date.now(), this.lastCreatedMs + 1);
    const prepared = inputs.map((item, idx) => {
      const valid = validateNewElement(item);
      const created_ms = baseMs + idx;
      this.lastCreatedMs = created_ms;
      const element_id = valid.element_id ?? randomUUID().slice(0, 12);
      const tile_key = tileKeyFromWorld(valid.bounds_left, valid.bounds_top);
      const range_key = makeRangeKey(created_ms, element_id);
      const author_label = valid.author_label || this.nodeLabel || this.defaultLabelForRole();
      const record = buildElementRecord({
        element_id,
        tile_key,
        range_key,
        element_kind: valid.element_kind,
        element_title: valid.element_title,
        bounds_left: valid.bounds_left,
        bounds_top: valid.bounds_top,
        bounds_width: valid.bounds_width,
        bounds_height: valid.bounds_height,
        primitives_json: valid.primitives_json,
        author_label,
        created_ms,
      });
      return { valid, created_ms, element_id, tile_key, range_key, author_label, record };
    });

    const applied: CanvasElement[] = [];
    const pending: Array<{ mutation_id: string; element: CanvasElement }> = [];

    // Contributors (submit role) must send 1 mutation per proposal.
    if (this.may.propose && !this.may.write) {
      for (const item of inputs) {
        const res = await this.createElement(item);
        if (res.status === 'applied') {
          applied.push(res.element);
        } else {
          pending.push({ mutation_id: res.mutation_id ?? '', element: res.element });
        }
      }
      const status: BatchCreateResult['status'] =
        pending.length === 0 ? 'applied' : applied.length === 0 ? 'pending' : 'partial';
      return { applied, pending, status };
    }

    const BATCH_SIZE = 64;
    for (let i = 0; i < prepared.length; i += BATCH_SIZE) {
      const slice = prepared.slice(i, i + BATCH_SIZE);
      const mutations: WriteCreate[] = slice.map((p) => ({
        schema: ELEMENT_SCHEMA,
        op: 'create',
        key: { hash: p.tile_key, range: p.range_key },
        record: p.record,
      }));

      const writeRes = await this.db.write({ ...(this.databaseSelector ? { database: this.databaseSelector } : {}), mutations }, { idempotencyKey: randomUUID() });

      if (writeRes.status === 'applied') {
        const readBackMap = new Map<string, CanvasElement>();
        try {
          const fetched = await this.batchFetchKeys(
            slice.map((p) => ({ hash: p.tile_key, range: p.range_key })),
          );
          for (const el of fetched) {
            readBackMap.set(keyComposite(el.tile_key, el.range_key), el);
          }
        } catch {
          // Fall back to local constructs below.
        }

        for (let j = 0; j < slice.length; j++) {
          const p = slice[j]!;
          const k = keyComposite(p.tile_key, p.range_key);
          const element = readBackMap.get(k) ?? {
            element_id: p.element_id,
            tile_key: p.tile_key,
            range_key: p.range_key,
            element_kind: p.valid.element_kind,
            element_title: p.valid.element_title,
            bounds_left: p.valid.bounds_left,
            bounds_top: p.valid.bounds_top,
            bounds_width: p.valid.bounds_width,
            bounds_height: p.valid.bounds_height,
            primitives: p.valid.primitives,
            author_label: p.author_label,
            created_ms: p.created_ms,
            revision: writeRes.revisions[j] ?? '',
            created_by: this.userHash,
            updated_by: this.userHash,
            byte_size: Buffer.byteLength(JSON.stringify(p.record), 'utf8'),
          };
          this.indexPut(element);
          applied.push(element);
        }
      } else {
        const p = slice[0]!;
        const optimistic: CanvasElement = {
          element_id: p.element_id,
          tile_key: p.tile_key,
          range_key: p.range_key,
          element_kind: p.valid.element_kind,
          element_title: p.valid.element_title,
          bounds_left: p.valid.bounds_left,
          bounds_top: p.valid.bounds_top,
          bounds_width: p.valid.bounds_width,
          bounds_height: p.valid.bounds_height,
          primitives: p.valid.primitives,
          author_label: p.author_label,
          created_ms: p.created_ms,
          revision: 'pending',
          created_by: this.userHash,
          updated_by: this.userHash,
          byte_size: Buffer.byteLength(JSON.stringify(p.record), 'utf8'),
        };
        const proposal: PendingProposal = {
          mutation_id: writeRes.mutation_id,
          submission_sequence: writeRes.submission_seq,
          created_at_ms: Date.now(),
          status: 'pending',
          action: 'create',
          element: optimistic,
        };
        this.pendingProposals.set(proposal.mutation_id, proposal);
        this.emit({ type: 'proposal', proposal });
        pending.push({ mutation_id: writeRes.mutation_id, element: optimistic });
      }
    }

    if (applied.length > 0) {
      this.emit({
        type: 'delta',
        upserted: applied,
        deleted: [],
        head: this.changesCursor,
        sync_ms: 0,
      });
    }
    this.emit({ type: 'status', info: this.getInfo() });

    const status: BatchCreateResult['status'] =
      pending.length === 0 ? 'applied' : applied.length === 0 ? 'pending' : 'partial';
    return { applied, pending, status };
  }

  async updateElementsBatch(updates: UpdateElementInput[]): Promise<BatchUpdateResult> {
    if (!Array.isArray(updates)) {
      throw new Error('updates must be an array');
    }
    if (updates.length === 0) {
      return { status: 'applied', updated: [], pending: [], moved: [], errors: [] };
    }
    if (this.connectionState === 'waiting_schema') {
      await this.ensureSchemaIfOwner();
    }

    const updated: CanvasElement[] = [];
    const pending: BatchUpdateResult['pending'] = [];
    const moved: BatchMoveRecord[] = [];
    const errors: BatchErrorItem[] = [];

    // Contributors (submit role, 1 mutation per proposal) or read-only nodes run item-by-item
    // so mixed-ownership drags propose allowed records while surfacing per-item refusals cleanly.
    if (!this.may.write || this.role === 'submit') {
      for (let i = 0; i < updates.length; i++) {
        const item = updates[i]!;
        const tileKey = String(item?.tile_key ?? '').trim();
        const rangeKey = String(item?.range_key ?? '').trim();
        try {
          const res = await this.updateElement(item);
          if (res.status === 'applied') {
            updated.push(res.element);
            if (res.moved_from) {
              moved.push({
                from: res.moved_from,
                to: { tile_key: res.element.tile_key, range_key: res.element.range_key },
              });
            }
          } else {
            pending.push({
              mutation_id: res.mutation_id ?? '',
              submission_sequence: res.submission_sequence,
              element: res.element,
            });
          }
        } catch (err) {
          errors.push(this.toBatchError(i, tileKey, rangeKey, err));
        }
      }
      const status = this.computeBatchStatus(updated.length, pending.length, errors.length);
      return { status, updated, pending, moved, errors };
    }

    // Batch-fetch any elements missing from the local cache.
    const missingKeys: Array<{ hash: string; range: string }> = [];
    const missingSeen = new Set<string>();
    for (const item of updates) {
      const tileKey = String(item?.tile_key ?? '').trim();
      const rangeKey = String(item?.range_key ?? '').trim();
      if (!tileKey || !rangeKey) continue;
      const comp = keyComposite(tileKey, rangeKey);
      if (!this.elements.has(comp) && !missingSeen.has(comp)) {
        missingSeen.add(comp);
        missingKeys.push({ hash: tileKey, range: rangeKey });
      }
    }
    if (missingKeys.length > 0) {
      try {
        const fetched = await this.batchFetchKeys(missingKeys);
        for (const el of fetched) {
          this.indexPut(el);
        }
      } catch {
        // Missing items are reported cleanly below.
      }
    }

    interface PreparedBatchUpdate {
      inputIndex: number;
      existing: CanvasElement;
      valid: ReturnType<typeof validateNewElement>;
      newTile: string;
      isCrossTile: boolean;
      nextRecord: ReturnType<typeof buildElementRecord>;
      mutations: WriteItem[];
    }

    const prepared: PreparedBatchUpdate[] = [];
    const seenKeys = new Set<string>();

    for (let i = 0; i < updates.length; i++) {
      const item = updates[i]!;
      const tileKey = String(item?.tile_key ?? '').trim();
      const rangeKey = String(item?.range_key ?? '').trim();
      if (!tileKey || !rangeKey) {
        errors.push({
          index: i,
          tile_key: tileKey,
          range_key: rangeKey,
          code: 'invalid_request',
          message: 'tile_key and range_key are required',
          status: 400,
        });
        continue;
      }

      const comp = keyComposite(tileKey, rangeKey);
      if (seenKeys.has(comp)) {
        errors.push({
          index: i,
          tile_key: tileKey,
          range_key: rangeKey,
          code: 'invalid_request',
          message: `Duplicate element key in batch update (${tileKey} / ${rangeKey}).`,
          status: 400,
        });
        continue;
      }
      seenKeys.add(comp);

      const existing = this.elements.get(comp);
      if (!existing) {
        errors.push({
          index: i,
          tile_key: tileKey,
          range_key: rangeKey,
          code: 'not_found',
          message: `Element not found on this node (${tileKey} / ${rangeKey}).`,
          status: 404,
        });
        continue;
      }

      let valid: ReturnType<typeof validateNewElement>;
      let newTile: string;
      try {
        const prep = this.prepareElementUpdate(existing, item);
        valid = prep.valid;
        newTile = prep.newTile;
      } catch (err) {
        errors.push(this.toBatchError(i, tileKey, rangeKey, err));
        continue;
      }

      const isCrossTile = newTile !== existing.tile_key;
      const nextRecord = buildElementRecord({
        element_id: existing.element_id,
        tile_key: newTile,
        range_key: existing.range_key,
        element_kind: valid.element_kind,
        element_title: valid.element_title,
        bounds_left: valid.bounds_left,
        bounds_top: valid.bounds_top,
        bounds_width: valid.bounds_width,
        bounds_height: valid.bounds_height,
        primitives_json: valid.primitives_json,
        author_label: existing.author_label,
        created_ms: existing.created_ms,
      });

      const mutations: WriteItem[] = isCrossTile
        ? [
            {
              schema: ELEMENT_SCHEMA,
              op: 'delete',
              key: { hash: existing.tile_key, range: existing.range_key },
              revision: existing.revision,
            },
            {
              schema: ELEMENT_SCHEMA,
              op: 'create',
              key: { hash: newTile, range: existing.range_key },
              record: nextRecord,
            },
          ]
        : [
            {
              schema: ELEMENT_SCHEMA,
              op: 'replace',
              key: { hash: existing.tile_key, range: existing.range_key },
              revision: existing.revision,
              record: nextRecord,
            },
          ];

      prepared.push({
        inputIndex: i,
        existing,
        valid,
        newTile,
        isCrossTile,
        nextRecord,
        mutations,
      });
    }

    if (prepared.length === 0) {
      return { status: 'refused', updated, pending, moved, errors };
    }

    // Pack into atomic /app/v6/write chunks of at most 64 mutations without splitting any cross-tile move.
    const MAX_MUTATIONS_PER_BATCH = 64;
    const chunks: PreparedBatchUpdate[][] = [];
    let currentChunk: PreparedBatchUpdate[] = [];
    let currentMutCount = 0;
    for (const p of prepared) {
      if (currentChunk.length > 0 && currentMutCount + p.mutations.length > MAX_MUTATIONS_PER_BATCH) {
        chunks.push(currentChunk);
        currentChunk = [];
        currentMutCount = 0;
      }
      currentChunk.push(p);
      currentMutCount += p.mutations.length;
    }
    if (currentChunk.length > 0) {
      chunks.push(currentChunk);
    }

    const allUpserted: CanvasElement[] = [];
    const allDeleted: Array<{ tile_key: string; range_key: string }> = [];

    for (const chunk of chunks) {
      const chunkMutations: WriteItem[] = [];
      const itemOffsets: Array<{ item: PreparedBatchUpdate; start: number; end: number }> = [];
      for (const item of chunk) {
        const start = chunkMutations.length;
        chunkMutations.push(...item.mutations);
        itemOffsets.push({ item, start, end: chunkMutations.length });
      }

      let writeRes;
      try {
        writeRes = await this.db.write({ ...(this.databaseSelector ? { database: this.databaseSelector } : {}), mutations: chunkMutations }, { idempotencyKey: randomUUID() });
      } catch (err) {
        if (err instanceof AppApiError && err.code === 'conflict') {
          if (err.error.index !== undefined) {
            const hit = itemOffsets.find((o) => err.error.index! >= o.start && err.error.index! < o.end);
            if (hit) {
              await this.refreshOnConflict(hit.item.existing.tile_key, hit.item.existing.range_key, err);
            }
          } else {
            try {
              const refreshed = await this.batchFetchKeys(
                chunk.map((item) => ({ hash: item.existing.tile_key, range: item.existing.range_key })),
              );
              for (const el of refreshed) {
                this.indexPut(el);
              }
              if (refreshed.length > 0) {
                this.emit({
                  type: 'delta',
                  upserted: refreshed,
                  deleted: [],
                  head: this.changesCursor,
                  sync_ms: 0,
                });
              }
            } catch {
              // Best-effort refresh.
            }
          }
        }

        for (const { item, start, end } of itemOffsets) {
          const isExactTarget =
            err instanceof AppApiError &&
            err.error.index !== undefined &&
            err.error.index >= start &&
            err.error.index < end;
          const entry = this.toBatchError(
            item.inputIndex,
            item.existing.tile_key,
            item.existing.range_key,
            err,
          );
          if (!isExactTarget && err instanceof AppApiError && err.error.index !== undefined) {
            delete entry.latest;
          }
          errors.push(entry);
        }
        continue;
      }

      if (writeRes.status === 'applied') {
        const readBackMap = new Map<string, CanvasElement>();
        try {
          const fetched = await this.batchFetchKeys(
            chunk.map((item) => ({ hash: item.newTile, range: item.existing.range_key })),
          );
          for (const el of fetched) {
            readBackMap.set(keyComposite(el.tile_key, el.range_key), el);
          }
        } catch {
          // Fall back to local constructs below.
        }

        for (const { item, end } of itemOffsets) {
          const k = keyComposite(item.newTile, item.existing.range_key);
          const revIdx = end - 1;
          const newElement = readBackMap.get(k) ?? {
            element_id: item.existing.element_id,
            tile_key: item.newTile,
            range_key: item.existing.range_key,
            element_kind: item.valid.element_kind,
            element_title: item.valid.element_title,
            bounds_left: item.valid.bounds_left,
            bounds_top: item.valid.bounds_top,
            bounds_width: item.valid.bounds_width,
            bounds_height: item.valid.bounds_height,
            primitives: item.valid.primitives,
            author_label: item.existing.author_label,
            created_ms: item.existing.created_ms,
            revision: writeRes.revisions[revIdx] ?? item.existing.revision,
            created_by: item.isCrossTile
              ? this.userHash || item.existing.created_by
              : item.existing.created_by,
            updated_by: this.userHash || item.existing.updated_by,
            byte_size: Buffer.byteLength(JSON.stringify(item.nextRecord), 'utf8'),
          };

          if (item.isCrossTile) {
            this.indexDelete(item.existing.tile_key, item.existing.range_key);
            const from = {
              tile_key: item.existing.tile_key,
              range_key: item.existing.range_key,
            };
            const to = {
              tile_key: newElement.tile_key,
              range_key: newElement.range_key,
            };
            allDeleted.push(from);
            moved.push({ from, to });
          }
          this.indexPut(newElement);
          updated.push(newElement);
          allUpserted.push(newElement);
        }
      } else {
        const item = chunk[0]!;
        const optimistic: CanvasElement = {
          element_id: item.existing.element_id,
          tile_key: item.existing.tile_key,
          range_key: item.existing.range_key,
          element_kind: item.valid.element_kind,
          element_title: item.valid.element_title,
          bounds_left: item.valid.bounds_left,
          bounds_top: item.valid.bounds_top,
          bounds_width: item.valid.bounds_width,
          bounds_height: item.valid.bounds_height,
          primitives: item.valid.primitives,
          author_label: item.existing.author_label,
          created_ms: item.existing.created_ms,
          revision: 'pending',
          created_by: item.existing.created_by,
          updated_by: this.userHash,
          byte_size: Buffer.byteLength(JSON.stringify(item.nextRecord), 'utf8'),
        };
        const proposal: PendingProposal = {
          mutation_id: writeRes.mutation_id,
          submission_sequence: writeRes.submission_seq,
          created_at_ms: Date.now(),
          status: 'pending',
          action: 'replace',
          element: optimistic,
        };
        this.pendingProposals.set(proposal.mutation_id, proposal);
        this.emit({ type: 'proposal', proposal });
        pending.push({
          mutation_id: writeRes.mutation_id,
          submission_sequence: writeRes.submission_seq,
          element: optimistic,
        });
      }
    }

    if (allUpserted.length > 0 || allDeleted.length > 0) {
      this.emit({
        type: 'delta',
        upserted: allUpserted,
        deleted: allDeleted,
        head: this.changesCursor,
        sync_ms: 0,
      });
    }
    if (allDeleted.length > 0 || pending.length > 0) {
      this.emit({ type: 'status', info: this.getInfo() });
    }

    const status = this.computeBatchStatus(updated.length, pending.length, errors.length);
    return { status, updated, pending, moved, errors };
  }

  async listCanvases(): Promise<CanvasListResult> {
    const reply = await this.db.databasesListAction({ action: 'list' });
    const canvases: CanvasSummary[] = (reply.databases ?? []).map((item) => {
      const isDefault = Boolean(item.default);
      const id = String(item.id ?? (isDefault ? 'personal' : ''));
      const name = this.canvasLabel(id, String(item.name ?? (isDefault ? 'Personal' : id.slice(0, 12))));
      return {
        id,
        name,
        role: this.roleFromDatabaseItem(item),
        default: isDefault,
        may: item.may ?? defaultMay(),
      };
    });
    return {
      active_id: this.databaseId || this.databaseSelector || 'personal',
      user_hash: this.userHash,
      canvases,
    };
  }

  async selectCanvas(databaseId: string): Promise<{
    info: NodeInfo;
    elements: CanvasElement[];
    pending: PendingProposal[];
  }> {
    const clean = String(databaseId ?? '').trim();
    if (!clean || clean === 'personal') {
      this.databaseSelector = undefined;
    } else {
      const list = await this.db.databasesListAction({ action: 'list' });
      const found = (list.databases ?? []).find(
        (item) =>
          String(item.id ?? '') === clean ||
          String(item.name ?? '') === clean,
      );
      if (!found) {
        throw new Error(`Canvas database "${clean}" is not registered on this node.`);
      }
      this.databaseSelector =
        found.default === true ? undefined : String(found.id ?? clean);
    }

    this.switchEpoch += 1;
    this.changesId = '';
    this.changesCursor = 0;
    this.pendingProposals.clear();
    this.elements.clear();
    this.tileToKeys.clear();
    this.connectionState = 'reconnecting';
    this.lastError = null;

    await this.refreshDatabaseMeta();
    await this.ensureSchemaIfOwner();
    const elements = await this.rebuildIndex();

    this.emit({ type: 'reset', elements, head: this.changesCursor });
    this.emit({ type: 'status', info: this.getInfo() });

    return {
      info: this.getInfo(),
      elements,
      pending: this.getPendingProposals(),
    };
  }

  async createCanvas(name: string, requestId = randomUUID()): Promise<{
    database: DatabasesListItem;
    info: NodeInfo;
    elements: CanvasElement[];
    pending: PendingProposal[];
  }> {
    const database = await this.createCanvasDatabase(name, requestId);
    const createdId = String(database.id);
    const switched = await this.selectCanvas(createdId);
    return {
      database,
      info: switched.info,
      elements: switched.elements,
      pending: switched.pending,
    };
  }

  private async createCanvasDatabase(name: string, requestId: string): Promise<DatabasesListItem> {
    const cleanName = String(name ?? '').trim();
    if (!cleanName) {
      throw new Error('Canvas name is required.');
    }
    if (cleanName.length > 128) throw new Error('Use a canvas name of at most 128 characters.');
    const reply = await this.db.databasesCreateAction(
      { action: 'create', name: `canvas-${requestId}` },
      { idempotencyKey: requestId },
    );
    this.rememberCanvasName(String(reply.database.id), cleanName);
    return reply.database;
  }

  /** Background invite recovery must never switch the canvas being edited. */
  async createInvitationCanvas(name: string, requestId: string): Promise<DatabasesListItem> {
    const database = await this.createCanvasDatabase(name, requestId);
    const databaseId = String(database.id ?? '');
    if (!databaseId) throw new Error('The new canvas has no database id.');
    const schemas = await this.db.databasesSchemasAction({ action: 'schemas', database: databaseId });
    if (!(schemas.schemas ?? []).some(isCanvasSchema)) {
      await this.declareCanvasSchema(databaseId);
    }
    return database;
  }

  async acceptCanvasLink(
    link: string,
    name?: string,
  ): Promise<{
    database: DatabasesListItem;
    info: NodeInfo;
    elements: CanvasElement[];
    pending: PendingProposal[];
  }> {
    const cleanLink = String(link ?? '').trim();
    if (!cleanLink) {
      throw new Error('Share link token is required.');
    }
    const cleanName = typeof name === 'string' && name.trim().length > 0 ? name.trim() : undefined;
    if (cleanName && cleanName.length > 128) throw new Error('Use a canvas name of at most 128 characters.');
    const reply = await this.db.databasesAcceptAction({
      action: 'accept',
      link: cleanLink,
      ...(cleanName ? { name: cleanName } : {}),
    });
    const acceptedId = String(reply.database.id ?? cleanName ?? '');
    if (!acceptedId) {
      throw new Error('Accepted canvas reply did not include a database id.');
    }
    if (cleanName) this.rememberCanvasName(acceptedId, cleanName);
    const switched = await this.selectCanvas(acceptedId);
    return {
      database: reply.database,
      info: switched.info,
      elements: switched.elements,
      pending: switched.pending,
    };
  }

  async getShareInfo({ includeLink = true } = {}): Promise<CanvasShareInfo> {
    let link: string | null = null;
    let share_error: string | null = null;
    let share_error_code: string | null = null;
    let grants: (Omit<DatabasesGrantsReply, 'members'> & { members: NormalizedGrantMember[] }) | null =
      null;
    let members: NormalizedGrantMember[] = [];
    let any_read = false;
    let grants_error: string | null = null;
    let grants_error_code: string | null = null;

    try {
      if (includeLink) {
        const shareReply = await this.db.databasesShareLinkAction({
          action: 'share_link',
          ...(this.databaseSelector ? { database: this.databaseSelector } : {}),
        });
        link = shareReply.link ?? null;
      }
    } catch (err) {
      if (err instanceof AppApiError) {
        share_error_code = err.code;
        share_error = `${err.code}: ${err.message}`;
      } else {
        share_error_code = 'error';
        share_error = err instanceof Error ? err.message : String(err);
      }
    }

    try {
      const grantsReply = await this.db.databasesGrantsAction({
        action: 'grants',
        ...(this.databaseSelector ? { database: this.databaseSelector } : {}),
      });
      members = (grantsReply.members ?? []).map((m) => ({
        ...m,
        grantee: m.signer,
        expires_at_ms: m.until_ms,
      }));
      grants = {
        ...grantsReply,
        members,
      };
      any_read = grantsReply.any === 'read';
    } catch (err) {
      if (err instanceof AppApiError) {
        grants_error_code = err.code;
        grants_error = `${err.code}: ${err.message}`;
      } else {
        grants_error_code = 'error';
        grants_error = err instanceof Error ? err.message : String(err);
      }
    }

    return {
      database_id: this.databaseId || this.databaseSelector || 'personal',
      database_name: this.databaseName,
      role: this.role,
      may: this.may,
      share_link: link,
      link,
      share_error,
      share_error_code,
      grants,
      members,
      any_read,
      grants_error,
      grants_error_code,
    };
  }

  async grantMember(
    grantee: string,
    role: 'read' | 'submit' | 'write',
    periodMs?: number,
  ): Promise<DatabasesGrantReply> {
    const cleanGrantee = String(grantee ?? '').trim();
    if (!cleanGrantee) {
      throw new Error('grantee is required (64-hex node key or "any").');
    }
    if (role !== 'read' && role !== 'submit' && role !== 'write') {
      throw new Error('role must be one of: read, submit, write.');
    }
    const validPeriod =
      typeof periodMs === 'number' && Number.isFinite(periodMs) && periodMs >= 1000
        ? Math.floor(periodMs)
        : undefined;

    return await this.db.databasesGrantAction({
      action: 'grant',
      ...(this.databaseSelector ? { database: this.databaseSelector } : {}),
      grantee: cleanGrantee,
      role,
      ...(validPeriod ? { period_ms: validPeriod } : {}),
    });
  }

  async deleteElement(tileKey: string, rangeKey: string): Promise<{
    status: 'applied' | 'pending';
    mutation_id?: string;
  }> {
    const existing = this.elements.get(keyComposite(tileKey, rangeKey));
    let revision = existing?.revision;

    if (!revision) {
      const {
        results: [page],
      } = await this.db.read({
        reads: [
          {
            kind: 'key',
            schema: ELEMENT_SCHEMA,
            key: { hash: tileKey, range: rangeKey },
            ...(this.databaseSelector ? { database: this.databaseSelector } : {}),
          },
        ],
      });
      if (page && 'records' in page && page.records[0]) {
        revision = page.records[0].revision;
      }
    }

    if (!revision) {
      throw new Error('Element not found on this node.');
    }

    const idempotencyKey = randomUUID();
    let writeRes;
    try {
      writeRes = await this.db.write(
        {
          ...(this.databaseSelector ? { database: this.databaseSelector } : {}),
          mutations: [
            {
              schema: ELEMENT_SCHEMA,
              op: 'delete',
              key: { hash: tileKey, range: rangeKey },
              revision,
            },
          ],
        },
        { idempotencyKey },
      );
    } catch (err) {
      if (err instanceof AppApiError && err.code === 'conflict') {
        await this.refreshOnConflict(tileKey, rangeKey, err);
      }
      throw err;
    }

    if (writeRes.status === 'applied') {
      this.indexDelete(tileKey, rangeKey);
      this.emit({
        type: 'delta',
        upserted: [],
        deleted: [{ tile_key: tileKey, range_key: rangeKey }],
        head: this.changesCursor,
        sync_ms: 0,
      });
      return { status: 'applied' };
    }

    if (existing) {
      const proposal: PendingProposal = {
        mutation_id: writeRes.mutation_id,
        submission_sequence: writeRes.submission_seq,
        created_at_ms: Date.now(),
        status: 'pending',
        action: 'delete',
        element: existing,
      };
      this.pendingProposals.set(proposal.mutation_id, proposal);
      this.emit({ type: 'proposal', proposal });
      this.emit({ type: 'status', info: this.getInfo() });
    }

    return { status: 'pending', mutation_id: writeRes.mutation_id };
  }

  async deleteElementsBatch(targets: BatchDeleteTarget[]): Promise<BatchDeleteResult> {
    if (!Array.isArray(targets)) {
      throw new Error('targets must be an array');
    }
    if (targets.length === 0) {
      return { status: 'applied', deleted: [], pending: [], errors: [] };
    }

    const deleted: Array<{ tile_key: string; range_key: string }> = [];
    const pending: BatchDeleteResult['pending'] = [];
    const errors: BatchErrorItem[] = [];

    const uniqueTargets: Array<{ index: number; tile_key: string; range_key: string }> = [];
    const seen = new Set<string>();
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      const tileKey = String(t?.tile_key ?? '').trim();
      const rangeKey = String(t?.range_key ?? '').trim();
      if (!tileKey || !rangeKey) {
        errors.push({
          index: i,
          tile_key: tileKey,
          range_key: rangeKey,
          code: 'invalid_request',
          message: 'tile_key and range_key are required',
          status: 400,
        });
        continue;
      }
      const comp = keyComposite(tileKey, rangeKey);
      if (seen.has(comp)) continue;
      seen.add(comp);
      uniqueTargets.push({ index: i, tile_key: tileKey, range_key: rangeKey });
    }

    if (uniqueTargets.length === 0) {
      return {
        status: errors.length > 0 ? 'refused' : 'applied',
        deleted,
        pending,
        errors,
      };
    }

    // Submitters (1 mutation per proposal) or read-only nodes run sequentially.
    if (!this.may.write || this.role === 'submit') {
      for (const t of uniqueTargets) {
        const existing = this.elements.get(keyComposite(t.tile_key, t.range_key));
        try {
          const res = await this.deleteElement(t.tile_key, t.range_key);
          if (res.status === 'applied') {
            deleted.push({ tile_key: t.tile_key, range_key: t.range_key });
          } else {
            pending.push({
              mutation_id: res.mutation_id ?? '',
              tile_key: t.tile_key,
              range_key: t.range_key,
              ...(existing ? { element: existing } : {}),
            });
          }
        } catch (err) {
          errors.push(this.toBatchError(t.index, t.tile_key, t.range_key, err));
        }
      }
      const status = this.computeBatchStatus(deleted.length, pending.length, errors.length);
      return { status, deleted, pending, errors };
    }

    // Resolve revisions for any targets not in the local index.
    const missingKeys = uniqueTargets
      .filter((t) => !this.elements.has(keyComposite(t.tile_key, t.range_key)))
      .map((t) => ({ hash: t.tile_key, range: t.range_key }));
    if (missingKeys.length > 0) {
      try {
        const fetched = await this.batchFetchKeys(missingKeys);
        for (const el of fetched) {
          this.indexPut(el);
        }
      } catch {
        // Missing items are reported cleanly below.
      }
    }

    const prepared: Array<{
      index: number;
      tile_key: string;
      range_key: string;
      revision: string;
      existing: CanvasElement;
    }> = [];
    for (const t of uniqueTargets) {
      const existing = this.elements.get(keyComposite(t.tile_key, t.range_key));
      if (!existing?.revision) {
        errors.push({
          index: t.index,
          tile_key: t.tile_key,
          range_key: t.range_key,
          code: 'not_found',
          message: `Element not found on this node (${t.tile_key} / ${t.range_key}).`,
          status: 404,
        });
        continue;
      }
      prepared.push({
        index: t.index,
        tile_key: t.tile_key,
        range_key: t.range_key,
        revision: existing.revision,
        existing,
      });
    }

    if (prepared.length === 0) {
      return { status: 'refused', deleted, pending, errors };
    }

    const BATCH_SIZE = 64;
    for (let i = 0; i < prepared.length; i += BATCH_SIZE) {
      const slice = prepared.slice(i, i + BATCH_SIZE);
      const mutations: WriteDelete[] = slice.map((item) => ({
        schema: ELEMENT_SCHEMA,
        op: 'delete',
        key: { hash: item.tile_key, range: item.range_key },
        revision: item.revision,
      }));

      let writeRes;
      try {
        writeRes = await this.db.write({ ...(this.databaseSelector ? { database: this.databaseSelector } : {}), mutations }, { idempotencyKey: randomUUID() });
      } catch (err) {
        if (err instanceof AppApiError && err.code === 'conflict') {
          if (err.error.index !== undefined && slice[err.error.index]) {
            const hit = slice[err.error.index]!;
            await this.refreshOnConflict(hit.tile_key, hit.range_key, err);
          } else {
            try {
              const refreshed = await this.batchFetchKeys(
                slice.map((item) => ({ hash: item.tile_key, range: item.range_key })),
              );
              for (const el of refreshed) {
                this.indexPut(el);
              }
            } catch {
              // Best-effort refresh.
            }
          }
        }
        for (let j = 0; j < slice.length; j++) {
          const item = slice[j]!;
          const isExactTarget = err instanceof AppApiError && err.error.index === j;
          const entry = this.toBatchError(item.index, item.tile_key, item.range_key, err);
          if (!isExactTarget && err instanceof AppApiError && err.error.index !== undefined) {
            delete entry.latest;
          }
          errors.push(entry);
        }
        continue;
      }

      if (writeRes.status === 'applied') {
        for (const item of slice) {
          this.indexDelete(item.tile_key, item.range_key);
          deleted.push({ tile_key: item.tile_key, range_key: item.range_key });
        }
      } else {
        const first = slice[0]!;
        const proposal: PendingProposal = {
          mutation_id: writeRes.mutation_id,
          submission_sequence: writeRes.submission_seq,
          created_at_ms: Date.now(),
          status: 'pending',
          action: 'delete',
          element: first.existing,
        };
        this.pendingProposals.set(proposal.mutation_id, proposal);
        this.emit({ type: 'proposal', proposal });
        pending.push({
          mutation_id: writeRes.mutation_id,
          tile_key: first.tile_key,
          range_key: first.range_key,
          element: first.existing,
        });
      }
    }

    if (deleted.length > 0) {
      this.emit({
        type: 'delta',
        upserted: [],
        deleted,
        head: this.changesCursor,
        sync_ms: 0,
      });
    }
    if (deleted.length > 0 || pending.length > 0) {
      this.emit({ type: 'status', info: this.getInfo() });
    }

    const status = this.computeBatchStatus(deleted.length, pending.length, errors.length);
    return { status, deleted, pending, errors };
  }

  // Only an explicit Sync action requests a relay check. Submit it even if a
  // local feed read is in flight. The resulting changes arrive via the same
  // local cursor and SSE stream as every other update.
  async syncNow() {
    await this.fetchChanges({ after: this.changesCursor, limit: 0, refresh: true });
    return this.pollOnce();
  }

  async pollOnce(): Promise<{
    upserted: CanvasElement[];
    deleted: Array<{ tile_key: string; range_key: string }>;
    reset: boolean;
  }> {
    if (this.polling) {
      return { upserted: [], deleted: [], reset: false };
    }
    this.polling = true;
    const epoch = this.switchEpoch;
    const startMs = Date.now();
    try {
      // The database list changes rarely. Ask for it every few seconds, or on
      // every tick while the canvas is not ready, not on every change-feed tick.
      const permissionsChanged =
        this.connectionState !== 'ready' || Date.now() - this.databaseMetaAtMs >= DATABASE_META_INTERVAL_MS
          ? await this.refreshDatabaseMeta()
          : false;
      if (epoch !== this.switchEpoch) return { upserted: [], deleted: [], reset: false };

      if (this.connectionState === 'waiting_schema') {
        const ok = await this.ensureSchemaIfOwner();
        if (epoch !== this.switchEpoch) return { upserted: [], deleted: [], reset: false };
        if (ok) {
          const all = await this.rebuildIndex();
          if (epoch !== this.switchEpoch) return { upserted: [], deleted: [], reset: false };
          if (this.getInfo().connection_state === 'ready') {
            this.emit({ type: 'reset', elements: all, head: this.changesCursor });
            this.emit({ type: 'status', info: this.getInfo() });
            return { upserted: all, deleted: [], reset: true };
          }
        }
        return { upserted: [], deleted: [], reset: false };
      }

      const reply = await this.fetchChanges({
        after: this.changesCursor,
        limit: 500,
      });
      if (epoch !== this.switchEpoch) {
        return { upserted: [], deleted: [], reset: false };
      }

      const wasNotReady = this.connectionState !== 'ready';
      this.connectionState = 'ready';
      this.lastError = null;

      if (reply.gap || (this.changesId && reply.id !== this.changesId)) {
        const all = await this.rebuildIndex();
        if (epoch !== this.switchEpoch) return { upserted: [], deleted: [], reset: false };
        this.emit({ type: 'reset', elements: all, head: this.changesCursor });
        this.emit({ type: 'status', info: this.getInfo() });
        return { upserted: all, deleted: [], reset: true };
      }

      this.changesId = reply.id;
      this.changesCursor = reply.through;

      const upsertKeys = new Map<string, { hash: string; range: string }>();
      const deletedList: Array<{ tile_key: string; range_key: string }> = [];

      for (const ch of reply.changes) {
        const hash = ch.key.hash;
        const range = ch.key.range;
        if (!hash || !range) continue;
        const comp = keyComposite(hash, range);
        if (ch.deleted) {
          upsertKeys.delete(comp);
          if (this.indexDelete(hash, range)) {
            deletedList.push({ tile_key: hash, range_key: range });
          }
        } else {
          upsertKeys.set(comp, { hash, range });
        }
      }

      const upserted = await this.batchFetchKeys([...upsertKeys.values()]);
      if (epoch !== this.switchEpoch) {
        return { upserted: [], deleted: [], reset: false };
      }
      for (const el of upserted) {
        this.indexPut(el);
      }

      this.lastSyncAtMs = Date.now();
      this.lastSyncDurationMs = Date.now() - startMs;

      if (upserted.length > 0 || deletedList.length > 0) {
        this.emit({
          type: 'delta',
          upserted,
          deleted: deletedList,
          head: this.changesCursor,
          sync_ms: this.lastSyncDurationMs,
        });
      }

      await this.pollPendingProposals(epoch);
      if (epoch !== this.switchEpoch) {
        return { upserted: [], deleted: [], reset: false };
      }

      if (permissionsChanged || wasNotReady || upserted.length > 0 || deletedList.length > 0) {
        this.emit({ type: 'status', info: this.getInfo() });
      }

      return { upserted, deleted: deletedList, reset: false };
    } catch (err) {
      if (epoch !== this.switchEpoch) {
        return { upserted: [], deleted: [], reset: false };
      }
      if (isSchemaAbsent(err)) {
        this.connectionState = 'waiting_schema';
        this.lastError = 'Waiting for canvas owner to initialize vectorplace/Element schema.';
      } else if (isRetryable(err) || err instanceof TransportError) {
        this.connectionState = 'reconnecting';
        this.lastError = err.message;
      } else {
        this.lastError = err instanceof Error ? err.message : String(err);
      }
      this.emit({ type: 'status', info: this.getInfo() });
      return { upserted: [], deleted: [], reset: false };
    } finally {
      this.polling = false;
    }
  }

  private async pollPendingProposals(epoch = this.switchEpoch): Promise<void> {
    if (this.pendingProposals.size === 0) return;

    const checkProposal = async ([mutationId, prop]: [string, PendingProposal]) => {
      try {
        const res = await this.db.databasesWriteStatusAction({
          action: 'write_status',
          ...(this.databaseSelector ? { database: this.databaseSelector } : {}),
          mutation_id: mutationId,
        });
        if (epoch !== this.switchEpoch) return;
        const status = res.status as PendingProposal['status'];
        if (status !== 'pending') {
          prop.status = status;
          this.pendingProposals.delete(mutationId);
          this.emit({
            type: 'proposal',
            proposal: prop,
            latency_ms: Date.now() - prop.created_at_ms,
          });
          this.emit({ type: 'status', info: this.getInfo() });
        }
      } catch {
        // Retry next tick.
      }
    };

    const waiting = [...this.pendingProposals];
    for (let start = 0; start < waiting.length; start += PROPOSAL_CHECK_CONCURRENCY) {
      if (epoch !== this.switchEpoch) return;
      await Promise.all(waiting.slice(start, start + PROPOSAL_CHECK_CONCURRENCY).map(checkProposal));
    }
  }

  startPolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      // A connected browser or pending proposal is not a request for cloud sync.
      void this.pollOnce();
    }, this.pollIntervalMs);
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  subscribe(fn: (ev: CanvasEvent) => void): () => void {
    this.listeners.add(fn);
    void this.pollOnce();
    return () => {
      this.listeners.delete(fn);
    };
  }

  private emit(ev: CanvasEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        // Ignore dead SSE listener.
      }
    }
  }
}
