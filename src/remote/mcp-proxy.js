// Two separate decisions: which SSH fleet hosts may supply a name, and which local
// programs the source account exports. Neither peer can supply executable arguments.
import path from 'node:path';
import { spawn } from 'node:child_process';
import { getFleetHost, getFleetRegistryPath, readTrustedFleetJson, FLEET_LABEL_RE } from '../fleet/registry.js';
import { FLEET_SSH_ARGS } from '../fleet/transport.js';
import { buildSafeHandoffEnv, resolveSafeExternalCommand } from '../safe-env.js';
import { terminateChildProcess } from '../subprocess.js';
import { assertRemoteControlEnabled, readRemoteControlConfig } from './policy.js';
import { mcpFrameFilter } from './mcp-frames.js';

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const BASE_ENV = ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LOCALAPPDATA', 'APPDATA'];

function childEnv(ssh) {
  const safe = buildSafeHandoffEnv(process.env);
  const names = ssh ? [...BASE_ENV, 'SSH_AUTH_SOCK'] : BASE_ENV;
  const env = {};
  for (const key of names) {
    // process.env is case-insensitive on Windows, but its scrubbed copy is not.
    const value = key === 'PATH' ? safe.PATH : process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function own(map, key) {
  return map && typeof map === 'object' && !Array.isArray(map) && Object.hasOwn(map, key) ? map[key] : null;
}

/**
 * @param {string} server
 * @param {string | null} from Null only for the source-side serve-mcp command.
 * @param {{ resolve?: typeof resolveSafeExternalCommand }} [deps]
 * @feature remote-control
 * @boundary Requires explicit MCP exports on the source and host/server pairs on the client. Uses SSH stdio only, without a shell, forwarding, child diagnostics or inherited tokens.
 */
export function mcpInvocation(server, from, { resolve = resolveSafeExternalCommand } = {}) {
  assertRemoteControlEnabled({});
  if (typeof server !== 'string' || !NAME.test(server)) return null;
  const file = path.join(path.dirname(getFleetRegistryPath()), 'mcp.json');
  const policy = readTrustedFleetJson(file)?.parsed;
  if (from === null) {
    const entry = own(policy?.servers, server);
    const args = entry?.args === undefined ? [] : entry.args;
    if (typeof entry?.command !== 'string' || !NAME.test(entry.command) ||
        !Array.isArray(args) || !args.every(a => typeof a === 'string' && !a.includes('\0')) ||
        Object.keys(entry).some(k => k !== 'command' && k !== 'args')) return null;
    const env = childEnv(false);
    const command = resolve(entry.command, { env });
    return command ? { command, args, env } : null;
  }
  if (!FLEET_LABEL_RE.test(from)) return null;
  const allowed = own(policy?.hosts, from);
  if (!Array.isArray(allowed) || !allowed.includes(server)) return null;
  const host = getFleetHost(from);
  if (host?.kind !== 'ssh') return null;
  const env = childEnv(true);
  const command = resolve('ssh', { env });
  if (!command) return null;
  // ssh joins the remote argv into a command string. Only literal words and
  // validated names/paths are safe there, even with shell:false on the client.
  return {
    command, env,
    args: [
      '-x', '-S', 'none', '-o', 'StrictHostKeyChecking=yes', '-o', 'PermitLocalCommand=no',
      ...FLEET_SSH_ARGS, host.host, host.remoteHm, 'remote', 'serve-mcp', server,
    ],
  };
}

/** @returns {Promise<string>} */
function bridge(child, input, output, signal, killOptions, revocation) {
  return new Promise(resolve => {
    const enabled = () => {
      const config = readRemoteControlConfig();
      return !config.unreadable && config.remoteControlEnabled !== false &&
        config.remoteControlRevocation === revocation;
    };
    const requests = mcpFrameFilter(enabled);
    const replies = mcpFrameFilter(enabled);
    let stopped = false;
    let ended = false;
    let closed = false;
    let timer;
    const abort = () => stop('cancelled');
    const failed = () => stop('transport-error');
    const framing = err => stop(['oversized', 'revoked'].includes(err.message) ? err.message : 'invalid-frame');
    function stop(reason) {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      input.unpipe(requests);
      input.pause();
      input.off('error', failed);
      output.off('error', failed);
      output.off('close', failed);
      requests.destroy();
      replies.destroy();
      if (!closed) terminateChildProcess(child, killOptions);
      resolve(reason);
    }
    function deadline() {
      if (!stopped && !timer) timer = setTimeout(() => stop('shutdown-timeout'), 5000);
    }
    child.on('error', failed);
    child.stdin.on('error', failed);
    child.stdout.on('error', failed);
    input.on('error', failed);
    output.on('error', failed);
    output.on('close', failed);
    requests.on('error', framing);
    replies.on('error', framing);
    signal?.addEventListener('abort', abort, { once: true });
    child.once('close', code => {
      closed = true;
      if (code !== 0) failed();
      else if (ended) stop('complete');
    });
    // Drain already buffered replies even if the process closes before stdout.
    replies.once('end', () => {
      ended = true;
      if (closed) stop('complete');
      else deadline();
    });
    child.stdin.once('finish', deadline);
    child.stdout.pipe(replies).pipe(output, { end: false });
    input.pipe(requests).pipe(child.stdin);
  });
}

/**
 * @param {import('../types.js').CliContext} ctx
 * @param {boolean} serving
 * @param {{spawnFn?: typeof spawn, platform?: string, resolve?: typeof resolveSafeExternalCommand, input?: any, output?: any, audit?: (event: string) => void}} [deps]
 */
export async function runMcpProxy(ctx, serving, deps = {}) {
  const audit = deps.audit ?? (event => console.error(JSON.stringify({
    time: new Date().toISOString(), action: serving ? 'serve-mcp' : 'proxy-mcp', event,
  })));
  const { positional, cliFrom, flags, signal } = ctx;
  let event = 'denied';
  try {
    const revocation = readRemoteControlConfig().remoteControlRevocation;
    const valid = positional.length === 2 && (serving ? flags.size === 0 :
      flags.size === 1 && flags.has('--from') && Boolean(cliFrom));
    const spec = valid && mcpInvocation(positional[1], serving ? null : cliFrom, deps);
    if (signal?.aborted) event = 'cancelled';
    else if (spec) {
      event = 'transport-error';
      const isWin = (deps.platform ?? process.platform) === 'win32';
      const child = (deps.spawnFn ?? spawn)(spec.command, spec.args, {
        shell: false, env: spec.env, windowsHide: true, detached: !isWin,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      audit('start');
      const killOptions = { isWin, isRealSpawn: !deps.spawnFn };
      event = await bridge(child, deps.input ?? process.stdin, deps.output ?? process.stdout, signal, killOptions, revocation);
    }
  } catch {
    // Registry, filesystem and spawn errors may contain private paths or arguments.
  }
  audit(event);
  if (event !== 'complete') process.exitCode = event === 'denied' ? 2 : event === 'cancelled' ? 130 : 1;
}
