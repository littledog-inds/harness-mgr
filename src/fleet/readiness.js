// Probes run on the target, never against client-supplied paths or commands.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getAppVersion } from '../app-version.js';
import { scanHarnessConfigsAndMcps } from '../ecosystem/mcp.js';
import { resolveHarnessMcpPaths } from '../ecosystem/mcp-paths.js';
import { isRemoteOrWslUncPath, resolveLocalPathSafe } from '../ecosystem/shared.js';
import { checkAuthPresence } from '../doctor/auth.js';
import { resolveMuxBinary, runMuxCommand } from '../mux/detect.js';
import { listHerdrPanes } from '../mux/herdr.js';
import { parseRexSessionsOutput } from '../mux/rex.js';
import { buildSafeHandoffEnv, resolveSafeExternalCommand } from '../safe-env.js';
import { openRegularFileNoFollow } from '../session-usage.js';
import { redactSecretsText } from '../redaction.js';

export function projectGitStatus(text) {
  const [head, ...changes] = text.split(/\r?\n/);
  if (!head.startsWith('## ')) return null;
  const branch = head.slice(3).replace(/^(?:No commits yet on |Initial commit on )/, '').split('..')[0];
  return {
    branch: branch.startsWith('HEAD (') ? '(detached)' :
      /^[\w./-]{1,128}$/.test(branch) && redactSecretsText(branch) === branch ? branch : null,
    dirty: changes.some(Boolean),
  };
}

async function gitStatus(signal) {
  const git = resolveSafeExternalCommand('git');
  if (!git) return null;
  const { stdout } = await promisify(execFile)(git, [
    '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    'status', '--porcelain=v1', '--branch', '--ignore-submodules=all',
  ], {
    shell: false, windowsHide: true, timeout: 2000, maxBuffer: 512 * 1024,
    env: { ...buildSafeHandoffEnv(), LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' }, signal: signal || undefined,
  });
  return projectGitStatus(stdout);
}

// An SSH process usually runs outside the multiplexer. Query the servers directly.
async function countBackend(backend, opts) {
  const binary = resolveMuxBinary(backend, opts);
  if (!binary) return null;
  if (backend === 'herdr') {
    const { ok, panes } = await listHerdrPanes({ ...opts, binary });
    if (!ok || panes.some(p => !p.session)) return null;
    return new Set(panes.map(p => p.session)).size;
  }
  const args = backend === 'tmux' ? ['list-sessions', '-F', '#{session_id}'] : ['--autostart=false', 'ls', '--json'];
  const result = await runMuxCommand(binary, args, opts);
  if (!result.ok) {
    const missingSocket = result.stderr.includes('error connecting to ') && result.stderr.includes('(No such file or directory)');
    return backend === 'tmux' && (/no server running/i.test(result.stderr) || missingSocket) ? 0 : null;
  }
  if (backend === 'rex') return parseRexSessionsOutput(result.stdout)?.length ?? null;
  const ids = result.stdout.split(/\r?\n/).filter(Boolean);
  return ids.every(id => /^\$\d+$/.test(id)) ? new Set(ids).size : null;
}

export async function sessionCounts(opts) {
  const counts = await Promise.all(['tmux', 'rex', 'herdr'].map(async backend => {
    const total = await countBackend(backend, opts).catch(() => null);
    return [backend, total];
  }));
  return Object.fromEntries(counts);
}

// Only use recent Codex token_count events with a live reset window. Never send log text.
export function quotaFromTail(text, now) {
  for (const line of text.split('\n').reverse()) {
    if (!line.includes('"rate_limits"')) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; } // A bounded tail may start inside a record.
    const limits = event?.payload?.rate_limits;
    const age = now - Date.parse(event?.timestamp);
    if (event?.payload?.type !== 'token_count' || !(age >= 0 && age <= 3600_000) || !limits) continue;
    const windows = [limits.primary, limits.secondary].filter(w =>
      Number.isFinite(w?.used_percent) && w.used_percent >= 0 && Number.isFinite(w.resets_at) && w.resets_at * 1000 > now);
    if (windows.length) return windows.some(w => w.used_percent >= 100) ? 'limited' : 'available';
  }
  return 'unknown';
}

export function recentQuota(home, now, env = process.env) {
  if (env.CODEX_HOME && isRemoteOrWslUncPath(env.CODEX_HOME)) return 'unknown';
  const { codexHome } = resolveHarnessMcpPaths({ home, env });
  const root = resolveLocalPathSafe(codexHome);
  if (!root.isDirectory) return 'unknown';
  for (const time of [now, now - 3600_000]) {
    const date = new Date(time);
    let dir = root.path;
    try {
      for (const part of ['sessions', String(date.getFullYear()),
        String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')]) {
        dir = path.join(dir, part);
        if (!fs.lstatSync(dir).isDirectory()) return 'unknown';
      }
      if (fs.realpathSync(dir) !== dir) return 'unknown';
      const files = fs.readdirSync(dir).filter(f => /^rollout-[\w.-]+\.jsonl$/.test(f)).sort().reverse();
      for (const file of files.slice(0, 3)) {
        const handle = openRegularFileNoFollow(path.join(dir, file));
        if (!handle) continue;
        try {
          const buf = Buffer.alloc(Math.min(handle.size, 128 * 1024));
          const n = fs.readSync(handle.fd, buf, 0, buf.length, handle.size - buf.length);
          const health = quotaFromTail(buf.toString('utf8', 0, n), now);
          if (health !== 'unknown') return health;
        } finally { fs.closeSync(handle.fd); }
      }
    } catch { /* No session directory, or unavailable metadata. */ }
    if (date.getHours() !== 0) break;
  }
  return 'unknown';
}

export function authStates(harnesses, home, env = process.env) {
  const { configs } = scanHarnessConfigsAndMcps({
    home, env, localAppData: env.LOCALAPPDATA, isDefaultHomeDir: env === process.env, presenceOnly: true,
  });
  const auth = checkAuthPresence(harnesses, { configs }, { homeDir: home, env, _isDefaultHomeDir: env === process.env });
  const byId = new Map(auth.harnesses.map(h => [h.id, h.status]));
  return harnesses.map(h => ({ id: h.id, version: h.installedVersion, status: byId.get(h.id) || 'unknown' }));
}

/**
 * @param {any} tools
 * @param {{signal?: AbortSignal | null}} ctx
 * @feature remote-control
 * @boundary Checks auth presence, cached quota, disk, Git and live mux sessions on the target. Accepts no client paths or commands and omits raw auth, logs, paths and session names.
 */
export async function collectReadiness(tools, ctx) {
  const { signal } = ctx;
  const home = os.homedir();
  const [status, disk, git, sessions] = await Promise.all([
    tools.hm_status({ installedOnly: true, fields: ['id', 'installed', 'installedVersion'] }, ctx),
    fs.promises.statfs('.').then(s => s.bavail * s.bsize).catch(() => null),
    gitStatus(signal).catch(() => null),
    sessionCounts({ signal, timeoutMs: 750 }),
  ]);
  return {
    appVersion: getAppVersion(),
    harnesses: authStates(status.harnesses, home),
    diskFreeBytes: disk, git, sessions,
    codexQuota: status.harnesses.some(h => h.id === 'codex') ? recentQuota(home, Date.now()) : 'unknown',
  };
}
