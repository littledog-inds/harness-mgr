import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const INSTALL_SH = path.join(REPO_ROOT, 'scripts', 'install.sh');
const INSTALL_PS1 = path.join(REPO_ROOT, 'scripts', 'install.ps1');
const RELEASE_WORKFLOW = path.join(REPO_ROOT, '.github', 'workflows', 'release.yml');

const SUBPROCESS_TIMEOUT_MS = 120_000;

test('#1397: both installers default to Node.js 26.0.0 or newer', () => {
  const ps = fs.readFileSync(INSTALL_PS1, 'utf8');
  assert.ok(ps.includes("$Script:MinNodeVersion = [version]'26.0.0'"));
  assert.ok(ps.includes('Offline check assumes v3. Use -CheckOnly -Version <tag>'));
  assert.ok(ps.includes('if (-not $requestedTag -and -not $CheckOnly)'));
  assert.ok(ps.includes('$requestedTag = Get-LatestReleaseTag'));
  assert.ok(ps.indexOf('$requestedTag = Get-LatestReleaseTag') < ps.indexOf('$nodeStatus = Get-NodeStatus'));
  assert.ok(ps.includes('[version]$parsedVersion -ge $Script:MinNodeVersion'));
  assert.ok(ps.includes("[version]`$Matches[1] -ge [version]'$($Script:MinNodeVersion)'"));
  assert.match(fs.readFileSync(INSTALL_SH, 'utf8'), /^MIN_NODE_MAJOR=26\nMIN_NODE_MINOR=0$/m);
});

function findUnquotedHeredocDelimiter(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') break;
    if (ch === '<' && line[i + 1] === '<') {
      if (line[i + 2] === '<') {
        i += 2; // skip here-string `<<<`
        continue;
      }
      const rest = line.slice(i + 2);
      const m = /^-?\s*(?:'([A-Za-z_][A-Za-z0-9_]*)'|"([A-Za-z_][A-Za-z0-9_]*)"|\\?([A-Za-z_][A-Za-z0-9_]*))/.exec(rest);
      if (m) return m[1] || m[2] || m[3];
    }
  }
  return null;
}

function stripShellHeredocsAndComments(source) {
  const lines = source.split(/\r?\n/);
  const kept = [];
  let heredocEnd = null;

  for (const line of lines) {
    if (heredocEnd !== null) {
      if (line.trim() === heredocEnd) {
        heredocEnd = null;
      }
      continue;
    }

    const trimmed = line.trim();
    if (trimmed.startsWith('#')) {
      continue;
    }

    // Skip literal display/help heredocs (`cat <<EOF` / `cat >&2 <<EOF`),
    // while keeping generated launcher code (`wrapper_content="$(cat <<EOF"`) inspected!
    const delim = findUnquotedHeredocDelimiter(line);
    if (delim && !/wrapper_content\s*=/.test(line)) {
      heredocEnd = delim;
    }
    kept.push(line);
  }
  assert.equal(heredocEnd, null, `Unmatched shell heredoc terminator: ${heredocEnd}`);
  return kept.join('\n');
}

function stripPowerShellComments(source) {
  const withoutBlocks = source.replace(/<#[\s\S]*?#>/g, '');
  return withoutBlocks
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
}

function findPowerShellBinary() {
  const candidates = process.platform === 'win32' ? ['pwsh', 'powershell.exe'] : ['pwsh'];
  for (const bin of candidates) {
    const probe = spawnSync(
      bin,
      ['-NoProfile', '-NonInteractive', '-Command', '[System.Diagnostics.Process]::GetCurrentProcess().MainModule.FileName'],
      {
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 8000,
      }
    );
    if (!probe.error && probe.status === 0) {
      const resolved = (probe.stdout || '').trim();
      if (resolved && fs.existsSync(resolved)) {
        return resolved;
      }
      return bin;
    }
  }
  return null;
}

function createIsolatedInstallerEnv(tmpDir) {
  const home = path.join(tmpDir, 'home');
  const localAppData = path.join(tmpDir, 'localappdata');
  const xdgData = path.join(tmpDir, 'xdg-data');
  const tempDir = path.join(tmpDir, 'tmp');
  const workDir = path.join(tmpDir, 'work');

  for (const dir of [home, localAppData, xdgData, tempDir, workDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const env = {};
  if (process.platform === 'win32') {
    for (const key of ['SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const pathDirs = [
      path.dirname(process.execPath),
      path.join(sysRoot, 'System32'),
      sysRoot,
      path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
    ];
    env.Path = [...new Set(pathDirs.filter(Boolean))].join(path.delimiter);
    env.USERPROFILE = home;
    env.HOME = home;
    env.LOCALAPPDATA = localAppData;
    env.APPDATA = path.join(tmpDir, 'appdata');
    env.TEMP = tempDir;
    env.TMP = tempDir;
    fs.mkdirSync(env.APPDATA, { recursive: true });
  } else {
    const pathDirs = [path.dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'];
    env.PATH = [...new Set(pathDirs.filter(Boolean))].join(path.delimiter);
    env.HOME = home;
    env.XDG_DATA_HOME = xdgData;
    env.TMPDIR = tempDir;
    env.NO_COLOR = '1';
  }

  return { home, localAppData, xdgData, tempDir, workDir, env };
}

test('installers: static security, HTTPS-only, integrity, and flag invariants (all platforms)', () => {
  const shSource = fs.readFileSync(INSTALL_SH, 'utf8');
  const ps1Source = fs.readFileSync(INSTALL_PS1, 'utf8');

  // 1. HTTPS-only URLs across both installers (zero plaintext http:// URLs)
  assert.equal(/\bhttp:\/\//i.test(shSource), false, 'install.sh must not contain plaintext http:// URLs');
  assert.equal(/\bhttp:\/\//i.test(ps1Source), false, 'install.ps1 must not contain plaintext http:// URLs');

  assert.ok(
    shSource.includes('https://github.com/${REPO_SLUG}') && shSource.includes('https://api.github.com/repos/${REPO_SLUG}/releases/latest'),
    'install.sh must target official GitHub HTTPS endpoints'
  );
  assert.ok(
    ps1Source.includes('https://github.com/$($Script:RepoSlug)') &&
      ps1Source.includes('https://api.github.com/repos/$($Script:RepoSlug)/releases/latest'),
    'install.ps1 must target official GitHub HTTPS endpoints'
  );

  // 2. TLS 1.2+ enforcement and runtime non-HTTPS rejection
  assert.ok(shSource.includes("--proto '=https' --tlsv1.2"), 'install.sh curl invocation must enforce HTTPS + TLS 1.2+');
  assert.ok(shSource.includes('--https-only --secure-protocol=TLSv1_2'), 'install.sh wget invocation must enforce HTTPS + TLS 1.2+');
  assert.ok(shSource.includes('[[ "$url" != https://* ]]'), 'install.sh fetch_url must reject non-HTTPS URLs');
  assert.ok(ps1Source.includes('Enable-Tls12') && ps1Source.includes('[Net.SecurityProtocolType]::Tls12'), 'install.ps1 must enforce TLS 1.2');

  // 3. Zero unverified pipe-to-shell or eval execution in executable script bodies
  const shCode = stripShellHeredocsAndComments(shSource);
  assert.equal(
    /\b(?:curl|wget)\b[^|\n]*\|\s*(?:ba|z|da)?sh\b/i.test(shCode),
    false,
    'install.sh must not execute curl|sh or wget|sh pipelines'
  );
  assert.equal(/\beval\b/.test(shCode), false, 'install.sh must not use unverified eval');

  const ps1Code = stripPowerShellComments(ps1Source);
  assert.equal(/\bInvoke-Expression\b/i.test(ps1Code), false, 'install.ps1 must not use Invoke-Expression');
  assert.equal(/\|\s*iex\b/i.test(ps1Code), false, 'install.ps1 must not pipe into iex');
  assert.equal(/\biex\s+/i.test(ps1Code), false, 'install.ps1 must not invoke iex');
  assert.equal(
    /\b(?:curl|wget)\b[^|\n]*\|\s*(?:ba|z|da)?sh\b/i.test(ps1Code),
    false,
    'install.ps1 must not contain curl|sh patterns'
  );

  // 4. Integrity, verification, safety guards, and release checksum workflow coverage
  assert.ok(shSource.includes('set -euo pipefail'), 'install.sh must enable strict bash error handling');
  assert.ok(shSource.includes('VERSION_TAG_REGEX='), 'install.sh must validate release tags with semver regex');
  assert.ok(shSource.includes('acquire_install_lock'), 'install.sh must guard concurrent installs with a lock');
  assert.ok(shSource.includes('write_release_ownership_marker'), 'install.sh must stamp installer ownership marker');
  assert.ok(shSource.includes('Verifying staged release'), 'install.sh must smoke-test staged release before swap');

  assert.ok(ps1Source.includes('Set-StrictMode -Version Latest'), 'install.ps1 must enable StrictMode');
  assert.ok(ps1Source.includes("$ErrorActionPreference = 'Stop'"), 'install.ps1 must stop on errors');
  assert.ok(ps1Source.includes('Assert-SafeZipEntries'), 'install.ps1 must guard against zip-slip path traversal');
  assert.ok(ps1Source.includes('Find-ReparsePointInPath'), 'install.ps1 must reject symlink/junction reparse points');
  assert.ok(ps1Source.includes('Acquire-InstallLock') && ps1Source.includes('Acquire-ShimLock'), 'install.ps1 must acquire install and shim locks');
  assert.ok(ps1Source.includes('Test-ReportedVersionMatches'), 'install.ps1 must verify staged binary version matches package.json');

  if (fs.existsSync(RELEASE_WORKFLOW)) {
    const releaseYml = fs.readFileSync(RELEASE_WORKFLOW, 'utf8');
    assert.ok(
      releaseYml.includes('SHA256SUMS.txt') && /sha256/i.test(releaseYml),
      'release workflow should publish SHA-256 checksum verification artifacts (SHA256SUMS.txt)'
    );
  }

  // 5. Expected CLI flag handling & Nerd Font support in both installers
  for (const flag of ['--version', '--check-only', '--yes', '--git', '--install-font', '--dir', '--help']) {
    assert.ok(shSource.includes(flag), `install.sh must handle ${flag}`);
  }
  for (const param of [
    '[switch]$CheckOnly',
    '[string]$Version',
    '[switch]$Yes',
    '[switch]$Git',
    '[switch]$InstallFont',
    '[string]$InstallDir',
  ]) {
    assert.ok(ps1Source.includes(param), `install.ps1 must declare parameter ${param}`);
  }

  assert.ok(
    shSource.includes('https://github.com/ryanoasis/nerd-fonts/releases/latest/download/JetBrainsMono.zip'),
    'install.sh must use the official HTTPS Nerd Fonts release archive URL'
  );
  assert.ok(
    ps1Source.includes('https://github.com/ryanoasis/nerd-fonts/releases/latest/download/JetBrainsMono.zip'),
    'install.ps1 must use the official HTTPS Nerd Fonts release archive URL'
  );
  assert.ok(
    shSource.includes('extract_nerd_font_zip') && shSource.includes('Refusing symlink entry in font archive'),
    'install.sh must validate zip entries and reject symlink/ZipSlip attacks during font extraction'
  );
  assert.ok(
    ps1Source.includes('Install-JetBrainsMonoNerdFontFromArchive') &&
      ps1Source.includes('Refusing symlink entry in font archive'),
    'install.ps1 must validate zip entries and reject symlink/ZipSlip attacks during font extraction'
  );

  // 6. WSL interop node guard, Debian/Ubuntu/WSL apt hint, and WSL Nerd Font prompt skip
  assert.ok(
    shSource.includes('is_wsl_interop_path') && shSource.includes('NODE_WSL_INTEROP'),
    'install.sh must guard against /mnt/* Windows interop node binaries inside WSL'
  );
  assert.ok(
    shSource.includes('sudo apt-get update && sudo apt-get install -y nodejs'),
    'install.sh manual fallback must include the Debian/Ubuntu/WSL apt nodejs command'
  );
  const handleFontIdx = shSource.indexOf('handle_optional_nerd_font() {');
  const handleFontBody = handleFontIdx >= 0 ? shSource.slice(handleFontIdx, shSource.indexOf('\nmain()', handleFontIdx)) : '';
  const wslSkipIdx = handleFontBody.indexOf('if [ "$IS_WSL_ENV" -eq 1 ]; then');
  const interactivePromptIdx = handleFontBody.indexOf('if [ "$YES_MODE" -eq 0 ] && [ -t 0 ]; then');
  assert.ok(
    wslSkipIdx > 0 && interactivePromptIdx > wslSkipIdx,
    'install.sh handle_optional_nerd_font must skip the interactive [y/N] prompt inside WSL before prompting'
  );
});

test('installers: scripts/install.ps1 parses cleanly with PowerShell AST (zero syntax errors)', (t) => {
  const psBin = findPowerShellBinary();
  if (!psBin) {
    t.skip('pwsh / powershell.exe not available on this host');
    return;
  }

  const parseCmd = [
    '$tokens = $null',
    '$errors = $null',
    '$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:HM_TEST_PS1_PATH, [ref]$tokens, [ref]$errors)',
    'if ($null -eq $ast) { [Console]::Error.WriteLine("AST was null"); exit 1 }',
    'if ($errors.Count -gt 0) { foreach ($e in $errors) { [Console]::Error.WriteLine($e.ToString()) }; exit 1 }',
    '$names = @($ast.ParamBlock.Parameters | ForEach-Object { $_.Name.VariablePath.UserPath })',
    'Write-Output ($names -join ",")',
  ].join('; ');

  const res = spawnSync(psBin, ['-NoProfile', '-NonInteractive', '-Command', parseCmd], {
    cwd: REPO_ROOT,
    env: { ...process.env, HM_TEST_PS1_PATH: INSTALL_PS1 },
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: SUBPROCESS_TIMEOUT_MS,
  });

  assert.equal(res.error, undefined, `PowerShell AST parse spawn error: ${res.error?.message}`);
  assert.equal(res.signal, null, `PowerShell AST parse terminated by signal ${res.signal}`);
  assert.equal(
    res.status,
    0,
    `PowerShell AST parse failed with syntax errors:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );

  const declaredParams = new Set(
    (res.stdout || '')
      .trim()
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
  for (const expected of ['CheckOnly', 'InstallDir', 'Version', 'Git', 'Yes', 'InstallFont']) {
    assert.ok(declaredParams.has(expected), `install.ps1 AST should expose -${expected} parameter`);
  }

  // On Windows, also verify Windows PowerShell 5.1 AST parsing when powershell.exe is present
  if (process.platform === 'win32') {
    const winPs = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (fs.existsSync(winPs) && winPs.toLowerCase() !== psBin.toLowerCase()) {
      const ps51Res = spawnSync(winPs, ['-NoProfile', '-NonInteractive', '-Command', parseCmd], {
        cwd: REPO_ROOT,
        env: { ...process.env, HM_TEST_PS1_PATH: INSTALL_PS1 },
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: SUBPROCESS_TIMEOUT_MS,
      });
      assert.equal(ps51Res.error, undefined, `Windows PowerShell 5.1 AST parse spawn error: ${ps51Res.error?.message}`);
      assert.equal(
        ps51Res.status,
        0,
        `Windows PowerShell 5.1 AST parse failed:\nstdout:\n${ps51Res.stdout}\nstderr:\n${ps51Res.stderr}`
      );
    }
  }
});

test('installers: scripts/install.ps1 offline -CheckOnly & flag validation in isolated env (Windows)', (t) => {
  if (process.platform !== 'win32') {
    t.skip('install.ps1 runtime execution test runs on Windows');
    return;
  }

  const psBin = findPowerShellBinary();
  if (!psBin) {
    t.skip('pwsh / powershell.exe not available');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-inst-ps1-'));
  try {
    const iso = createIsolatedInstallerEnv(tmpDir);
    const installDir = path.join(tmpDir, 'hm-target', 'app');

    const runPs1 = (args, extraEnv = {}) =>
      spawnSync(
        psBin,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', INSTALL_PS1, ...args],
        {
          cwd: iso.workDir,
          env: { ...iso.env, ...extraEnv },
          encoding: 'utf8',
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          timeout: SUBPROCESS_TIMEOUT_MS,
        }
      );

    const emptyFontsDir = path.join(tmpDir, 'empty-fonts');
    fs.mkdirSync(emptyFontsDir, { recursive: true });

    // 1. Clean offline -CheckOnly passes and mutates nothing (Nerd Font absent stays exit 0)
    const okRes = runPs1(['-CheckOnly', '-InstallDir', installDir], { HM_FONT_SEARCH_DIRS: emptyFontsDir });
    assert.equal(okRes.error, undefined, `install.ps1 -CheckOnly spawn error: ${okRes.error?.message}`);
    assert.equal(okRes.signal, null);
    assert.equal(
      okRes.status,
      0,
      `install.ps1 -CheckOnly should exit 0\nstdout:\n${okRes.stdout}\nstderr:\n${okRes.stderr}`
    );
    assert.ok(okRes.stdout.includes('Offline check assumes v3. Use -CheckOnly -Version <tag>'));
    assert.ok(okRes.stdout.includes('Check-only mode'), 'install.ps1 -CheckOnly should announce check-only mode');
    assert.ok(
      okRes.stdout.includes('Nerd Font: not detected'),
      `install.ps1 -CheckOnly should report absent Nerd Font without failing\nstdout:\n${okRes.stdout}`
    );
    assert.ok(
      okRes.stdout.includes('All prerequisites are satisfied'),
      'install.ps1 -CheckOnly should confirm prerequisites are satisfied'
    );
    assert.equal(fs.existsSync(installDir), false, '-CheckOnly must not create InstallDir');
    assert.equal(fs.existsSync(path.join(iso.home, '.local', 'bin')), false, '-CheckOnly must not create shim bin dir');

    // 1b. -CheckOnly with -InstallFont still mutates nothing and exits 0
    const checkInstallFontRes = runPs1(['-CheckOnly', '-InstallFont', '-InstallDir', installDir], {
      HM_FONT_SEARCH_DIRS: emptyFontsDir,
    });
    assert.equal(checkInstallFontRes.status, 0, `-CheckOnly -InstallFont should exit 0\n${checkInstallFontRes.stdout}`);
    assert.equal(
      fs.existsSync(path.join(iso.localAppData, 'Microsoft', 'Windows', 'Fonts')),
      false,
      '-CheckOnly -InstallFont must not create user fonts dir'
    );

    // 1c. Nerd Font file detection in isolated font directory (no host mutation)
    const mockFontsDir = path.join(tmpDir, 'mock-fonts');
    fs.mkdirSync(mockFontsDir, { recursive: true });
    fs.writeFileSync(path.join(mockFontsDir, 'JetBrainsMonoNerdFont-Regular.ttf'), 'mock-ttf', 'utf8');

    const fontFoundRes = runPs1(['-CheckOnly', '-InstallDir', installDir], { HM_FONT_SEARCH_DIRS: mockFontsDir });
    assert.equal(fontFoundRes.status, 0, `install.ps1 -CheckOnly with Nerd Font should exit 0\n${fontFoundRes.stdout}`);
    assert.ok(
      fontFoundRes.stdout.includes('OK: Nerd Font:') && fontFoundRes.stdout.includes('JetBrainsMonoNerdFont'),
      `install.ps1 -CheckOnly should detect mock Nerd Font file\nstdout:\n${fontFoundRes.stdout}`
    );

    // 1d. Windows Terminal packaged settings.json detection (with inline & block JSONC comments, URL strings, trailing commas)
    const wtPkgLocalState = path.join(
      iso.localAppData,
      'Packages',
      'Microsoft.WindowsTerminal_8wekyb3d8bbwe',
      'LocalState'
    );
    fs.mkdirSync(wtPkgLocalState, { recursive: true });
    const wtSettingsPath = path.join(wtPkgLocalState, 'settings.json');
    fs.writeFileSync(
      wtSettingsPath,
      [
        '// Windows Terminal settings comment',
        '/* block comment */',
        '{',
        '  "$schema": "https://aka.ms/terminal-profiles-schema", // inline comment after URL string',
        '  "defaultProfile": "{11111111-2222-3333-4444-555555555555}", // inline comment',
        '  "profiles": {',
        '    "defaults": { "font": { "face": "Consolas", } }, // trailing comma + inline comment',
        '    "list": [',
        '      { "guid": "{11111111-2222-3333-4444-555555555555}", "font": { "face": "CaskaydiaCove Nerd Font" } },',
        '    ]',
        '  }',
        '}',
      ].join('\n'),
      'utf8'
    );

    const wtFoundRes = runPs1(['-CheckOnly', '-InstallDir', installDir], { HM_FONT_SEARCH_DIRS: emptyFontsDir });
    assert.equal(wtFoundRes.status, 0, `install.ps1 -CheckOnly with WT Nerd Font should exit 0\n${wtFoundRes.stdout}`);
    assert.ok(
      wtFoundRes.stdout.includes('OK: Nerd Font:') && wtFoundRes.stdout.includes('CaskaydiaCove Nerd Font'),
      `install.ps1 -CheckOnly should detect Nerd Font in Windows Terminal settings.json with inline comments\nstdout:\n${wtFoundRes.stdout}`
    );

    // Verify Windows PowerShell 5.1 parses the inline-comment JSONC settings.json cleanly too
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const winPs = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (fs.existsSync(winPs) && winPs.toLowerCase() !== psBin.toLowerCase()) {
      const ps51ModulesDir = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
      const ps51WtCheck = spawnSync(
        winPs,
        ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-ExecutionPolicy', 'Bypass', '-File', INSTALL_PS1, '-CheckOnly', '-InstallDir', installDir],
        {
          cwd: iso.workDir,
          env: {
            ...iso.env,
            HM_FONT_SEARCH_DIRS: emptyFontsDir,
            // Restrict PSModulePath to built-in System32 modules so cold PS 5.1 with an empty temp LOCALAPPDATA
            // does not spend >60s indexing hundreds of runner-installed Az/Pester modules into ModuleAnalysisCache.
            PSModulePath: ps51ModulesDir,
          },
          encoding: 'utf8',
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          timeout: SUBPROCESS_TIMEOUT_MS,
        }
      );
      assert.equal(
        ps51WtCheck.status,
        0,
        `Windows PowerShell 5.1 JSONC -CheckOnly failed (signal=${ps51WtCheck.signal}, err=${ps51WtCheck.error?.message || 'none'}):\n${ps51WtCheck.stdout}\n${ps51WtCheck.stderr}`
      );
      assert.ok(
        ps51WtCheck.stdout.includes('OK: Nerd Font:') && ps51WtCheck.stdout.includes('CaskaydiaCove Nerd Font'),
        `Windows PowerShell 5.1 -CheckOnly should parse inline JSONC comments in settings.json\nstdout:\n${ps51WtCheck.stdout}`
      );
    }

    // 1e. Windows Terminal unpackaged settings.json detection after removing packaged settings
    fs.rmSync(wtSettingsPath, { force: true });
    const wtUnpkgDir = path.join(iso.localAppData, 'Microsoft', 'Windows Terminal');
    fs.mkdirSync(wtUnpkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(wtUnpkgDir, 'settings.json'),
      JSON.stringify({ profiles: { defaults: { font: { face: 'MesloLGS NF' } }, list: [] } }),
      'utf8'
    );

    const wtUnpkgRes = runPs1(['-CheckOnly', '-InstallDir', installDir], { HM_FONT_SEARCH_DIRS: emptyFontsDir });
    assert.equal(wtUnpkgRes.status, 0, `install.ps1 -CheckOnly with unpackaged WT should exit 0\n${wtUnpkgRes.stdout}`);
    assert.ok(
      wtUnpkgRes.stdout.includes('OK: Nerd Font:') && wtUnpkgRes.stdout.includes('MesloLGS NF'),
      `install.ps1 -CheckOnly should detect Nerd Font in unpackaged Windows Terminal settings.json\nstdout:\n${wtUnpkgRes.stdout}`
    );
    fs.rmSync(wtUnpkgDir, { recursive: true, force: true });

    // 1f. Verify Windows PowerShell 5.1 runtime -CheckOnly for font files if powershell.exe is distinct from psBin
    if (fs.existsSync(winPs) && winPs.toLowerCase() !== psBin.toLowerCase()) {
      const ps51Check = spawnSync(
        winPs,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', INSTALL_PS1, '-CheckOnly', '-InstallDir', installDir],
        {
          cwd: iso.workDir,
          env: { ...iso.env, HM_FONT_SEARCH_DIRS: mockFontsDir },
          encoding: 'utf8',
          shell: false,
          windowsHide: true,
          timeout: SUBPROCESS_TIMEOUT_MS,
        }
      );
      assert.equal(ps51Check.status, 0, `Windows PowerShell 5.1 -CheckOnly failed:\n${ps51Check.stdout}\n${ps51Check.stderr}`);
      assert.ok(
        ps51Check.stdout.includes('OK: Nerd Font:') && ps51Check.stdout.includes('JetBrainsMonoNerdFont'),
        `Windows PowerShell 5.1 -CheckOnly should detect Nerd Font\nstdout:\n${ps51Check.stdout}`
      );
    }

    // 2. -CheckOnly with pinned -Version validates tag offline without network access
    for (const [tag, minimum] of [['v2.5.0', '20.0.0'], ['2.16.2', '20.0.0'], ['v2.17.0', '22.0.0'], ['2.17.1', '22.0.0'], ['v3.0.0-rc.1', '26.0.0'], ['v3.0.0', '26.0.0'], ['4.0.0', '26.0.0']]) {
      const pinnedRes = runPs1(['-CheckOnly', '-Version', tag, '-InstallDir', installDir]);
      assert.equal(pinnedRes.status, 0, pinnedRes.stdout + pinnedRes.stderr);
      assert.ok(!pinnedRes.stdout.includes('assumes v3'));
      assert.ok(pinnedRes.stdout.includes(tag.startsWith('v') ? tag : `v${tag}`), tag);
      assert.ok(pinnedRes.stdout.includes(`(>= ${minimum})`), pinnedRes.stdout);
    }

    // 3. Invalid -Version tag is rejected cleanly
    const badVerRes = runPs1(['-CheckOnly', '-Version', 'not-a-semver!!', '-InstallDir', installDir]);
    assert.notEqual(badVerRes.status, 0, 'invalid -Version should exit non-zero');
    assert.ok(
      `${badVerRes.stdout}\n${badVerRes.stderr}`.includes('Invalid release version'),
      'invalid -Version should report validation error'
    );

    // 4. Conflicting -Git and -Version flags are rejected cleanly
    const conflictFlagRes = runPs1(['-CheckOnly', '-Git', '-Version', 'v2.5.0', '-InstallDir', installDir]);
    assert.notEqual(conflictFlagRes.status, 0, '-Git + -Version should exit non-zero');
    assert.ok(
      `${conflictFlagRes.stdout}\n${conflictFlagRes.stderr}`.includes('-Version cannot be combined with -Git'),
      'conflicting -Git and -Version should explain the error'
    );

    // 5. Conflicting non-empty unrelated target directory fails -CheckOnly without mutating it
    const unrelatedDir = path.join(tmpDir, 'unrelated');
    const sentinelFile = path.join(unrelatedDir, 'keep-me.txt');
    fs.mkdirSync(unrelatedDir, { recursive: true });
    fs.writeFileSync(sentinelFile, 'do-not-delete', 'utf8');

    const conflictDirRes = runPs1(['-CheckOnly', '-InstallDir', unrelatedDir]);
    assert.notEqual(conflictDirRes.status, 0, 'unrelated non-empty InstallDir should fail -CheckOnly');
    assert.equal(fs.readFileSync(sentinelFile, 'utf8'), 'do-not-delete', '-CheckOnly must not modify unrelated directory');
  } finally {
    rmTemp(tmpDir);
  }
});

test('installers: scripts/install.sh passes bash -n syntax check (POSIX or Git Bash on Windows)', (t) => {
  let bashBin = null;
  if (process.platform === 'win32') {
    const gitBashCandidates = [
      process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : null,
      process.env['ProgramFiles(x86)'] ? path.join(process.env['ProgramFiles(x86)'], 'Git', 'bin', 'bash.exe') : null,
    ].filter(Boolean);
    bashBin = gitBashCandidates.find((p) => fs.existsSync(p)) || null;
  } else {
    const probe = spawnSync('bash', ['--version'], { encoding: 'utf8', shell: false, timeout: 5000 });
    if (!probe.error && probe.status === 0) {
      bashBin = 'bash';
    }
  }

  if (!bashBin) {
    t.skip('bash (non-WSL) not available on this host');
    return;
  }

  const syntaxRes = spawnSync(bashBin, ['-n', INSTALL_SH], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: SUBPROCESS_TIMEOUT_MS,
  });
  assert.equal(syntaxRes.error, undefined, `bash -n spawn error: ${syntaxRes.error?.message}`);
  assert.equal(syntaxRes.signal, null);
  assert.equal(
    syntaxRes.status,
    0,
    `bash -n scripts/install.sh failed:\nstdout:\n${syntaxRes.stdout}\nstderr:\n${syntaxRes.stderr}`
  );
});

test('installers: scripts/install.sh bash -n, --help, --check-only & flag validation in isolated env (POSIX)', (t) => {
  if (process.platform === 'win32') {
    t.skip('install.sh POSIX runtime test runs on Linux/macOS (avoids waking WSL2 on Windows)');
    return;
  }

  const bashCheck = spawnSync('bash', ['--version'], {
    encoding: 'utf8',
    shell: false,
    timeout: 5000,
  });
  if (bashCheck.error || bashCheck.status !== 0) {
    t.skip('bash not available on this host');
    return;
  }

  // 1. Strict bash syntax check (zero syntax errors)
  const syntaxRes = spawnSync('bash', ['-n', INSTALL_SH], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
    timeout: SUBPROCESS_TIMEOUT_MS,
  });
  assert.equal(syntaxRes.error, undefined, `bash -n spawn error: ${syntaxRes.error?.message}`);
  assert.equal(syntaxRes.signal, null);
  assert.equal(
    syntaxRes.status,
    0,
    `bash -n scripts/install.sh failed:\nstdout:\n${syntaxRes.stdout}\nstderr:\n${syntaxRes.stderr}`
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-inst-sh-'));
  try {
    const iso = createIsolatedInstallerEnv(tmpDir);
    const installDir = path.join(tmpDir, 'hm-target', 'app');

    const runSh = (args, extraEnv = {}) =>
      spawnSync('bash', [INSTALL_SH, ...args], {
        cwd: iso.workDir,
        env: { ...iso.env, ...extraEnv },
        encoding: 'utf8',
        shell: false,
        timeout: SUBPROCESS_TIMEOUT_MS,
      });

    // 2. --help exits 0 and documents all core flags (including --install-font)
    const helpRes = runSh(['--help']);
    assert.equal(helpRes.error, undefined);
    assert.equal(helpRes.signal, null);
    assert.equal(helpRes.status, 0, `install.sh --help should exit 0\nstderr:\n${helpRes.stderr}`);
    for (const token of ['--version', '--check-only', '--yes', '--git', '--install-font', '--dir']) {
      assert.ok(helpRes.stdout.includes(token), `install.sh --help should mention ${token}`);
    }

    // 3. Offline --check-only passes in isolated env without mutating HOME or installDir (Nerd Font absent stays exit 0)
    const emptyFontsDir = path.join(tmpDir, 'empty-fonts');
    fs.mkdirSync(emptyFontsDir, { recursive: true });
    const checkRes = runSh(['--check-only', '--dir', installDir], { HM_FONT_SEARCH_DIRS: emptyFontsDir });
    assert.equal(checkRes.error, undefined);
    assert.equal(checkRes.signal, null);
    assert.equal(
      checkRes.status,
      0,
      `install.sh --check-only should exit 0\nstdout:\n${checkRes.stdout}\nstderr:\n${checkRes.stderr}`
    );
    assert.ok(checkRes.stdout.includes('Harness Manager'), 'install.sh --check-only should print environment check header');
    assert.ok(
      checkRes.stdout.includes('nerd font:') && checkRes.stdout.includes('not detected'),
      `install.sh --check-only should report absent Nerd Font without failing\nstdout:\n${checkRes.stdout}`
    );
    assert.equal(fs.existsSync(installDir), false, '--check-only must not create target install directory');
    assert.equal(fs.existsSync(path.join(iso.home, '.local', 'bin')), false, '--check-only must not create wrapper bin dir');

    assert.ok(checkRes.stdout.includes('Offline check assumes v3. Use --check-only --version <tag>'));
    const pinnedCheck = runSh(['--check-only', '--version', 'v2.17.2', '--dir', installDir]);
    assert.equal(pinnedCheck.status, 0, pinnedCheck.stderr);
    assert.ok(!pinnedCheck.stdout.includes('assumes v3'));
    assert.ok(pinnedCheck.stdout.includes('>= 22.0.0'));

    // 3b. --check-only --install-font still mutates nothing and exits 0
    const checkInstallFontRes = runSh(['--check-only', '--install-font', '--dir', installDir], {
      HM_FONT_SEARCH_DIRS: emptyFontsDir,
    });
    assert.equal(checkInstallFontRes.status, 0, `--check-only --install-font should exit 0\n${checkInstallFontRes.stdout}`);
    assert.equal(
      fs.existsSync(path.join(iso.home, '.local', 'share', 'fonts')),
      false,
      '--check-only --install-font must not create user font dir'
    );
    assert.equal(
      fs.existsSync(path.join(iso.xdgData, 'fonts')),
      false,
      '--check-only --install-font must not create XDG_DATA_HOME/fonts dir'
    );

    // 3c. Nerd Font detection when a font file is present (nested dir up to depth 3)
    const mockFontsDir = path.join(tmpDir, 'mock-fonts');
    const nestedFontDir = path.join(mockFontsDir, 'JetBrainsMono');
    fs.mkdirSync(nestedFontDir, { recursive: true });
    fs.writeFileSync(path.join(nestedFontDir, 'JetBrainsMonoNerdFont-Regular.ttf'), 'mock-ttf', 'utf8');

    const fontFoundRes = runSh(['--check-only', '--dir', installDir], { HM_FONT_SEARCH_DIRS: mockFontsDir });
    assert.equal(fontFoundRes.status, 0, `install.sh --check-only with Nerd Font should exit 0\n${fontFoundRes.stdout}`);
    assert.ok(
      fontFoundRes.stdout.includes('nerd font:') && fontFoundRes.stdout.includes('JetBrainsMonoNerdFont'),
      `install.sh --check-only should detect mock Nerd Font file\nstdout:\n${fontFoundRes.stdout}`
    );

    // 3d. On Linux, XDG_DATA_HOME/fonts is honored by Nerd Font detection
    if (process.platform === 'linux') {
      const xdgFontsDir = path.join(iso.xdgData, 'fonts', 'Caskaydia');
      fs.mkdirSync(xdgFontsDir, { recursive: true });
      fs.writeFileSync(path.join(xdgFontsDir, 'CaskaydiaCoveNerdFont-Regular.ttf'), 'mock-ttf', 'utf8');
      const xdgFontRes = runSh(['--check-only', '--dir', installDir]);
      assert.equal(xdgFontRes.status, 0, `install.sh --check-only with XDG_DATA_HOME/fonts should exit 0\n${xdgFontRes.stdout}`);
      assert.ok(
        xdgFontRes.stdout.includes('nerd font:') && xdgFontRes.stdout.includes('CaskaydiaCoveNerdFont'),
        `install.sh --check-only should detect Nerd Font in XDG_DATA_HOME/fonts\nstdout:\n${xdgFontRes.stdout}`
      );
      fs.rmSync(path.join(iso.xdgData, 'fonts'), { recursive: true, force: true });
    }

    // 4. Invalid --version tag, conflicting --git + --version, and unknown flags exit 2
    const badVerRes = runSh(['--check-only', '--version', 'bad!!tag']);
    assert.equal(badVerRes.status, 2, `invalid --version should exit 2, got ${badVerRes.status}`);

    const conflictFlagRes = runSh(['--check-only', '--git', '--version', 'v2.5.0']);
    assert.equal(conflictFlagRes.status, 2, `--git + --version should exit 2, got ${conflictFlagRes.status}`);

    const unknownFlagRes = runSh(['--unknown-flag-xyz']);
    assert.equal(unknownFlagRes.status, 2, `unknown flag should exit 2, got ${unknownFlagRes.status}`);

    // 5. Non-empty unrelated target directory fails --check-only without modifying it
    const unrelatedDir = path.join(tmpDir, 'unrelated');
    const sentinelFile = path.join(unrelatedDir, 'keep-me.txt');
    fs.mkdirSync(unrelatedDir, { recursive: true });
    fs.writeFileSync(sentinelFile, 'do-not-delete', 'utf8');

    const conflictDirRes = runSh(['--check-only', '--dir', unrelatedDir]);
    assert.equal(conflictDirRes.status, 1, `unrelated non-empty --dir should exit 1, got ${conflictDirRes.status}`);
    assert.equal(fs.readFileSync(sentinelFile, 'utf8'), 'do-not-delete', '--check-only must not modify unrelated directory');
  } finally {
    rmTemp(tmpDir);
  }
});

const ZIP_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function zipCrc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = ZIP_CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeDeflatedEntryPayload(sizeBytes, fillByte = 0x41) {
  const raw = Buffer.alloc(sizeBytes, fillByte);
  return {
    method: 8,
    uncompSize: raw.length,
    crc: zipCrc32(raw),
    comp: zlib.deflateRawSync(raw, { level: 9 }),
  };
}

/**
 * Build a valid ZIP archive in memory from pre-prepared or raw entries without external tools.
 * Each entry: { name, payload?: { method, uncompSize, crc, comp }, data?: Buffer|string, extAttrs?: number }
 */
function buildSyntheticZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    let payload = entry.payload;
    if (!payload) {
      const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '', 'utf8');
      payload = {
        method: 8,
        uncompSize: raw.length,
        crc: zipCrc32(raw),
        comp: zlib.deflateRawSync(raw),
      };
    }

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); // local file header signature
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0, 6); // general purpose bit flag
    lfh.writeUInt16LE(payload.method, 8);
    lfh.writeUInt16LE(0, 10); // mod time
    lfh.writeUInt16LE(0, 12); // mod date
    lfh.writeUInt32LE(payload.crc >>> 0, 14);
    lfh.writeUInt32LE(payload.comp.length >>> 0, 18);
    lfh.writeUInt32LE(payload.uncompSize >>> 0, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra len

    localParts.push(lfh, nameBuf, payload.comp);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0); // central dir header signature
    cdh.writeUInt16LE(0x0314, 4); // version made by: Unix (3) + 2.0 (20)
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(0, 8); // flags
    cdh.writeUInt16LE(payload.method, 10);
    cdh.writeUInt16LE(0, 12); // mod time
    cdh.writeUInt16LE(0, 14); // mod date
    cdh.writeUInt32LE(payload.crc >>> 0, 16);
    cdh.writeUInt32LE(payload.comp.length >>> 0, 20);
    cdh.writeUInt32LE(payload.uncompSize >>> 0, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra len
    cdh.writeUInt16LE(0, 32); // comment len
    cdh.writeUInt16LE(0, 34); // disk start
    cdh.writeUInt16LE(0, 36); // internal attrs
    cdh.writeUInt32LE((entry.extAttrs ?? (0o100644 << 16)) >>> 0, 38);
    cdh.writeUInt32LE(offset >>> 0, 42);

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + payload.comp.length;
  }

  const cdOffset = offset;
  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk num
  eocd.writeUInt16LE(0, 6); // cd disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length >>> 0, 12);
  eocd.writeUInt32LE(cdOffset >>> 0, 16);
  eocd.writeUInt16LE(0, 20); // comment len

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function buildRealisticJetBrainsMonoFixtures(tmpDir) {
  const families = [
    'JetBrainsMonoNerdFont',
    'JetBrainsMonoNerdFontMono',
    'JetBrainsMonoNerdFontPropo',
    'JetBrainsMonoNLNerdFont',
    'JetBrainsMonoNLNerdFontMono',
    'JetBrainsMonoNLNerdFontPropo',
  ];
  const styles = [
    'Bold',
    'BoldItalic',
    'ExtraBold',
    'ExtraBoldItalic',
    'ExtraLight',
    'ExtraLightItalic',
    'Italic',
    'Light',
    'LightItalic',
    'Medium',
    'MediumItalic',
    'Regular',
    'SemiBold',
    'SemiBoldItalic',
    'Thin',
    'ThinItalic',
  ];

  // 96 fonts * 2,530,000 bytes = 242,880,000 bytes (~231.6 MiB > 200 MiB total limit),
  // while the selected primary family (16 fonts) is 40,480,000 bytes (~38.6 MiB < 200 MiB).
  const fontSize = 2_530_000;
  const fontPayload = makeDeflatedEntryPayload(fontSize, 0x4a);
  const realisticEntries = [
    { name: 'README.md', data: '# JetBrainsMono Nerd Font\n' },
    { name: 'LICENSE.txt', data: 'SIL Open Font License\n' },
  ];
  for (const fam of families) {
    for (const style of styles) {
      realisticEntries.push({ name: `${fam}-${style}.ttf`, payload: fontPayload });
    }
  }
  const realisticZip = path.join(tmpDir, 'JetBrainsMono-realistic-96.zip');
  fs.writeFileSync(realisticZip, buildSyntheticZip(realisticEntries));

  // Fallback archive without JetBrainsMonoNerdFont-* entries
  const fallbackZip = path.join(tmpDir, 'CustomFont-fallback.zip');
  fs.writeFileSync(
    fallbackZip,
    buildSyntheticZip([
      { name: 'README.md', data: 'custom font\n' },
      { name: 'CustomNerdFont-Regular.ttf', data: 'mock-ttf-data-regular' },
      { name: 'CustomNerdFont-Bold.otf', data: 'mock-otf-data-bold' },
    ])
  );

  // Oversized single selected font file (> 25 MiB)
  const overSinglePayload = makeDeflatedEntryPayload(25 * 1024 * 1024 + 1, 0x42);
  const overSingleZip = path.join(tmpDir, 'oversized-single.zip');
  fs.writeFileSync(
    overSingleZip,
    buildSyntheticZip([{ name: 'JetBrainsMonoNerdFont-Regular.ttf', payload: overSinglePayload }])
  );

  // Oversized total across selected files (> 200 MiB while each file < 25 MiB: 9 * 23 MiB = 207 MiB)
  const chunkPayload = makeDeflatedEntryPayload(23 * 1024 * 1024, 0x43);
  const overTotalEntries = [];
  for (let i = 1; i <= 9; i++) {
    overTotalEntries.push({ name: `JetBrainsMonoNerdFont-Style${i}.ttf`, payload: chunkPayload });
  }
  const overTotalZip = path.join(tmpDir, 'oversized-total.zip');
  fs.writeFileSync(overTotalZip, buildSyntheticZip(overTotalEntries));

  // Non-selected symlink entry must still be rejected
  const symlinkZip = path.join(tmpDir, 'symlink-nonselected.zip');
  fs.writeFileSync(
    symlinkZip,
    buildSyntheticZip([
      { name: 'JetBrainsMonoNerdFont-Regular.ttf', data: 'mock-regular-ttf' },
      { name: 'JetBrainsMonoNerdFontMono-Evil.ttf', data: '/etc/passwd', extAttrs: (0o120777 << 16) >>> 0 },
    ])
  );

  // Non-selected path traversal entry must still be rejected
  const traversalZip = path.join(tmpDir, 'traversal-nonselected.zip');
  fs.writeFileSync(
    traversalZip,
    buildSyntheticZip([
      { name: 'JetBrainsMonoNerdFont-Regular.ttf', data: 'mock-regular-ttf' },
      { name: '../escape.txt', data: 'evil' },
    ])
  );

  // Zero-byte primary entry alongside valid fallback font (Windows fallback regression guard)
  const emptyPrimaryFallbackZip = path.join(tmpDir, 'empty-primary-fallback.zip');
  fs.writeFileSync(
    emptyPrimaryFallbackZip,
    buildSyntheticZip([
      { name: 'JetBrainsMonoNerdFont-Empty.ttf', data: Buffer.alloc(0) },
      { name: 'CustomNerdFont-Regular.ttf', data: 'mock-valid-fallback' },
    ])
  );

  // Central directory whose EOCD count understates the entries in the directory
  const underCountBuf = buildSyntheticZip([
    { name: 'JetBrainsMonoNerdFont-Regular.ttf', data: 'mock-regular-ttf' },
    { name: '../hidden-trailing.txt', data: 'evil' },
  ]);
  const eocdOff = underCountBuf.length - 22;
  underCountBuf.writeUInt16LE(1, eocdOff + 8);
  underCountBuf.writeUInt16LE(1, eocdOff + 10);
  const underCountZip = path.join(tmpDir, 'understated-cd-count.zip');
  fs.writeFileSync(underCountZip, underCountBuf);

  return {
    realisticZip,
    fallbackZip,
    overSingleZip,
    overTotalZip,
    symlinkZip,
    traversalZip,
    emptyPrimaryFallbackZip,
    underCountZip,
    expectedPrimaryCount: styles.length,
    expectedFontSize: fontSize,
  };
}

function findBashBinary() {
  if (process.platform === 'win32') {
    const gitBashCandidates = [
      process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : null,
      process.env['ProgramFiles(x86)'] ? path.join(process.env['ProgramFiles(x86)'], 'Git', 'bin', 'bash.exe') : null,
    ].filter(Boolean);
    return gitBashCandidates.find((p) => fs.existsSync(p)) || null;
  }
  const probe = spawnSync('bash', ['--version'], { encoding: 'utf8', shell: false, timeout: 5000 });
  return !probe.error && probe.status === 0 ? 'bash' : null;
}

test('installers: install.sh extract_nerd_font_zip handles >200 MiB 6-family archive and enforces size & security limits', (t) => {
  const bashBin = findBashBinary();
  if (!bashBin) {
    t.skip('bash not available on this host');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-font-sh-'));
  try {
    const iso = createIsolatedInstallerEnv(tmpDir);
    const fixtures = buildRealisticJetBrainsMonoFixtures(tmpDir);

    const shSource = fs.readFileSync(INSTALL_SH, 'utf8');
    const libSource = shSource.replace(/\r?\nmain\s*$/, '\n');
    assert.notEqual(libSource, shSource, 'install.sh must end with main entrypoint');
    const shLibPath = path.join(tmpDir, 'install-lib.sh');
    fs.writeFileSync(shLibPath, libSource, 'utf8');

    const runExtract = (zipPath, destDir) => {
      fs.mkdirSync(destDir, { recursive: true });
      const env = { ...iso.env };
      if (process.platform === 'win32') {
        const gitUsrBin = path.join(path.dirname(bashBin), '..', 'usr', 'bin');
        env.Path = [path.dirname(process.execPath), path.dirname(bashBin), gitUsrBin, env.Path]
          .filter(Boolean)
          .join(path.delimiter);
      }
      return spawnSync(
        bashBin,
        [
          '-c',
          'set -euo pipefail; export HOME="$(pwd)"; export XDG_DATA_HOME="$HOME/.local/share"; set --; source "$HM_TEST_SH_LIB"; extract_nerd_font_zip "$HM_TEST_ZIP" "$HM_TEST_DEST"',
        ],
        {
          cwd: iso.home,
          env: {
            ...env,
            HM_TEST_SH_LIB: shLibPath,
            HM_TEST_ZIP: zipPath,
            HM_TEST_DEST: destDir,
          },
          encoding: 'utf8',
          shell: false,
          windowsHide: true,
          timeout: SUBPROCESS_TIMEOUT_MS,
        }
      );
    };

    // 1. Realistic 96-font / 231.6 MiB archive extracts only the 16 primary JetBrainsMonoNerdFont-*.ttf files
    const destRealistic = path.join(tmpDir, 'dest-realistic');
    const okRes = runExtract(fixtures.realisticZip, destRealistic);
    assert.equal(okRes.error, undefined, `extract_nerd_font_zip spawn error: ${okRes.error?.message}`);
    assert.equal(
      okRes.status,
      0,
      `realistic 96-font archive should succeed\nstdout:\n${okRes.stdout}\nstderr:\n${okRes.stderr}`
    );
    assert.equal(okRes.stdout.trim(), String(fixtures.expectedPrimaryCount));
    const extractedFiles = fs.readdirSync(destRealistic).sort();
    assert.equal(extractedFiles.length, fixtures.expectedPrimaryCount);
    for (const file of extractedFiles) {
      assert.match(file, /^JetBrainsMonoNerdFont-[A-Za-z]+\.ttf$/);
      assert.equal(fs.statSync(path.join(destRealistic, file)).size, fixtures.expectedFontSize);
    }

    // 2. Fallback archive without JetBrainsMonoNerdFont-* still extracts valid .ttf/.otf files
    const destFallback = path.join(tmpDir, 'dest-fallback');
    const fallbackRes = runExtract(fixtures.fallbackZip, destFallback);
    assert.equal(fallbackRes.status, 0, `fallback archive should succeed\nstderr:\n${fallbackRes.stderr}`);
    assert.equal(fallbackRes.stdout.trim(), '2');
    assert.deepEqual(fs.readdirSync(destFallback).sort(), ['CustomNerdFont-Bold.otf', 'CustomNerdFont-Regular.ttf']);

    // 3. Oversized single selected font file (> 25 MiB) is rejected and publishes nothing
    const destOverSingle = path.join(tmpDir, 'dest-over-single');
    const overSingleRes = runExtract(fixtures.overSingleZip, destOverSingle);
    assert.notEqual(overSingleRes.status, 0, 'oversized single font file must be rejected');
    assert.match(overSingleRes.stderr, /exceeds size limit/i);
    assert.deepEqual(fs.readdirSync(destOverSingle), []);

    // 4. Oversized total selected font files (> 200 MiB) is rejected and publishes nothing
    const destOverTotal = path.join(tmpDir, 'dest-over-total');
    const overTotalRes = runExtract(fixtures.overTotalZip, destOverTotal);
    assert.notEqual(overTotalRes.status, 0, 'oversized selected total must be rejected');
    assert.match(overTotalRes.stderr, /total uncompressed size limit/i);
    assert.deepEqual(fs.readdirSync(destOverTotal), []);

    // 5. Non-selected symlink entry is still rejected
    const destSymlink = path.join(tmpDir, 'dest-symlink');
    const symlinkRes = runExtract(fixtures.symlinkZip, destSymlink);
    assert.notEqual(symlinkRes.status, 0, 'symlink entry must be rejected even when non-selected');
    assert.match(symlinkRes.stderr, /Refusing symlink entry/i);
    assert.deepEqual(fs.readdirSync(destSymlink), []);

    // 6. Non-selected path traversal entry is still rejected
    const destTraversal = path.join(tmpDir, 'dest-traversal');
    const traversalRes = runExtract(fixtures.traversalZip, destTraversal);
    assert.notEqual(traversalRes.status, 0, 'path traversal entry must be rejected even when non-selected');
    assert.match(traversalRes.stderr, /unsafe path/i);
    assert.deepEqual(fs.readdirSync(destTraversal), []);

    // 7. Understated EOCD entry count hiding trailing central directory records is rejected
    const destUnderCount = path.join(tmpDir, 'dest-undercount');
    const underCountRes = runExtract(fixtures.underCountZip, destUnderCount);
    assert.notEqual(underCountRes.status, 0, 'understated central directory count must be rejected');
    assert.match(underCountRes.stderr, /central directory size mismatch/i);
    assert.deepEqual(fs.readdirSync(destUnderCount), []);
  } finally {
    rmTemp(tmpDir);
  }
});

test('installers: install.sh WSL interop node guard, apt fallback hint, and WSL font prompt skip (POSIX or Git Bash)', (t) => {
  const bashBin = findBashBinary();
  if (!bashBin) {
    t.skip('bash (non-WSL) not available on this host');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-wsl-sh-'));
  try {
    const iso = createIsolatedInstallerEnv(tmpDir);
    const emptyFontsDir = path.join(tmpDir, 'empty-fonts');
    fs.mkdirSync(emptyFontsDir, { recursive: true });

    const shSource = fs.readFileSync(INSTALL_SH, 'utf8');
    const libSource = shSource.replace(/\r?\nmain\s*$/, '\n');
    assert.notEqual(libSource, shSource, 'install.sh must end with main entrypoint');
    const shLibPath = path.join(tmpDir, 'install-lib.sh');
    fs.writeFileSync(shLibPath, libSource, 'utf8');

    const runBashSnippet = (snippet, { extraEnv = {}, input, args = [] } = {}) => {
      const env = { ...iso.env, ...extraEnv };
      if (process.platform === 'win32') {
        const gitUsrBin = path.join(path.dirname(bashBin), '..', 'usr', 'bin');
        env.Path = [path.dirname(process.execPath), path.dirname(bashBin), gitUsrBin, env.Path]
          .filter(Boolean)
          .join(path.delimiter);
      }
      return spawnSync(
        bashBin,
        [
          '-c',
          `set -euo pipefail; export HOME="$(pwd)"; export XDG_DATA_HOME="$HOME/.local/share"; source "$HM_TEST_SH_LIB"; ${snippet}`,
          'bash', ...args,
        ],
        {
          cwd: iso.home,
          env: {
            ...env,
            NO_COLOR: '1',
            HM_TEST_SH_LIB: shLibPath,
            HM_FONT_SEARCH_DIRS: emptyFontsDir,
          },
          input,
          encoding: 'utf8',
          shell: false,
          windowsHide: true,
          timeout: SUBPROCESS_TIMEOUT_MS,
        }
      );
    };

    // 1. WSL rejects /mnt/* Windows interop node in check_prerequisites()
    const interopRes = runBashSnippet(
      [
        'IS_WSL_ENV=1',
        'resolve_node_path() { printf "%s" "/mnt/c/Program Files/nodejs/node"; }',
        'check_prerequisites',
        'sat=0; prerequisites_satisfied && sat=1 || true',
        'printf "NODE_OK=%s NODE_WSL_INTEROP=%s NODE_BIN_PATH=%s SAT=%s\\n" "$NODE_OK" "$NODE_WSL_INTEROP" "$NODE_BIN_PATH" "$sat"',
      ].join('; ')
    );
    assert.equal(interopRes.error, undefined, `WSL interop test spawn error: ${interopRes.error?.message}`);
    assert.equal(interopRes.status, 0, `WSL interop snippet failed:\nstdout:\n${interopRes.stdout}\nstderr:\n${interopRes.stderr}`);
    assert.match(interopRes.stdout, /NODE_OK=0 NODE_WSL_INTEROP=1 NODE_BIN_PATH=\/mnt\/c\/Program Files\/nodejs\/node SAT=0/);
    assert.match(interopRes.stderr, /Windows interop 'node'/i);
    assert.match(interopRes.stderr, /native Linux Node\.js >= 26\.0\.0/i);

    // 2. Native Linux Node must meet the same minimum under WSL.
    for (const [version, ok] of [['v20.19.0', 0], ['v21.7.3', 0], ['v22.0.0', 0], ['v24.0.0', 0], ['v24.10.99', 0], ['v24.11.0', 0], ['v25.99.99', 0], ['v26.0.0-rc.1', 0], ['v26.0.0', 1], ['v27.0.0', 1]]) {
      const nativeRes = runBashSnippet([
        'IS_WSL_ENV=1',
        'resolve_node_path() { printf "%s" "/usr/bin/node"; }',
        `node() { printf "%s" "${version}"; }`,
        'check_prerequisites',
        'printf "NODE_OK=%s NODE_WSL_INTEROP=%s NODE_VERSION=%s\\n" "$NODE_OK" "$NODE_WSL_INTEROP" "$NODE_VERSION"',
      ].join('; '));
      assert.equal(nativeRes.status, 0, nativeRes.stderr);
      assert.ok(nativeRes.stdout.includes(`NODE_OK=${ok} NODE_WSL_INTEROP=0 NODE_VERSION=${version}`), nativeRes.stdout);
    }

    for (const [tag, version, ok] of [
      ['v2.16.2', 'v20.19.0', 1], ['2.17.0', 'v20.19.0', 0], ['v2.17.1-rc.1', 'v20.19.0', 0],
      ['2.17.1', 'v20.19.0', 0], ['2.17.1', 'v22.0.0', 1], ['v3.0.0', 'v24.11.0', 0], ['v3.0.0-rc.1', 'v25.0.0', 0], ['4.0.0', 'v25.0.0', 0], ['3.0.0', 'v26.0.0', 1],
    ]) {
      const pinned = runBashSnippet([
        'resolve_node_path() { printf "%s" "/usr/bin/node"; }',
        `node() { printf "${version}"; }`,
        'check_prerequisites',
        'printf "NODE_OK=%s\\n" "$NODE_OK"',
      ].join('; '), { args: ['--version', tag] });
      assert.equal(pinned.status, 0, pinned.stderr);
      assert.ok(pinned.stdout.includes(`NODE_OK=${ok}`), tag);
    }

    // Resolve unpinned archives once before deciding whether Node needs an upgrade.
    for (const [tag, version, args, expected] of [
      ['v2.16.2', 'v20.19.0', [], 'install v2.16.2 20.0.0'],
      ['v2.17.2', 'v20.19.0', [], 'upgrade 22.0.0'],
      ['v2.17.2', 'v22.0.0', [], 'install v2.17.2 22.0.0'],
      ['v3.0.0', 'v22.0.0', [], 'upgrade 26.0.0'],
      ['v3.0.0', 'v24.11.0', [], 'upgrade 26.0.0'],
      ['v3.0.0', 'v26.0.0', [], 'install v3.0.0 26.0.0'],
      ['v2.17.2', 'v22.0.0', ['--git'], 'upgrade 26.0.0'],
    ]) {
      const result = runBashSnippet([
        'INSTALL_DIR="$HOME/hm-archive-test"',
        'resolve_node_path() { printf "%s" "/usr/bin/node"; }',
        `node() { if [ "$1" = "-v" ]; then printf "${version}"; else command node "$@"; fi; }`,
        `fetch_url() { printf '%s' '{"tag_name":"${tag}"}' > "$2"; }`,
        'install_prerequisites() { echo "upgrade $MIN_NODE_VERSION"; exit 0; }',
        'install_from_release() { echo "install $REQUESTED_VERSION $MIN_NODE_VERSION"; exit 0; }',
        'sync_repo() { exit 1; }',
        'main',
      ].join('; '), { args });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.includes(expected), result.stdout);
    }

    const crlf = runBashSnippet([
      'resolve_node_path() { printf "/usr/bin/node"; }',
      'node() { printf "v26.0.0\\r\\n"; }',
      'check_prerequisites',
      'printf "NODE_OK=%s NODE_VERSION=%s" "$NODE_OK" "$NODE_VERSION"',
    ].join('; '));
    assert.equal(crlf.status, 0, crlf.stderr);
    assert.ok(crlf.stdout.endsWith('NODE_OK=1 NODE_VERSION=v26.0.0'), crlf.stdout);

    // A fresh install must never try an old or prerelease package to fetch metadata.
    for (const [candidate, accepted] of [
      ['20.19.0', false], ['22.0.0', false], ['1:24.11.0+dfsg-1', false],
      ['26.0.0~rc.1-1', false], ['26.0.0-rc.1', false], ['(none)', false],
      ['26.0.0', true], ['1:26.0.0+dfsg-1', true], ['26.1.0-1nodesource1', true],
    ]) {
      const bootstrap = runBashSnippet([
        'resolve_node_path() { printf ""; }',
        'detect_pkg_manager() { printf apt-get; }',
        'resolve_sudo() { return 0; }',
        'run_privileged() { if [[ "$*" == *"install -y nodejs"* ]]; then echo INSTALL; exit 0; fi; }',
        `get_apt_nodejs_candidate() { printf '%s' '${candidate}'; }`,
        'resolve_latest_archive',
      ].join('; '), { args: ['--yes'] });
      assert.equal(bootstrap.status, accepted ? 0 : 1, candidate + bootstrap.stderr);
      assert.equal(bootstrap.stdout.includes('INSTALL'), accepted, candidate);
      if (accepted) continue;
      assert.ok(bootstrap.stderr.includes(`apt candidate for 'nodejs' is '${candidate}'`), bootstrap.stderr);
      assert.ok(bootstrap.stderr.includes('Install Node.js >= 26.0.0'));
      assert.ok(bootstrap.stderr.includes('fnm install 26 && fnm use 26'));
      assert.ok(bootstrap.stderr.includes('nvm install 26 && nvm use 26'));
    }
    const pinnedAdvice = runBashSnippet('print_manual_fallback 0 1 0 0', { args: ['--version', 'v2.17.2'] });
    assert.equal(pinnedAdvice.status, 0, pinnedAdvice.stderr);
    assert.ok(pinnedAdvice.stderr.includes('fnm install 22 && fnm use 22'));

    // 3. run_check_only exits 1 and reports UNSUPPORTED (WSL interop) when node resolves under /mnt/*
    const checkOnlyRes = runBashSnippet(
      [
        'IS_WSL_ENV=1',
        'resolve_node_path() { printf "%s" "/mnt/c/Program Files/nodejs/node"; }',
        'INSTALL_DIR="$HOME/hm-wsl-check-target"',
        'run_check_only',
      ].join('; ')
    );
    assert.equal(checkOnlyRes.status, 1, `run_check_only with WSL interop node must exit 1\nstdout:\n${checkOnlyRes.stdout}`);
    assert.match(checkOnlyRes.stdout, /UNSUPPORTED \(WSL interop\)/);
    assert.match(checkOnlyRes.stdout, /native Linux node >= 26\.0\.0 required/i);

    // 4. print_manual_fallback includes Debian/Ubuntu/WSL apt-get nodejs alongside rootless fnm/nvm
    const fallbackRes = runBashSnippet('print_manual_fallback 0 1 0 0');
    assert.equal(fallbackRes.status, 0, `print_manual_fallback failed:\nstderr:\n${fallbackRes.stderr}`);
    assert.match(fallbackRes.stderr, /Debian\/Ubuntu\/WSL:\s+sudo apt-get update && sudo apt-get install -y nodejs/);
    assert.match(fallbackRes.stderr, /fnm:/);
    assert.match(fallbackRes.stderr, /nvm:/);

    // 5. handle_optional_nerd_font skips interactive [y/N] prompt inside WSL when --install-font is not passed
    const wslFontSkipRes = runBashSnippet(
      [
        'IS_WSL_ENV=1',
        'INSTALL_FONT=0',
        'YES_MODE=0',
        'install_nerd_font() { printf "INSTALL_NERD_FONT_CALLED\\n"; return 0; }',
        'handle_optional_nerd_font',
        'printf "NOTE=%s\\n" "$NERD_FONT_STATUS_NOTE"',
      ].join('; '),
      { input: 'y\n' }
    );
    assert.equal(wslFontSkipRes.status, 0, `WSL font skip snippet failed:\nstdout:\n${wslFontSkipRes.stdout}\nstderr:\n${wslFontSkipRes.stderr}`);
    assert.equal(wslFontSkipRes.stdout.includes('INSTALL_NERD_FONT_CALLED'), false, 'must not call install_nerd_font inside WSL without --install-font');
    assert.equal(wslFontSkipRes.stdout.includes('[y/N]'), false, 'must skip interactive [y/N] prompt inside WSL');
    assert.match(wslFontSkipRes.stdout, /Windows Terminal renders Windows host fonts/i);
    assert.match(wslFontSkipRes.stdout, /NOTE=.*Windows host/i);

    // 6. handle_optional_nerd_font still allows installing inside WSL when --install-font is explicitly passed
    const wslFontExplicitRes = runBashSnippet(
      [
        'IS_WSL_ENV=1',
        'INSTALL_FONT=1',
        'YES_MODE=0',
        'install_nerd_font() { printf "INSTALL_NERD_FONT_CALLED\\n"; NERD_FONT_STATUS_NOTE="installed-explicit"; return 0; }',
        'handle_optional_nerd_font',
        'printf "NOTE=%s\\n" "$NERD_FONT_STATUS_NOTE"',
      ].join('; ')
    );
    assert.equal(wslFontExplicitRes.status, 0, `WSL explicit --install-font snippet failed:\nstdout:\n${wslFontExplicitRes.stdout}\nstderr:\n${wslFontExplicitRes.stderr}`);
    assert.ok(wslFontExplicitRes.stdout.includes('INSTALL_NERD_FONT_CALLED'), 'explicit --install-font must still invoke install_nerd_font in WSL');
    assert.match(wslFontExplicitRes.stdout, /NOTE=installed-explicit/);
  } finally {
    rmTemp(tmpDir);
  }
});

test('installers: install.ps1 Expand-NerdFontArchive handles >200 MiB 6-family archive and enforces size & security limits (Windows)', (t) => {
  if (process.platform !== 'win32') {
    t.skip('install.ps1 runtime execution test runs on Windows');
    return;
  }

  const psBin = findPowerShellBinary();
  if (!psBin) {
    t.skip('pwsh / powershell.exe not available');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-font-ps1-'));
  try {
    const iso = createIsolatedInstallerEnv(tmpDir);
    const fixtures = buildRealisticJetBrainsMonoFixtures(tmpDir);

    const ps1Source = fs.readFileSync(INSTALL_PS1, 'utf8');
    const startIdx = ps1Source.indexOf('Set-StrictMode -Version Latest');
    const mainIdx = ps1Source.indexOf('# --- Main ---');
    assert.ok(startIdx >= 0 && mainIdx > startIdx, 'install.ps1 must contain Set-StrictMode and # --- Main --- markers');
    const ps1LibPath = path.join(tmpDir, 'install-lib.ps1');
    fs.writeFileSync(ps1LibPath, ps1Source.slice(startIdx, mainIdx), 'utf8');

    const runnerScript = [
      '. $env:HM_TEST_PS1_LIB',
      '$staged = @(Expand-NerdFontArchive -ZipPath $env:HM_TEST_ZIP -DestinationDir $env:HM_TEST_DEST -StageDir $env:HM_TEST_STAGE -BackupDir $env:HM_TEST_BACKUP)',
      'foreach ($item in $staged) { Write-Output "$($item.FileName)|$((Get-Item -LiteralPath $item.StagePath).Length)" }',
    ].join('\n');
    const runnerPath = path.join(tmpDir, 'run-expand.ps1');
    fs.writeFileSync(runnerPath, runnerScript, 'utf8');

    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const winPs = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const ps51ModulesDir = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');

    const runExpand = (bin, zipPath, caseName) => {
      const caseDir = path.join(tmpDir, caseName);
      const destDir = path.join(caseDir, 'dest');
      const stageDir = path.join(caseDir, 'stage');
      const backupDir = path.join(caseDir, 'backup');
      for (const dir of [destDir, stageDir, backupDir]) fs.mkdirSync(dir, { recursive: true });

      const extraEnv = {};
      if (bin.toLowerCase() === winPs.toLowerCase()) {
        // Restrict PSModulePath to built-in System32 modules to avoid cold PS 5.1 ModuleAnalysisCache timeouts.
        extraEnv.PSModulePath = ps51ModulesDir;
      }

      const res = spawnSync(
        bin,
        ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-ExecutionPolicy', 'Bypass', '-File', runnerPath],
        {
          cwd: iso.workDir,
          env: {
            ...iso.env,
            ...extraEnv,
            HM_TEST_PS1_LIB: ps1LibPath,
            HM_TEST_ZIP: zipPath,
            HM_TEST_DEST: destDir,
            HM_TEST_STAGE: stageDir,
            HM_TEST_BACKUP: backupDir,
          },
          encoding: 'utf8',
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          timeout: SUBPROCESS_TIMEOUT_MS,
        }
      );
      return { res, destDir, stageDir };
    };

    const parseOutput = (stdout) =>
      (stdout || '')
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [name, size] = line.split('|');
          return { name, size: Number(size) };
        });

    // 1. Realistic 96-font / 231.6 MiB archive extracts only the 16 primary JetBrainsMonoNerdFont-*.ttf files
    const okRun = runExpand(psBin, fixtures.realisticZip, 'ps-realistic');
    assert.equal(okRun.res.error, undefined, `Expand-NerdFontArchive spawn error: ${okRun.res.error?.message}`);
    assert.equal(
      okRun.res.status,
      0,
      `realistic 96-font archive should succeed\nstdout:\n${okRun.res.stdout}\nstderr:\n${okRun.res.stderr}`
    );
    const stagedItems = parseOutput(okRun.res.stdout);
    assert.equal(stagedItems.length, fixtures.expectedPrimaryCount);
    for (const item of stagedItems) {
      assert.match(item.name, /^JetBrainsMonoNerdFont-[A-Za-z]+\.ttf$/);
      assert.equal(item.size, fixtures.expectedFontSize);
    }

    // 1b. Also verify realistic archive on Windows PowerShell 5.1 when distinct from psBin
    if (fs.existsSync(winPs) && winPs.toLowerCase() !== psBin.toLowerCase()) {
      const ps51Run = runExpand(winPs, fixtures.realisticZip, 'ps51-realistic');
      assert.equal(
        ps51Run.res.status,
        0,
        `Windows PowerShell 5.1 realistic 96-font archive should succeed\nstdout:\n${ps51Run.res.stdout}\nstderr:\n${ps51Run.res.stderr}`
      );
      assert.equal(parseOutput(ps51Run.res.stdout).length, fixtures.expectedPrimaryCount);
    }

    // 2. Fallback archive without JetBrainsMonoNerdFont-* extracts valid .ttf/.otf files
    const fbRun = runExpand(psBin, fixtures.fallbackZip, 'ps-fallback');
    assert.equal(fbRun.res.status, 0, `fallback archive should succeed\nstderr:\n${fbRun.res.stderr}`);
    assert.deepEqual(
      parseOutput(fbRun.res.stdout)
        .map((x) => x.name)
        .sort(),
      ['CustomNerdFont-Bold.otf', 'CustomNerdFont-Regular.ttf']
    );

    // 3. Oversized single selected font file (> 25 MiB) is rejected
    const overSingleRun = runExpand(psBin, fixtures.overSingleZip, 'ps-over-single');
    assert.notEqual(overSingleRun.res.status, 0, 'oversized single font file must be rejected');
    assert.match(`${overSingleRun.res.stdout}\n${overSingleRun.res.stderr}`, /exceeds size limit/i);

    // 4. Oversized total selected font files (> 200 MiB) is rejected
    const overTotalRun = runExpand(psBin, fixtures.overTotalZip, 'ps-over-total');
    assert.notEqual(overTotalRun.res.status, 0, 'oversized selected total must be rejected');
    assert.match(`${overTotalRun.res.stdout}\n${overTotalRun.res.stderr}`, /total uncompressed size limit/i);

    // 5. Non-selected symlink entry is still rejected
    const symlinkRun = runExpand(psBin, fixtures.symlinkZip, 'ps-symlink');
    assert.notEqual(symlinkRun.res.status, 0, 'symlink entry must be rejected even when non-selected');
    assert.match(`${symlinkRun.res.stdout}\n${symlinkRun.res.stderr}`, /Refusing symlink entry/i);

    // 6. Non-selected path traversal entry is still rejected
    const traversalRun = runExpand(psBin, fixtures.traversalZip, 'ps-traversal');
    assert.notEqual(traversalRun.res.status, 0, 'path traversal entry must be rejected even when non-selected');
    assert.match(`${traversalRun.res.stdout}\n${traversalRun.res.stderr}`, /path traversal/i);

    // 7. Zero-byte primary entry does not suppress valid fallback fonts
    const emptyPrimaryRun = runExpand(psBin, fixtures.emptyPrimaryFallbackZip, 'ps-empty-primary');
    assert.equal(emptyPrimaryRun.res.status, 0, `empty primary fallback should succeed\nstderr:\n${emptyPrimaryRun.res.stderr}`);
    assert.deepEqual(
      parseOutput(emptyPrimaryRun.res.stdout).map((x) => x.name),
      ['CustomNerdFont-Regular.ttf']
    );
  } finally {
    rmTemp(tmpDir);
  }
});

test('#180: package.json, release.yml, and installers align on harness-mgr while keeping legacy harness-manager upgrade compatibility', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const releaseYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  const installSh = fs.readFileSync(INSTALL_SH, 'utf8');
  const installPs1 = fs.readFileSync(INSTALL_PS1, 'utf8');

  assert.equal(pkg.name, 'harness-mgr');
  assert.equal(pkg.bin?.hm, 'bin/hm.js');
  assert.equal(pkg.bin?.['harness-mgr'], 'bin/hm.js');
  assert.ok(releaseYml.includes('pkg.name !== "harness-mgr"'), 'release.yml must verify package.json name harness-mgr');
  assert.ok(releaseYml.includes('npm view "harness-mgr@${PKG_VERSION}"'), 'release.yml must query harness-mgr on npm');
  assert.ok(!releaseYml.includes('npm view "harness-manager@'), 'release.yml must not query unrelated harness-manager on npm');
  assert.ok(
    installSh.includes('pkg.name === "harness-mgr" || pkg.name === "harness-manager"'),
    'install.sh must accept both harness-mgr and legacy harness-manager package names'
  );
  assert.ok(
    installPs1.includes("$pkgName -ne 'harness-mgr' -and $pkgName -ne 'harness-manager'"),
    'install.ps1 must accept both harness-mgr and legacy harness-manager package names'
  );
});
