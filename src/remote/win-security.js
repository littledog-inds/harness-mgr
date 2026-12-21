// Windows identity checks for remote control (#526): who owns the session/cache directory chain, and
// which process, run by which user, serves a named pipe. Every helper runs a program from the
// kernel-reported system root (`\\?\GLOBALROOT\SystemRoot`), never from the `SystemRoot` environment
// variable, and fails closed when that root or the answer is unavailable.

import path from 'node:path';
import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from 'node:child_process';
import { resolveAuthoritativeWindowsSystemRoot } from '../win-system-root.js';

/** @typedef {(command: string, args: string[], options: any) => any} SpawnSyncLike */

/** Owners that may hold a directory above the session directory: they can already act as any user. */
export const TRUSTED_WINDOWS_OWNER_SIDS = Object.freeze([
  'S-1-5-18', // LocalSystem
  'S-1-5-32-544', // BUILTIN\Administrators
  'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464', // NT SERVICE\TrustedInstaller
]);

const PIPE_ENDPOINT_RE = /^\\\\\.\\pipe\\(hm-remote-([1-9]\d{0,9})-[A-Za-z0-9]{1,16})$/;
const SID_RE = /^S-1-\d+(?:-\d+)+$/;
// Cold PowerShell 5.1 startup on a loaded Windows runner can exceed 30s; keep enough headroom (#1241).
export const TRUSTED_POWERSHELL_TIMEOUT_MS = 45_000;
const PROBE_TIMEOUT_MS = TRUSTED_POWERSHELL_TIMEOUT_MS;
// The first probe of a helper includes the PowerShell start, which can be slow on a loaded machine.
const HELPER_TIMEOUT_MS = TRUSTED_POWERSHELL_TIMEOUT_MS;

/** Recovery hint shown when Windows local-remote ownership or identity checks fail closed (#587). */
export const WINDOWS_REMOTE_RECOVERY_HINT =
  'Set HM_CACHE_DIR to a directory under your own profile, or connect with --url.';

/**
 * @param {string} message
 * @param {string} [hint]
 * @returns {Error & { hint: string }}
 */
function winSecurityError(message, hint = WINDOWS_REMOTE_RECOVERY_HINT) {
  return Object.assign(new Error(message), { hint });
}

/**
 * Absolute path of a program under `<authoritative system root>\System32`. Throws when the root
 * cannot be established: an environment-supplied root could point at another user's programs.
 *
 * @param {string} relPath
 * @param {{ resolveSystemRoot?: () => string | null }} [opts]
 */
export function resolveTrustedSystem32Exe(relPath, { resolveSystemRoot = resolveAuthoritativeWindowsSystemRoot } = {}) {
  const root = resolveSystemRoot();
  if (!root) throw winSecurityError('Cannot establish the Windows system root.');
  return path.win32.join(root, 'System32', relPath);
}

function parseKeyValueLines(text) {
  const out = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq > 0) out.set(line.slice(0, eq), line.slice(eq + 1).trim());
  }
  return out;
}

const powerShellExe = (root) => path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const powerShellArgs = (script) => ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
const powerShellEnv = (root) => ({
  ...process.env,
  SystemRoot: root,
  windir: root,
  PSModulePath: path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
});

/**
 * Build the trusted `<kernel SystemRoot>\System32\WindowsPowerShell\v1.0\powershell.exe` launch
 * tuple (`exe`, `args`, `env`) for long-lived or worker-hosted PowerShell helpers.
 *
 * @param {string} script
 * @param {{ env?: Record<string, string>, resolveSystemRoot?: () => string | null }} [opts]
 * @returns {{ exe: string, args: string[], env: Record<string, string | undefined> }}
 */
export function getTrustedPowerShellLaunch(
  script,
  { env = {}, resolveSystemRoot = resolveAuthoritativeWindowsSystemRoot } = {}
) {
  const root = resolveSystemRoot();
  if (!root) throw winSecurityError('Cannot establish the Windows system root.');
  return {
    exe: powerShellExe(root),
    args: powerShellArgs(script),
    env: { ...powerShellEnv(root), ...env },
  };
}

/** PowerShell 5.1 may wrap stderr in CLIXML; the scripts write a plain line, which this finds. */
function firstPlainLine(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('#< CLIXML') && !l.startsWith('<'));
}

/**
 * Run a PowerShell script from the trusted system root and return its `key=value` stdout lines.
 * The script travels as `-EncodedCommand`; data travels in environment variables, never in script text.
 *
 * @param {string} script
 * @param {{ env?: Record<string, string>, input?: string | Buffer, timeoutMs?: number, spawnSync?: SpawnSyncLike, resolveSystemRoot?: () => string | null }} [opts]
 * @feature remote-control
 * @boundary Spawns `<kernel SystemRoot>\System32\WindowsPowerShell\v1.0\powershell.exe` (shell: false, -NoProfile, timeout) to read Windows owner SIDs and named-pipe server identity.
 */
export function runTrustedPowerShell(
  script,
  {
    env = {},
    input = undefined,
    timeoutMs = PROBE_TIMEOUT_MS,
    spawnSync = nodeSpawnSync,
    resolveSystemRoot = resolveAuthoritativeWindowsSystemRoot,
  } = {}
) {
  const root = resolveSystemRoot();
  if (!root) throw winSecurityError('Cannot establish the Windows system root.');
  const flooredTimeoutMs = Math.floor(Number(timeoutMs));
  const effectiveTimeoutMs =
    Number.isFinite(flooredTimeoutMs) && flooredTimeoutMs >= 1 ? flooredTimeoutMs : PROBE_TIMEOUT_MS;
  const res = spawnSync(powerShellExe(root), powerShellArgs(script), {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: effectiveTimeoutMs,
    env: { ...powerShellEnv(root), ...env },
    ...(input !== undefined ? { input } : {}),
  });
  if (res.error || res.status !== 0) {
    const detail = firstPlainLine(res.stderr) || res.error?.message || `exit ${res.status}`;
    throw winSecurityError(`Windows identity check failed: ${detail}`);
  }
  return parseKeyValueLines(res.stdout);
}

const MAX_ASYNC_PS_STDOUT_BYTES = 64 * 1024;
const MAX_ASYNC_PS_STDERR_CHARS = 4000;

/**
 * Asynchronous counterpart to `runTrustedPowerShell`: spawns PowerShell from the kernel-reported
 * system root without blocking the Node.js event loop (used to warm/verify Windows coordination
 * directories off the interactive TUI input thread).
 *
 * @param {string} script
 * @param {{
 *   env?: Record<string, string>,
 *   input?: string | Buffer,
 *   spawn?: Function,
 *   resolveSystemRoot?: () => string | null,
 *   timeoutMs?: number,
 *   signal?: AbortSignal | null,
 *   unref?: boolean,
 * }} [opts]
 * @returns {Promise<Map<string, string>>}
 * @feature remote-control
 * @boundary Asynchronously spawns `<kernel SystemRoot>\System32\WindowsPowerShell\v1.0\powershell.exe` (shell: false, -NoProfile, timeout, optional unref) without blocking the event loop.
 */
export function runTrustedPowerShellAsync(
  script,
  {
    env = {},
    input = undefined,
    spawn = nodeSpawn,
    resolveSystemRoot = resolveAuthoritativeWindowsSystemRoot,
    timeoutMs = PROBE_TIMEOUT_MS,
    signal = null,
    unref = false,
  } = {}
) {
  if (signal?.aborted) return Promise.reject(makeAbortError());
  const root = resolveSystemRoot();
  if (!root) return Promise.reject(winSecurityError('Cannot establish the Windows system root.'));
  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    /** @type {any} */
    let child = null;
    /** @type {any} */
    let timer = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) {
        try {
          signal.removeEventListener?.('abort', onAbort);
        } catch {
          /* Signal listener cleanup is best-effort after settlement. */
        }
      }
    };

    const killChild = () => {
      try {
        child?.kill?.();
      } catch {
        /* Child may have already exited before kill. */
      }
    };

    const finishError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const finishOk = (map) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(map);
    };

    const onAbort = () => {
      killChild();
      finishError(makeAbortError());
    };

    try {
      child = spawn(powerShellExe(root), powerShellArgs(script), {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...powerShellEnv(root), ...env },
      });
    } catch (err) {
      finishError(winSecurityError(`Windows identity check failed: ${err?.message || String(err)}`));
      return;
    }

    timer = setTimeout(() => {
      killChild();
      finishError(winSecurityError('Windows identity check failed: timed out'));
    }, timeoutMs);

    if (unref) {
      for (const h of [child, child?.stdin, child?.stdout, child?.stderr, timer]) {
        try {
          h?.unref?.();
        } catch {
          /* Unref is optional on mocked streams and timers. */
        }
      }
    }

    if (signal) {
      signal.addEventListener?.('abort', onAbort, { once: true });
    }

    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on?.('data', (chunk) => {
      const text = String(chunk ?? '');
      if (stdout.length + text.length > MAX_ASYNC_PS_STDOUT_BYTES) {
        stdoutTruncated = true;
        killChild();
        finishError(winSecurityError('Windows identity check failed: output exceeded limit'));
        return;
      }
      stdout += text;
    });
    child.stderr?.on?.('data', (chunk) => {
      stderr = (stderr + String(chunk ?? '')).slice(-MAX_ASYNC_PS_STDERR_CHARS);
    });
    child.stdin?.on?.('error', () => {
      /* Ignore EPIPE if PowerShell exits before consuming stdin. */
    });
    child.on?.('error', (err) => {
      finishError(winSecurityError(`Windows identity check failed: ${err?.message || String(err)}`));
    });
    child.on?.('close', (code, closeSignal) => {
      if (stdoutTruncated) return;
      if (code !== 0) {
        const detail = firstPlainLine(stderr) || (closeSignal ? `signal ${closeSignal}` : `exit ${code}`);
        finishError(winSecurityError(`Windows identity check failed: ${detail}`));
        return;
      }
      finishOk(parseKeyValueLines(stdout));
    });

    try {
      if (input !== undefined) child.stdin?.write?.(input);
      child.stdin?.end?.();
    } catch {
      /* Ignore synchronous stdin close errors; close/error events report process status. */
    }
  });
}

// The scripts call no cmdlets, only .NET: a cmdlet such as New-Object makes PowerShell 5.1 load its module,
// and with an empty LOCALAPPDATA (sandbox and headless sessions) it scans every module first (#526 CI).
const OWNER_SCRIPT = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
trap { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
$lines = @('self=' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
$i = 0
foreach ($p in ($env:HM_OWNER_CHECK_PATHS -split "\`n")) {
  if (-not $p) { continue }
  try {
    $section = [Security.AccessControl.AccessControlSections]::Owner
    if ([IO.Directory]::Exists($p)) { $sd = [Security.AccessControl.DirectorySecurity]::new($p, $section) }
    else { $sd = [Security.AccessControl.FileSecurity]::new($p, $section) }
    $owner = $sd.GetOwner([Security.Principal.SecurityIdentifier]).Value
  } catch { $owner = '?' }
  $lines += ('owner' + $i + '=' + $owner)
  $i++
}
[Console]::Out.Write(($lines -join "\`n") + "\`n")
`;

/** Every directory from the drive root down to `target`, both as written and as the OS resolves it. */
export function windowsPathChain(target, realpath = null) {
  const chains = [path.win32.resolve(target)];
  if (realpath) {
    try {
      chains.push(path.win32.resolve(String(realpath(target)).replace(/^\\\\\?\\/, '')));
    } catch { /* realpath unavailable; caller still checks the logical chain */ }
  }
  const seen = new Map();
  for (const full of chains) {
    let current = full;
    const parts = [];
    while (true) {
      parts.unshift(current);
      const parent = path.win32.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    for (const p of parts) if (!seen.has(p.toLowerCase())) seen.set(p.toLowerCase(), p);
  }
  return [...seen.values()];
}

/**
 * Refuse a path when it, or any directory above it, is owned by someone other than the current user,
 * LocalSystem, Administrators or TrustedInstaller. Such an owner could rewrite the ACL and replace
 * the session directory, a session file, or the socket of a session.
 *
 * @param {string} target
 * @param {{ realpath?: (p: string) => string, spawnSync?: SpawnSyncLike, resolveSystemRoot?: () => string | null }} [opts]
 * @returns {{ selfSid: string, checked: string[] }}
 */
export function assertWindowsOwnerChain(target, opts = {}) {
  const checked = windowsPathChain(target, opts.realpath);
  if (checked.some((p) => /[\r\n]/.test(p))) throw winSecurityError('Refusing a path that contains a line break.');
  const out = runTrustedPowerShell(OWNER_SCRIPT, { ...opts, env: { HM_OWNER_CHECK_PATHS: checked.join('\n') } });
  const selfSid = out.get('self') || '';
  if (!SID_RE.test(selfSid)) throw winSecurityError('Unable to determine the current Windows user.');
  const trusted = new Set([selfSid, ...TRUSTED_WINDOWS_OWNER_SIDS]);
  checked.forEach((p, i) => {
    const owner = out.get(`owner${i}`) || '';
    if (!trusted.has(owner)) {
      throw winSecurityError(
        owner === '?' || !owner
          ? `Cannot read the owner of "${p}"; refusing to trust the remote session directory.`
          : `"${p}" is owned by another user; refusing to trust the remote session directory.`
      );
    }
  });
  return { selfSid, checked };
}

const PIPE_SETUP = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$asm = [Reflection.Emit.AssemblyBuilder]::DefineDynamicAssembly([Reflection.AssemblyName]::new('HmPipeIdentity'), [Reflection.Emit.AssemblyBuilderAccess]::Run)
$tb = $asm.DefineDynamicModule('HmPipeIdentity').DefineType('HmPipeIdentity.Native', 'Public,Class,Sealed')
function Def($dll, $name, $ret, [Type[]]$params) {
  $m = $tb.DefinePInvokeMethod($name, $dll, [Reflection.MethodAttributes]'Public,Static,PinvokeImpl', [Reflection.CallingConventions]::Standard, $ret, $params, [Runtime.InteropServices.CallingConvention]::Winapi, [Runtime.InteropServices.CharSet]::Unicode)
  $m.SetImplementationFlags([Reflection.MethodImplAttributes]::PreserveSig)
}
Def 'kernel32.dll' 'GetNamedPipeServerProcessId' ([bool]) @([IntPtr], [UInt32].MakeByRefType())
Def 'kernel32.dll' 'OpenProcess' ([IntPtr]) @([UInt32], [bool], [UInt32])
Def 'advapi32.dll' 'OpenProcessToken' ([bool]) @([IntPtr], [UInt32], [IntPtr].MakeByRefType())
Def 'kernel32.dll' 'CloseHandle' ([bool]) @([IntPtr])
$native = $tb.CreateType()
$self = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
function Probe($pipeName) {
  $client = [IO.Pipes.NamedPipeClientStream]::new('.', $pipeName, [IO.Pipes.PipeDirection]::InOut, [IO.Pipes.PipeOptions]::None, [Security.Principal.TokenImpersonationLevel]::Identification)
  $serverPid = [UInt32]0
  try {
    $client.Connect(5000)
    if (-not $native::GetNamedPipeServerProcessId($client.SafePipeHandle.DangerousGetHandle(), [ref]$serverPid)) { throw 'server process id unavailable' }
  } finally { $client.Dispose() }
  $proc = $native::OpenProcess(0x1000, $false, $serverPid)
  if ($proc -eq [IntPtr]::Zero) { throw 'server process unavailable' }
  $token = [IntPtr]::Zero
  try { if (-not $native::OpenProcessToken($proc, 8, [ref]$token)) { throw 'server process token unavailable' } }
  finally { [void]$native::CloseHandle($proc) }
  try { $owner = [Security.Principal.WindowsIdentity]::new($token).User.Value }
  finally { [void]$native::CloseHandle($token) }
  return "$serverPid\`t$owner\`t$self"
}
`;

/** One probe of the pipe named in HM_PIPE_NAME. */
const PIPE_SCRIPT = `${PIPE_SETUP}trap { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
[Console]::Out.Write('probe=' + (Probe $env:HM_PIPE_NAME) + "\`n")
`;

/** Long-lived helper: one pipe name per stdin line, one `ok<TAB>pid<TAB>owner<TAB>self` or `err<TAB>reason` line back. */
const PIPE_LOOP_SCRIPT = `${PIPE_SETUP}trap { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
while ($true) {
  $name = [Console]::In.ReadLine()
  if ($null -eq $name) { break }
  try { $line = 'ok' + "\`t" + (Probe $name) }
  catch { $line = 'err' + "\`t" + ($_.Exception.Message -replace '[\\r\\n\\t]', ' ') }
  [Console]::Out.Write($line + "\`n")
  [Console]::Out.Flush()
}
`;

/** Session PID encoded in an `hm-remote-<pid>-<nonce>` pipe name, or null for any other endpoint. */
export function parseRemotePipeEndpoint(endpoint) {
  const m = PIPE_ENDPOINT_RE.exec(String(endpoint ?? ''));
  return m ? { name: m[1], pid: Number(m[2]) } : null;
}

/**
 * Before a bearer token goes down a named pipe, ask Windows which process serves it
 * (`GetNamedPipeServerProcessId`) and which user runs that process. The server must be the session's
 * own PID and run as the current user, so a pipe squatted by another user gets nothing.
 * The probe opens its own connection, which the hm server sees as an empty request. The token then
 * goes down a second connection; the pipe's default DACL stops another user from adding an instance
 * of a live server's pipe, so only a server exit in between could hand the name to someone else.
 *
 * @param {string} endpoint
 * @param {number | null | undefined} expectedPid  Session PID from a trusted descriptor, when known.
 * @param {{ spawnSync?: SpawnSyncLike, resolveSystemRoot?: () => string | null }} [opts]
 * @feature remote-control
 * @boundary Verifies a Windows named-pipe server's process ID and owning user SID against the session before the client sends its bearer token.
 */
export function assertWindowsPipeServerIdentity(endpoint, expectedPid, opts = {}) {
  const parsed = parsePipeForProbe(endpoint, expectedPid);
  const out = runTrustedPowerShell(PIPE_SCRIPT, { ...opts, env: { HM_PIPE_NAME: parsed.name } });
  return judgePipeProbe(parsed, out.get('probe') || '');
}

function parsePipeForProbe(endpoint, expectedPid) {
  const parsed = parseRemotePipeEndpoint(endpoint);
  if (!parsed) throw new Error('Remote session endpoint is not an hm named pipe.');
  if (expectedPid !== undefined && expectedPid !== null && expectedPid !== parsed.pid) {
    throw new Error('Remote session endpoint does not belong to the session process.');
  }
  return parsed;
}

/** `pid<TAB>owner<TAB>self` from a probe: the server must be the session PID and run as us. */
function judgePipeProbe(parsed, answer) {
  const [rawPid = '', owner = '', self = ''] = String(answer).split('\t');
  const serverPid = /^\d+$/.test(rawPid) ? Number(rawPid) : NaN;
  if (serverPid !== parsed.pid) {
    throw new Error('The named pipe is served by a different process than the remote session; refusing to send the token.');
  }
  if (!SID_RE.test(self) || owner !== self) {
    throw new Error('The named pipe server runs as another user; refusing to send the token.');
  }
  return { serverPid };
}

function makeAbortError() {
  const err = Object.assign(new Error('Operation cancelled'), { code: 'ABORT_ERR', exitCode: 130 });
  err.name = 'AbortError';
  return err;
}

/**
 * A PowerShell process kept for the life of this client and fed one pipe name per probe, so every
 * connection is still checked without starting PowerShell each time. It never keeps Node alive
 * while idle, and a timeout, error or exit fails every pending probe and starts a fresh helper next time.
 *
 * @param {{ spawn?: Function, resolveSystemRoot?: () => string | null, timeoutMs?: number }} [opts]
 */
export function createPipeIdentityHelper({ spawn = nodeSpawn, resolveSystemRoot = resolveAuthoritativeWindowsSystemRoot, timeoutMs = HELPER_TIMEOUT_MS } = {}) {
  /** @type {any} */
  let child = null;
  let buf = '';
  let errText = '';
  /** @type {{ resolve: (line: string) => void, reject: (err: Error) => void, timer: any, abandoned: boolean, cleanup: (() => void) | null }[]} */
  const queue = [];
  const hasActive = () => queue.some((item) => !item.abandoned);
  const setRef = (on) => {
    for (const h of [child, child?.stdin, child?.stdout, child?.stderr]) {
      try {
        if (on) h?.ref?.();
        else h?.unref?.();
      } catch { /* stream or child already closed */ }
    }
  };
  const reset = (reason) => {
    const old = child;
    child = null;
    buf = '';
    try {
      old?.kill();
    } catch { /* helper already exited */ }
    const err = winSecurityError(`Windows identity check failed: ${reason}`);
    for (const r of queue.splice(0)) {
      clearTimeout(r.timer);
      r.cleanup?.();
      if (!r.abandoned) r.reject(err);
    }
  };
  const start = () => {
    const root = resolveSystemRoot();
    if (!root) throw winSecurityError('Cannot establish the Windows system root.');
    errText = '';
    const c = spawn(powerShellExe(root), powerShellArgs(PIPE_LOOP_SCRIPT), {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: powerShellEnv(root),
    });
    c.stdout.setEncoding('utf8');
    c.stderr.setEncoding('utf8');
    c.stdout.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        const r = queue.shift();
        if (!r) continue;
        clearTimeout(r.timer);
        r.cleanup?.();
        if (!r.abandoned) r.resolve(line);
      }
      if (!hasActive()) setRef(false);
    });
    c.stderr.on('data', (chunk) => {
      errText = (errText + chunk).slice(-4000);
    });
    c.stdin.on('error', () => {});
    c.on('error', (err) => child === c && reset(err.message));
    c.on('exit', () => child === c && reset(firstPlainLine(errText) || 'helper exited'));
    child = c;
  };
  return {
    /**
     * Resolves with the helper's answer line for one pipe name.
     *
     * @param {string} pipeName
     * @param {{ signal?: AbortSignal | null }} [probeOpts]
     */
    probe(pipeName, probeOpts = {}) {
      const signal = probeOpts?.signal || null;
      if (signal?.aborted) return Promise.reject(makeAbortError());
      return new Promise((resolve, reject) => {
        if (!child) start();
        /** @type {{ resolve: (line: string) => void, reject: (err: Error) => void, timer: any, abandoned: boolean, cleanup: (() => void) | null }} */
        const r = {
          resolve,
          reject,
          timer: setTimeout(() => reset('timed out'), timeoutMs),
          abandoned: false,
          cleanup: null,
        };
        queue.push(r);
        if (signal) {
          const onAbort = () => {
            if (r.abandoned) return;
            r.abandoned = true;
            r.cleanup = null;
            r.timer?.unref?.();
            if (!hasActive()) setRef(false);
            reject(makeAbortError());
          };
          r.cleanup = () => signal.removeEventListener?.('abort', onAbort);
          signal.addEventListener?.('abort', onAbort, { once: true });
        }
        setRef(true);
        child.stdin.write(`${pipeName}\n`);
      });
    },
    close() {
      if (child) reset('closed');
    },
  };
}

let defaultHelper = null;

/**
 * Async form of `assertWindowsPipeServerIdentity` for the client: same rules, answered by the
 * long-lived helper, so a run of many requests does not pay a PowerShell start for each one.
 *
 * @param {string} endpoint
 * @param {number | null | undefined} expectedPid
 * @param {{ helper?: { probe: (name: string, probeOpts?: { signal?: AbortSignal | null }) => Promise<string> }, signal?: AbortSignal | null }} [opts]
 * @feature remote-control
 * @boundary Verifies, through a long-lived trusted-root PowerShell helper, that a Windows named pipe's server is the session process and runs as the current user before the client sends its bearer token.
 */
export async function verifyWindowsPipeServerIdentity(endpoint, expectedPid, opts = {}) {
  const parsed = parsePipeForProbe(endpoint, expectedPid);
  if (opts.signal?.aborted) throw makeAbortError();
  const helper = opts.helper || (defaultHelper ??= createPipeIdentityHelper());
  const line = await helper.probe(parsed.name, opts.signal ? { signal: opts.signal } : undefined);
  const tab = line.indexOf('\t');
  const kind = tab >= 0 ? line.slice(0, tab) : line;
  if (kind !== 'ok') throw winSecurityError(`Windows identity check failed: ${line.slice(tab + 1) || 'no answer'}`);
  return judgePipeProbe(parsed, line.slice(tab + 1));
}
