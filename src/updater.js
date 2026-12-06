import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { IS_WIN } from './platform.js';

/**
 * Kill a child process and its entire process tree cleanly (Windows taskkill /T /F, Linux/macOS process group -pid).
 */
function killProcessTree(child) {
  if (!child || !child.pid) return;
  try {
    if (IS_WIN) {
      const tk = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      tk.on('error', () => {
        try { child.kill(); } catch {}
      });
      tk.on('close', (code) => {
        if (code !== 0) {
          try { child.kill(); } catch {}
        }
      });
    } else {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
      setTimeout(() => {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      }, 1500).unref();
    }
  } catch {
    try { child.kill(); } catch {}
  }
}

/**
 * Resolve a command on Windows PATH to detect whether it's an executable (.exe/.com) or a batch shim (.cmd/.bat).
 */
function resolveWindowsCommand(cmd) {
  if (!IS_WIN || !cmd) return { path: cmd, isBatch: false };
  const lower = cmd.toLowerCase();
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) return { path: cmd, isBatch: true };
  if (lower.endsWith('.exe') || lower.endsWith('.com')) return { path: cmd, isBatch: false };
  if (cmd.includes('\\') || cmd.includes('/')) {
    return { path: cmd, isBatch: false };
  }
  const exts = ['.exe', '.com', '.cmd', '.bat'];
  const dirs = (process.env.PATH || process.env.Path || '').split(';').filter(Boolean);
  for (const rawDir of dirs) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    for (const ext of exts) {
      const cand = path.join(dir, cmd + ext);
      try {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
          return { path: cand, isBatch: ext === '.cmd' || ext === '.bat' };
        }
      } catch {}
    }
  }
  return { path: cmd, isBatch: false };
}

/**
 * Safely quote a Windows cmd.exe batch invocation so metacharacters (&, |, %, ^, spaces)
 * cannot split commands. Used ONLY when spawning an actual .cmd/.bat shim.
 */
export function buildSafeCmdBatchArgs(batchPath, args = []) {
  const quoteArg = (a) => {
    const s = String(a);
    // Double-quote every argument and escape embedded double quotes and % expansion
    const safe = s.replace(/"/g, '""').replace(/%/g, '%%');
    return `"${safe}"`;
  };
  const cmdLine = [quoteArg(batchPath), ...args.map(quoteArg)].join(' ');
  return ['/d', '/s', '/c', `"${cmdLine}"`];
}

const PIPEFAIL_PREFIX_RE = /^\s*set\s+(?:-[a-zA-Z]*o\s+pipefail|-o\s+pipefail)\b/;

/**
 * Prefix a Bash script with `set -o pipefail;` (idempotent) so failing upstream commands
 * in pipelines like `curl -fsSL ... | bash` never report exit 0 on empty stdin.
 */
export function wrapBashPipefail(script) {
  if (typeof script !== 'string' || !script.trim()) return script;
  if (PIPEFAIL_PREFIX_RE.test(script)) return script;
  return `set -o pipefail; ${script}`;
}

/**
 * Parse only Bash's leading option flags starting at `startIdx`, stopping at `--`, `-`,
 * or the first non-option operand (script file or `-c` command string).
 * Returns the index of the `-c` command string if `-c` was seen in leading options, else -1.
 */
function findBashCommandStringIndex(args, startIdx = 0) {
  let sawC = false;
  let i = startIdx;
  while (i < args.length) {
    const tok = String(args[i]);
    if (tok === '--' || tok === '-') {
      i++;
      return sawC && i < args.length ? i : -1;
    }
    if (tok.startsWith('--')) {
      if (tok === '--rcfile' || tok === '--init-file') {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (/^[-+][a-zA-Z]+$/.test(tok)) {
      const flags = tok.slice(1);
      if (tok[0] === '-' && flags.includes('c')) {
        sawC = true;
      }
      const takesArgCount = (flags.match(/[oO]/g) || []).length;
      i += 1 + takesArgCount;
      continue;
    }
    // First non-option operand: if `-c` was seen, this is the command string;
    // otherwise it's a script file path (stop parsing options here).
    return sawC ? i : -1;
  }
  return -1;
}

/**
 * Enforce `set -o pipefail;` on outer Bash `-c`/`-lc` invocations (both direct `bash`
 * commands and `wsl.exe ... -- bash -lc ...` commands).
 */
export function enforceBashPipefail(cmd, args = []) {
  if (!cmd || !Array.isArray(args) || args.length === 0) {
    return { cmd, args };
  }
  const base = path.basename(String(cmd)).toLowerCase();
  const nextArgs = [...args];

  if (base === 'bash' || base === 'bash.exe') {
    const scriptIdx = findBashCommandStringIndex(nextArgs, 0);
    if (scriptIdx !== -1) {
      nextArgs[scriptIdx] = wrapBashPipefail(nextArgs[scriptIdx]);
    }
    return { cmd, args: nextArgs };
  }

  if (base === 'wsl' || base === 'wsl.exe') {
    const optsWithValue = new Set(['-d', '--distribution', '-u', '--user', '--cd', '--shell-type']);
    let cmdIdx = -1;
    for (let i = 0; i < nextArgs.length; i++) {
      const tok = String(nextArgs[i]);
      if (tok === '--') {
        cmdIdx = i + 1;
        break;
      }
      if (optsWithValue.has(tok)) {
        i++;
        continue;
      }
      if (tok === '-e' || tok === '--exec') {
        cmdIdx = i + 1;
        break;
      }
      if (tok.startsWith('-')) continue;
      cmdIdx = i;
      break;
    }
    if (cmdIdx !== -1 && cmdIdx < nextArgs.length - 1) {
      const innerBase = path.basename(String(nextArgs[cmdIdx])).toLowerCase();
      if (innerBase === 'bash') {
        const scriptIdx = findBashCommandStringIndex(nextArgs, cmdIdx + 1);
        if (scriptIdx !== -1) {
          nextArgs[scriptIdx] = wrapBashPipefail(nextArgs[scriptIdx]);
        }
      }
    }
    return { cmd, args: nextArgs };
  }

  return { cmd, args };
}

/**
 * Spawn a command and stream stdout/stderr in real time to onLine(text, isError, meta).
 * Sets PYTHONUNBUFFERED=1 for immediate Python/Hermes output, handles \r progress updates,
 * and supports cancellation via opts.signal (AbortSignal).
 */
export function runStreamingCommand(cmd, args = [], opts = {}) {
  const onLine = opts.onLine || (() => {});
  const signal = opts.signal || null;

  return new Promise((resolve) => {
    if (signal?.aborted) {
      onLine('Cancelled before start.', true);
      resolve({ ok: false, cancelled: true, code: -1 });
      return;
    }

    const hardened = enforceBashPipefail(cmd, args);
    const effectiveCmd = hardened.cmd;
    const effectiveArgs = hardened.args;
    const resolved = IS_WIN ? resolveWindowsCommand(effectiveCmd) : { path: effectiveCmd, isBatch: false };
    const spawnCmd = resolved.isBatch ? (process.env.ComSpec || 'cmd.exe') : resolved.path;
    const spawnArgs = resolved.isBatch ? buildSafeCmdBatchArgs(resolved.path, effectiveArgs) : effectiveArgs;

    onLine(`$ ${effectiveCmd} ${effectiveArgs.join(' ')}`, false, { replace: false });

    const env = {
      ...(opts.env || process.env),
      PYTHONUNBUFFERED: '1',
      PYTHONIOENCODING: 'utf-8',
      PIP_PROGRESS_BAR: 'off',
    };

    const useDetachedGroup = !IS_WIN && Boolean(signal);
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: opts.cwd,
      env,
      shell: false,
      detached: useDetachedGroup,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: resolved.isBatch,
    });

    let settled = false;
    let cancelled = false;
    let pendingOut = '';
    let pendingErr = '';
    let hasLiveOut = false;
    let hasLiveErr = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const onAbort = () => {
      if (settled) return;
      cancelled = true;
      onLine('\n⊘ Cancelling process tree…', true, { replace: false });
      killProcessTree(child);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const handleChunk = (buf, isErr) => {
      const text = buf.toString('utf8');
      let pending = isErr ? pendingErr : pendingOut;
      let hasLive = isErr ? hasLiveErr : hasLiveOut;

      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '\n') {
          onLine(pending, isErr, { replace: hasLive });
          pending = '';
          hasLive = false;
        } else if (ch === '\r') {
          if (text[i + 1] === '\n') {
            i++;
            onLine(pending, isErr, { replace: hasLive });
            pending = '';
            hasLive = false;
          } else {
            if (pending.length > 0) {
              onLine(pending, isErr, { replace: hasLive });
              hasLive = true;
            }
            pending = '';
          }
        } else {
          pending += ch;
        }
      }

      // Emit partial mid-line output immediately so prompts/status messages show up right away
      if (pending.length > 0) {
        onLine(pending, isErr, { replace: hasLive });
        hasLive = true;
      }

      if (isErr) {
        pendingErr = pending;
        hasLiveErr = hasLive;
      } else {
        pendingOut = pending;
        hasLiveOut = hasLive;
      }
    };

    child.stdout?.on('data', (d) => handleChunk(d, false));
    child.stderr?.on('data', (d) => handleChunk(d, true));

    child.on('error', (err) => {
      onLine(`Error starting command: ${err.message}`, true, { replace: false });
      finish({ ok: false, cancelled, code: -1, error: err.message });
    });

    child.on('close', (code) => {
      if (cancelled) {
        onLine('⊘ Command cancelled by user.', true, { replace: false });
        finish({ ok: false, cancelled: true, code: code ?? -1 });
      } else {
        finish({ ok: code === 0, cancelled: false, code: code ?? 0 });
      }
    });
  });
}

/**
 * Update or repair an installed host harness.
 */
export async function updateHostHarness(harness, onLine, opts = {}) {
  const action = harness.updateAction;
  if (!action || !action.cmd) {
    onLine(`[${harness.name}] ${action?.label || 'No automated update command available.'}`, false);
    return { ok: false, skipped: true };
  }
  return runStreamingCommand(action.cmd, action.args, {
    cwd: action.cwd,
    onLine,
    signal: opts.signal,
  });
}

/**
 * Install a popular harness from the Discover catalog.
 */
export async function installDiscoverHarness(harness, onLine, opts = {}) {
  const inst = harness.defaultInstall;
  if (!inst || !inst.cmd) {
    onLine(`[${harness.name}] ${inst?.label || 'No automated install command available.'}`, false);
    return { ok: false, skipped: true };
  }
  return runStreamingCommand(inst.cmd, inst.args, { cwd: inst.cwd, onLine, signal: opts.signal });
}

/**
 * Update a harness inside a specific WSL distribution.
 */
export async function updateWslHarness(wslHarness, onLine, opts = {}) {
  const cmdStr = wslHarness.updateLabel;
  if (!cmdStr) {
    onLine(`[WSL:${wslHarness.distro}] No update command configured for ${wslHarness.name}.`, false);
    return { ok: false, skipped: true };
  }
  return runStreamingCommand('wsl.exe', ['-d', wslHarness.distro, '--', 'bash', '-lc', wrapBashPipefail(cmdStr)], {
    onLine,
    signal: opts.signal,
  });
}

/**
 * Run a harness's repair command (e.g., `hermes pm repair`), optionally running native doctor after.
 */
export async function repairHostHarness(harness, onLine = () => {}, opts = {}) {
  const action = harness.repairAction || (harness.updateAction?.isRepair ? harness.updateAction : null);
  if (!action || !action.cmd) {
    onLine(`[${harness.name}] No automated repair command configured.`, true);
    return { ok: false, skipped: true };
  }

  onLine(`=== Repairing ${harness.name} ===`, false);
  const res = await runStreamingCommand(action.cmd, action.args, {
    cwd: action.cwd,
    onLine,
    signal: opts.signal,
  });

  if (res.ok && !res.cancelled && opts.runDoctorAfter && harness.doctorAction?.cmd) {
    onLine(`\n=== Verifying with ${harness.doctorAction.label} ===`, false);
    const docRes = await runStreamingCommand(harness.doctorAction.cmd, harness.doctorAction.args, {
      onLine,
      signal: opts.signal,
    });
    return { ok: res.ok && docRes.ok, cancelled: docRes.cancelled, code: docRes.code };
  }

  return res;
}

/**
 * Run a harness's native doctor / diagnostic command (e.g., `hermes doctor`, `claude doctor`).
 */
export async function runNativeDoctor(harness, onLine = () => {}, opts = {}) {
  const doc = harness.doctorAction;
  if (!doc || !doc.cmd) {
    onLine(`[${harness.name}] No native doctor command configured.`, false);
    return { ok: false, skipped: true };
  }
  return runStreamingCommand(doc.cmd, doc.args, { onLine, signal: opts.signal });
}

/**
 * Reinstall a harness for the native host architecture (or check upstream update if native build isn't out yet).
 */
export async function fixHarnessArch(harness, onLine = () => {}, opts = {}) {
  const act = harness?.fixArchAction;
  if (!act || !act.cmd) {
    onLine(`[${harness?.name || 'harness'}] ${act?.note || act?.label || 'No automated architecture fix available.'}`, false);
    return { ok: false, skipped: true };
  }
  onLine(`=== ${act.isCheckOnly ? 'Checking upstream update' : `Reinstalling native ${harness.hostArch}`} for ${harness.name} ===`, false);
  return runStreamingCommand(act.cmd, act.args || [], {
    cwd: act.cwd,
    onLine,
    signal: opts.signal,
  });
}

const WIN_REMOVE_USER_PATH_PS_SCRIPT = [
  `$rawTarget = $env:HM_REMOVE_PATH_DIR`,
  `if (-not $rawTarget) { Write-Error 'Missing HM_REMOVE_PATH_DIR'; exit 1 }`,
  `$target = $rawTarget.Trim().TrimEnd('\\').ToLower()`,
  `$cur = [Environment]::GetEnvironmentVariable('Path', 'User')`,
  `if ($cur) {`,
  `  $parts = $cur -split ';' | Where-Object { $_ -and $_.Trim().TrimEnd('\\').ToLower() -ne $target }`,
  `  [Environment]::SetEnvironmentVariable('Path', ($parts -join ';'), 'User')`,
  `  Write-Output 'Updated User PATH cleanly (open a new terminal to refresh PATH).'`,
  `}`,
].join('\n');

const WIN_ADD_USER_PATH_PS_SCRIPT = [
  `$rawDir = $env:HM_ADD_PATH_DIR`,
  `if (-not $rawDir) { Write-Error 'Missing HM_ADD_PATH_DIR'; exit 1 }`,
  `$dir = $rawDir.Trim().TrimEnd('\\')`,
  `$cur = [Environment]::GetEnvironmentVariable('Path', 'User')`,
  `$parts = @()`,
  `if ($cur) { $parts = $cur -split ';' | Where-Object { $_ -and $_.Trim() } }`,
  `$exists = $parts | Where-Object { $_.Trim().TrimEnd('\\').ToLower() -eq $dir.ToLower() }`,
  `if ($exists) { Write-Output 'Directory is already present in User PATH.' }`,
  `else { [Environment]::SetEnvironmentVariable('Path', (($parts + $dir) -join ';'), 'User'); Write-Output ('Added ' + $dir + ' to User PATH (open a new terminal to apply).') }`,
].join('\n');

/**
 * Remove a duplicate or replaced harness installation cleanly.
 * Supports global npm uninstall, local npm wrapper directory + User PATH cleanup, or standalone shim deletion.
 */
export async function removeInstallAction(removeAction, onLine = () => {}, opts = {}) {
  if (!removeAction) {
    onLine('No automated removal action available for this installation.', true);
    return { ok: false, skipped: true };
  }

  if (removeAction.type === 'npm-global') {
    const npmArgs = ['uninstall', '-g'];
    if (removeAction.prefix) npmArgs.push('--prefix', removeAction.prefix);
    npmArgs.push(removeAction.pkg);
    return runStreamingCommand('npm', npmArgs, { onLine, signal: opts.signal });
  }

  if (removeAction.type === 'npm-local') {
    if (!removeAction.pkg || !removeAction.dir) {
      onLine('Cannot safely uninstall local npm copy: missing package name or directory.', true);
      return { ok: false, code: 1 };
    }
    return runStreamingCommand('npm', ['uninstall', removeAction.pkg], {
      cwd: removeAction.dir,
      onLine,
      signal: opts.signal,
    });
  }

  if (removeAction.type === 'local-npm-dir') {
    // Safety guard: never recursively delete a user project or git repository!
    const hasGit = fs.existsSync(path.join(removeAction.dir, '.git'));
    if (!removeAction.verifiedWrapper || hasGit) {
      if (removeAction.pkg) {
        onLine(`Detected project directory (${removeAction.dir}) — running safe \`npm uninstall ${removeAction.pkg}\` instead of deleting directory.`, false);
        return runStreamingCommand('npm', ['uninstall', removeAction.pkg], {
          cwd: removeAction.dir,
          onLine,
          signal: opts.signal,
        });
      }
      onLine(`Refusing to recursively delete non-wrapper directory: ${removeAction.dir}`, true);
      return { ok: false, code: 1 };
    }
    let ok = true;
    onLine(`Removing wrapper directory: ${removeAction.dir}`, false);
    try {
      fs.rmSync(removeAction.dir, { recursive: true, force: true });
      onLine(`Removed ${removeAction.dir}`, false);
    } catch (err) {
      onLine(`Failed to remove directory: ${err.message}`, true);
      ok = false;
    }

    if (removeAction.binDir && process.platform === 'win32') {
      const resolvedBinDir = path.resolve(String(removeAction.binDir).trim());
      onLine(`Removing ${resolvedBinDir} from Windows User PATH…`, false);
      const res = await runStreamingCommand('pwsh', ['-NoProfile', '-Command', WIN_REMOVE_USER_PATH_PS_SCRIPT], {
        onLine,
        signal: opts.signal,
        env: { ...process.env, HM_REMOVE_PATH_DIR: resolvedBinDir },
      });
      if (!res.ok) ok = false;
    }
    return { ok, code: ok ? 0 : 1 };
  }

  if (removeAction.type === 'file') {
    try {
      fs.rmSync(removeAction.filePath, { force: true });
      onLine(`Deleted ${removeAction.filePath}`, false);
      return { ok: true, code: 0 };
    } catch (err) {
      onLine(`Failed to delete ${removeAction.filePath}: ${err.message}`, true);
      return { ok: false, code: 1 };
    }
  }

  onLine(`Unsupported removal action type: ${removeAction.type}`, true);
  return { ok: false, code: 1 };
}

/**
 * Append a directory to Windows User PATH (idempotent) so an off-PATH harness works in terminals.
 */
export async function addDirToUserPath(dir, onLine = () => {}, opts = {}) {
  if (!dir) {
    onLine('No directory specified for User PATH.', true);
    return { ok: false, code: 1 };
  }
  if (!IS_WIN) {
    const home = os.homedir();
    const shellName = path.basename(process.env.SHELL || 'bash').toLowerCase();
    const posixSingleQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
    const fishSingleQuote = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
    let profilePath;
    let exportLine;
    if (shellName === 'fish') {
      profilePath = path.join(home, '.config', 'fish', 'conf.d', 'harness-manager.fish');
      exportLine = `fish_add_path ${fishSingleQuote(dir)}`;
    } else if (shellName === 'zsh') {
      profilePath = path.join(home, '.zshrc');
      exportLine = `export PATH=${posixSingleQuote(dir)}:"$PATH"`;
    } else {
      profilePath = path.join(home, '.bashrc');
      exportLine = `export PATH=${posixSingleQuote(dir)}:"$PATH"`;
    }
    try {
      fs.mkdirSync(path.dirname(profilePath), { recursive: true });
      const existing = fs.existsSync(profilePath) ? fs.readFileSync(profilePath, 'utf8') : '';
      if (existing.includes(dir)) {
        onLine(`Directory is already referenced in ${profilePath}.`, false);
      } else {
        const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
        fs.appendFileSync(profilePath, `${prefix}\n# Added by harness-manager (hm)\n${exportLine}\n`, 'utf8');
        onLine(`Added ${dir} to ${profilePath} (run \`source ${profilePath}\` or open a new shell).`, false);
      }
      const curEnv = process.env.PATH || '';
      if (!curEnv.split(':').includes(dir)) {
        process.env.PATH = `${dir}:${curEnv}`;
      }
      return { ok: true, code: 0 };
    } catch (err) {
      onLine(`Failed to update ${profilePath}: ${err.message}`, true);
      return { ok: false, code: 1 };
    }
  }

  const rawDir = String(dir).trim();
  if (!rawDir || rawDir.includes('\0')) {
    onLine('Invalid directory specified for User PATH.', true);
    return { ok: false, code: 1 };
  }
  const resolvedDir = path.resolve(rawDir);
  onLine(`Adding ${resolvedDir} to Windows User PATH…`, false);
  const res = await runStreamingCommand('pwsh', ['-NoProfile', '-Command', WIN_ADD_USER_PATH_PS_SCRIPT], {
    onLine,
    signal: opts.signal,
    env: { ...process.env, HM_ADD_PATH_DIR: resolvedDir },
  });
  if (res.ok) {
    // Also update current process PATH so immediate re-scan sees it right away
    const curEnv = process.env.PATH || process.env.Path || '';
    const normTarget = resolvedDir.replace(/[\\/]+$/, '').toLowerCase();
    const hasEntry = curEnv
      .split(';')
      .some((p) => p.trim().replace(/^"|"$/g, '').replace(/[\\/]+$/, '').toLowerCase() === normTarget);
    if (!hasEntry) {
      process.env.PATH = `${resolvedDir};${curEnv}`;
    }
  }
  return res;
}

function getOldBinaryBaseKey(artifact) {
  const rawName = artifact?.name || path.basename(artifact?.path || '');
  const norm = (s) => (IS_WIN ? s.toLowerCase() : s);
  const base = norm(rawName.replace(/(?:\.\d+)?\.old(?:\.[0-9.]+)?$/i, '').replace(/\.exe\.old\..*$/i, '.exe'));
  const dir = norm(path.dirname(artifact?.path || ''));
  return `${dir}::${base}`;
}

/**
 * Safely delete leftover .old / .old.* backup binaries (skips directories unless includeDirs=true).
 * When keepLatestOld is true (default when not purging), retains the 1 newest .old binary per executable
 * for quick rollback while cleaning older backups.
 */
export function cleanLeftoverArtifacts(artifacts, opts = {}) {
  const includeDirs = Boolean(opts.includeDirs);
  const keepLatestOld = Boolean(opts.keepLatestOld) && !includeDirs;
  let removedCount = 0;
  let keptCount = 0;
  let freedBytes = 0;
  const errors = [];

  const keepSet = new Set();
  if (keepLatestOld) {
    const groups = new Map();
    for (const item of artifacts) {
      if (item.isDirectory || item.type !== 'old-binary') continue;
      const key = getOldBinaryBaseKey(item);
      if (!groups.has(key)) groups.set(key, []);
      let mtime = item.mtimeMs || 0;
      if (!mtime) {
        try { mtime = fs.statSync(item.path).mtimeMs; } catch {}
      }
      groups.get(key).push({ item, mtime });
    }
    for (const entries of groups.values()) {
      entries.sort((a, b) => b.mtime - a.mtime);
      keepSet.add(entries[0].item.path);
    }
  }

  for (const item of artifacts) {
    if (item.isDirectory && !includeDirs) continue;
    if (keepSet.has(item.path)) {
      keptCount++;
      continue;
    }
    try {
      fs.rmSync(item.path, { recursive: item.isDirectory, force: true });
      removedCount++;
      freedBytes += item.sizeBytes || 0;
    } catch (err) {
      errors.push({ path: item.path, error: err.message });
    }
  }

  return { removedCount, keptCount, freedBytes, errors };
}

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}
