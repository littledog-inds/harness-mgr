import { readFleetRegistry, validateFleetHostName } from '../fleet/registry.js';
import { openStdioRpcClient } from '../fleet/transport.js';
import { captureArtifact, parseArtifact } from '../remote/push-artifact.js';
import { pushRoots, requireSafe } from '../remote/push-files.js';
import { sanitizeRemoteString } from '../remote/sanitize.js';
import { CliError, isDryRun } from './shared.js';

function usage(message) {
  return new CliError(message, { code: 'INVALID_OPTION', exitCode: 2,
    hint: 'hm remote push <skill:name|rule:CLAUDE.md|statusline|theme|mcp:name> --to <hosts> [--dry-run] [--on-drift keep-local|overwrite]' });
}

function resolveHosts(raw, deps) {
  const names = [...new Set(String(raw ?? '').split(',').map((n) => n.trim().toLowerCase()))];
  if (names.some((n) => !validateFleetHostName(n).ok)) throw usage('Specify fleet aliases with --to.');
  let hosts;
  try {
    hosts = (deps.readFleetRegistry || readFleetRegistry)({ configDir: deps.configDir }).hosts;
  } catch {
    throw new CliError('Cannot read the fleet registry.', { exitCode: 1, code: 'FLEET_READ_FAILED' });
  }
  return names.map((name) => {
    const host = hosts.find((h) => h.name.toLowerCase() === name);
    if (!host || !['ssh', 'wsl', 'docker'].includes(host.kind)) throw usage('Use registered SSH, WSL or Docker aliases.');
    return host;
  });
}

const SAFE_ERRORS = new Set([
  'BACKUP_SIZE_LIMIT', 'LEGACY_CONFIG', 'PUSH_REFUSED', 'RPC_TIMEOUT', 'REMOTE_DISABLED', 'SSH_UNAVAILABLE',
  'WSL_DISTRO_STOPPED', 'WSL_DISTRO_NOT_FOUND', 'WSL_UNAVAILABLE', 'DOCKER_UNAVAILABLE', 'METHOD_NOT_FOUND',
]);

async function pushTo(host, params, ctx, deps, progress) {
  const open = deps.openStdioRpcClient || openStdioRpcClient;
  const dryRun = isDryRun(ctx);
  const opts = { signal: ctx.signal, timeoutMs: 60_000 };
  const client = await open(host, { receivePush: true, readonly: dryRun, signal: ctx.signal });
  try {
    progress.phase = 'preview';
    const preview = await client.call('push.preview', params, opts);
    const { status, previewId, requiredEnv, platform, drift, diff } = preview;
    requireSafe(['planned', 'conflict', 'skipped', 'unchanged'].includes(status) && typeof diff === 'string'
      && Array.isArray(requiredEnv) && typeof previewId === 'string' && typeof platform === 'string');
    const report = { host: host.name, status, platform, drift, requiredEnv, diff, backupId: null };
    const print = ctx.jsonMode ? console.error : console.log;
    if (!ctx.jsonMode || !dryRun) {
      print(sanitizeRemoteString(`${host.name} (${platform}) ${status}${drift ? ' [drift]' : ''}`));
      if (diff) print(sanitizeRemoteString(diff, { multiline: true }));
      for (const entry of requiredEnv) print(sanitizeRemoteString(`${entry.name} present: ${entry.present === true}`));
      if (status === 'conflict') print('Use --on-drift keep-local or --on-drift overwrite.');
    }
    if (!dryRun && status === 'planned') {
      progress.phase = 'apply';
      const applied = await client.call('push.apply', { previewId }, opts);
      requireSafe(applied.status === 'applied');
      report.status = 'applied';
      report.backupId = applied.backupId;
      if (!ctx.jsonMode) print(sanitizeRemoteString(`${host.name} applied${applied.backupId ? ' (backup ' + applied.backupId + ')' : ''}`));
    }
    return report;
  } finally {
    await client.close();
  }
}

export async function cmdRemotePush(rest, ctx, deps = {}) {
  const allowed = new Set(['--to', '--on-drift', '--dry-run', '-n', '--json', '--format', '--no-color', '--no-input', '--yes', '-y']);
  if (rest.length !== 1 || [...ctx.flags].some((f) => !allowed.has(f))) throw usage('Expected one artifact and fleet options.');
  const [selector] = rest;
  const onDrift = ctx.cliOnDrift?.trim().toLowerCase() ?? 'refuse';
  if (!['refuse', 'keep-local', 'overwrite'].includes(onDrift)) throw usage('Push supports keep-local or overwrite.');
  try {
    parseArtifact(selector);
  } catch {
    throw usage('Invalid artifact selector.');
  }
  const hosts = resolveHosts(ctx.cliTo, deps);
  let bundle;
  try {
    bundle = captureArtifact(selector, pushRoots(deps));
  } catch (err) {
    if (err.code === 'ESECRET') throw new CliError('Plaintext secret refused before transfer.', { code: err.code, exitCode: 1 });
    throw new CliError('Cannot safely read or serialize this artifact.', { code: 'PUSH_REFUSED', exitCode: 1 });
  }
  const dryRun = isDryRun(ctx);
  const results = [];
  for (const host of hosts) {
    ctx.signal?.throwIfAborted();
    const progress = { phase: 'connect' };
    try {
      results.push(await pushTo(host, { selector, bundle, onDrift }, ctx, deps, progress));
    } catch (err) {
      ctx.signal?.throwIfAborted();
      const code = SAFE_ERRORS.has(err?.code) ? err.code : 'PUSH_FAILED';
      results.push({ host: host.name, status: 'failed', phase: progress.phase, code });
      if (!ctx.jsonMode) console.error(`${host.name} failed during ${progress.phase} (${code}). Check the target before retrying.`);
    }
  }
  const ok = !results.some((r) => r.status === 'failed' || (!dryRun && r.status === 'conflict'));
  if (ctx.jsonMode) console.log(JSON.stringify({ ok, dryRun, results }));
  if (!ok) process.exitCode = 1;
}
