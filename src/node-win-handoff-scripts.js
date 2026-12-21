// Static PowerShell scripts, path/lock-holder parsers, and side-by-side Node.js manager options (#1060).
// Pure leaf module — zero runtime npm dependencies, zero string interpolation of runtime input.

import fs from 'node:fs';
import path from 'node:path';
import { stripExtendedWinDrivePrefix } from './node-win-paths.js';
import { redactSensitiveOutput } from './redaction.js';

const WIN_UNC_RE = /^(?:\\\\|\/\/|\\\\\?\\UNC\\)/i;
const WIN_ABS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const KNOWN_IDE_PARENTS = new Set(['code', 'code - insiders', 'cursor', 'windsurf', 'webstorm64', 'idea64', 'zed', 'devenv']);
const KNOWN_AGENT_HINT_RE = /\b(claude|codex|gemini|opencode|aider|hermes|cline|roo-code|copilot|mcp[-_]?server|modelcontextprotocol)\b/i;
const SCRIPT_TOKEN_RE = /(?:^|[\s"'\\/])([A-Za-z0-9._-]{1,64}\.(?:m?js|cjs|ts|mts|cts))(?=$|[\s"'])/i;

/**
 * Static PowerShell script for pre-flight `node.exe` lock-holder enumeration.
 * Forces UTF-8 stdout encoding (critical for Windows PowerShell 5.1 non-ASCII paths),
 * fails non-zero if CIM fails, and keeps parent-name lookup best-effort.
 */
export const WINDOWS_NODE_LOCK_HOLDERS_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  'try {',
  '  $procs = @(Get-CimInstance Win32_Process -Filter "Name = \'node.exe\'" -ErrorAction Stop | Select-Object ProcessId, ParentProcessId, ExecutablePath, CommandLine)',
  '} catch {',
  '  [Console]::Error.WriteLine($_.Exception.Message)',
  '  exit 1',
  '}',
  "if ($procs.Count -eq 0) { '[]'; exit 0 }",
  '$parentIds = @($procs | ForEach-Object { $_.ParentProcessId } | Where-Object { $_ } | Sort-Object -Unique)',
  '$parentMap = @{}',
  'foreach ($ppid in $parentIds) {',
  '  $p = Get-Process -Id $ppid -ErrorAction SilentlyContinue',
  '  if ($p -and $p.ProcessName) { $parentMap[[string]$ppid] = [string]$p.ProcessName }',
  '}',
  '$out = @($procs | ForEach-Object {',
  '  [PSCustomObject]@{',
  '    pid = [int]$_.ProcessId',
  '    parentPid = if ($_.ParentProcessId) { [int]$_.ParentProcessId } else { $null }',
  '    parentName = if ($_.ParentProcessId -and $parentMap.ContainsKey([string]$_.ParentProcessId)) { $parentMap[[string]$_.ParentProcessId] } else { $null }',
  '    executablePath = [string]$_.ExecutablePath',
  '    commandLine = [string]$_.CommandLine',
  '  }',
  '})',
  '$out | ConvertTo-Json -Compress -Depth 3',
].join('\n');

/**
 * Static PowerShell worker script executed inside a dedicated interactive console window
 * (unredirected CONIN$/CONOUT$ handles) spawned by `WINDOWS_NODE_HANDOFF_SCRIPT`.
 * Zero string interpolation: validated inputs arrive strictly via environment variables
 * (`HM_HANDOFF_PARENT_PID`, `HM_HANDOFF_CMD`, `HM_HANDOFF_WINGET_EXE`, `HM_HANDOFF_ARGS_JSON`,
 * `HM_HANDOFF_RELAUNCH`, `HM_HANDOFF_RELAUNCH_CWD`, `HM_HANDOFF_GATE_FILE`, `HM_HANDOFF_GATE_TOKEN`).
 */
export const WINDOWS_NODE_HANDOFF_WORKER_SCRIPT = [
  "$ErrorActionPreference = 'Continue'",
  '$gateFile = $env:HM_HANDOFF_GATE_FILE',
  '$gateToken = $env:HM_HANDOFF_GATE_TOKEN',
  "if (-not $gateToken -or $gateFile -ne (Join-Path $PSScriptRoot 'go.flag') -or (Split-Path -Leaf $PSScriptRoot) -notlike 'hm-node-handoff-*') { exit 1 }",
  'try {',
  '  $parentPid = 0',
  '  if (-not [int]::TryParse($env:HM_HANDOFF_PARENT_PID, [ref]$parentPid) -or $parentPid -le 0) { exit 1 }',
  // Publish readiness from the worker, not Start-Process: policy errors can stop -File before it runs.
  "  $stage = Join-Path $PSScriptRoot 'worker.tmp'",
  "  $ready = Join-Path $PSScriptRoot 'worker.pid'",
  '  [System.IO.File]::WriteAllText($stage, [string]$PID)',
  '  [System.IO.File]::Move($stage, $ready)',
  '  Write-Host "[hm] Waiting for hm (PID $parentPid) to exit and release node.exe..."',
  '  Wait-Process -Id $parentPid -Timeout 30 -ErrorAction SilentlyContinue',
  '  if (Get-Process -Id $parentPid -ErrorAction SilentlyContinue) {',
  '    Write-Host "[hm] Timed out waiting for hm (PID $parentPid) to exit; aborting upgrade while node.exe is still locked." -ForegroundColor Red',
  '    exit 1',
  '  }',
  '  $actualToken = (Get-Content -LiteralPath $gateFile -Raw -ErrorAction Stop).Trim()',
  '} catch {',
  "  Write-Host '[hm] Could not confirm the upgrade handoff. Use the manual command.' -ForegroundColor Red",
  '  exit 1',
  '} finally {',
  "  foreach ($name in @('worker.ps1','worker.pid','worker.tmp','go.flag')) {",
  '    [System.IO.File]::Delete((Join-Path $PSScriptRoot $name))',
  '  }',
  '  [System.IO.Directory]::Delete($PSScriptRoot)',
  '}',
  'if ($actualToken -ne $gateToken) {',
  "  Write-Host '[hm] Handoff acknowledgment token mismatch; aborting upgrade.' -ForegroundColor Red",
  '  exit 1',
  '}',
  // Do not propagate the worker's process policy to the installer or relaunched hm.
  '$env:PSExecutionPolicyPreference = $null',
  '$cmd = $env:HM_HANDOFF_CMD',
  '$wingetExe = $env:HM_HANDOFF_WINGET_EXE',
  "if ($cmd -ne 'winget' -or -not $wingetExe -or -not (Test-Path -LiteralPath $wingetExe) -or (Test-Path -LiteralPath $wingetExe -PathType Container)) {",
  "  Write-Host '[hm] Refused unexpected or unresolved Node.js upgrade executable.' -ForegroundColor Red",
  '  exit 1',
  '}',
  '$argList = @()',
  'try {',
  '  $parsedArgs = $env:HM_HANDOFF_ARGS_JSON | ConvertFrom-Json',
  '  if ($parsedArgs -is [System.Array]) { $argList = @($parsedArgs | ForEach-Object { [string]$_ }) }',
  '} catch {',
  "  Write-Host '[hm] Invalid Node.js upgrade arguments.' -ForegroundColor Red",
  '  exit 1',
  '}',
  'if ($argList.Count -eq 0) {',
  "  Write-Host '[hm] Missing Node.js upgrade arguments.' -ForegroundColor Red",
  '  exit 1',
  '}',
  'Write-Host "[hm] Running: $wingetExe $($argList -join \' \')"',
  '$exitCode = 1',
  'try {',
  '  $global:LASTEXITCODE = $null',
  '  & $wingetExe @argList',
  '  $exitCode = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 1 }',
  '} catch {',
  '  Write-Host "[hm] Failed to start winget: $($_.Exception.Message)" -ForegroundColor Red',
  '  $exitCode = 1',
  '}',
  "$machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')",
  "$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')",
  "$combinedPath = (@($machinePath, $userPath) | Where-Object { $_ }) -join ';'",
  'if ($combinedPath) { $env:Path = $combinedPath }',
  'if ($exitCode -eq 0) {',
  "  Write-Host '[hm] Node.js upgrade completed successfully.' -ForegroundColor Green",
  "  if ($env:HM_HANDOFF_RELAUNCH -eq '1') {",
  "    Write-Host '[hm] Relaunching hm...'",
  '    try {',
  '      if ($env:HM_HANDOFF_RELAUNCH_CWD -and (Test-Path -LiteralPath $env:HM_HANDOFF_RELAUNCH_CWD -PathType Container)) {',
  '        Set-Location -LiteralPath $env:HM_HANDOFF_RELAUNCH_CWD',
  '      }',
  '      $nodeExe = $env:HM_HANDOFF_NODE_EXE',
  '      $hmEntry = $env:HM_HANDOFF_HM_ENTRY',
  '      if (-not $nodeExe -or -not $hmEntry -or -not (Test-Path -LiteralPath $nodeExe -PathType Leaf) -or -not (Test-Path -LiteralPath $hmEntry -PathType Leaf)) {',
  "        Write-Host '[hm] Node.js upgrade succeeded, but the original hm installation path is unavailable to relaunch.' -ForegroundColor Yellow",
  '        exit 1',
  '      }',
  '      & $nodeExe $hmEntry',
  '      $relaunchCode = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }',
  '      if ($relaunchCode -ne 0) {',
  '        Write-Host "[hm] Relaunched hm exited with code $relaunchCode." -ForegroundColor Yellow',
  '      }',
  '      exit $relaunchCode',
  '    } catch {',
  '      Write-Host "[hm] Failed to relaunch hm: $($_.Exception.Message)" -ForegroundColor Red',
  '      exit 1',
  '    }',
  '  }',
  '} else {',
  '  Write-Host "[hm] Node.js upgrade failed (exit code $exitCode). Close any other node.exe processes and retry, or switch to fnm, Volta, or mise." -ForegroundColor Red',
  '}',
  "if ($env:HM_HANDOFF_NO_INPUT -ne '1' -and -not [Console]::IsInputRedirected) { try { [void](Read-Host 'Press Enter to close') } catch {} }",
  'exit $exitCode',
].join('\n');

/**
 * Static detached bootstrap script spawned by Node.js (`shell: false`, `detached: true`).
 * Opens a fresh interactive console window via `Start-Process -PassThru` (inheriting validated
 * `HM_HANDOFF_*` env vars with unredirected CONIN$/CONOUT$ handles) and exits 0 only once the
 * interactive worker process is launched.
 */
export const WINDOWS_NODE_HANDOFF_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$psExe = $env:HM_HANDOFF_PS_EXE',
  'if (-not $psExe -or -not (Test-Path -LiteralPath $psExe -PathType Leaf)) {',
  '  exit 1',
  '}',
  '$dir = Split-Path -Parent $env:HM_HANDOFF_GATE_FILE',
  "$worker = Join-Path $dir 'worker.ps1'",
  "$ready = Join-Path $dir 'worker.pid'",
  // Start-Process joins ArgumentList with spaces. Preserve the quotes around paths with spaces.
  '$quotedWorker = [string][char]34 + $worker + [char]34',
  // Allow the locally generated worker on stock Windows PowerShell, without changing persistent policy.
  "$proc = Start-Process -FilePath $psExe -ArgumentList @('-NoProfile', '-NoLogo', '-ExecutionPolicy', 'RemoteSigned', '-File', $quotedWorker) -WindowStyle Normal -PassThru",
  "if (-not $proc -or $proc.Id -le 0) { throw 'PowerShell did not start.' }",
  '$deadline = [DateTime]::UtcNow.AddSeconds(20)',
  'while (-not (Test-Path -LiteralPath $ready -PathType Leaf)) {',
  "  if ($proc.HasExited) { throw 'PowerShell exited before running the upgrade script. Check script execution policy.' }",
  "  if ([DateTime]::UtcNow -ge $deadline) { throw 'Timed out waiting for PowerShell worker.' }",
  '  Start-Sleep -Milliseconds 100',
  '}',
  'exit 0',
].join('\n');

const BARE_WINGET_CMD_RE = /^(?:&\s+)?["']?winget(?:\.exe)?["']?(?:\s+([\s\S]*))?$/i;
const BARE_WINGET_ANYWHERE_RE = /(?:^|[\s`("'])winget(?:\.exe)?\s+(?:upgrade|install|uninstall|list)\b/i;
// PowerShell Tokenizer.IsSingleQuote treats ASCII ' plus Unicode smart single quotes as delimiters.
const PS_SINGLE_QUOTE_RE = /['\u2018\u2019\u201a\u201b]/g;

/**
 * Encode an arbitrary string as a PowerShell single-quoted literal, doubling every character
 * recognized by PowerShell's lexer as a single-quote delimiter (`'`, `\u2018`, `\u2019`, `\u201a`, `\u201b`).
 *
 * @param {string} value
 * @returns {string}
 */
export function encodePowerShellSingleQuotedLiteral(value) {
  return `'${String(value).replace(PS_SINGLE_QUOTE_RE, '$&$&')}'`;
}

/**
 * Format an absolute Windows executable path and argument string as a PowerShell invocation
 * using single quotes so neither CWD shadowing, smart quotes, nor `$`/`%` expansion can hijack it.
 *
 * @param {string} exePath
 * @param {string} argsText
 * @returns {string}
 */
export function formatPowerShellExeCommand(exePath, argsText) {
  const literal = encodePowerShellSingleQuotedLiteral(exePath);
  const trimmedArgs = String(argsText || '').trim();
  return trimmedArgs ? `& ${literal} ${trimmedArgs}` : `& ${literal}`;
}

/**
 * Sanitize manual upgrade commands for Windows display/copy-paste:
 * - Any bare `winget` / `winget.exe` command (regardless of manager ID, including `official` MSI)
 *   is rewritten to invoke the resolved trusted `wingetExe` via PowerShell `& '...'`, or withheld
 *   completely when trusted WinGet lookup failed / host probes were disabled.
 * - Non-WinGet commands (e.g. `choco ...`) pass through unchanged.
 *
 * @param {unknown} rawCommands
 * @param {{ wingetExe?: string | null, wingetTrusted?: boolean }} [opts]
 * @returns {{ commands: string[], withheldWinget: boolean }}
 */
export function sanitizeWindowsManualCommands(rawCommands, opts = {}) {
  const input = Array.isArray(rawCommands) ? rawCommands : [];
  const wingetExe = typeof opts.wingetExe === 'string' && opts.wingetExe.trim() ? opts.wingetExe.trim() : null;
  const wingetTrusted = opts.wingetTrusted !== false && Boolean(wingetExe);
  const commands = [];
  let withheldWinget = false;
  for (const raw of input) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const match = BARE_WINGET_CMD_RE.exec(trimmed);
    if (match) {
      if (wingetTrusted && wingetExe) {
        commands.push(formatPowerShellExeCommand(wingetExe, match[1] || ''));
      } else {
        withheldWinget = true;
      }
      continue;
    }
    commands.push(trimmed);
  }
  return { commands, withheldWinget };
}

/**
 * Sanitize free-form guidance or note text (including `--json` `guidance`) so bare `winget` commands
 * (`upgrade`, `install`, `uninstall`, `list`) are either rewritten to the resolved trusted `winget.exe`
 * PowerShell literal or withheld with a safe fallback.
 *
 * @param {unknown} guidance
 * @param {{ wingetExe?: string | null, wingetTrusted?: boolean, managerId?: string | null }} [opts]
 * @returns {string}
 */
export function sanitizeWindowsGuidanceText(guidance, opts = {}) {
  if (typeof guidance !== 'string') return '';
  const trimmed = guidance.trim();
  if (!trimmed || !BARE_WINGET_ANYWHERE_RE.test(trimmed)) return trimmed;
  const wingetExe = typeof opts.wingetExe === 'string' && opts.wingetExe.trim() ? opts.wingetExe.trim() : null;
  const wingetTrusted = opts.wingetTrusted !== false && Boolean(wingetExe);
  if (wingetTrusted && wingetExe) {
    const literal = encodePowerShellSingleQuotedLiteral(wingetExe);
    return trimmed.replace(
      /(^|[\s`("'])winget(?:\.exe)?(\s+(?:upgrade|install|uninstall|list)\b)/gi,
      (_, pre, rest) => `${pre}& ${literal}${rest}`
    );
  }
  if (opts.managerId === 'official') {
    return 'WinGet command withheld because a trusted winget.exe could not be resolved outside the current directory. Exit hm and download the latest Node.js LTS installer from https://nodejs.org, or switch to fnm, Volta, or mise.';
  }
  return 'WinGet command withheld because a trusted winget.exe could not be resolved outside the current directory. Change to a safe directory before upgrading, download the Node.js LTS installer from https://nodejs.org, or switch to fnm, Volta, or mise.';
}

function resolveUninstallOldNodeGuidance(managerId, packageName, { wingetTrusted, wingetExe }) {
  const fmtWinget = (argsText) => {
    if (!wingetTrusted) return null;
    return wingetExe ? formatPowerShellExeCommand(wingetExe, argsText) : `winget ${argsText}`;
  };
  if (managerId === 'winget') {
    if (!wingetTrusted) {
      return {
        command: null,
        note: 'After verifying `where.exe node`, exit hm and uninstall the old Node.js MSI from Windows Settings > Installed apps (bare winget command withheld until a trusted winget.exe is resolved).',
      };
    }
    if (packageName === 'OpenJS.NodeJS') return { command: fmtWinget('uninstall --id OpenJS.NodeJS -e'), note: null };
    if (packageName === 'OpenJS.NodeJS.LTS') return { command: fmtWinget('uninstall --id OpenJS.NodeJS.LTS -e'), note: null };
    return {
      command: null,
      note: wingetExe
        ? `Check the WinGet package id with \`${formatPowerShellExeCommand(wingetExe, 'list node')}\` and uninstall it with \`${formatPowerShellExeCommand(wingetExe, 'uninstall --id <package-id> -e')}\`.`
        : 'Check the WinGet package id with `winget list node` and uninstall it with `winget uninstall --id <package-id> -e`.',
    };
  }
  if (managerId === 'choco') {
    if (packageName === 'nodejs') return { command: 'choco uninstall nodejs -y', note: null };
    if (packageName === 'nodejs-lts') return { command: 'choco uninstall nodejs-lts -y', note: null };
    return {
      command: null,
      note: 'Check the Chocolatey package with `choco list nodejs` and uninstall it from an elevated terminal.',
    };
  }
  return {
    command: null,
    note: 'After verifying `where.exe node`, exit hm and uninstall the old Node.js MSI from Windows Settings > Installed apps.',
  };
}

/**
 * Concrete, copyable side-by-side version manager migration options (`fnm`, `volta`, `mise`)
 * respecting `node-runtime-plan.js` rules (never silently stack two Node.js managers).
 *
 * @param {{
 *   managerId?: string,
 *   packageName?: string | null,
 *   wingetPackageId?: string | null,
 *   existingVersionManager?: string | null,
 *   wingetTrusted?: boolean,
 *   wingetExe?: string | null,
 *   hostDiscoveryDisabled?: boolean,
 * }} [opts]
 */
export function buildSideBySideManagerOptions(opts = {}) {
  const managerId = typeof opts.managerId === 'string' ? opts.managerId : 'winget';
  const pkg = opts.packageName ?? opts.wingetPackageId ?? null;
  const wingetExe = typeof opts.wingetExe === 'string' && opts.wingetExe.trim() ? opts.wingetExe.trim() : null;
  const wingetTrusted = opts.wingetTrusted !== false;
  const hostDiscoveryDisabled = Boolean(opts.hostDiscoveryDisabled);
  const fmtWinget = (argsText) => {
    if (!wingetTrusted) return null;
    return wingetExe ? formatPowerShellExeCommand(wingetExe, argsText) : `winget ${argsText}`;
  };
  const uninstallGuidance = resolveUninstallOldNodeGuidance(managerId, pkg, { wingetTrusted, wingetExe });
  const existing = typeof opts.existingVersionManager === 'string' && opts.existingVersionManager.trim()
    ? opts.existingVersionManager.trim()
    : null;

  const fnmInstallCmd = fmtWinget('install --id Schniz.fnm -e');
  const voltaInstallCmd = fmtWinget('install --id Volta.Volta -e');
  const miseInstallCmd = fmtWinget('install --id jdx.mise -e');
  const uninstallNoteList = uninstallGuidance.note ? [uninstallGuidance.note] : [];
  const uninstallCmdList = uninstallGuidance.command ? [uninstallGuidance.command] : [];

  const managers = [
    {
      id: 'fnm',
      label: 'fnm (Fast Node Manager)',
      installCmd: fnmInstallCmd,
      installUrl: 'https://github.com/Schniz/fnm/releases',
      shellHook: 'fnm env --use-on-cd --shell powershell | Out-String | Invoke-Expression',
      setupCommands: [
        ...(fnmInstallCmd ? [fnmInstallCmd] : []),
        'fnm env --use-on-cd --shell powershell | Out-String | Invoke-Expression',
        'fnm install --lts',
        'fnm default lts-latest',
        'fnm use lts-latest',
        'where.exe node',
        'node -v',
        'npm -v',
        ...uninstallCmdList,
        'npm install -g harness-mgr',
      ],
      notes: [
        wingetTrusted
          ? 'Open a new PowerShell session after installing fnm via WinGet so `fnm` is on PATH before running `fnm env` and `fnm install`.'
          : 'Download and install fnm from https://github.com/Schniz/fnm/releases and open a new PowerShell session so `fnm` is on PATH before running `fnm env` and `fnm install`.',
        'Add `fnm env --use-on-cd --shell powershell | Out-String | Invoke-Expression` to your PowerShell `$PROFILE` so future terminals activate fnm automatically.',
        ...uninstallNoteList,
        'Copy these commands and exit hm before running the uninstall step so the old node.exe is no longer locked, and stop before uninstalling unless the first path printed by `where.exe node` belongs to fnm.',
      ],
    },
    {
      id: 'volta',
      label: 'Volta',
      installCmd: voltaInstallCmd,
      installUrl: 'https://volta.sh',
      shellHook: null,
      setupCommands: [
        ...(voltaInstallCmd ? [voltaInstallCmd] : []),
        'volta install node@lts',
        'where.exe node',
        'node -v',
        'npm -v',
        ...uninstallCmdList,
        'volta install harness-mgr',
      ],
      notes: [
        wingetTrusted
          ? 'Open a new terminal after installing Volta so its shims are first on PATH. Copy these commands and exit hm before uninstalling the old Node.js, and stop unless the first path from `where.exe node` belongs to Volta.'
          : 'Download and install Volta from https://volta.sh (Windows MSI installer), open a new terminal so its shims are first on PATH, copy these commands, exit hm before uninstalling the old Node.js, and stop unless the first path from `where.exe node` belongs to Volta.',
        ...uninstallNoteList,
        'Volta pins global tools per Node.js version; reinstall hm with `volta install harness-mgr`.',
      ],
    },
    {
      id: 'mise',
      label: 'mise',
      installCmd: miseInstallCmd,
      installUrl: 'https://mise.jdx.dev/installing-mise.html',
      shellHook: 'mise activate pwsh | Out-String | Invoke-Expression',
      setupCommands: [
        ...(miseInstallCmd ? [miseInstallCmd] : []),
        'mise activate pwsh | Out-String | Invoke-Expression',
        'mise use -g node@lts',
        'where.exe node',
        'node -v',
        'npm -v',
        ...uninstallCmdList,
        'npm install -g harness-mgr',
      ],
      notes: [
        wingetTrusted
          ? 'Open a new PowerShell session after installing mise via WinGet so `mise` is on PATH before running `mise activate` and `mise use`.'
          : 'Install mise from https://mise.jdx.dev/installing-mise.html and open a new PowerShell session so `mise` is on PATH before running `mise activate` and `mise use`.',
        'Add `mise activate pwsh | Out-String | Invoke-Expression` to your PowerShell `$PROFILE` so future terminals activate mise automatically.',
        ...uninstallNoteList,
        'Copy these commands and exit hm before running the uninstall step so the old node.exe is no longer locked, and stop before uninstalling unless the first path printed by `where.exe node` belongs to mise.',
      ],
    },
  ];

  return {
    summary:
      'Side-by-side Node.js version managers (fnm, Volta, mise) install each release in its own folder, avoiding Windows MSI file locks permanently.',
    noStackingNote:
      'Do not stack two Node.js managers on PATH: copy these commands, activate the new manager, verify `where.exe node`, then exit hm before removing the old in-place Windows Node.js install.',
    stackingWarning: existing
      ? `${existing} is already detected on this machine. Use ${existing} instead of installing a second Node.js version manager.`
      : null,
    wingetWithheld: !wingetTrusted,
    wingetWarning: !wingetTrusted
      ? hostDiscoveryDisabled
        ? 'Host discovery is disabled in this session, so WinGet was not probed. Use the official installer links below.'
        : 'Bare winget commands were withheld because a trusted winget.exe could not be resolved outside the current working directory. Use the official installer links below or switch to a trusted directory.'
      : null,
    uninstallOldCommand: uninstallGuidance.command || uninstallGuidance.note,
    managers,
  };
}

function resolveDefaultRealpathSync(opts = {}) {
  if (opts.realpathSync !== undefined) return opts.realpathSync;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  if (platform === 'win32' && process.platform === 'win32') {
    return fs.realpathSync?.native || fs.realpathSync;
  }
  return null;
}

/**
 * Normalize a Windows executable or directory path for case-insensitive comparison.
 * Strips extended drive prefixes (`\\?\C:\`), resolves optional realpath, unifies slashes,
 * lowercases, and drops trailing slashes. Rejects empty, UNC, or control-char paths.
 *
 * @param {unknown} rawPath
 * @param {{ platform?: string, realpathSync?: ((p: string) => string) | null }} [opts]
 * @returns {string | null}
 */
export function normalizeWinNodePath(rawPath, opts = {}) {
  if (typeof rawPath !== 'string') return null;
  let cleaned = stripExtendedWinDrivePrefix(rawPath.replace(/^"|"$/g, '').trim());
  if (!cleaned || CONTROL_CHAR_RE.test(cleaned) || WIN_UNC_RE.test(cleaned)) return null;
  const realpathFn = resolveDefaultRealpathSync(opts);
  if (typeof realpathFn === 'function') {
    try {
      const resolved = realpathFn(cleaned);
      if (typeof resolved === 'string' && resolved.trim()) {
        const stripped = stripExtendedWinDrivePrefix(resolved.trim());
        if (stripped && !CONTROL_CHAR_RE.test(stripped) && !WIN_UNC_RE.test(stripped)) {
          cleaned = stripped;
        }
      }
    } catch {
      // Unresolvable path falls back to its normalized literal form.
    }
  }
  if (!WIN_ABS_DRIVE_RE.test(cleaned)) return null;
  const norm = path.win32.normalize(cleaned.replace(/\//g, '\\')).replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
  if (!norm || /^[a-z]:$/.test(norm)) return null;
  return norm;
}

/**
 * Extract the normalized Windows install directory containing a `node.exe` binary.
 *
 * @param {unknown} execPath
 * @param {{ platform?: string, realpathSync?: ((p: string) => string) | null }} [opts]
 * @returns {string | null}
 */
export function getWinNodeInstallDir(execPath, opts = {}) {
  const norm = normalizeWinNodePath(execPath, opts);
  if (!norm) return null;
  const idx = norm.lastIndexOf('/');
  if (idx <= 2) return null; // Refuse drive roots like `c:`
  return norm.slice(0, idx);
}

/**
 * Display-friendly Windows directory containing `execPath` (backslashes, original casing).
 *
 * @param {unknown} execPath
 * @returns {string | null}
 */
export function formatWinInstallDirDisplay(execPath) {
  if (typeof execPath !== 'string') return null;
  const cleaned = stripExtendedWinDrivePrefix(execPath.replace(/^"|"$/g, '').trim());
  if (!cleaned || CONTROL_CHAR_RE.test(cleaned) || WIN_UNC_RE.test(cleaned) || !WIN_ABS_DRIVE_RE.test(cleaned)) return null;
  const dir = path.win32.dirname(path.win32.normalize(cleaned.replace(/\//g, '\\')));
  return /^[A-Za-z]:\\?$/.test(dir) ? null : dir;
}

/**
 * True when `candidateExecPath` resolves directly to the target Node.js binary inside `targetInstallDir`
 * (normalized lowercase forward-slash dir), excluding unrelated `node.exe` copies in nested subdirectories.
 *
 * @param {unknown} candidateExecPath
 * @param {string | null | undefined} targetInstallDir
 * @param {{ platform?: string, realpathSync?: ((p: string) => string) | null }} [opts]
 * @returns {boolean}
 */
export function isPathInsideWinInstallDir(candidateExecPath, targetInstallDir, opts = {}) {
  if (!targetInstallDir || typeof targetInstallDir !== 'string') return false;
  const targetDir = targetInstallDir.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
  if (!targetDir || /^[a-z]:$/.test(targetDir)) return false;
  const candidateNorm = normalizeWinNodePath(candidateExecPath, opts);
  if (!candidateNorm || !candidateNorm.startsWith(`${targetDir}/`)) return false;
  const rel = candidateNorm.slice(targetDir.length + 1);
  return rel === 'node.exe' || rel === 'node' || rel === 'node.cmd';
}

/**
 * Produce a redacted, safe hint describing what a running `node.exe` process appears to be
 * (e.g. IDE worker, MCP server, agent CLI, or script basename + parent name).
 *
 * @param {unknown} commandLine
 * @param {unknown} parentName
 * @returns {string}
 */
export function summarizeNodeCommandHint(commandLine, parentName) {
  const safeParent = typeof parentName === 'string'
    ? parentName.replace(/[\r\n\t]+/g, ' ').replace(CONTROL_CHAR_RE, '').trim().slice(0, 48)
    : '';
  const scrubbedCmd = typeof commandLine === 'string' && commandLine.trim()
    ? redactSensitiveOutput(commandLine).replace(/[\r\n\t]+/g, ' ').trim()
    : '';

  const tags = [];
  if (scrubbedCmd) {
    if (/\bmcp\b|modelcontextprotocol/i.test(scrubbedCmd)) {
      tags.push('MCP server');
    }
    const agentMatch = KNOWN_AGENT_HINT_RE.exec(scrubbedCmd);
    if (agentMatch && !/^mcp/i.test(agentMatch[1]) && agentMatch[1].toLowerCase() !== 'modelcontextprotocol') {
      tags.push(agentMatch[1].toLowerCase());
    }
    const scriptMatch = SCRIPT_TOKEN_RE.exec(scrubbedCmd);
    if (scriptMatch) {
      const base = scriptMatch[1];
      if (!tags.some((t) => t.toLowerCase() === base.toLowerCase())) {
        tags.push(base);
      }
    }
  }

  if (safeParent) {
    const parentStem = safeParent.replace(/\.exe$/i, '').toLowerCase();
    const parentTag = KNOWN_IDE_PARENTS.has(parentStem) ? `IDE: ${safeParent}` : `parent: ${safeParent}`;
    tags.push(parentTag);
  }

  return tags.length > 0 ? tags.join(' · ') : 'node.exe process';
}

/**
 * Parse raw JSON emitted by `WINDOWS_NODE_LOCK_HOLDERS_SCRIPT`, filter to other `node.exe`
 * processes running from `targetInstallDir` (excluding `currentPid`), and build a user warning.
 *
 * @param {unknown} rawOutput
 * @param {{
 *   targetInstallDir?: string | null,
 *   targetInstallDirDisplay?: string | null,
 *   currentPid?: number,
 *   realpathSync?: ((p: string) => string) | null,
 * }} [opts]
 * @returns {{
 *   available: boolean,
 *   incomplete: boolean,
 *   uninspectedCount: number,
 *   lockHolders: Array<{ pid: number, parentPid: number | null, parentName: string | null, executablePath: string, hint: string }>,
 *   warning: string | null,
 *   error: string | null,
 * }}
 */
export function parseNodeLockHolders(rawOutput, opts = {}) {
  const text = typeof rawOutput === 'string' ? rawOutput.trim() : '';
  const currentPid = Number.isInteger(opts.currentPid) && opts.currentPid > 0 ? opts.currentPid : process.pid;
  const targetInstallDir = opts.targetInstallDir || null;
  const displayDir = opts.targetInstallDirDisplay || targetInstallDir || 'the Node.js install directory';

  if (!text || text === 'null') {
    return { available: true, incomplete: false, uninspectedCount: 0, lockHolders: [], warning: null, error: null };
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      available: false,
      incomplete: false,
      uninspectedCount: 0,
      lockHolders: [],
      warning: null,
      error: `Could not parse Windows node.exe process list: ${err?.message || 'invalid JSON'}`,
    };
  }

  const rows = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : [];
  const byPid = new Map();
  const uninspectedPids = new Set();
  const pathOpts = { platform: 'win32', realpathSync: opts.realpathSync };

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const pid = Number(row.pid ?? row.ProcessId);
    if (!Number.isInteger(pid) || pid <= 0 || pid === currentPid) continue;
    const exeRaw = typeof row.executablePath === 'string'
      ? row.executablePath
      : typeof row.ExecutablePath === 'string'
        ? row.ExecutablePath
        : '';
    if (!exeRaw.trim()) {
      uninspectedPids.add(pid);
      continue;
    }
    if (targetInstallDir && !isPathInsideWinInstallDir(exeRaw, targetInstallDir, pathOpts)) continue;

    const rawParentPid = Number(row.parentPid ?? row.ParentProcessId);
    const parentPid = Number.isInteger(rawParentPid) && rawParentPid > 0 ? rawParentPid : null;
    const rawParentName = typeof row.parentName === 'string' ? row.parentName.trim() : '';
    const parentName = rawParentName && !CONTROL_CHAR_RE.test(rawParentName) ? rawParentName.slice(0, 64) : null;
    const cmdLine = typeof row.commandLine === 'string'
      ? row.commandLine
      : typeof row.CommandLine === 'string'
        ? row.CommandLine
        : '';
    const hint = summarizeNodeCommandHint(cmdLine, parentName);
    const cleanExe = stripExtendedWinDrivePrefix(exeRaw.trim());

    if (!byPid.has(pid)) {
      byPid.set(pid, {
        pid,
        parentPid,
        parentName,
        executablePath: cleanExe,
        hint,
      });
    }
  }

  const lockHolders = [...byPid.values()].sort((a, b) => a.pid - b.pid);
  const uninspectedCount = uninspectedPids.size;
  const incomplete = uninspectedCount > 0;
  let warning =
    lockHolders.length > 0
      ? `Found ${lockHolders.length} other node.exe process${lockHolders.length === 1 ? '' : 'es'} running from ${displayDir}. The Windows MSI installer may prompt to close them or fail while they hold locks.`
      : null;
  if (incomplete) {
    const extra = `${uninspectedCount} other node.exe process${uninspectedCount === 1 ? '' : 'es'} had an inaccessible executable path (likely elevated) and could not be checked.`;
    warning = warning
      ? `${warning} ${extra}`
      : `Lock-holder check incomplete: ${extra} Close other Node.js apps before upgrading, as the Windows MSI may prompt to close them.`;
  }

  return { available: true, incomplete, uninspectedCount, lockHolders, warning, error: null };
}
