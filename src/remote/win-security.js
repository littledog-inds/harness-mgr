// Windows identity checks for remote control (#526): who owns the session/cache directory chain, and
// which process, run by which user, serves a named pipe. Every helper runs a program from the
// kernel-reported system root (`\\?\GLOBALROOT\SystemRoot`), never from the `SystemRoot` environment
// variable, and fails closed when that root or the answer is unavailable.

import path from 'node:path';
import { spawnSync as nodeSpawnSync } from 'node:child_process';
import { resolveAuthoritativeWindowsSystemRoot } from '../platform.js';

/** @typedef {(command: string, args: string[], options: any) => any} SpawnSyncLike */

/** Owners that may hold a directory above the session directory: they can already act as any user. */
export const TRUSTED_WINDOWS_OWNER_SIDS = Object.freeze([
  'S-1-5-18', // LocalSystem
  'S-1-5-32-544', // BUILTIN\Administrators
  'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464', // NT SERVICE\TrustedInstaller
]);

const PIPE_ENDPOINT_RE = /^\\\\\.\\pipe\\(hm-remote-([1-9]\d{0,9})-[A-Za-z0-9]{1,16})$/;
const SID_RE = /^S-1-\d+(?:-\d+)+$/;
const PROBE_TIMEOUT_MS = 15_000;

/**
 * Absolute path of a program under `<authoritative system root>\System32`. Throws when the root
 * cannot be established: an environment-supplied root could point at another user's programs.
 *
 * @param {string} relPath
 * @param {{ resolveSystemRoot?: () => string | null }} [opts]
 */
export function resolveTrustedSystem32Exe(relPath, { resolveSystemRoot = resolveAuthoritativeWindowsSystemRoot } = {}) {
  const root = resolveSystemRoot();
  if (!root) throw new Error('Cannot establish the Windows system root.');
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

/**
 * Run a PowerShell script from the trusted system root and return its `key=value` stdout lines.
 * The script travels as `-EncodedCommand`; data travels in environment variables, never in script text.
 *
 * @param {string} script
 * @param {{ env?: Record<string, string>, spawnSync?: SpawnSyncLike, resolveSystemRoot?: () => string | null }} [opts]
 * @feature remote-control
 * @boundary Spawns `<kernel SystemRoot>\System32\WindowsPowerShell\v1.0\powershell.exe` (shell: false, -NoProfile, timeout) to read Windows owner SIDs and named-pipe server identity.
 */
export function runTrustedPowerShell(script, { env = {}, spawnSync = nodeSpawnSync, resolveSystemRoot = resolveAuthoritativeWindowsSystemRoot } = {}) {
  const root = resolveSystemRoot();
  if (!root) throw new Error('Cannot establish the Windows system root.');
  const exe = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const res = spawnSync(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: PROBE_TIMEOUT_MS,
    env: {
      ...process.env,
      SystemRoot: root,
      windir: root,
      PSModulePath: path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
      ...env,
    },
  });
  if (res.error || res.status !== 0) {
    // PowerShell 5.1 may wrap stderr in CLIXML; the scripts' trap writes a plain line instead.
    const lines = String(res.stderr || '').split(/\r?\n/).map((l) => l.trim());
    const detail = lines.find((l) => l && !l.startsWith('#< CLIXML') && !l.startsWith('<')) || res.error?.message || `exit ${res.status}`;
    throw new Error(`Windows identity check failed: ${detail}`);
  }
  return parseKeyValueLines(res.stdout);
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
    } catch {}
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
  if (checked.some((p) => /[\r\n]/.test(p))) throw new Error('Refusing a path that contains a line break.');
  const out = runTrustedPowerShell(OWNER_SCRIPT, { ...opts, env: { HM_OWNER_CHECK_PATHS: checked.join('\n') } });
  const selfSid = out.get('self') || '';
  if (!SID_RE.test(selfSid)) throw new Error('Unable to determine the current Windows user.');
  const trusted = new Set([selfSid, ...TRUSTED_WINDOWS_OWNER_SIDS]);
  checked.forEach((p, i) => {
    const owner = out.get(`owner${i}`) || '';
    if (!trusted.has(owner)) {
      throw new Error(
        owner === '?' || !owner
          ? `Cannot read the owner of "${p}"; refusing to trust the remote session directory.`
          : `"${p}" is owned by another user; refusing to trust the remote session directory.`
      );
    }
  });
  return { selfSid, checked };
}

const PIPE_SCRIPT = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
trap { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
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
$client = [IO.Pipes.NamedPipeClientStream]::new('.', $env:HM_PIPE_NAME, [IO.Pipes.PipeDirection]::InOut)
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
$self = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
[Console]::Out.Write("pid=$serverPid\`nowner=$owner\`nself=$self\`n")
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
  const parsed = parseRemotePipeEndpoint(endpoint);
  if (!parsed) throw new Error('Remote session endpoint is not an hm named pipe.');
  if (expectedPid !== undefined && expectedPid !== null && expectedPid !== parsed.pid) {
    throw new Error('Remote session endpoint does not belong to the session process.');
  }
  const out = runTrustedPowerShell(PIPE_SCRIPT, { ...opts, env: { HM_PIPE_NAME: parsed.name } });
  const serverPid = Number(out.get('pid'));
  const owner = out.get('owner') || '';
  const self = out.get('self') || '';
  if (!Number.isInteger(serverPid) || serverPid !== parsed.pid) {
    throw new Error('The named pipe is served by a different process than the remote session; refusing to send the token.');
  }
  if (!SID_RE.test(self) || owner !== self) {
    throw new Error('The named pipe server runs as another user; refusing to send the token.');
  }
  return { serverPid };
}
