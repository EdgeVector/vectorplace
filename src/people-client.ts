import { accessSync, constants, existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import manifest from '../lastdb-app.json';

// The invitation fields VectorPlace consumes. People validates its own command responses.
type Role = 'read' | 'submit' | 'write';
export type PeopleStatus = {
  operationId: string;
  databaseId: string;
  role: Role;
  status: string;
  retryable?: boolean;
  diagnostic?: { phase: string; action: string; httpStatus: number; reason: string };
};
type Request = { requestId: string; appId: string };
type Client = {
  inspectInvite(invitation: string, options: { appId: string }): Promise<unknown>;
  createInvite(database: string, options: Request & { role: Role }): Promise<PeopleStatus>;
  joinInvite(invitation: string, options: Request & { name: string }): Promise<PeopleStatus>;
  getInviteStatus(id: string): Promise<PeopleStatus>;
  cancelInvite(id: string): Promise<PeopleStatus>;
  startInviteWorker(options: { intervalMs: number }): { stop(): void; readonly error?: Error };
  listCircles(): Promise<unknown[]>;
};

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const clientPackage = '@lastdb/people-client';

function releaseFile(source: string, path: string): string {
  const file = realpathSync(join(source, path));
  if (!file.startsWith(source + sep)) throw new Error('Path outside the installed release.');
  return file;
}

// The product gate passes the source verified by app-dependency. Installed apps
// get that source only through the active receipt below, never through PATH.
export function peopleFromRelease(directory: string, dataDir: string, installed?: { id: string; version: string }) {
  const source = realpathSync(directory);
  const app = readJson(releaseFile(source, 'lastdb-app.json'));
  const pkg = readJson(releaseFile(source, 'package.json'));
  const range = (manifest.dependencies as Record<string, string>)[app.app_id];
  if (installed && (app.app_id !== installed.id || app.version !== installed.version)) {
    throw new Error('People source differs from its Registry receipt.');
  }
  if (!range || !Bun.semver.satisfies(app.version, range) || app.app_api_version !== manifest.app_api_version ||
      pkg.name !== clientPackage || pkg.version !== app.version) {
    throw new Error('Incompatible People release.');
  }
  const link = app.install.links.find(({ command }: { command: string }) => command === app.app_id);
  if (!link) throw new Error('People release has no command.');
  const peoplePath = releaseFile(source, link.source);
  accessSync(peoplePath, constants.X_OK);
  const { peopleClient, PeopleError } = require(releaseFile(source, pkg.exports['.'].import));
  const client: Client = peopleClient({ dataDir, peoplePath });
  if (typeof PeopleError !== 'function' || typeof client.startInviteWorker !== 'function') {
    throw new Error('People release lacks invitation support.');
  }
  return { client, PeopleError: PeopleError as typeof Error, version: app.version as string };
}

export function installedPeople(dataDir: string) {
  const root = process.env.LASTDB_APPS_ROOT || join(homedir(), '.local/share/lastdb-apps');
  for (const id of Object.keys(manifest.dependencies)) {
    // Resolve current once so the receipt, module and executable share a release.
    const current = realpathSync(join(root, id, 'current'));
    const source = releaseFile(current, 'source');
    const pkg = join(source, 'package.json');
    if (!existsSync(pkg) || readJson(releaseFile(source, 'package.json')).name !== clientPackage) continue;
    const receipt = readJson(releaseFile(current, 'lastdb-app-install.json'));
    const { listing } = receipt;
    if (receipt.version !== 1 || receipt.inactive !== false || !['pinned', 'flag', 'env'].includes(receipt.trust) ||
        receipt.app_id !== id || listing.app_id !== id || listing.status !== 'listed' ||
        listing.api_version !== manifest.app_api_version || receipt.app_version !== listing.app_version ||
        (receipt.app_api_version ?? listing.api_version) !== listing.api_version ||
        !/^[a-f0-9]{40}$/.test(receipt.sha) || receipt.sha !== listing.sha) {
      throw new Error('People release does not match its active Registry receipt.');
    }
    return peopleFromRelease(source, dataDir, { id, version: receipt.app_version });
  }
  throw new Error('Install a compatible People release to use invitations.');
}
