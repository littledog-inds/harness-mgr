// Worker thread hosting one persistent trusted-root PowerShell verifier for Windows coordination
// directory ACL/reparse-point/ancestor checks (#1092). Keeps the main thread free of per-call
// PowerShell process startup while performing live security-descriptor verification on every probe.

import { spawn as nodeSpawn } from 'node:child_process';
import path from 'node:path';
import { parentPort, isMainThread, workerData } from 'node:worker_threads';
import { getTrustedPowerShellLaunch, TRUSTED_POWERSHELL_TIMEOUT_MS, TRUSTED_WINDOWS_OWNER_SIDS } from './remote/win-security.js';

const MAX_STDERR_CHARS = 4000;
const MAX_LINE_BYTES = 16 * 1024;

export const CHECK_PROFILE_LOOP_SCRIPT = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$trusted = @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value, ${TRUSTED_WINDOWS_OWNER_SIDS.map((sid) => `'${sid}'`).join(', ')})
$sections = [Security.AccessControl.AccessControlSections]6 # Access (2) and Owner (4)
function Check-CoordPath([string]$deepest, [int]$privateDirs) {
  $dir = [IO.DirectoryInfo]::new($deepest)
  while ($null -ne $dir) {
    $leaf = $privateDirs -gt 0
    $privateDirs--
    $attrs = [int][IO.File]::GetAttributes($dir.FullName)
    # Directory is 0x10 and ReparsePoint is 0x400.
    if (($attrs -band 0x10) -eq 0 -or ($attrs -band 0x400) -ne 0) { throw "Unsafe directory: $dir" }
    $sd = $dir.GetAccessControl($sections)
    if ($trusted -notcontains $sd.GetOwner([Security.Principal.SecurityIdentifier]).Value) { throw "Untrusted owner: $dir" }
    $raw = [Security.AccessControl.RawSecurityDescriptor]::new($sd.GetSecurityDescriptorBinaryForm(), 0)
    if ($null -eq $raw.DiscretionaryAcl) { throw "Missing DACL: $dir" }
    foreach ($ace in $raw.DiscretionaryAcl) {
      if ($ace -isnot [Security.AccessControl.QualifiedAce]) { throw "Unknown access rule: $dir" }
      $qualifier = [int]$ace.AceQualifier # AccessAllowed is 0 and AccessDenied is 1.
      if ($qualifier -eq 1) { continue }
      if ($qualifier -ne 0) { throw "Unknown access rule: $dir" }
      if ($trusted -contains $ace.SecurityIdentifier.Value) { continue }
      $inheritOnly = ([int]$ace.AceFlags -band 8) -ne 0
      if ($inheritOnly -and (-not $leaf -or $ace.SecurityIdentifier.Value -eq 'S-1-3-0')) { continue }
      # Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership, WriteAttributes, WriteExtendedAttributes.
      $rights = 0xD0150
      # CreateFiles and CreateDirectories.
      if ($leaf) { $rights = $rights -bor 0x6 }
      # GENERIC_WRITE and GENERIC_ALL also grant writes.
      if (([int]$ace.AccessMask -band ($rights -bor 0x50000000)) -ne 0) { throw "Untrusted write access: $dir ($($ace.SecurityIdentifier))" }
    }
    $dir = $dir.Parent
  }
  return 'trusted=yes'
}
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $parts = $line.Split([char]9, 2)
  if ($parts.Length -ne 2 -or ($parts[1] -ne '1' -and $parts[1] -ne '2')) {
    [Console]::Out.Write("err\`tinvalid probe request\`n")
    [Console]::Out.Flush()
    continue
  }
  try {
    $deepest = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($parts[0]))
    $res = Check-CoordPath $deepest ([int]$parts[1])
    [Console]::Out.Write("ok\`t" + $res + "\`n")
  } catch {
    $msg = ($_.Exception.Message -replace '[\\r\\n\\t]', ' ')
    [Console]::Out.Write("err\`t" + $msg + "\`n")
  }
  [Console]::Out.Flush()
}`;

/**
 * Encode one `(deepest, privateDirs)` probe as a single ASCII line (`<base64Utf8>\t<1|2>\n`)
 * so paths with spaces, tabs, newlines, or non-ASCII characters can never inject protocol frames.
 *
 * @param {string} deepest
 * @param {'1' | '2' | string} privateDirs
 * @returns {string}
 */
export function encodeCoordProbeLine(deepest, privateDirs) {
  if (privateDirs !== '1' && privateDirs !== '2') {
    throw new Error('Invalid private directory count for Windows coordination probe.');
  }
  return `${Buffer.from(String(deepest), 'utf8').toString('base64')}\t${privateDirs}\n`;
}

/**
 * Parse one response line (`ok\ttrusted=yes` or `err\treason`) from the persistent PowerShell helper.
 *
 * @param {string} line
 * @returns {{ ok: true, value: string } | { ok: false, error: string }}
 */
export function parseCoordProbeResponse(line) {
  const raw = String(line ?? '');
  const tab = raw.indexOf('\t');
  const kind = tab >= 0 ? raw.slice(0, tab) : raw;
  const payload = tab >= 0 ? raw.slice(tab + 1).trim() : '';
  if (kind === 'ok') return { ok: true, value: payload };
  return { ok: false, error: payload || 'Windows identity check failed' };
}

/**
 * Write a probe result into the caller's `SharedArrayBuffer` and wake `Atomics.wait`.
 *
 * @param {SharedArrayBuffer} sab
 * @param {boolean} ok
 * @param {string} message
 */
export function writeSyncProbeResult(sab, ok, message) {
  const ctrl = new Int32Array(sab, 0, 2);
  const data = new Uint8Array(sab, 8);
  const encoded = Buffer.from(String(message ?? ''), 'utf8');
  const len = Math.min(encoded.length, data.length);
  data.set(encoded.subarray(0, len), 0);
  Atomics.store(ctrl, 1, len);
  Atomics.store(ctrl, 0, ok ? 1 : 2);
  Atomics.notify(ctrl, 0, 1);
}

/**
 * Create the persistent trusted-root PowerShell child manager used inside the worker thread.
 *
 * @param {{ spawn?: Function, getLaunch?: () => { exe: string, args: string[], env: Record<string, string | undefined> }, timeoutMs?: number }} [opts]
 * @feature config-writes
 * @boundary Spawns one persistent `<kernel SystemRoot>\System32\WindowsPowerShell\v1.0\powershell.exe` helper (shell: false, -NoProfile) to verify Windows coordination directory ACLs, owners, and reparse points without per-call startup overhead.
 */
export function createPersistentPowerShellClient({
  spawn = nodeSpawn,
  getLaunch = () => getTrustedPowerShellLaunch(CHECK_PROFILE_LOOP_SCRIPT),
  timeoutMs = TRUSTED_POWERSHELL_TIMEOUT_MS,
} = {}) {
  /** @type {any} */
  let child = null;
  let stdoutBuf = '';
  let stderrBuf = '';
  /** @type {Array<{ resolve: (res: { ok: boolean, value?: string, error?: string }) => void, timer: any }>} */
  const queue = [];

  const setRef = (on) => {
    for (const h of [child, child?.stdin, child?.stdout, child?.stderr]) {
      try {
        if (on) h?.ref?.();
        else h?.unref?.();
      } catch {
        /* Unref/ref is optional on mocked handles. */
      }
    }
  };

  const reset = (reason) => {
    const old = child;
    child = null;
    stdoutBuf = '';
    stderrBuf = '';
    try {
      old?.kill?.();
    } catch {
      /* Child may already have exited. */
    }
    const errMsg = `Windows identity check failed: ${reason}`;
    for (const item of queue.splice(0)) {
      clearTimeout(item.timer);
      item.resolve({ ok: false, error: errMsg });
    }
  };

  const start = () => {
    const launch = getLaunch();
    stderrBuf = '';
    stdoutBuf = '';
    const c = spawn(launch.exe, launch.args, {
      // A long-lived child inheriting the sandbox cwd prevents Windows from removing it on exit.
      cwd: path.win32.dirname(launch.exe),
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: launch.env,
    });
    c.stdout?.setEncoding?.('utf8');
    c.stderr?.setEncoding?.('utf8');
    c.stdout?.on?.('data', (chunk) => {
      if (child !== c) return;
      stdoutBuf += String(chunk ?? '');
      if (stdoutBuf.length > MAX_LINE_BYTES) {
        reset('helper output exceeded limit');
        return;
      }
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nl).replace(/\r$/, '');
        stdoutBuf = stdoutBuf.slice(nl + 1);
        const item = queue.shift();
        if (!item) continue;
        clearTimeout(item.timer);
        item.resolve(parseCoordProbeResponse(line));
      }
      if (queue.length === 0) setRef(false);
    });
    c.stderr?.on?.('data', (chunk) => {
      if (child !== c) return;
      stderrBuf = (stderrBuf + String(chunk ?? '')).slice(-MAX_STDERR_CHARS);
    });
    c.stdin?.on?.('error', () => {
      /* Close/error events handle child failure and queue settlement. */
    });
    c.on?.('error', (err) => {
      if (child === c) reset(err?.message || 'spawn error');
    });
    c.on?.('close', (code) => {
      if (child === c) {
        const plain = stderrBuf
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l && !l.startsWith('#< CLIXML') && !l.startsWith('<'));
        reset(plain || `helper exited (${code ?? 'signal'})`);
      }
    });
    child = c;
  };

  return {
    /**
     * @param {string} deepest
     * @param {'1' | '2' | string} privateDirs
     * @param {number} [reqTimeoutMs]
     * @returns {Promise<{ ok: boolean, value?: string, error?: string }>}
     */
    probe(deepest, privateDirs, reqTimeoutMs = timeoutMs) {
      let frame;
      try {
        frame = encodeCoordProbeLine(deepest, privateDirs);
      } catch (err) {
        return Promise.resolve({ ok: false, error: err?.message || String(err) });
      }
      return new Promise((resolve) => {
        try {
          if (!child) start();
        } catch (err) {
          resolve({ ok: false, error: err?.message || String(err) });
          return;
        }
        const timer = setTimeout(() => reset('timed out'), reqTimeoutMs);
        queue.push({ resolve, timer });
        setRef(true);
        try {
          child.stdin?.write?.(frame);
        } catch (err) {
          reset(err?.message || 'stdin write failed');
        }
      });
    },
    close() {
      if (child) reset('closed');
    },
  };
}

if (!isMainThread && parentPort && workerData?.coordWorker === true) {
  const client = createPersistentPowerShellClient();
  parentPort.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'close') {
      client.close();
      try {
        parentPort?.postMessage({ type: 'closed' });
      } catch {
        /* Parent port may already be closing. */
      }
      process.exit(0);
    }
    if (msg.type !== 'probe') return;
    const timeoutMs = Number.isFinite(msg.timeoutMs) && msg.timeoutMs > 0 ? msg.timeoutMs : TRUSTED_POWERSHELL_TIMEOUT_MS;
    client.probe(msg.deepest, msg.privateDirs, timeoutMs).then((res) => {
      if (msg.sab instanceof SharedArrayBuffer) {
        writeSyncProbeResult(msg.sab, res.ok, res.ok ? res.value || '' : res.error || 'Windows identity check failed');
      } else {
        parentPort.postMessage({
          id: msg.id,
          ok: res.ok,
          value: res.value || '',
          error: res.error || '',
        });
      }
    });
  });
  process.once('exit', () => {
    client.close();
  });
}
