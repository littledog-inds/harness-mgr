import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const INSTALL_SH = path.join(REPO_ROOT, 'scripts', 'install.sh');
const INSTALL_PS1 = path.join(REPO_ROOT, 'scripts', 'install.ps1');
const RELEASE_WORKFLOW = path.join(REPO_ROOT, '.github', 'workflows', 'release.yml');

const SUBPROCESS_TIMEOUT_MS = 60_000;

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
    const pinnedRes = runPs1(['-CheckOnly', '-Version', 'v2.5.0', '-InstallDir', installDir]);
    assert.equal(pinnedRes.status, 0, `install.ps1 -CheckOnly -Version v2.5.0 should exit 0\n${pinnedRes.stdout}\n${pinnedRes.stderr}`);
    assert.ok(pinnedRes.stdout.includes('v2.5.0'), 'pinned -CheckOnly output should display normalized release tag');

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
    fs.rmSync(tmpDir, { recursive: true, force: true });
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
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
