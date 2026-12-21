// Read-only fleet dashboard. Keep raw RPC payloads, endpoints and transport errors out of every view.
import { createStdioRpcHandlers } from '../remote/stdio-server.js';
import { compareInventories } from '../remote/compare.js';
import { assertRemoteControlEnabled } from '../remote/policy.js';
import { redactSecretsText } from '../redaction.js';
import { compareSemver } from '../versions.js';
import { listFleetHosts } from './registry.js';
import { callFleetTarget, openStdioRpcClient } from './transport.js';

const local = { name: 'local', kind: 'local' };
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const clean = (s, pattern) => typeof s === 'string' && pattern.test(s) && redactSecretsText(s) === s ? s : null;
export const safeVersion = s => clean(s, /^v?\d[\w.+-]{0,63}$/);
export const safeId = s => clean(s, /^[\w.-]{1,64}$/);

/** Accept both F1 stdio status records and HTTP inventory snapshots. */
export function inventoryVersions(raw) {
  if (!Array.isArray(raw?.harnesses)) return null;
  const harnesses = [];
  for (const h of raw.harnesses) {
    const id = safeId(h?.id);
    if (!id || h.installed === false) continue;
    const version = safeVersion(h.installedVersion ?? h.version);
    const latest = safeVersion(h.latestVersion);
    const comparison = compareSemver(version, latest);
    const outdated = h.updateStatus === 'outdated' ? true :
      ['up-to-date', 'ahead', 'managed', 'pinned'].includes(h.updateStatus) ? false : comparison === null ? null : comparison < 0;
    harnesses.push({ key: id, version, outdated });
  }
  return { appVersion: safeVersion(raw.appVersion ?? raw.host?.appVersion), harnesses };
}

function doctorScore(report) {
  const errors = count(report?.summary?.errors);
  const warnings = count(report?.summary?.warnings);
  return errors === null || warnings === null ? null : Math.max(0, 100 - 10 * errors - 2 * warnings);
}

function summarize(target, [raw, doctor, backups, ps], now) {
  const inventory = inventoryVersions(raw);
  const snapshots = Array.isArray(backups?.snapshots) ? backups.snapshots : null;
  const createdAt = snapshots?.[0]?.createdAt;
  const stamp = typeof createdAt === 'string' ? Date.parse(createdAt) : NaN;
  const backupAgeSeconds = Number.isFinite(stamp) ? Math.max(0, Math.floor((now - stamp) / 1000)) : null;
  const activeAgents = ps?.available === false ? null :
    count(ps?.activeAgents) ?? (Array.isArray(ps?.activeProcesses) ? ps.activeProcesses.length : null);
  const score = doctorScore(doctor);
  const available = [inventory, score, snapshots, activeAgents].filter(value => value != null).length;
  const tools = inventory?.harnesses;
  const unknownUpdates = tools?.filter(h => h.outdated === null).length ?? null;
  return {
    name: target.name, kind: target.kind, status: available === 4 ? 'online' : available ? 'partial' : 'offline',
    appVersion: inventory?.appVersion ?? null, harnesses: tools ?? null,
    doctorScore: score, activeAgents, backupAgeSeconds, noBackups: snapshots?.length === 0,
    outdated: tools && (!tools.length || unknownUpdates < tools.length) ? tools.filter(h => h.outdated).length : null,
    unknownUpdates,
  };
}

/** Share one process across F1 calls. Never wake stopped WSL instances. */
export async function withFleetClient(target, opts, read) {
  const options = { ...opts, readonly: true, wakeStopped: false };
  if (target.kind === 'local') {
    const handlers = opts.localHandlers || createStdioRpcHandlers();
    return read((method, params) => handlers[method](params, { signal: opts.signal }));
  }
  if (target.kind === 'url') {
    return read((method, params) => (opts.callFleetTarget || callFleetTarget)(target, method, params, options));
  }
  const client = await (opts.openClient || openStdioRpcClient)(target, options);
  try {
    return await read((method, params) => client.call(method, params, options));
  } finally {
    await client.close();
  }
}

export function applyGold(rows, gold) {
  const reference = rows.find(row => row.name === gold);
  return rows.map(row => {
    let drift = null;
    if (reference?.harnesses && row.harnesses) {
      const { summary } = compareInventories(reference, row, { categories: ['harnesses'], includeDiffs: false });
      drift = summary.total ? Math.round(100 * (summary.total - summary.inSync) / summary.total) : 0;
    }
    return { ...row, drift };
  });
}

/**
 * @param {Record<string, any>} [opts]
 * @feature remote-control
 * @boundary Reads registered targets in parallel through read-only RPCs, without waking stopped WSL distros or returning endpoints or transport errors.
 */
export async function collectFleetStatus(opts = {}) {
  assertRemoteControlEnabled(opts);
  const hosts = opts.hosts || listFleetHosts(opts).hosts;
  const targets = [local, ...hosts.map(h => h.name.toLowerCase() === 'local' ? { ...h, name: '@' + h.name } : h)];
  const gold = targets.find(h => h.name.toLowerCase() === (opts.gold || 'local').toLowerCase())?.name;
  if (!gold) throw Object.assign(new Error('Unknown gold host. Run hm fleet list.'), { code: 'UNKNOWN_HOST', exitCode: 2 });

  const results = await Promise.all(targets.map(async target => {
    try {
      return await withFleetClient(target, opts, call => Promise.all([
        ['inventory', target.kind === 'url' ? { includeContent: false, includeDesktop: false } : { includeUtilities: false, includeEcosystem: false }],
        ['doctor.report', {}], ['backups.status', { limit: 1 }], ['ps', {}],
      ].map(async ([method, params]) => {
        try { return await call(method, params); }
        catch { return null; } // A missing method must not discard the other metrics.
      })));
    } catch {
      return []; // Never expose transport stderr.
    }
  }));
  opts.signal?.throwIfAborted();
  assertRemoteControlEnabled(opts);
  const now = opts.now ?? Date.now();
  const rows = targets.map((target, i) => summarize(target, results[i], now));
  return { gold, generatedAt: new Date(now).toISOString(), rows: applyGold(rows, gold) };
}
