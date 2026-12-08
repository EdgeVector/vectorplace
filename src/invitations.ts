import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { APP_API_ERROR_CODES, AppApiError, TransportError } from '@lastdb/app-sdk';
import { PeopleError, peopleClient } from '@lastdb/people-client';
import { writePrivateJson } from './local-state.ts';
import type { VectorPlaceStore } from './store.ts';

type Role = 'read' | 'submit' | 'write';
type PeopleStatus = Awaited<ReturnType<ReturnType<typeof peopleClient>['getInviteStatus']>>;
type Intent = {
  requestId: string;
  direction: 'create' | 'join';
  createdAt: number;
  name?: string;
  databaseId?: string;
  role?: Role;
};

export type InvitationView = Omit<Partial<PeopleStatus>, 'status'> & {
  operationId: string;
  direction: 'create' | 'join';
  canvasName?: string;
  status: string;
  error?: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** VectorPlace remembers operation handles; People owns every invitation and grant. */
export class VectorPlaceInvitations {
  private readonly client;
  private readonly directory: string;
  private readonly running = new Map<string, Promise<unknown>>();
  private readonly failures = new Map<string, string>();
  private readonly diagnostics = new Map<string, NonNullable<PeopleStatus['diagnostic']>>();
  private worker?: { stop(): void; readonly error?: Error };
  private workerError?: string;
  private stopped = false;

  constructor(private readonly store: VectorPlaceStore) {
    const paths = store.getRuntimePaths();
    const nodeScope = createHash('sha256').update(paths.home).digest('hex').slice(0, 24);
    this.directory = join(paths.appData, 'invitation-handles', nodeScope);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.client = peopleClient({ dataDir: paths.home });
  }

  start(): void {
    try {
      this.worker = this.client.startInviteWorker({ intervalMs: 2000 });
    } catch {
      this.workerError = 'People could not start. Upgrade People to use invitations.';
    }
    // A create contains no secret. Bound recovery so long histories do not
    // start one native app session for every saved handle at the same time.
    const intents = this.intents().filter((intent) => intent.direction === 'create').values();
    const recover = async () => {
      while (!this.stopped) {
        const next = intents.next();
        if (next.done) return;
        await this.resumeCreate(next.value);
      }
    };
    for (let index = 0; index < 4; index += 1) void recover();
  }

  stop(): void { this.stopped = true; this.worker?.stop(); }

  private path(id: string): string {
    if (!UUID.test(id)) throw new Error('An invitation request needs a UUID.');
    return join(this.directory, `${id}.json`);
  }

  private read(id: string): Intent {
    const value = JSON.parse(readFileSync(this.path(id), 'utf8')) as Intent;
    if (value.requestId !== id || !['create', 'join'].includes(value.direction)) {
      throw new Error('The saved invitation handle is invalid.');
    }
    return value;
  }

  private save(intent: Intent): void {
    writePrivateJson(this.path(intent.requestId), intent);
  }

  private intents(): Intent[] {
    return readdirSync(this.directory)
      .filter((name) => name.endsWith('.json') && UUID.test(name.slice(0, -5)))
      .map((name) => this.read(name.slice(0, -5)))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  private remember(intent: Intent): Intent {
    let existing: Intent;
    try { existing = this.read(intent.requestId); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.save(intent);
      return intent;
    }
    if (existing.direction !== intent.direction || existing.name !== intent.name ||
        (intent.direction === 'create' && existing.role !== intent.role) ||
        (intent.databaseId && existing.databaseId !== intent.databaseId)) {
      throw new Error('That request already belongs to another invitation.');
    }
    return existing;
  }

  private resumeCreate(intent: Intent, retryFailed = false): Promise<unknown> {
    const running = this.running.get(intent.requestId);
    if (running) return running;
    this.failures.delete(intent.requestId);
    this.diagnostics.delete(intent.requestId);
    let action = 'recover_status';
    const operation = (async () => {
      // People uses the caller's UUID as its durable operation ID.
      try {
        const existing = await this.client.getInviteStatus(intent.requestId);
        if (!(retryFailed && existing.status === 'failed' && existing.retryable === true)) return;
      } catch { /* No People operation yet; resume the same create below. */ }
      if (this.stopped) return;
      if (!intent.databaseId) {
        action = 'prepare_canvas';
        const canvas = await this.store.createInvitationCanvas(intent.name ?? '', intent.requestId);
        intent.databaseId = String(canvas.id ?? canvas.databaseId);
        action = 'save_handle';
        this.save(intent);
      }
      if (this.stopped) return;
      action = 'create_invitation';
      await this.client.createInvite(intent.databaseId, {
        requestId: intent.requestId, role: intent.role ?? 'submit', appId: 'vectorplace',
      });
    })().catch((error) => {
      this.failures.set(intent.requestId, error instanceof PeopleError ? error.message :
        'Invitation preparation needs attention in People. Retry to resume this request.');
      const codes: readonly string[] = APP_API_ERROR_CODES;
      this.diagnostics.set(intent.requestId, {
        phase: 'preparing', action,
        httpStatus: error instanceof AppApiError ? error.status : 0,
        reason: error instanceof AppApiError ? (codes.includes(error.code) ? error.code : 'native_refusal') :
          error instanceof TransportError ? 'native_transport' : error instanceof PeopleError ? 'people_command' :
          error instanceof TypeError ? 'type_error' : 'local_state_error',
      });
    }).finally(() => { this.running.delete(intent.requestId); });
    this.running.set(intent.requestId, operation);
    return operation;
  }

  create(input: { requestId: string; name?: string; databaseId?: string; role?: Role }): InvitationView {
    if (!input.name?.trim() && !input.databaseId?.trim()) throw new Error('Choose a canvas or enter a name.');
    if ((input.name?.trim().length ?? 0) > 128) throw new Error('Use a canvas name of at most 128 characters.');
    const role = input.role ?? 'submit';
    if (!['read', 'submit', 'write'].includes(role)) throw new Error('Choose view, propose, or edit access.');
    const intent = this.remember({
      requestId: input.requestId, direction: 'create', createdAt: Date.now(), role,
      ...(input.name?.trim() ? { name: input.name.trim() } : {}),
      ...(input.databaseId ? { databaseId: input.databaseId } : {}),
    });
    this.resumeCreate(intent, true);
    return this.pending(intent);
  }

  async inspect(invitation: string) {
    return this.client.inspectInvite(invitation, { appId: 'vectorplace' });
  }

  async join(input: { requestId: string; invitation: string; name?: string }): Promise<InvitationView> {
    const name = input.name?.trim() || 'Shared canvas';
    if (name.length > 128) throw new Error('Use a canvas name of at most 128 characters.');
    const intent = this.remember({
      requestId: input.requestId, direction: 'join', createdAt: Date.now(),
      name,
    });
    const receipt = await this.client.joinInvite(input.invitation, {
      requestId: intent.requestId, name: `canvas-${intent.requestId}`, appId: 'vectorplace',
    });
    this.store.rememberCanvasName(receipt.databaseId, intent.name!);
    return { ...receipt, direction: 'join', canvasName: intent.name };
  }

  private pending(intent: Intent): InvitationView {
    return {
      operationId: intent.requestId, direction: intent.direction,
      canvasName: intent.name, databaseId: intent.databaseId,
      role: intent.role,
      status: this.failures.has(intent.requestId) ? 'failed' : 'preparing',
      ...(this.failures.has(intent.requestId) ? { error: this.failures.get(intent.requestId) } : {}),
      ...(this.diagnostics.has(intent.requestId) ? { diagnostic: this.diagnostics.get(intent.requestId) } : {}),
    };
  }

  async status(id: string): Promise<InvitationView> {
    const intent = this.read(id);
    if (this.running.has(id)) return this.pending(intent);
    try {
      const receipt = await this.client.getInviteStatus(id);
      if (intent.direction === 'join') this.store.rememberCanvasName(receipt.databaseId, intent.name || 'Shared canvas');
      return { ...receipt, direction: intent.direction, canvasName: intent.name };
    } catch {
      return {
        ...this.pending(intent), status: 'failed',
        error: this.failures.get(id) ?? 'People could not read this invitation. Reopen People or retry with the same invitation.',
      };
    }
  }

  async cancel(id: string): Promise<InvitationView> {
    const intent = this.read(id);
    const receipt = await this.client.cancelInvite(id);
    return { ...receipt, direction: intent.direction, canvasName: intent.name };
  }

  async list(): Promise<{ operations: InvitationView[]; workerError?: string }> {
    const operations = await Promise.all(this.intents().slice(0, 12).map((intent) => this.status(intent.requestId)));
    const workerError = this.worker?.error?.message ?? this.workerError;
    return { operations, ...(workerError ? { workerError } : {}) };
  }
}
