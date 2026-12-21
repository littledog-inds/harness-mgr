import { getAppVersion } from '../app-version.js';
import { createDefaultToolHandlers } from '../mcp-server.js';
import { getFleetHost } from './registry.js';
import { inventoryVersions, safeId, withFleetClient } from './status.js';
import { redactSecretsText } from '../redaction.js';

const number = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const skew = (local, remote) => ({ local, remote, different: local && remote ? local !== remote : null });

export function projectPreflight(name, raw, local) {
  const inventory = inventoryVersions(raw);
  const localVersions = new Map(inventoryVersions(local)?.harnesses.map(h => [h.key, h.version]));
  const auth = new Map();
  for (const h of Array.isArray(raw?.harnesses) ? raw.harnesses : []) {
    if (safeId(h?.id) && ['present', 'missing', 'unknown', 'n/a'].includes(h.status)) auth.set(h.id, h.status);
  }
  const branch = raw?.git?.branch;
  return {
    name, hm: skew(getAppVersion(), inventory?.appVersion ?? null),
    harnesses: inventory?.harnesses.map(h => ({
      id: h.key, auth: auth.get(h.key) || 'unknown', version: skew(localVersions.get(h.key) ?? null, h.version),
    })) ?? null,
    diskFreeBytes: number(raw?.diskFreeBytes),
    git: typeof raw?.git?.dirty === 'boolean' ? {
      dirty: raw.git.dirty,
      branch: typeof branch === 'string' && (/^[\w./-]{1,128}$/.test(branch) || branch === '(detached)') &&
        redactSecretsText(branch) === branch ? branch : null,
    } : null,
    sessions: Object.fromEntries(['tmux', 'rex', 'herdr'].map(k => [k, number(raw?.sessions?.[k])])),
    codexQuota: ['available', 'limited'].includes(raw?.codexQuota) ? raw.codexQuota : 'unknown',
  };
}

/** @param {string} name @param {Record<string, any>} [opts] */
export async function remotePreflight(name, opts = {}) {
  const host = getFleetHost(name, opts);
  if (!host) throw Object.assign(new Error('Unknown fleet host. Run hm fleet list.'), { exitCode: 2, code: 'UNKNOWN_HOST' });
  try {
    const [raw, local] = await Promise.all([
      withFleetClient(host, opts, call => call('preflight', {})),
      createDefaultToolHandlers().hm_status({ installedOnly: true, fields: ['id', 'installed', 'installedVersion'] }, { signal: opts.signal }),
    ]);
    if (!Array.isArray(raw?.harnesses)) throw new Error('Invalid preflight response');
    return projectPreflight(host.name, raw, local);
  } catch {
    opts.signal?.throwIfAborted();
    throw new Error('Preflight failed. Check the fleet connection and the remote hm version.');
  }
}

export function formatPreflight(report) {
  const version = v => (v.remote ?? '?') + ' (local ' + (v.local ?? '?') + (v.different ? ', skew' : '') + ')';
  return [
    report.name + '  hm ' + version(report.hm),
    ...(report.harnesses || []).map(h => h.id + ' ' + version(h.version) + '  auth: ' + h.auth),
    'Codex quota: ' + report.codexQuota,
    'Disk free: ' + (report.diskFreeBytes == null ? '?' : (report.diskFreeBytes / 2 ** 30).toFixed(2) + ' GiB'),
    'Git: ' + (report.git ? (report.git.branch ?? '?') + (report.git.dirty ? ' dirty' : ' clean') : 'unknown'),
    'Sessions: ' + Object.entries(report.sessions).map(([k, v]) => k + '=' + (v ?? '?')).join(' '),
  ].join('\n');
}
