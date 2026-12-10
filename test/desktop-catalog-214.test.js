import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DESKTOP_CATALOG,
  buildDesktopArchNote,
  scanDesktopApps,
  scanMacDesktopApps,
  selectLinuxDesktopEntry,
} from '../src/desktop.js';
import { buildDynamicProcessRegistry, scanRunningProcesses } from '../src/processes.js';
import { loadBundledRegistry, validateRegistryPayload } from '../src/registry.js';

const MOCK_PWSH = path.resolve('mock-pwsh');
const REGISTRY_JSON_PATH = fileURLToPath(new URL('../catalog/registry.json', import.meta.url));

function makeTempDir(prefix = 'hm-214-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeScopedFs(rootDir, virtualExecutables = new Set()) {
  const absRoot = path.resolve(rootDir);
  const inside = (p) => {
    if (typeof p !== 'string') return false;
    const rel = path.relative(absRoot, path.resolve(p));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };
  const isVirtualExec = (p) => typeof p === 'string' && virtualExecutables.has(p.replace(/\\/g, '/'));
  return {
    constants: fs.constants,
    existsSync: (p) => (isVirtualExec(p) ? true : inside(p) ? fs.existsSync(p) : false),
    statSync: (p) => {
      if (isVirtualExec(p)) return { isFile: () => true, isDirectory: () => false, size: 16 };
      if (!inside(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return fs.statSync(p);
    },
    readdirSync: (p, o) => (inside(p) ? fs.readdirSync(p, o) : []),
    readFileSync: (p, o) => {
      if (!inside(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return fs.readFileSync(p, o);
    },
    openSync: (p, flags) => {
      if (!inside(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return fs.openSync(p, flags);
    },
    fstatSync: (fd) => fs.fstatSync(fd),
    readSync: (fd, buf, off, len, pos) => fs.readSync(fd, buf, off, len, pos),
    closeSync: (fd) => fs.closeSync(fd),
    accessSync: (p, mode) => {
      if (isVirtualExec(p)) return;
      if (!inside(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return fs.accessSync(p, mode);
    },
    realpathSync: (p) => {
      if (!inside(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return fs.realpathSync(p);
    },
  };
}

function makeThinMachO(cpuType) {
  const buf = Buffer.alloc(32);
  buf.writeUInt32BE(0xcffaedfe, 0); // MH_CIGAM_64
  buf.writeUInt32LE(cpuType, 4);
  return buf;
}

const CPU_TYPE_ARM64 = 0x0100000c;
const CPU_TYPE_X64 = 0x01000007;
const CPU_TYPE_PPC = 0x00000012;

function createFakeMacApp(dir, appName, { plistXml, executableName, binaryBuf } = {}) {
  const appPath = path.join(dir, appName);
  const contentsDir = path.join(appPath, 'Contents');
  fs.mkdirSync(contentsDir, { recursive: true });
  if (plistXml !== undefined) {
    fs.writeFileSync(path.join(contentsDir, 'Info.plist'), plistXml, 'utf8');
  }
  if (executableName) {
    const macOsDir = path.join(contentsDir, 'MacOS');
    fs.mkdirSync(macOsDir, { recursive: true });
    fs.writeFileSync(path.join(macOsDir, executableName), binaryBuf || makeThinMachO(CPU_TYPE_ARM64));
  }
  return appPath;
}

function makeEmptyWinExecCapture(appx = [], exeVersions = {}) {
  return async () => ({
    code: 0,
    stdout: JSON.stringify({ appxOk: true, appx, exeVersions }),
    stderr: '',
    timedOut: false,
    aborted: false,
    error: null,
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. Linux/WSL .desktop false positive fix for Claude Desktop & XDG semantics
// ═════════════════════════════════════════════════════════════════════════════

test('#214: Linux/WSL scanDesktopApps excludes claude-code-url-handler.desktop, CLI-only, and shell-wrapped claude entries', async () => {
  const tmp = makeTempDir('hm-214-linux-claude-');
  try {
    const appsDir = path.join(tmp, 'applications');
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(appsDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const claudeCliBin = path.join(binDir, 'claude');
    fs.writeFileSync(claudeCliBin, '#!/bin/sh\necho claude\n', { mode: 0o755 });

    // 1. Real-world Claude Code CLI URL handler created on Linux/WSL
    fs.writeFileSync(
      path.join(appsDir, 'claude-code-url-handler.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude Code URL Handler',
        `Exec="${claudeCliBin}" %u`,
        'NoDisplay=true',
        'MimeType=x-scheme-handler/claude-cli;',
      ].join('\n'),
      'utf8'
    );

    // 2. CLI-only claude.desktop without NoDisplay=true
    fs.writeFileSync(
      path.join(appsDir, 'claude-cli.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude',
        `Exec=${claudeCliBin}`,
      ].join('\n'),
      'utf8'
    );

    // 3. NoDisplay=true desktop entry even with claude-desktop name
    fs.writeFileSync(
      path.join(appsDir, 'claude-desktop-hidden.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude Desktop',
        'Exec=/opt/Claude/claude-desktop %u',
        'NoDisplay=true',
      ].join('\n'),
      'utf8'
    );

    // 4. Hidden=true desktop entry
    fs.writeFileSync(
      path.join(appsDir, 'claude-deleted.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude Desktop',
        'Exec=/opt/Claude/claude-desktop %u',
        'Hidden=true',
      ].join('\n'),
      'utf8'
    );

    // 5. env wrapper launching claude CLI
    fs.writeFileSync(
      path.join(appsDir, 'claude-env.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude',
        `Exec=env NODE_ENV=production ${claudeCliBin} --mcp`,
      ].join('\n'),
      'utf8'
    );

    // 6. Shell wrapper launching claude CLI (`sh -c 'exec claude --resume'`)
    fs.writeFileSync(
      path.join(appsDir, 'claude-sh.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude',
        "Exec=sh -c 'exec claude --resume'",
      ].join('\n'),
      'utf8'
    );

    // 7. env + bash -lc shell wrapper launching claude CLI
    fs.writeFileSync(
      path.join(appsDir, 'claude-env-bash.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude',
        "Exec=env FOO=1 bash -lc 'claude --resume'",
      ].join('\n'),
      'utf8'
    );

    // 8. xdg-open scheme launcher
    fs.writeFileSync(
      path.join(appsDir, 'claude-xdg.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude',
        'Exec=xdg-open claude-cli://open',
      ].join('\n'),
      'utf8'
    );

    // 9. Terminal=true CLI launcher
    fs.writeFileSync(
      path.join(appsDir, 'claude-term.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude',
        'Exec=/opt/Claude/claude-tui',
        'Terminal=true',
      ].join('\n'),
      'utf8'
    );

    const claudeEntry = DESKTOP_CATALOG.find((e) => e.id === 'claude-desktop');
    assert.ok(claudeEntry, 'claude-desktop must exist in DESKTOP_CATALOG');

    const res = await scanDesktopApps({
      platform: 'linux',
      home: tmp,
      desktopDirs: [appsDir],
      catalog: [claudeEntry],
      fs: makeScopedFs(tmp),
      pathEnv: '',
    });

    assert.equal(res.installed.length, 0, 'CLI/URL-handler/shell-wrapped .desktop entries must not match claude-desktop');
    assert.equal(res.apps[0].installed, false);
    assert.equal(res.apps[0].archNote, null);
    assert.equal(res.apps[0].arm64Note, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#214: Linux scanDesktopApps detects genuine claude-desktop .desktop and XDG Hidden=true user overrides mask system entries', async () => {
  const tmp = makeTempDir('hm-214-linux-claude-real-');
  try {
    const userAppsDir = path.join(tmp, 'user-applications');
    const sysAppsDir = path.join(tmp, 'sys-applications');
    const optDir = path.join(tmp, 'opt', 'Claude');
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(userAppsDir, { recursive: true });
    fs.mkdirSync(sysAppsDir, { recursive: true });
    fs.mkdirSync(optDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const claudeCliBin = path.join(binDir, 'claude');
    const claudeDesktopBin = path.join(optDir, 'claude-desktop');
    fs.writeFileSync(claudeCliBin, '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(claudeDesktopBin, '#!/bin/sh\n', { mode: 0o755 });

    // URL handler listed first alphabetically in user dir
    fs.writeFileSync(
      path.join(userAppsDir, 'a-claude-code-url-handler.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude Code URL Handler',
        `Exec="${claudeCliBin}" %u`,
        'NoDisplay=true',
      ].join('\n'),
      'utf8'
    );

    // Genuine Claude Desktop entry in system dir (with a Desktop Action section that must not affect [Desktop Entry])
    fs.writeFileSync(
      path.join(sysAppsDir, 'claude-desktop.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude',
        `Exec="${claudeDesktopBin}" %u`,
        'Terminal=false',
        '',
        '[Desktop Action new-window]',
        'Name=New Window',
        `Exec="${claudeDesktopBin}" --new-window`,
        'NoDisplay=true',
      ].join('\n'),
      'utf8'
    );

    const claudeEntry = DESKTOP_CATALOG.find((e) => e.id === 'claude-desktop');
    const res = await scanDesktopApps({
      platform: 'linux',
      home: tmp,
      desktopDirs: [userAppsDir, sysAppsDir],
      catalog: [claudeEntry],
      fs: makeScopedFs(tmp),
      pathEnv: '',
    });

    assert.equal(res.installed.length, 1);
    assert.equal(res.installed[0].id, 'claude-desktop');
    assert.equal(res.installed[0].installPath, claudeDesktopBin);
    assert.equal(res.installed[0].launchAction?.type, 'exe');
    assert.equal(res.installed[0].launchAction?.exePath, claudeDesktopBin);

    // XDG spec: user-level Hidden=true override with same desktop ID must mask system claude-desktop.desktop
    fs.writeFileSync(
      path.join(userAppsDir, 'claude-desktop.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude',
        'Hidden=true',
      ].join('\n'),
      'utf8'
    );

    const maskedRes = await scanDesktopApps({
      platform: 'linux',
      home: tmp,
      desktopDirs: [userAppsDir, sysAppsDir],
      catalog: [claudeEntry],
      fs: makeScopedFs(tmp),
      pathEnv: '',
    });
    assert.equal(maskedRes.installed.length, 0, 'User-level Hidden=true override must mask lower-priority system entry');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#214: selectLinuxDesktopEntry scopes NoDisplay/CLI checks to claude-desktop and accepts Flatpak & GUI shell wrappers', () => {
  const claudeSpec = { desktopRe: /claude/i };
  const rejected = selectLinuxDesktopEntry(
    'claude-desktop',
    claudeSpec,
    [
      {
        file: 'claude-code-url-handler.desktop',
        name: 'Claude Code URL Handler',
        execBin: '/home/dev/.local/bin/claude',
        path: '/home/dev/.local/share/applications/claude-code-url-handler.desktop',
        noDisplay: true,
        source: 'Desktop (.desktop)',
      },
      {
        file: 'claude-sh.desktop',
        name: 'Claude',
        execBin: 'sh',
        execArgs: ['-c', 'exec claude --resume'],
        execHasArgs: true,
        path: '/usr/share/applications/claude-sh.desktop',
        source: 'Desktop (.desktop)',
      },
    ],
    { fs: { existsSync: () => true } }
  );
  assert.equal(rejected, null);

  const flatpak = selectLinuxDesktopEntry(
    'claude-desktop',
    claudeSpec,
    [
      {
        file: 'com.anthropic.Claude.desktop',
        name: 'Claude',
        execBin: 'flatpak',
        execArgs: ['run', 'com.anthropic.Claude'],
        execHasArgs: true,
        path: '/var/lib/flatpak/exports/share/applications/com.anthropic.Claude.desktop',
        source: 'Flatpak',
      },
    ],
    { fs: { existsSync: () => false } }
  );
  assert.ok(flatpak, 'Flatpak Claude Desktop entry must still be accepted');
  assert.equal(flatpak.source, 'Flatpak');
  assert.equal(flatpak.needsDesktopLauncher, true);

  const guiShell = selectLinuxDesktopEntry(
    'claude-desktop',
    claudeSpec,
    [
      {
        file: 'claude-desktop.desktop',
        name: 'Claude',
        execBin: 'sh',
        execArgs: ['-c', 'exec /opt/Claude/claude-desktop "$@"'],
        execHasArgs: true,
        path: '/usr/share/applications/claude-desktop.desktop',
        source: 'Desktop (.desktop)',
      },
    ],
    { fs: { existsSync: () => false } }
  );
  assert.ok(guiShell, 'Shell wrapper explicitly launching claude-desktop GUI binary must be accepted');

  // Non-claude apps (e.g., Ghostty Flatpak with NoDisplay=true) must NOT be globally skipped
  const ghosttyNoDisplay = selectLinuxDesktopEntry(
    'ghostty',
    { desktopRe: /(?:^|[-.])ghostty(?:\.desktop|$)|^ghostty\b/i },
    [
      {
        file: 'com.mitchellh.ghostty.desktop',
        name: 'Ghostty',
        execBin: 'flatpak',
        execArgs: ['run', 'com.mitchellh.ghostty'],
        execHasArgs: true,
        noDisplay: true,
        path: '/var/lib/flatpak/exports/share/applications/com.mitchellh.ghostty.desktop',
        source: 'Flatpak',
      },
    ],
    { fs: { existsSync: () => false } }
  );
  assert.ok(ghosttyNoDisplay, 'Non-claude desktop apps with NoDisplay=true must not be skipped globally');
  assert.equal(ghosttyNoDisplay.source, 'Flatpak');
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. Ghostty, Superlogical Rex, and broadened ChatGPT Desktop
// ═════════════════════════════════════════════════════════════════════════════

test('#214: DESKTOP_CATALOG includes ghostty, superlogical-rex, and verified MSIX chatgpt-desktop', () => {
  const byId = new Map(DESKTOP_CATALOG.map((e) => [e.id, e]));

  const ghostty = byId.get('ghostty');
  assert.ok(ghostty, 'ghostty must be in DESKTOP_CATALOG');
  assert.equal(ghostty.name, 'Ghostty');
  assert.ok(ghostty.macAppNames.includes('Ghostty.app'));
  assert.ok(Array.isArray(ghostty.macBundleIds) && ghostty.macBundleIds.includes('com.mitchellh.ghostty'));
  assert.ok(Array.isArray(ghostty.processNames) && ghostty.processNames.includes('ghostty'));
  assert.equal(ghostty.homepage, 'https://ghostty.org');

  const rex = byId.get('superlogical-rex');
  assert.ok(rex, 'superlogical-rex must be in DESKTOP_CATALOG');
  assert.equal(rex.name, 'Superlogical Rex');
  assert.equal(rex.vendor, 'Superlogical');
  assert.ok(rex.macAppNames.includes('Rex.app'));
  assert.ok(Array.isArray(rex.macBundleIds) && rex.macBundleIds.includes('com.superlogical.rex'));
  assert.ok(
    rex.exePaths.some((p) => /[\\/]Superlogical[\\/]Rex[\\/]rex\.exe$/i.test(p)),
    'superlogical-rex must check Superlogical\\Rex\\rex.exe'
  );
  assert.ok(
    rex.exePaths.some((p) => /[\\/]Superlogical[\\/]Rex[\\/]bin[\\/]rex\.exe$/i.test(p)),
    'superlogical-rex must check Superlogical\\Rex\\bin\\rex.exe'
  );
  assert.equal(rex.homepage, 'https://superlogical.com/rex');

  const chatgpt = byId.get('chatgpt-desktop');
  assert.ok(chatgpt, 'chatgpt-desktop must be in DESKTOP_CATALOG');
  assert.ok(chatgpt.appxNames.includes('OpenAI.ChatGPT-Desktop'));
  assert.ok(chatgpt.appxNames.includes('OpenAI.ChatGPT'));
  assert.ok(chatgpt.appxNames.includes('OpenAI.ChatGPTDesktop'));
  assert.equal(
    chatgpt.appxNames.includes('OpenAI.Codex'),
    false,
    'chatgpt-desktop must not claim OpenAI.Codex (owned by codex-desktop)'
  );
  assert.deepEqual(
    chatgpt.exePaths,
    [],
    'chatgpt-desktop must not match unqualified standalone ChatGPT.exe paths without publisher identity'
  );
});

test('#214: process registry tracks Windows rex.exe for superlogical-rex without colliding with Linux /usr/bin/rex', async () => {
  const winReg = buildDynamicProcessRegistry(null, null, { platform: 'win32' });
  const winRexNames = winReg.desktopNames.get('superlogical-rex') || [];
  assert.ok(winRexNames.includes('rex.exe'), 'Windows rex.exe must be tracked for superlogical-rex');
  assert.ok(winRexNames.includes('superlogical-rex'), 'superlogical-rex must be tracked');
  assert.equal(winRexNames.includes('rex'), false, 'Bare Unix process name "rex" must not collide with Perl /usr/bin/rex');

  const linuxReg = buildDynamicProcessRegistry(null, null, { platform: 'linux' });
  const linuxRexNames = linuxReg.desktopNames.get('superlogical-rex') || [];
  assert.equal(linuxRexNames.includes('rex.exe'), false, 'Linux registry must not include winOnlyProcessNames (rex.exe)');
  assert.equal(linuxRexNames.includes('rex'), false, 'Linux registry must not include bare rex');
  assert.ok(linuxRexNames.includes('superlogical-rex'), 'superlogical-rex must be tracked on Linux');

  const linuxProcRes = await scanRunningProcesses({
    platform: 'linux',
    rawProcesses: [
      { name: 'rex', lower: 'rex', pid: 4444, ramBytes: 8 * 1024 * 1024 },
      { name: 'rex.exe', lower: 'rex.exe', pid: 4445, ramBytes: 8 * 1024 * 1024 },
    ],
    harnesses: [],
    desktopApps: DESKTOP_CATALOG,
  });
  assert.equal(linuxProcRes.byDesktop.has('superlogical-rex'), false, 'Linux processes "rex" / "rex.exe" must not match superlogical-rex');

  const winProcRes = await scanRunningProcesses({
    platform: 'win32',
    rawProcesses: [{ name: 'rex.exe', lower: 'rex.exe', pid: 5555, ramBytes: 32 * 1024 * 1024 }],
    harnesses: [],
    desktopApps: DESKTOP_CATALOG,
  });
  assert.equal(winProcRes.byDesktop.get('superlogical-rex')?.running, true);
  assert.equal(winProcRes.byDesktop.get('superlogical-rex')?.pidCount, 1);
});

test('#214: macOS scanMacDesktopApps detects Ghostty.app and Rex.app with CFBundleIdentifier verification', () => {
  const tmp = makeTempDir('hm-214-mac-');
  try {
    const appsDir = path.join(tmp, 'Applications');
    fs.mkdirSync(appsDir, { recursive: true });

    // Valid Ghostty.app
    createFakeMacApp(appsDir, 'Ghostty.app', {
      plistXml: `<plist><dict>
        <key>CFBundleIdentifier</key><string>com.mitchellh.ghostty</string>
        <key>CFBundleShortVersionString</key><string>1.1.3</string>
        <key>CFBundleExecutable</key><string>ghostty</string>
      </dict></plist>`,
      executableName: 'ghostty',
      binaryBuf: makeThinMachO(CPU_TYPE_ARM64),
    });

    // Valid Rex.app
    createFakeMacApp(appsDir, 'Rex.app', {
      plistXml: `<plist><dict>
        <key>CFBundleIdentifier</key><string>com.superlogical.rex</string>
        <key>CFBundleShortVersionString</key><string>0.4.0</string>
        <key>CFBundleExecutable</key><string>Rex</string>
      </dict></plist>`,
      executableName: 'Rex',
      binaryBuf: makeThinMachO(CPU_TYPE_ARM64),
    });

    const subset = DESKTOP_CATALOG.filter((e) => e.id === 'ghostty' || e.id === 'superlogical-rex');
    const res = scanMacDesktopApps({
      appDirs: [appsDir],
      home: tmp,
      hostArch: 'arm64',
      catalog: subset,
    });

    assert.equal(res.installed.length, 2);
    const byId = new Map(res.installed.map((a) => [a.id, a]));
    assert.equal(byId.get('ghostty').version, '1.1.3');
    assert.equal(byId.get('ghostty').arch, 'arm64');
    assert.equal(byId.get('ghostty').launchAction?.cmd, '/usr/bin/open');
    assert.equal(byId.get('superlogical-rex').version, '0.4.0');
    assert.equal(byId.get('superlogical-rex').bundleId, 'com.superlogical.rex');

    // Impostor Rex.app with wrong bundle ID must be rejected
    const impostorDir = path.join(tmp, 'ImpostorApps');
    fs.mkdirSync(impostorDir, { recursive: true });
    createFakeMacApp(impostorDir, 'Rex.app', {
      plistXml: `<plist><dict>
        <key>CFBundleIdentifier</key><string>com.unrelated.rex</string>
        <key>CFBundleShortVersionString</key><string>9.9.9</string>
        <key>CFBundleExecutable</key><string>Rex</string>
      </dict></plist>`,
      executableName: 'Rex',
      binaryBuf: makeThinMachO(CPU_TYPE_ARM64),
    });

    const impostorRes = scanMacDesktopApps({
      appDirs: [impostorDir],
      home: tmp,
      hostArch: 'arm64',
      catalog: subset,
    });
    assert.equal(impostorRes.installed.length, 0, 'Unrelated Rex.app must be rejected by macBundleIds');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#214: Linux scanDesktopApps detects Ghostty and Superlogical Rex via .desktop (isolated from host) and avoids /usr/bin/rex collision', async () => {
  const tmp = makeTempDir('hm-214-linux-terminals-');
  try {
    const appsDir = path.join(tmp, 'applications');
    fs.mkdirSync(appsDir, { recursive: true });

    fs.writeFileSync(
      path.join(appsDir, 'com.mitchellh.ghostty.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Ghostty',
        'Exec=ghostty',
        'Terminal=false',
      ].join('\n'),
      'utf8'
    );

    fs.writeFileSync(
      path.join(appsDir, 'com.superlogical.rex.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Superlogical Rex',
        'Exec=/opt/Superlogical/Rex/rex',
        'Terminal=false',
      ].join('\n'),
      'utf8'
    );

    const subset = DESKTOP_CATALOG.filter((e) => e.id === 'ghostty' || e.id === 'superlogical-rex');
    const scopedFs = makeScopedFs(tmp, new Set(['/mock-bin/gio']));
    const res = await scanDesktopApps({
      platform: 'linux',
      home: tmp,
      desktopDirs: [appsDir],
      catalog: subset,
      fs: scopedFs,
      pathEnv: '/mock-bin',
    });

    assert.equal(res.installed.length, 2);
    const byId = new Map(res.installed.map((a) => [a.id, a]));
    assert.equal(byId.get('ghostty').launchAction?.cmd, 'gio');
    assert.equal(byId.get('superlogical-rex').installed, true);

    // Ensure bare /usr/bin/rex (Perl Rex) is NOT treated as Superlogical Rex
    const rexOnly = DESKTOP_CATALOG.filter((e) => e.id === 'superlogical-rex');
    const mockFs = {
      existsSync: (p) => p === '/usr/bin/rex',
      statSync: () => ({ isFile: () => true }),
      readdirSync: () => [],
      accessSync: () => {},
    };
    const collisionRes = await scanDesktopApps({
      platform: 'linux',
      home: tmp,
      desktopDirs: [],
      catalog: rexOnly,
      fs: mockFs,
      pathEnv: '',
    });
    assert.equal(collisionRes.installed.length, 0, 'Bare /usr/bin/rex must not falsely detect Superlogical Rex');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#214: Windows scanDesktopApps detects Superlogical Rex exe, Ghostty exe, and ChatGPT Desktop via verified alternate MSIX names', async () => {
  const rexEntry = DESKTOP_CATALOG.find((e) => e.id === 'superlogical-rex');
  const ghosttyEntry = DESKTOP_CATALOG.find((e) => e.id === 'ghostty');
  const chatgptEntry = DESKTOP_CATALOG.find((e) => e.id === 'chatgpt-desktop');

  const rexExe = rexEntry.exePaths[0];
  const ghosttyExe = ghosttyEntry.exePaths[0];

  // 1. Standalone exe detection for Rex and Ghostty
  const fakeFs = {
    existsSync: (p) => p === rexExe || p === ghosttyExe,
    statSync: () => ({ isFile: () => true }),
    readFileSync: () => '',
  };

  const exeRes = await scanDesktopApps({
    platform: 'win32',
    hostArch: 'arm64',
    catalog: [rexEntry, ghosttyEntry],
    fs: fakeFs,
    readPeArch: () => 'arm64',
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    execCapture: makeEmptyWinExecCapture([], {
      [rexExe]: '0.5.0',
      [ghosttyExe]: '1.2.0',
    }),
  });

  assert.equal(exeRes.installed.length, 2);
  const byId = new Map(exeRes.installed.map((a) => [a.id, a]));
  assert.equal(byId.get('superlogical-rex').installPath, rexExe);
  assert.equal(byId.get('superlogical-rex').version, '0.5.0');
  assert.equal(byId.get('superlogical-rex').launchAction?.type, 'exe');
  assert.equal(byId.get('ghostty').installPath, ghosttyExe);

  // 2. Alternate MSIX name (`OpenAI.ChatGPT`) for ChatGPT Desktop
  const msixRes = await scanDesktopApps({
    platform: 'win32',
    hostArch: 'arm64',
    catalog: [chatgptEntry],
    fs: { existsSync: () => false, statSync: () => ({ isFile: () => false }), readFileSync: () => '' },
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    execCapture: makeEmptyWinExecCapture([
      {
        Name: 'OpenAI.ChatGPT',
        Version: '1.2026.300.0',
        Architecture: 'Arm64',
        InstallLocation: 'C:\\Program Files\\WindowsApps\\OpenAI.ChatGPT_1.2026.300.0_arm64',
        PackageFamilyName: 'OpenAI.ChatGPT_2p2nqsd0c76g0',
        AppId: 'App',
      },
    ]),
  });

  assert.equal(msixRes.installed.length, 1);
  assert.equal(msixRes.installed[0].id, 'chatgpt-desktop');
  assert.equal(msixRes.installed[0].source, 'MSIX Store');
  assert.equal(msixRes.installed[0].launchAction?.type, 'msix');
  assert.equal(msixRes.installed[0].launchAction?.aumid, 'OpenAI.ChatGPT_2p2nqsd0c76g0!App');
});

test('#214: catalog/registry.json contains validated Discover entries for Ghostty, Superlogical Rex, and ChatGPT Desktop', () => {
  const raw = JSON.parse(fs.readFileSync(REGISTRY_JSON_PATH, 'utf8'));
  const validated = validateRegistryPayload(raw);
  assert.ok(validated, 'catalog/registry.json must pass validateRegistryPayload()');
  assert.equal(raw.apps.length, validated.apps.length, 'Every app entry in catalog/registry.json must validate');

  const bundled = loadBundledRegistry();
  const appsById = new Map(bundled.apps.map((a) => [a.id, a]));

  const ghostty = appsById.get('app-ghostty');
  assert.ok(ghostty, 'app-ghostty must exist in catalog/registry.json');
  assert.equal(ghostty.desktopId, 'ghostty');
  assert.equal(ghostty.githubRepo, 'ghostty-org/ghostty');
  assert.equal(ghostty.homepage, 'https://ghostty.org/');
  assert.deepEqual(ghostty.installMac?.args, ['install', '--cask', 'ghostty']);

  const rex = appsById.get('app-superlogical-rex');
  assert.ok(rex, 'app-superlogical-rex must exist in catalog/registry.json');
  assert.equal(rex.desktopId, 'superlogical-rex');
  assert.equal(rex.githubRepo, null);
  assert.equal(rex.homepage, 'https://superlogical.com/rex');

  const chatgpt = appsById.get('app-chatgpt-desktop');
  assert.ok(chatgpt, 'app-chatgpt-desktop must exist in catalog/registry.json');
  assert.equal(chatgpt.desktopId, 'chatgpt-desktop');
  assert.equal(chatgpt.githubRepo, null);
  assert.equal(chatgpt.homepage, 'https://openai.com/chatgpt/download');
  assert.deepEqual(chatgpt.installWin?.args, ['install', '--id', 'OpenAI.ChatGPT', '-e']);
  assert.deepEqual(chatgpt.installMac?.args, ['install', '--cask', 'chatgpt']);
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. Propagate arm64NativeStatus / arm64Note -> archNote in src/desktop.js (#216)
// ═════════════════════════════════════════════════════════════════════════════

test('#216: Windows scanDesktopApps propagates archNote and normalizes arm64Note when archMismatch is true/false', async () => {
  const herdrEntry = DESKTOP_CATALOG.find((e) => e.id === 'herdr-desktop');
  const traeEntry = DESKTOP_CATALOG.find((e) => e.id === 'trae');
  const vscodeEntry = DESKTOP_CATALOG.find((e) => e.id === 'vscode');

  assert.ok(herdrEntry?.arm64Note, 'herdr-desktop must define arm64Note');
  assert.equal(traeEntry?.arm64NativeStatus, 'x64-only', 'trae must mark Windows arm64NativeStatus as x64-only');
  assert.ok(traeEntry?.arm64Note, 'trae must define arm64Note');

  const herdrExe = herdrEntry.exePaths[0];
  const traeExe = traeEntry.exePaths[0];
  const vscodeExe = vscodeEntry.exePaths[0];

  const fakeFs = {
    existsSync: (p) => p === herdrExe || p === traeExe || p === vscodeExe,
    statSync: () => ({ isFile: () => true }),
    readFileSync: () => '',
  };

  // All 3 installed as x64 on Windows ARM64 -> emulated mismatch
  const res = await scanDesktopApps({
    platform: 'win32',
    hostArch: 'arm64',
    catalog: [herdrEntry, traeEntry, vscodeEntry],
    fs: fakeFs,
    readPeArch: () => 'x64',
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    execCapture: makeEmptyWinExecCapture([], {
      [herdrExe]: '0.3.0',
      [traeExe]: '1.1.0',
      [vscodeExe]: '1.99.0',
    }),
  });

  const byId = new Map(res.apps.map((a) => [a.id, a]));
  assert.equal(byId.get('herdr-desktop').archMismatch, true);
  assert.equal(byId.get('herdr-desktop').archNote, herdrEntry.arm64Note);
  assert.equal(byId.get('herdr-desktop').arm64Note, herdrEntry.arm64Note);

  assert.equal(byId.get('trae').archMismatch, true);
  assert.equal(byId.get('trae').archNote, traeEntry.arm64Note);
  assert.equal(byId.get('trae').arm64Note, traeEntry.arm64Note);

  // VS Code has no arm64Note / archNote -> both must be null
  assert.equal(byId.get('vscode').archMismatch, true);
  assert.equal(byId.get('vscode').archNote, null);
  assert.equal(byId.get('vscode').arm64Note, null);

  // When native arm64 binary is installed -> archMismatch false and archNote/arm64Note null
  const nativeRes = await scanDesktopApps({
    platform: 'win32',
    hostArch: 'arm64',
    catalog: [herdrEntry],
    fs: fakeFs,
    readPeArch: () => 'arm64',
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    execCapture: makeEmptyWinExecCapture([], { [herdrExe]: '0.4.0' }),
  });
  assert.equal(nativeRes.apps[0].archMismatch, false);
  assert.equal(nativeRes.apps[0].archNote, null);
  assert.equal(nativeRes.apps[0].arm64Note, null);

  // Uninstalled entry -> archNote/arm64Note null
  const uninstalledRes = await scanDesktopApps({
    platform: 'win32',
    hostArch: 'arm64',
    catalog: [herdrEntry],
    fs: { existsSync: () => false, statSync: () => ({ isFile: () => false }), readFileSync: () => '' },
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    execCapture: makeEmptyWinExecCapture(),
  });
  assert.equal(uninstalledRes.apps[0].installed, false);
  assert.equal(uninstalledRes.apps[0].archNote, null);
  assert.equal(uninstalledRes.apps[0].arm64Note, null);
});

test('#216: macOS scanMacDesktopApps propagates arm64Note/archNote on Rosetta mismatch and never leaks Windows-only arm64Note', () => {
  const tmp = makeTempDir('hm-214-mac-archnote-');
  try {
    const appsDir = path.join(tmp, 'Applications');
    fs.mkdirSync(appsDir, { recursive: true });

    createFakeMacApp(appsDir, 'IntelOnly.app', {
      plistXml: '<plist><dict><key>CFBundleShortVersionString</key><string>1.0.0</string><key>CFBundleExecutable</key><string>IntelOnly</string></dict></plist>',
      executableName: 'IntelOnly',
      binaryBuf: makeThinMachO(CPU_TYPE_X64),
    });

    createFakeMacApp(appsDir, 'LegacyPpc.app', {
      plistXml: '<plist><dict><key>CFBundleShortVersionString</key><string>0.9.0</string><key>CFBundleExecutable</key><string>LegacyPpc</string></dict></plist>',
      executableName: 'LegacyPpc',
      binaryBuf: makeThinMachO(CPU_TYPE_PPC),
    });

    createFakeMacApp(appsDir, 'Trae.app', {
      plistXml: '<plist><dict><key>CFBundleShortVersionString</key><string>1.0.0</string><key>CFBundleExecutable</key><string>Trae</string></dict></plist>',
      executableName: 'Trae',
      binaryBuf: makeThinMachO(CPU_TYPE_X64),
    });

    const traeEntry = DESKTOP_CATALOG.find((e) => e.id === 'trae');
    const customIntelOnly = {
      id: 'intel-only-app',
      name: 'IntelOnly',
      vendor: 'Example',
      category: 'Desktop App',
      harnessId: null,
      appxNames: [],
      macAppNames: ['IntelOnly.app'],
      exePaths: [],
      arm64NativeStatus: 'x64-only',
      arm64Note: 'IntelOnly currently ships Intel x64 macOS builds only (runs under Rosetta 2).',
      homepage: 'https://example.com',
      description: 'Test app.',
    };
    const customPpc = {
      id: 'legacy-ppc-app',
      name: 'LegacyPpc',
      vendor: 'Example',
      category: 'Desktop App',
      harnessId: null,
      appxNames: [],
      macAppNames: ['LegacyPpc.app'],
      exePaths: [],
      arm64NativeStatus: 'x64-only',
      arm64Note: 'Should not appear for incompatible PPC binaries.',
      homepage: 'https://example.com',
      description: 'Test PPC app.',
    };

    const res = scanMacDesktopApps({
      appDirs: [appsDir],
      home: tmp,
      hostArch: 'arm64',
      catalog: [customIntelOnly, customPpc, traeEntry],
    });

    const byId = new Map(res.apps.map((a) => [a.id, a]));
    assert.equal(byId.get('intel-only-app').archMismatch, true);
    assert.equal(byId.get('intel-only-app').archNote, customIntelOnly.arm64Note);
    assert.equal(byId.get('intel-only-app').arm64Note, customIntelOnly.arm64Note);

    assert.equal(byId.get('legacy-ppc-app').archStatus, 'incompatible');
    assert.equal(byId.get('legacy-ppc-app').archNote, null);
    assert.equal(byId.get('legacy-ppc-app').arm64Note, null);

    // Trae ships native Apple Silicon on macOS; neither archNote nor arm64Note may leak its Windows Prism note on macOS
    assert.equal(byId.get('trae').archMismatch, true);
    assert.equal(byId.get('trae').archNote, null);
    assert.equal(byId.get('trae').arm64Note, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#216: Linux scanDesktopApps propagates archNote when emulated mismatch occurs and clears it when native', async () => {
  const tmp = makeTempDir('hm-214-linux-archnote-');
  try {
    const appsDir = path.join(tmp, 'applications');
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(appsDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const cursorBin = path.join(binDir, 'cursor');
    fs.writeFileSync(cursorBin, '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(
      path.join(appsDir, 'cursor.desktop'),
      `[Desktop Entry]\nType=Application\nName=Cursor\nExec=${cursorBin}\n`,
      'utf8'
    );

    const customCursor = {
      ...DESKTOP_CATALOG.find((e) => e.id === 'cursor-ide'),
      archNote: 'Custom x64 emulation explanation on Linux ARM64.',
    };

    const scopedFs = makeScopedFs(tmp);

    // Native -> archNote must be null even when entry defines archNote
    const nativeRes = await scanDesktopApps({
      platform: 'linux',
      hostArch: 'arm64',
      home: tmp,
      desktopDirs: [appsDir],
      catalog: [customCursor],
      fs: scopedFs,
      readElfArch: () => 'arm64',
      pathEnv: '',
    });
    assert.equal(nativeRes.apps[0].archMismatch, false);
    assert.equal(nativeRes.apps[0].archNote, null);
    assert.equal(nativeRes.apps[0].arm64Note, null);

    const emuRes = await scanDesktopApps({
      platform: 'linux',
      hostArch: 'arm64',
      home: tmp,
      desktopDirs: [appsDir],
      catalog: [customCursor],
      fs: scopedFs,
      readElfArch: () => 'x64',
      linuxX64EmulationSupported: true,
      pathEnv: '',
    });
    assert.equal(emuRes.apps[0].archMismatch, true);
    assert.equal(emuRes.apps[0].archStatus, 'emulated');
    assert.equal(emuRes.apps[0].archNote, customCursor.archNote);
    assert.equal(emuRes.apps[0].arm64Note, customCursor.archNote);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#216: buildDesktopArchNote handles fallback x64-only note, MSIX mismatch, and non-matching hosts', async () => {
  assert.equal(buildDesktopArchNote({ arm64Note: 'Note' }, null), null);
  assert.equal(buildDesktopArchNote({ arm64Note: 'Note' }, { mismatch: false, hostArch: 'arm64', status: 'native' }), null);
  assert.equal(
    buildDesktopArchNote({ arm64NativeStatus: 'x64-only' }, { mismatch: true, hostArch: 'arm64', status: 'emulated' }),
    'No native ARM64 build is published upstream yet (running under emulation).'
  );
  assert.equal(
    buildDesktopArchNote(
      { arm64NativeStatus: 'x64-only', arm64Note: 'Win only', arm64NotePlatforms: ['win32'], archNote: 'Fallback note' },
      { mismatch: true, hostArch: 'arm64', status: 'emulated' },
      { platform: 'darwin' }
    ),
    'Fallback note'
  );

  // MSIX app with arm64Note on Windows ARM64 running x64 MSIX -> archNote & arm64Note populated
  const customMsixEntry = {
    id: 'custom-msix-x64',
    name: 'Custom MSIX',
    vendor: 'Example',
    category: 'Desktop App',
    harnessId: null,
    appxNames: ['Example.CustomX64'],
    macAppNames: [],
    exePaths: [],
    arm64NativeStatus: 'x64-only',
    arm64Note: 'Custom MSIX currently ships x64 only.',
    homepage: 'https://example.com',
    description: 'Test MSIX app.',
  };
  const msixRes = await scanDesktopApps({
    platform: 'win32',
    hostArch: 'arm64',
    catalog: [customMsixEntry],
    fs: { existsSync: () => false, statSync: () => ({ isFile: () => false }), readFileSync: () => '' },
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    execCapture: makeEmptyWinExecCapture([
      {
        Name: 'Example.CustomX64',
        Version: '1.0.0.0',
        Architecture: 'X64',
        InstallLocation: 'C:\\Program Files\\WindowsApps\\Example.CustomX64_1.0.0.0_x64',
        PackageFamilyName: 'Example.CustomX64_abc',
        AppId: 'App',
      },
    ]),
  });
  assert.equal(msixRes.installed.length, 1);
  assert.equal(msixRes.installed[0].archMismatch, true);
  assert.equal(msixRes.installed[0].archNote, 'Custom MSIX currently ships x64 only.');
  assert.equal(msixRes.installed[0].arm64Note, 'Custom MSIX currently ships x64 only.');
});
