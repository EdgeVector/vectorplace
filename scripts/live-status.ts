#!/usr/bin/env bun
/**
 * Generic Local LastDB + GitHub CI Live Status Collector for VectorPlace.
 *
 * Reads ONLY local, bounded, read-only signals:
 *  - `lastdb status` (local daemon warm-set, flush latency, open DB spools, cloud backup status)
 *  - `lastdb app status` (installed apps count)
 *  - Optional `--repo owner/name` flags via `gh run list --branch main` (throttled to 60s)
 *
 * Updates only changed Service Cards via `PATCH /api/elements/batch`.
 *
 * Usage:
 *   bun scripts/live-status.ts --seed --once --url http://127.0.0.1:3100 --repo EdgeVector/lastdb --repo EdgeVector/vectorplace
 *   bun scripts/live-status.ts --watch 30 --url http://127.0.0.1:3100 --repo EdgeVector/lastdb
 */

type CardStatus = 'healthy' | 'warn' | 'degraded' | 'neutral';

interface CardUpdate {
  status: CardStatus;
  metric: string;
  subtitle?: string;
  url?: string;
}

interface GhRun {
  workflowName: string;
  status: string;
  conclusion: string | null;
  updatedAt: string;
  url?: string;
}

interface WorkflowBucket {
  name: string;
  latestCompleted: GhRun | null;
  active: GhRun | null;
}

interface RemoteElement {
  element_id: string;
  tile_key: string;
  range_key: string;
  element_kind: string;
  primitives?: Array<Record<string, unknown>>;
}

const args = process.argv.slice(2);
const hasFlag = (name: string) => args.includes(`--${name}`);
const getFlag = (name: string, fallback: string) => {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};
const getAllFlags = (name: string): string[] => {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === `--${name}` && args[i + 1]) out.push(args[i + 1]);
  }
  return out;
};

const BASE_URL = getFlag('url', 'http://127.0.0.1:3100').replace(/\/$/, '');
const SHOULD_SEED = hasFlag('seed');
const WATCH_SECS = hasFlag('watch') ? Math.max(10, Number(getFlag('watch', '30')) || 30) : 0;
const AUTHOR_LABEL = getFlag('label', 'Live Ops');
const ORIGIN_X = Number(getFlag('x', '0')) || 0;
const ORIGIN_Y = Number(getFlag('y', '0')) || 0;
const REPOS = getAllFlags('repo').slice(0, 6);

const repoCardId = (repo: string) =>
  `ls-repo-${repo.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 26)}`;

function buildSeedPlan() {
  const frames: Array<Record<string, unknown>> = [
    {
      block: 'frame',
      element_id: 'ls-frame-node',
      title: '1 · Local LastDB Node',
      x: ORIGIN_X,
      y: ORIGIN_Y,
      w: 620,
      h: 416,
      color: '#a3e635',
      author_label: AUTHOR_LABEL,
    },
  ];
  const cards: Array<Record<string, unknown>> = [
    {
      block: 'card',
      element_id: 'ls-daemon',
      node_id: 'lastdb-daemon',
      title: 'Local LastDB daemon',
      subtitle: 'Local UDS daemon',
      status: 'healthy',
      metric: 'checking…',
      x: ORIGIN_X + 28,
      y: ORIGIN_Y + 74,
      w: 248,
      h: 118,
      color: '#a3e635',
      author_label: AUTHOR_LABEL,
    },
    {
      block: 'card',
      element_id: 'ls-spools',
      node_id: 'local-spools',
      title: 'Local Disk & Spools',
      subtitle: 'HashRange + CAS',
      status: 'healthy',
      metric: 'checking…',
      x: ORIGIN_X + 344,
      y: ORIGIN_Y + 74,
      w: 248,
      h: 118,
      color: '#a3e635',
      author_label: AUTHOR_LABEL,
    },
    {
      block: 'card',
      element_id: 'ls-apps',
      node_id: 'installed-apps',
      title: 'Installed Apps',
      subtitle: 'lastdb app status',
      status: 'healthy',
      metric: 'checking…',
      x: ORIGIN_X + 28,
      y: ORIGIN_Y + 258,
      w: 248,
      h: 118,
      color: '#a3e635',
      author_label: AUTHOR_LABEL,
    },
    {
      block: 'card',
      element_id: 'ls-cloud',
      node_id: 'cloud-sync',
      title: 'Cloud Relay & Backup',
      subtitle: 'Encrypted log sync',
      status: 'neutral',
      metric: 'checking…',
      x: ORIGIN_X + 344,
      y: ORIGIN_Y + 258,
      w: 248,
      h: 118,
      color: '#38bdf8',
      author_label: AUTHOR_LABEL,
    },
  ];
  const arrows: Array<Record<string, unknown>> = [
    {
      block: 'arrow',
      element_id: 'ls-edge-apps-daemon',
      from_id: 'ls-apps',
      from_port: 'top',
      to_id: 'ls-daemon',
      to_port: 'bottom',
      label: 'UDS',
      color: '#60a5fa',
      author_label: AUTHOR_LABEL,
    },
    {
      block: 'arrow',
      element_id: 'ls-edge-daemon-spools',
      from_id: 'ls-daemon',
      from_port: 'right',
      to_id: 'ls-spools',
      to_port: 'left',
      label: 'flush',
      color: '#60a5fa',
      author_label: AUTHOR_LABEL,
    },
    {
      block: 'arrow',
      element_id: 'ls-edge-spools-cloud',
      from_id: 'ls-spools',
      from_port: 'bottom',
      to_id: 'ls-cloud',
      to_port: 'top',
      label: 'Encrypted log',
      color: '#60a5fa',
      author_label: AUTHOR_LABEL,
    },
  ];

  if (REPOS.length > 0) {
    const ciWidth = Math.max(620, REPOS.length * 256 + 40);
    frames.push({
      block: 'frame',
      element_id: 'ls-frame-ci',
      title: '2 · GitHub CI (main)',
      x: ORIGIN_X,
      y: ORIGIN_Y + 476,
      w: ciWidth,
      h: 224,
      color: '#a78bfa',
      author_label: AUTHOR_LABEL,
    });
    REPOS.forEach((repo, idx) => {
      const shortName = repo.split('/')[1] || repo;
      cards.push({
        block: 'card',
        element_id: repoCardId(repo),
        node_id: repo.toLowerCase(),
        title: shortName,
        subtitle: repo,
        status: 'neutral',
        metric: 'checking main…',
        url: `https://github.com/${repo}/actions`,
        x: ORIGIN_X + 28 + idx * 256,
        y: ORIGIN_Y + 544,
        w: 236,
        h: 118,
        color: '#a78bfa',
        author_label: AUTHOR_LABEL,
      });
    });
  }

  return { frames, cards, arrows };
}

async function runCmd(cmd: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const proc = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { ok: code === 0, stdout, stderr };
  } catch (err) {
    return { ok: false, stdout: '', stderr: String(err) };
  }
}

function fmtUptime(secs: number): string {
  if (secs >= 86400) return `${(secs / 86400).toFixed(1)}d`;
  if (secs >= 3600) return `${(secs / 3600).toFixed(1)}h`;
  return `${Math.round(secs / 60)}m`;
}

function fmtCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

async function collectLocalSignals(): Promise<Record<string, CardUpdate>> {
  const out: Record<string, CardUpdate> = {};
  const stRes = await runCmd(['lastdb', 'status']);
  if (!stRes.ok) {
    out['ls-daemon'] = { status: 'degraded', metric: 'LastDB daemon unreachable' };
    out['ls-spools'] = { status: 'degraded', metric: 'socket offline' };
    out['ls-cloud'] = { status: 'warn', metric: 'node offline' };
  } else {
    const txt = stRes.stdout;
    const build = txt.match(/Build:\s+([^\s]+)/)?.[1] ?? 'local';
    const uptimeS = Number(txt.match(/Uptime:\s+(\d+)s/)?.[1] ?? '0');
    const meanUs = Number(txt.match(/mean\s+(\d+)\s*µs/)?.[1] ?? '0');
    const warmPct = txt.match(/\(([0-9.]+)%\s+from memory\)/)?.[1] ?? '?';
    const warmMiB = txt.match(/Warm set:\s+\d+\s+records,\s+([0-9.]+\s+[KMG]i?B)/)?.[1] ?? '?';
    const dbCount = Number(txt.match(/Databases:\s+(\d+)\s+open/)?.[1] ?? '0');

    let totalSent = 0;
    let totalSpool = 0;
    for (const m of txt.matchAll(/spool\s+(\d+)\s+of\s+(\d+)\s+sent/g)) {
      totalSent += Number(m[1]);
      totalSpool += Number(m[2]);
    }
    const unsent = Math.max(0, totalSpool - totalSent);
    const cloudLine = txt.match(/Cloud sync:\s+([^\n]+)/)?.[1]?.trim() ?? 'off';
    const snapTime = txt.match(/Snapshot:\s+\d{4}-\d{2}-\d{2}\s+(\d{2}:\d{2})/)?.[1] ?? '';
    const snapSize = txt.match(/Snapshot:[^\n]*,\s+([0-9.]+\s+[KMG]i?B)/)?.[1] ?? '';

    const flushMs = meanUs > 0 ? `${(meanUs / 1000).toFixed(2)}ms` : '0ms';
    out['ls-daemon'] = {
      status: meanUs > 15_000 ? 'warn' : 'healthy',
      subtitle: `${build.replace(/^0\.1\.0-/, '').replace(/\.g[0-9a-f]+$/, '')} · UDS`,
      metric: `${warmPct}% warm · ${flushMs} · up ${fmtUptime(uptimeS)}`,
    };
    out['ls-spools'] = {
      status: unsent > 250 ? 'warn' : 'healthy',
      subtitle: `${dbCount} open DBs · HashRange`,
      metric: `${fmtCompact(totalSent)} sent · ${unsent} pend · ${warmMiB.replace(' MiB', 'M')}`,
    };
    const connected = cloudLine.toLowerCase().includes('connected');
    out['ls-cloud'] = {
      status: connected ? 'healthy' : 'neutral',
      metric:
        connected && snapTime
          ? `connected · snap ${snapTime}${snapSize ? ` (${snapSize})` : ''}`
          : cloudLine.slice(0, 44),
    };
  }

  const appRes = await runCmd(['lastdb', 'app', 'status']);
  if (appRes.ok) {
    try {
      const apps = JSON.parse(appRes.stdout) as Array<{ state: string }>;
      const active = apps.filter((a) => a.state === 'current').length;
      out['ls-apps'] = {
        status: active > 0 ? 'healthy' : 'neutral',
        metric: `${active} active · ${apps.length - active} inactive · ${apps.length} total`,
      };
    } catch {
      out['ls-apps'] = { status: 'warn', metric: 'parse error' };
    }
  }
  return out;
}

function isLowSignalWorkflow(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return (
    lower === 'dependabot updates' ||
    lower.startsWith('dependabot') ||
    lower === 'codeql' ||
    lower.startsWith('codeql')
  );
}

function isCiRequiredWorkflow(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return lower === 'ci-required' || lower === 'ci required';
}

function isFailureConclusion(conclusion: string | null | undefined): boolean {
  return conclusion === 'failure' || conclusion === 'timed_out' || conclusion === 'action_required';
}

function shortWorkflowName(raw: string): string {
  const trimmed = String(raw || 'ci').trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'ci-required' || lower === 'ci required') return 'ci-required';
  if (lower === 'dependabot updates' || lower.startsWith('dependabot')) return 'dependabot';
  if (lower === 'dev sharing' || lower.startsWith('dev sharing')) return 'dev-share';
  if (lower === 'install-proof' || lower.includes('install-proof')) return 'install-proof';
  const stripped = trimmed
    .replace(/^check\s+daily\s+install\s+run\s+(?=\S)/i, '')
    .replace(/^check\s+daily\s+(?=\S)/i, '')
    .trim();
  const clean = (stripped || trimmed).replace(/\s+/g, ' ');
  return clean.length <= 14 ? clean : clean.slice(0, 14).trimEnd();
}

function fmtAge(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '?';
  const minsAgo = Math.max(0, Math.round((Date.now() - ms) / 60_000));
  if (minsAgo < 60) return `${minsAgo}m`;
  const hours = Math.round(minsAgo / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function runUpdatedMs(run: GhRun | null): number {
  if (!run?.updatedAt) return 0;
  const ms = Date.parse(run.updatedAt);
  return Number.isFinite(ms) ? ms : 0;
}

function isStartupFailure(conclusion: string | null | undefined): boolean {
  return conclusion === 'startup_failure';
}

function isKnownStatus(status: string | undefined): status is 'healthy' | 'warn' | 'degraded' {
  return status === 'healthy' || status === 'warn' || status === 'degraded';
}

function summarizeWorkflowRuns(
  runs: GhRun[],
  repo: string,
  priorStatus?: CardStatus,
): CardUpdate | null {
  const fallbackUrl = `https://github.com/${repo}/actions`;
  if (runs.length === 0) {
    return { status: 'neutral', metric: 'no recent main runs', url: fallbackUrl };
  }

  const byWorkflow = new Map<string, WorkflowBucket>();
  for (const run of runs) {
    const name = String(run.workflowName || 'workflow').trim() || 'workflow';
    let bucket = byWorkflow.get(name);
    if (!bucket) {
      bucket = { name, latestCompleted: null, active: null };
      byWorkflow.set(name, bucket);
    }
    if (
      (run.status === 'in_progress' || run.status === 'queued') &&
      (!bucket.active || runUpdatedMs(run) > runUpdatedMs(bucket.active))
    ) {
      bucket.active = run;
    }
    if (
      run.status === 'completed' &&
      run.conclusion &&
      run.conclusion !== 'skipped' &&
      run.conclusion !== 'cancelled' &&
      (!bucket.latestCompleted || runUpdatedMs(run) > runUpdatedMs(bucket.latestCompleted))
    ) {
      bucket.latestCompleted = run;
    }
  }

  const allWorkflows = [...byWorkflow.values()];
  const primaryWorkflows = allWorkflows.filter((wf) => !isLowSignalWorkflow(wf.name));
  const candidates = primaryWorkflows.length > 0 ? primaryWorkflows : allWorkflows;

  // 1. Any primary workflow whose latest completed run failed surfaces immediately (never masked)
  const failedWorkflows = candidates
    .filter((wf) => wf.latestCompleted && isFailureConclusion(wf.latestCompleted.conclusion))
    .sort((a, b) => {
      const aCi = isCiRequiredWorkflow(a.name) ? 1 : 0;
      const bCi = isCiRequiredWorkflow(b.name) ? 1 : 0;
      if (aCi !== bCi) return bCi - aCi;
      return runUpdatedMs(b.latestCompleted) - runUpdatedMs(a.latestCompleted);
    });
  if (failedWorkflows.length > 0) {
    const chosen = failedWorkflows[0];
    const failRun = chosen.latestCompleted!;
    return {
      status: 'degraded',
      metric: `main FAIL · ${shortWorkflowName(chosen.name)}`,
      url: failRun.url || fallbackUrl,
    };
  }

  // 2. Otherwise select primary completed workflow (ci-required preferred, else newest completed)
  const completedCandidates = candidates
    .filter((wf) => wf.latestCompleted !== null)
    .sort((a, b) => {
      const aCi = isCiRequiredWorkflow(a.name) ? 1 : 0;
      const bCi = isCiRequiredWorkflow(b.name) ? 1 : 0;
      if (aCi !== bCi) return bCi - aCi;
      return runUpdatedMs(b.latestCompleted) - runUpdatedMs(a.latestCompleted);
    });
  const primaryCompleted = completedCandidates[0] ?? null;

  const activeCandidates = candidates.filter((wf) => wf.active !== null);
  const activeWf =
    activeCandidates.find((wf) => isCiRequiredWorkflow(wf.name)) ?? activeCandidates[0] ?? null;

  if (primaryCompleted?.latestCompleted?.conclusion === 'success') {
    if (activeWf?.active) {
      return {
        status: 'healthy',
        metric: `main ✓ · ↻ ${shortWorkflowName(activeWf.name)}`,
        url: activeWf.active.url || fallbackUrl,
      };
    }
    const okRun = primaryCompleted.latestCompleted;
    return {
      status: 'healthy',
      metric: `main ✓ · ${shortWorkflowName(primaryCompleted.name)} · ${fmtAge(okRun.updatedAt)}`,
      url: okRun.url || fallbackUrl,
    };
  }

  // Transient GitHub Actions startup_failure -> warn (not unknown/neutral)
  if (primaryCompleted?.latestCompleted && isStartupFailure(primaryCompleted.latestCompleted.conclusion)) {
    const errRun = primaryCompleted.latestCompleted;
    return {
      status: 'warn',
      metric: `ci startup err · ${shortWorkflowName(primaryCompleted.name)}`,
      url: errRun.url || fallbackUrl,
    };
  }

  // All recent runs still in flight -> preserve previously known status instead of falling back to unknown
  if (activeWf?.active) {
    const preserved: CardStatus = isKnownStatus(priorStatus) ? priorStatus : 'neutral';
    return {
      status: preserved,
      metric:
        preserved === 'healthy'
          ? `main ✓ · ↻ ${shortWorkflowName(activeWf.name)}`
          : `↻ running · ${shortWorkflowName(activeWf.name)}`,
      url: activeWf.active.url || fallbackUrl,
    };
  }

  const latest = primaryCompleted?.latestCompleted ?? runs[0];
  return {
    status: isKnownStatus(priorStatus) ? priorStatus : 'neutral',
    metric: `${latest.conclusion ?? latest.status} · ${shortWorkflowName(latest.workflowName)}`,
    url: latest.url || fallbackUrl,
  };
}

async function collectGitHubSignals(
  existing: Map<string, RemoteElement>,
): Promise<Record<string, CardUpdate | null>> {
  const out: Record<string, CardUpdate | null> = {};
  await Promise.all(
    REPOS.map(async (repo) => {
      const id = repoCardId(repo);
      const fallbackUrl = `https://github.com/${repo}/actions`;
      const prevMeta = (existing.get(id)?.primitives ?? []).find((p) => p && p.t === 'meta') as
        | { status?: CardStatus }
        | undefined;
      const priorStatus = prevMeta?.status;

      const res = await runCmd([
        'gh',
        'run',
        'list',
        '-R',
        repo,
        '--branch',
        'main',
        '--limit',
        '30',
        '--json',
        'workflowName,status,conclusion,updatedAt,url',
      ]);
      if (!res.ok) {
        // Transient probe failure: preserve known state (lets UI age into Stale) instead of wiping to Unknown
        out[id] = isKnownStatus(priorStatus)
          ? null
          : { status: 'neutral', metric: 'gh status unavailable', url: fallbackUrl };
        return;
      }
      try {
        const runs = JSON.parse(res.stdout) as GhRun[];
        out[id] = summarizeWorkflowRuns(Array.isArray(runs) ? runs : [], repo, priorStatus);
      } catch {
        out[id] = isKnownStatus(priorStatus)
          ? null
          : { status: 'neutral', metric: 'parse error', url: fallbackUrl };
      }
    }),
  );
  return out;
}

async function fetchElements(): Promise<Map<string, RemoteElement>> {
  const res = await fetch(`${BASE_URL}/api/elements`);
  if (!res.ok) throw new Error(`GET ${BASE_URL}/api/elements failed: HTTP ${res.status}`);
  const data = (await res.json()) as { elements?: RemoteElement[] };
  return new Map((data.elements ?? []).map((el) => [el.element_id, el]));
}

async function seedBoard(): Promise<number> {
  const plan = buildSeedPlan();
  const existing = await fetchElements();
  const toCreate = [...plan.frames, ...plan.cards].filter(
    (item) => !existing.has(String(item.element_id)),
  );
  let count = 0;
  if (toCreate.length > 0) {
    const res = await fetch(`${BASE_URL}/api/elements/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ elements: toCreate }),
    });
    if (!res.ok) throw new Error(`Seed failed: HTTP ${res.status}`);
    count += toCreate.length;
  }
  const after = await fetchElements();
  const arrowsToCreate = plan.arrows.filter((a) => !after.has(String(a.element_id)));
  if (arrowsToCreate.length > 0) {
    const res = await fetch(`${BASE_URL}/api/elements/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ elements: arrowsToCreate }),
    });
    if (!res.ok) throw new Error(`Arrow seed failed: HTTP ${res.status}`);
    count += arrowsToCreate.length;
  }
  return count;
}

const HEARTBEAT_MS = 180_000;
let cachedGh: Record<string, CardUpdate | null> = {};
let lastGhAt = 0;

async function syncOnce(forceGh = false): Promise<number> {
  const existing = await fetchElements();
  const local = await collectLocalSignals();
  const now = Date.now();
  if (REPOS.length > 0 && (forceGh || now - lastGhAt >= 60_000)) {
    cachedGh = await collectGitHubSignals(existing);
    lastGhAt = now;
  }
  const desired: Record<string, CardUpdate | null> = { ...cachedGh, ...local };
  const updates: Array<Record<string, unknown>> = [];

  for (const [id, next] of Object.entries(desired)) {
    if (!next) continue;
    const el = existing.get(id);
    if (!el) continue;
    const meta = (el.primitives ?? []).find((p) => p && p.t === 'meta') as
      | { status?: string; metric?: string; subtitle?: string; url?: string; updated_ms?: number }
      | undefined;
    const heartbeatDue =
      next.status !== 'neutral' && now - Number(meta?.updated_ms || 0) >= HEARTBEAT_MS;
    if (
      !heartbeatDue &&
      meta?.status === next.status &&
      (meta?.metric ?? '') === next.metric &&
      (next.subtitle === undefined || (meta?.subtitle ?? '') === next.subtitle) &&
      (next.url === undefined || (meta?.url ?? '') === next.url)
    ) {
      continue;
    }
    updates.push({
      tile_key: el.tile_key,
      range_key: el.range_key,
      block_patch: {
        status: next.status,
        metric: next.metric,
        ...(next.subtitle !== undefined ? { subtitle: next.subtitle } : {}),
        ...(next.url !== undefined ? { url: next.url } : {}),
      },
    });
  }
  if (updates.length === 0) return 0;

  const res = await fetch(`${BASE_URL}/api/elements/batch`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ updates }),
  });
  if (!res.ok) throw new Error(`PATCH /api/elements/batch failed: HTTP ${res.status}`);
  return updates.length;
}

async function main() {
  if (SHOULD_SEED) {
    const n = await seedBoard();
    console.log(`[live-status] seeded=${n} target=${BASE_URL}`);
  }
  const changed = await syncOnce(true);
  console.log(`[live-status] synced ${changed} changed cards @ ${new Date().toLocaleTimeString()}`);
  if (WATCH_SECS > 0) {
    console.log(`[live-status] watching every ${WATCH_SECS}s (GitHub CI throttled to 60s)`);
    setInterval(async () => {
      try {
        const n = await syncOnce(false);
        if (n > 0) console.log(`[live-status] pushed ${n} update(s) @ ${new Date().toLocaleTimeString()}`);
      } catch (err) {
        console.error(`[live-status] tick error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }, WATCH_SECS * 1000);
  }
}

void main();
