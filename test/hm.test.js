import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { readPeArch, readElfArch, readShebangRuntime, evaluateArchMatch } from '../src/arch.js';
import { compareSemver, formatStars } from '../src/versions.js';
import {
  codePointDisplayWidth,
  graphemeDisplayWidth,
  visibleLength,
  truncateVisible,
  padRight,
  wrapText,
  sanitizeText,
  stripAnsi,
  c,
  isColorEnabled,
  setColorEnabled,
  formatOsc8Link,
  setIconMode,
  renderBox,
  setTheme,
  getTheme,
  listThemes,
} from '../src/ansi.js';
import { getEffectiveCatalog } from '../src/catalog.js';
import { loadConfig, saveConfig, saveConfigSafe, getConfigPath } from '../src/config.js';
import { isLinuxZedEditorBinary } from '../src/desktop.js';
import { buildDiscoverCatalog, applyDiscoverCategoryLimit } from '../src/discover.js';
import { buildDynamicProcessRegistry, isLinuxZedEditorProcess } from '../src/processes.js';
import { getAppVersion } from '../src/self-update.js';
import {
  validateRegistryPayload,
  isRecentlyAdded,
  loadBundledRegistry,
  refreshRemoteRegistry,
  parseSafeSkillRepo,
  resolveRegistryInstallAction,
  writeCachedRemoteRegistry,
  readCachedRemoteRegistry,
  getRegistryCacheFilePath,
  getRegistryStatus,
  diffRegistries,
} from '../src/registry.js';
import {
  cleanLeftoverArtifacts,
  buildSafeCmdBatchArgs,
  wrapBashPipefail,
  enforceBashPipefail,
} from '../src/updater.js';
import {
  parseTomlMcpServers,
  parseYamlMcpServers,
  parseSkillFrontmatter,
  sanitizeDisplayUrl,
  extractJsonMcpServers,
  groupMcpServers,
  scanEcosystem,
  scanRulesFiles,
  scanLsps,
  isProtectedAuthFile,
  previewEcosystemItem,
} from '../src/ecosystem.js';
import { createInputDemuxer, renderFrame, getInstalledUnifiedList } from '../src/tui.js';
import {
  BRACKETED_PASTE_ON,
  BRACKETED_PASTE_OFF,
  createInputDemuxer as createRawInputDemuxer,
  installTerminalSafetyHooks,
} from '../src/tui/input.js';
import { pruneHarnessCache } from '../src/sessions.js';
import { parseVersionString, resolveUpdateAction } from '../src/scanner.js';
import { IS_WIN } from '../src/platform.js';
import {
  buildWslProbeScript,
  parseWslProbeOutput,
  parseWslLspProbeOutput,
  parseWslOpenCodeLspConfig,
  loadWslCache,
  saveWslDistroCache,
  scanRunningWslDistros,
} from '../src/wsl.js';
import {
  BUILTIN_THEMES,
  PALETTE_SLOTS,
  CUSTOM_THEME_TEMPLATE,
  validateCustomTheme,
  loadCustomThemes,
  reloadThemes,
  listThemes as listThemeCatalog,
  getThemeById,
} from '../src/themes.js';

const HM_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hm.js');

test('arch: reads synthetic PE, ELF, and shebang binaries accurately', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-arch-'));
  try {
    // PE ARM64 (0xAA64)
    const peArm = Buffer.alloc(128);
    peArm.write('MZ', 0, 'ascii');
    peArm.writeUInt32LE(64, 0x3c);
    peArm.write('PE\0\0', 64, 'ascii');
    peArm.writeUInt16LE(0xaa64, 68);
    const peArmPath = path.join(tmp, 'test-arm64.exe');
    fs.writeFileSync(peArmPath, peArm);
    assert.equal(readPeArch(peArmPath), 'arm64');

    // PE x64 (0x8664)
    const peX64 = Buffer.alloc(128);
    peX64.write('MZ', 0, 'ascii');
    peX64.writeUInt32LE(64, 0x3c);
    peX64.write('PE\0\0', 64, 'ascii');
    peX64.writeUInt16LE(0x8664, 68);
    const peX64Path = path.join(tmp, 'test-x64.exe');
    fs.writeFileSync(peX64Path, peX64);
    assert.equal(readPeArch(peX64Path), 'x64');

    // ELF AArch64 (0x00B7) & x86_64 (0x003E)
    const elfArm = Buffer.alloc(24);
    elfArm.write('\x7fELF', 0, 'ascii');
    elfArm[5] = 1;
    elfArm.writeUInt16LE(0x00b7, 18);
    const elfArmPath = path.join(tmp, 'elf-arm64');
    fs.writeFileSync(elfArmPath, elfArm);
    assert.equal(readElfArch(elfArmPath), 'arm64');

    const elfX64 = Buffer.alloc(24);
    elfX64.write('\x7fELF', 0, 'ascii');
    elfX64[5] = 1;
    elfX64.writeUInt16LE(0x003e, 18);
    const elfX64Path = path.join(tmp, 'elf-x64');
    fs.writeFileSync(elfX64Path, elfX64);
    assert.equal(readElfArch(elfX64Path), 'x64');

    // Shebang
    const scriptPath = path.join(tmp, 'cli.js');
    fs.writeFileSync(scriptPath, '#!/usr/bin/env node\nconsole.log("hi");\n');
    assert.ok(readShebangRuntime(scriptPath).startsWith('js/'));

    // Mismatch evaluation
    assert.equal(evaluateArchMatch('x64', 'arm64').mismatch, true);
    assert.equal(evaluateArchMatch('arm64', 'arm64').mismatch, false);
    assert.equal(evaluateArchMatch('arm64ec', 'arm64').mismatch, false);
    assert.equal(evaluateArchMatch('script', 'arm64').mismatch, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('versions: compareSemver (including numeric prereleases) and formatStars', () => {
  assert.equal(compareSemver('1.2.3', '1.2.4'), -1);
  assert.equal(compareSemver('2.0.0', '2.0.0'), 0);
  assert.equal(compareSemver('2.1.0', '2.0.9'), 1);
  assert.equal(compareSemver('1.0.0-beta.1', '1.0.0'), -1);
  assert.equal(compareSemver('1.0.0-beta.2', '1.0.0-beta.10'), -1);
  assert.equal(compareSemver('1.0.0-beta.10', '1.0.0-beta.2'), 1);
  assert.equal(formatStars(15320), '15.3k');
  assert.equal(formatStars(420), '420');
});

test('ansi: visibleLength, truncateVisible, padRight, sanitizeText, Unicode cell width, and renderBox stay within exact bounds', () => {
  assert.equal(sanitizeText('\x1b[31mhello\x1b[0m\x07'), 'hello');
  assert.equal(visibleLength('\x1b[38;2;229;169;60mabc\x1b[39m'), 3);
  const trunc = truncateVisible('\x1b[31mabcdefghij\x1b[0m', 5);
  assert.equal(visibleLength(trunc), 5);

  // Unicode display cell-width & grapheme clusters: CJK wide (2), combining marks (0),
  // ZWJ emoji (2), VS16 emoji (2), Nerd Font PUA (1), plus linear O(n) wrapText on long unbroken tokens
  assert.equal(codePointDisplayWidth('中'.codePointAt(0)), 2);
  assert.equal(codePointDisplayWidth(0x0301), 0);
  assert.equal(codePointDisplayWidth(0x1f680), 2);
  assert.equal(codePointDisplayWidth(0xf120), 1);
  assert.equal(visibleLength('中文'), 4);
  assert.equal(visibleLength('e\u0301'), 1);
  assert.equal(visibleLength('🚀a'), 3);
  assert.equal(visibleLength('\uf120 cli'), 5);
  assert.equal(graphemeDisplayWidth('👩‍💻'), 2);
  assert.equal(visibleLength('👩‍💻'), 2);
  assert.equal(visibleLength('⚙️'), 2);
  assert.equal(visibleLength('©'), 1);
  assert.equal(visibleLength('™'), 1);
  assert.equal(visibleLength('\u{1F5A5}\uFE0E'), 1);
  assert.equal(visibleLength('🜁'), 1);
  assert.equal(visibleLength('a\tb'), 4);
  assert.equal(visibleLength(truncateVisible('a\tb', 2)), 2);
  assert.equal(visibleLength('\u0628\u064e'), 1);
  assert.equal(visibleLength(truncateVisible('👩‍💻abc', 3)), 3);
  // Grapheme cluster spanning an ANSI SGR transition must never be split during truncation
  assert.equal(visibleLength(truncateVisible('👩\x1b[31m\u200d💻\x1b[0mab', 3)), 3);
  assert.ok(visibleLength(truncateVisible('中文测试', 5)) <= 5);
  assert.equal(visibleLength(padRight('中文测试', 5)), 5);
  assert.ok(visibleLength(wrapText('中', 1)[0]) <= 1);
  const longWrapped = wrapText('x'.repeat(20000), 80);
  assert.equal(longWrapped.length, 250);
  assert.equal(visibleLength(longWrapped[0]), 80);

  const box = renderBox({ title: 'Panel 中文', rightTitle: '1/5', width: 30, height: 6, content: ['hello 中文 🚀'], focused: true });
  assert.equal(box.length, 6);
  for (const line of box) {
    assert.equal(visibleLength(line), 30);
  }
});

test('catalog: merges user customHarnesses cleanly', () => {
  const merged = getEffectiveCatalog([
    { id: 'my-agent', name: 'My Agent', commands: ['my-agent'], vendor: 'Me' },
  ]);
  const custom = merged.find((h) => h.id === 'my-agent');
  assert.ok(custom);
  assert.equal(custom.name, 'My Agent');
  assert.deepEqual(custom.commands, ['my-agent']);
});

test('updater: smart .old backup retention keeps newest backup per executable', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-clean-'));
  try {
    const older = path.join(tmp, 'agy.exe.100.old');
    const newer = path.join(tmp, 'agy.exe.200.old');
    fs.writeFileSync(older, 'old');
    fs.writeFileSync(newer, 'new');
    const artifacts = [
      { path: older, name: 'agy.exe.100.old', type: 'old-binary', isDirectory: false, sizeBytes: 3, mtimeMs: 1000 },
      { path: newer, name: 'agy.exe.200.old', type: 'old-binary', isDirectory: false, sizeBytes: 3, mtimeMs: 2000 },
    ];
    const res = cleanLeftoverArtifacts(artifacts, { includeDirs: false, keepLatestOld: true });
    assert.equal(res.removedCount, 1);
    assert.equal(res.keptCount, 1);
    assert.equal(fs.existsSync(older), false);
    assert.equal(fs.existsSync(newer), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ecosystem: parses TOML MCP, YAML MCP, and SKILL.md frontmatter', () => {
  const toml = `
[mcp_servers.context7]
command = "npx"
args = ["-y", "@upstash/context7-mcp"]

[mcp_servers.remote]
url = "https://mcp.example.com"
`;
  const tomlOut = parseTomlMcpServers(toml);
  assert.equal(tomlOut.length, 2);
  assert.equal(tomlOut[0].name, 'context7');
  assert.equal(tomlOut[0].command, 'npx');
  assert.equal(tomlOut[1].transport, 'http');

  const yaml = `
mcp_servers:
  github:
    command: "gh-mcp"
  docs:
    url: https://docs.example.com/mcp
`;
  const yamlOut = parseYamlMcpServers(yaml);
  assert.equal(yamlOut.length, 2);
  assert.equal(yamlOut[0].name, 'github');
  assert.equal(yamlOut[1].transport, 'http');

  const skill = `---\nname: my-skill\ndescription: Helps test things cleanly.\n---\n# Body\n`;
  const fm = parseSkillFrontmatter(skill);
  assert.equal(fm.name, 'my-skill');
  assert.equal(fm.description, 'Helps test things cleanly.');

  // URL credential & query redaction
  assert.equal(
    sanitizeDisplayUrl('https://alice:s3cr3t@mcp.example.com/sse?api_key=abc123&mode=fast'),
    'https://REDACTED@mcp.example.com/sse?api_key=REDACTED&mode=REDACTED'
  );
  assert.equal(sanitizeDisplayUrl('npx'), 'npx');
});

test('updater: buildSafeCmdBatchArgs safely quotes batch shims with metacharacters', () => {
  const args = buildSafeCmdBatchArgs('C:\\R&D\\bin\\tool.cmd', ['--version', '%TEMP%']);
  assert.equal(args[0], '/d');
  assert.equal(args[1], '/s');
  assert.equal(args[2], '/c');
  assert.ok(args[3].includes('"C:\\R&D\\bin\\tool.cmd"'));
  assert.ok(args[3].includes('"%%TEMP%%"'));
});

test('tui: SGR mouse demuxer isolates mouse packets without leaking keypresses or trapping Esc', async () => {
  const rawIn = new PassThrough();
  const mouseEvents = [];
  const keys = [];
  const keyStream = createInputDemuxer(rawIn, (ev) => mouseEvents.push(ev));
  readline.emitKeypressEvents(keyStream);
  keyStream.on('keypress', (str, key) => keys.push(key?.name || str));

  rawIn.write('\x1b[<0;12;5M\x1b[<0;12;5mq\x1b[<64;20;10M\x1b[<0;1');
  rawIn.write('8;7M\x1b[A\x1b[B\r\n');

  assert.equal(mouseEvents.length, 4);
  assert.deepEqual(mouseEvents[0], { btn: 0, col: 12, row: 5, release: false });
  assert.deepEqual(mouseEvents[3], { btn: 0, col: 18, row: 7, release: false });
  assert.deepEqual(keys, ['q', 'up', 'down', 'return', 'enter']);
});

test('themes: loads all 17 built-in themes and switches cleanly', () => {
  const all = listThemes();
  assert.ok(all.length >= 16);
  const orig = getTheme().id;
  try {
    for (const t of all) {
      const active = setTheme(t.id);
      assert.equal(active.id, t.id);
      assert.equal(getTheme().id, t.id);
    }
    // Unknown theme safely falls back to default
    assert.equal(setTheme('nonexistent-theme').id, 'copper-slate');
  } finally {
    setTheme(orig);
  }
});

test('self-update & registry: reads app version and enforces strict remote registry schema/installer security', async () => {
  assert.match(getAppVersion(), /^\d+\.\d+\.\d+/);
  const bundled = loadBundledRegistry();
  assert.ok(bundled.apps.length >= 10, 'Expected >= 10 apps in bundled registry');
  assert.ok(bundled.utilities.length >= 10, 'Expected >= 10 utilities in bundled registry');
  assert.ok(bundled.mcps.length >= 10, 'Expected >= 10 MCPs in bundled registry');
  assert.ok(bundled.skills.length >= 10, 'Expected >= 10 skill packs in bundled registry');
  assert.ok(bundled.lsps.length >= 10, 'Expected >= 10 LSP servers in bundled registry');
  assert.ok(bundled.utilities.some((u) => u.id === 'util-tokenade'));
  assert.ok(bundled.mcps.some((m) => m.id === 'mcp-context7'));
  assert.ok(bundled.skills.some((s) => s.id === 'skill-superpowers'));
  assert.ok(bundled.lsps.some((l) => l.id === 'lsp-rust-analyzer'));

  // Non-registry JSON objects must be rejected outright
  assert.equal(validateRegistryPayload({ error: 'oops' }), null);
  assert.equal(validateRegistryPayload({ schemaVersion: 1 }), null);
  assert.equal(validateRegistryPayload({ schemaVersion: 99, utilities: [] }), null);

  // Remote registry validator accepts strict install-only grammar, derives deterministic labels,
  // strips ALL ANSI/control chars globally, and rejects arbitrary execution/flag injection
  const validated = validateRegistryPayload({
    schemaVersion: 2,
    updatedAt: '2026-12-05',
    utilities: [
      {
        id: 'safe-util',
        name: '\x1b[31mSafe\x1b[0m \x1b]0;spoof\x07Util\n\r',
        homepage: 'https://example.com',
        addedAt: '2026-12-01',
        install: { label: 'FAKE HARMLESS LABEL', cmd: 'npm', args: ['install', '-g', 'safe-util'] },
      },
      {
        id: 'evil-shell',
        name: 'Evil Shell',
        homepage: 'javascript:alert(1)',
        install: { cmd: 'pwsh', args: ['-Command', 'evil'] },
      },
      {
        id: 'evil-npm-exec',
        name: 'Evil npm exec',
        install: { cmd: 'npm', args: ['exec', '--', 'malicious'] },
      },
      {
        id: 'evil-uv-run',
        name: 'Evil uv run',
        install: { cmd: 'uv', args: ['run', 'malicious.py'] },
      },
      {
        id: 'evil-go-run',
        name: 'Evil go run',
        install: { cmd: 'go', args: ['run', 'example.com/evil@latest'] },
      },
      {
        id: 'evil-npm-dot',
        name: 'Evil npm dot',
        install: { cmd: 'npm', args: ['install', '-g', '.'] },
      },
      {
        id: 'evil-npm-tgz',
        name: 'Evil npm tarball',
        install: { cmd: 'npm', args: ['install', '-g', 'evil.tgz'] },
      },
      {
        id: 'evil-npm-dot-ver',
        name: 'Evil npm @.',
        install: { cmd: 'npm', args: ['install', '-g', 'example@.'] },
      },
      {
        id: 'evil-uv-dot',
        name: 'Evil uv dot',
        install: { cmd: 'uv', args: ['tool', 'install', '.'] },
      },
      {
        id: 'evil-uv-whl',
        name: 'Evil uv wheel',
        install: { cmd: 'uv', args: ['tool', 'install', 'evil-1.0.whl'] },
      },
    ],
  });
  const safe = validated.utilities.find((u) => u.id === 'safe-util');
  assert.equal(safe.name, 'Safe Util');
  assert.equal(safe.install?.cmd, 'npm');
  assert.equal(safe.install?.label, 'npm install -g safe-util', 'Label must be derived deterministically from [cmd, ...args]');
  assert.equal(safe.homepage, 'https://example.com/');

  const evilShell = validated.utilities.find((u) => u.id === 'evil-shell');
  assert.equal(evilShell.install, null, 'Disallowed remote shell cmd must be stripped');
  assert.equal(evilShell.homepage, null, 'Non-HTTPS homepage must be stripped');
  assert.equal(validated.utilities.find((u) => u.id === 'evil-npm-exec').install, null);
  assert.equal(validated.utilities.find((u) => u.id === 'evil-uv-run').install, null);
  assert.equal(validated.utilities.find((u) => u.id === 'evil-go-run').install, null);
  assert.equal(validated.utilities.find((u) => u.id === 'evil-npm-dot').install, null);
  assert.equal(validated.utilities.find((u) => u.id === 'evil-npm-tgz').install, null);
  assert.equal(validated.utilities.find((u) => u.id === 'evil-npm-dot-ver').install, null);
  assert.equal(validated.utilities.find((u) => u.id === 'evil-uv-dot').install, null);
  assert.equal(validated.utilities.find((u) => u.id === 'evil-uv-whl').install, null);

  // Verify HTTPS-only redirect refusal and 512 KB streaming cap
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({
      status: 302,
      ok: false,
      headers: new Headers({ location: 'http://insecure.example.com/registry.json' }),
      body: { cancel: async () => {} },
    });
    const redirRes = await refreshRemoteRegistry({ force: true, registryUrl: 'https://example.com/reg.json' });
    assert.equal(redirRes.ok, false);
    assert.match(redirRes.error, /HTTPS/i);

    let cancelled = false;
    globalThis.fetch = async () => ({
      status: 200,
      ok: true,
      headers: new Headers(),
      body: {
        getReader() {
          let sent = 0;
          return {
            async read() {
              if (sent++ < 10) return { done: false, value: new Uint8Array(100 * 1024) };
              return { done: true, value: undefined };
            },
            async cancel() { cancelled = true; },
            releaseLock() {},
          };
        },
      },
    });
    const bigRes = await refreshRemoteRegistry({ force: true, registryUrl: 'https://example.com/big.json' });
    assert.equal(bigRes.ok, false);
    assert.match(bigRes.error, /512 KB/i);
    assert.equal(cancelled, true);
  } finally {
    globalThis.fetch = origFetch;
  }

  const todayIso = new Date().toISOString().slice(0, 10);
  assert.equal(isRecentlyAdded(todayIso, 30), true);
  assert.equal(isRecentlyAdded('2020-01-01', 30), false);
});

test('processes: builds dynamic process registry from catalog, desktop apps, and customHarnesses without generic runtimes', () => {
  const { harnessNames, desktopNames } = buildDynamicProcessRegistry(
    [
      { id: 'grok', commands: ['grok'], activePath: 'C:\\Users\\dev\\.grok\\bin\\grok.exe' },
      { id: 'custom-ai', commands: ['myagent', 'node', 'java'], activePath: 'C:\\tools\\myagent.cmd' },
    ],
    null
  );
  assert.ok(harnessNames.get('grok')?.includes('grok.exe'));
  assert.ok(harnessNames.get('grok')?.includes('grok'));
  assert.ok(harnessNames.get('custom-ai')?.includes('myagent.exe'));
  // Generic runtimes, shared launchers, and .cmd shims must never be tracked as harness processes
  assert.equal(harnessNames.get('custom-ai')?.includes('node.exe'), false);
  assert.equal(harnessNames.get('custom-ai')?.includes('java.exe'), false);
  assert.equal(harnessNames.get('custom-ai')?.includes('myagent.cmd'), false);
  // Desktop catalog apps derived automatically (including Zed & LM Studio Windows + Linux names)
  assert.ok(desktopNames.get('claude-desktop')?.includes('claude.exe'));
  assert.ok(desktopNames.get('chatgpt-desktop')?.includes('chatgpt.exe'));
  assert.ok(desktopNames.get('cursor-ide')?.includes('cursor.exe'));
  assert.ok(desktopNames.get('zed-editor')?.includes('zed.exe'));
  assert.ok(desktopNames.get('zed-editor')?.includes('zeditor'));
  assert.ok(desktopNames.get('zed-editor')?.includes('zed-editor'));
  assert.ok(desktopNames.get('lm-studio')?.includes('lm studio.exe'));
  assert.ok(desktopNames.get('lm-studio')?.includes('lm-studio'));

  // No-arg invocation works cleanly without crashing even with empty/custom config
  const defaultReg = buildDynamicProcessRegistry();
  assert.ok(defaultReg.harnessNames instanceof Map && defaultReg.harnessNames.size > 0);
});

test('discover: builds unified catalog covering CLIs, Apps, Utilities (Tokenade), MCPs, and Skills', () => {
  const catalog = buildDiscoverCatalog({
    harnesses: [
      { id: 'gemini', name: 'Gemini CLI', vendor: 'Google', category: 'CLI Agent', installed: false, popularRank: 1, defaultInstall: { label: 'npm i -g @google/gemini-cli', cmd: 'npm', args: [] } },
      { id: 'claude', name: 'Claude Code', vendor: 'Anthropic', category: 'CLI Agent', installed: true },
    ],
    desktopInfo: { installed: [{ id: 'vscode' }, { id: 'cursor-ide' }, { id: 'windsurf-ide' }, { id: 'warp-terminal' }] },
    ecosystem: {
      mcpServers: [{ name: 'context7' }],
      skills: [{ id: 'humanizer', name: 'humanizer' }, { id: 'brainstorming', name: 'brainstorming' }],
      lsps: [
        { command: 'rust-analyzer', inPath: true, broken: false },
        { command: 'gopls', inPath: false, broken: true },
      ],
    },
  });
  const kinds = new Set(catalog.map((it) => it.discoverKind));
  assert.ok(kinds.has('cli'));
  assert.ok(kinds.has('app'));
  assert.ok(kinds.has('utility'));
  assert.ok(kinds.has('mcp'));
  assert.ok(kinds.has('skill'));
  // Tokenade utility present with npm install action
  const tokenade = catalog.find((it) => it.id === 'util-tokenade');
  assert.ok(tokenade);
  assert.equal(tokenade.defaultInstall.label, 'npm install -g @tokenade/cli');
  // Already-installed VS Code, Cursor, Windsurf, and Warp are excluded using canonical desktop IDs
  for (const id of ['vscode', 'cursor-ide', 'windsurf-ide', 'warp-terminal']) {
    assert.equal(catalog.some((it) => it.desktopId === id), false, `Expected ${id} to be excluded`);
  }
  // Full match vs partial match on skills + LSP detection + configurable category cap
  assert.equal(catalog.find((it) => it.id === 'mcp-context7')?.alreadyInstalled, true);
  assert.equal(catalog.find((it) => it.id === 'skill-humanizer')?.alreadyInstalled, true);
  assert.equal(catalog.find((it) => it.id === 'skill-superpowers')?.alreadyInstalled, false);
  assert.equal(catalog.find((it) => it.id === 'skill-superpowers')?.partialMatch, true);
  assert.ok(kinds.has('lsp'));

  // Broken LSP entries must NOT be marked alreadyInstalled (isolated with synthetic registry entry)
  const synthCatalog = buildDiscoverCatalog(
    {
      harnesses: [],
      desktopInfo: { installed: [] },
      ecosystem: {
        mcpServers: [],
        skills: [],
        lsps: [
          { command: 'synth-ok-lsp-9999', inPath: true, broken: false },
          { command: 'synth-broken-lsp-9999', inPath: false, broken: true },
        ],
      },
    },
    {
      registry: {
        schemaVersion: 2,
        apps: [],
        utilities: [],
        mcps: [],
        skills: [],
        harnesses: [],
        lsps: [
          { id: 'lsp-synth-ok', name: 'Synth OK LSP', checkCmd: 'synth-ok-lsp-9999', language: 'Test' },
          { id: 'lsp-synth-broken', name: 'Synth Broken LSP', checkCmd: 'synth-broken-lsp-9999', language: 'Test' },
        ],
      },
    }
  );
  assert.equal(synthCatalog.find((it) => it.id === 'lsp-synth-ok')?.alreadyInstalled, true);
  assert.equal(synthCatalog.find((it) => it.id === 'lsp-synth-broken')?.alreadyInstalled, false);

  const capped3 = applyDiscoverCategoryLimit(catalog, 3);
  const byKind = new Map();
  for (const it of capped3) {
    const k = it.discoverKind === 'tui' ? 'cli' : it.discoverKind;
    byKind.set(k, (byKind.get(k) || 0) + 1);
  }
  for (const [k, cnt] of byKind.entries()) {
    assert.ok(cnt <= 3, `Category ${k} exceeded limit 3: ${cnt}`);
  }
  assert.equal(applyDiscoverCategoryLimit(catalog, 0).length, catalog.length, 'Limit 0 should return all items');
});

test('ecosystem: scanLsps detects binaries on PATH and parses OpenCode lsp config blocks', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-lsp-'));
  try {
    const fakeBin = path.join(tmp, IS_WIN ? 'fake-ts-lsp.exe' : 'fake-ts-lsp');
    fs.writeFileSync(fakeBin, 'stub');
    if (!IS_WIN) fs.chmodSync(fakeBin, 0o755);

    const ocCfg = path.join(tmp, 'opencode.json');
    fs.writeFileSync(
      ocCfg,
      JSON.stringify({
        lsp: {
          typescript: { command: ['fake-ts-lsp', '--stdio'] },
          missinglang: { command: ['definitely-missing-lsp-xyz'] },
          brokenpath: { command: [path.join(tmp, 'nonexistent-dir', 'fake-ts-lsp')] },
          sharedA: { command: [process.execPath, '--import=./server-a.mjs', '--token=supersecret'] },
          sharedB: { command: [process.execPath, '--import=./server-b.mjs'] },
          malformed: { command: [12345] },
        },
      })
    );

    const lsps = scanLsps({
      pathEnv: tmp,
      opencodeConfigPath: ocCfg,
      registry: {
        lsps: [
          { id: 'lsp-fake-ts', name: 'Fake TS LSP', checkCmd: 'fake-ts-lsp', language: 'TypeScript' },
        ],
      },
    });
    const ts = lsps.find((l) => l.command === 'fake-ts-lsp' && !l.broken);
    assert.ok(ts);
    assert.equal(ts.inPath, true);
    assert.equal(ts.configPath, ocCfg);
    assert.ok(ts.configuredIn.includes('OpenCode'));

    const missing = lsps.find((l) => l.language === 'missinglang');
    assert.ok(missing);
    assert.equal(missing.broken, true);
    assert.equal(missing.configPath, ocCfg);

    // Explicit nonexistent path must stay broken rather than merging with PATH binary of same basename
    const brokenExplicit = lsps.find((l) => l.language === 'brokenpath');
    assert.ok(brokenExplicit);
    assert.equal(brokenExplicit.broken, true);

    // Distinct OpenCode LSPs sharing a launcher executable (even via flags) must stay distinct without leaking args/tokens
    const sharedA = lsps.find((l) => l.language === 'sharedA');
    const sharedB = lsps.find((l) => l.language === 'sharedB');
    assert.ok(sharedA, 'Expected sharedA LSP to be preserved');
    assert.ok(sharedB, 'Expected sharedB LSP to be preserved');
    assert.equal(sharedA.command.includes('supersecret'), false, 'LSP arguments/tokens must never leak into command output');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('sessions: pruneHarnessCache refuses redirected/outside cache roots safely', () => {
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cache-out-'));
  try {
    const sentinel = path.join(outsideDir, 'keep-me.txt');
    fs.writeFileSync(sentinel, 'important');
    const linkPath = path.join(outsideDir, 'sym-cache');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideDir, linkPath, IS_WIN ? 'junction' : 'dir');
      symlinkCreated = true;
    } catch (err) {
      if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
    }
    if (symlinkCreated) {
      const res = pruneHarnessCache({ cacheDirs: [linkPath] });
      assert.equal(res.ok, false);
      assert.equal(fs.existsSync(sentinel), true, 'Symlinked cache target must never be deleted');
    }
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('scanner: parseVersionString and resolveUpdateAction handle native, npm, grok, and repair paths', () => {
  assert.equal(parseVersionString('claude v2.1.337 (Claude Code)'), '2.1.337');
  assert.equal(parseVersionString('\x1b[32m0.174.0-beta.2\x1b[0m'), '0.174.0-beta.2');
  assert.equal(parseVersionString('no version here'), null);

  assert.equal(resolveUpdateAction({ id: 'grok', source: 'native (~/.grok/bin)' }).label, 'grok update');
  assert.equal(resolveUpdateAction({ id: 'grok', source: 'npm (@xai-official/grok)' }).cmd, 'npm');
  assert.equal(resolveUpdateAction({ id: 'hermes', source: 'native', health: 'needs-repair' }).label, 'hermes pm repair');
  assert.equal(resolveUpdateAction({ id: 'claude', source: 'native (~/.local/bin)' }).label, 'claude update');
  assert.equal(resolveUpdateAction({ id: 'agy', source: 'native' }).cmd, null);
});

test('cli: bin/hm.js handles --version, rejects invalid --theme/--limit, enforces --limit, and rejects ambiguous install aliases', () => {
  const isoTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cli-iso-'));
  const isoHome = path.join(isoTmp, 'home');
  const isoAppData = path.join(isoTmp, 'appdata');
  const isoLocalAppData = path.join(isoTmp, 'localappdata');
  const isoXdgConfig = path.join(isoTmp, 'config');
  const isoXdgCache = path.join(isoTmp, 'cache');
  const isoConfigDir = path.join(isoXdgConfig, 'harness-manager');
  const isoLocalCfgDir = path.join(isoLocalAppData, 'harness-manager');
  // Point isolated test config at an unreachable local HTTPS endpoint so CLI tests never query live GitHub
  // or trigger any remote-registry install even if live registry.json changes.
  for (const d of [isoHome, isoAppData, isoXdgCache, isoConfigDir, isoLocalCfgDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  for (const d of [isoConfigDir, isoLocalCfgDir]) {
    fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify({ registryUrl: 'https://127.0.0.1:1/registry.json' }), 'utf8');
  }
  // Strip any case-variant PATH / home / config env keys (e.g. Windows `Path`) and restrict PATH
  // strictly to Node's own directory so CLI subprocess tests never probe real user configs or host binaries.
  const isoEnv = {};
  const isolatedKeys = new Set([
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'XDG_CONFIG_HOME',
    'XDG_CACHE_HOME',
    'PATH',
    'HM_CONFIG_DIR',
  ]);
  for (const [k, v] of Object.entries(process.env)) {
    if (!isolatedKeys.has(k.toUpperCase())) {
      isoEnv[k] = v;
    }
  }
  isoEnv.HOME = isoHome;
  isoEnv.USERPROFILE = isoHome;
  isoEnv.APPDATA = isoAppData;
  isoEnv.LOCALAPPDATA = isoLocalAppData;
  isoEnv.XDG_CONFIG_HOME = isoXdgConfig;
  isoEnv.XDG_CACHE_HOME = isoXdgCache;
  isoEnv.PATH = path.dirname(process.execPath);
  try {
    const verOut = execFileSync(process.execPath, [HM_BIN, '--version'], { encoding: 'utf8', env: isoEnv }).trim();
    assert.equal(verOut, `hm v${getAppVersion()}`);

    assert.throws(
      () => execFileSync(process.execPath, [HM_BIN, 'clean', '--theme', '--help'], { stdio: 'pipe', env: isoEnv }),
      (err) => err.status === 2
    );

    assert.throws(
      () => execFileSync(process.execPath, [HM_BIN, 'discover', '--limit', '--help'], { stdio: 'pipe', env: isoEnv }),
      (err) => err.status === 2
    );

    const lspJson = execFileSync(process.execPath, [HM_BIN, 'discover', 'lsp', '--limit', '3', '--json'], { encoding: 'utf8', env: isoEnv });
    const parsedLsps = JSON.parse(lspJson);
    assert.equal(parsedLsps.length, 3);
    assert.ok(parsedLsps.every((it) => it.discoverKind === 'lsp'));

    const ecoLspOut = execFileSync(process.execPath, [HM_BIN, '--json', 'lsp'], { encoding: 'utf8', env: isoEnv });
    assert.ok(Array.isArray(JSON.parse(ecoLspOut)));

    assert.throws(
      () => execFileSync(process.execPath, [HM_BIN, 'install', 'context7', '--no-desktop'], { stdio: 'pipe', env: isoEnv }),
      (err) => err.status === 1 && /Ambiguous ID/i.test(String(err.stderr || ''))
    );
  } finally {
    fs.rmSync(isoTmp, { recursive: true, force: true });
  }
});

test('tui: unified Installed tab, universal filter/sort bars, hitMaps, and exact bounds across all platform tabs', () => {
  const tabCount = IS_WIN ? 5 : 4;
  const baseState = {
    tab: 0,
    selected: Array(tabCount).fill(0),
    selectedKey: Array(tabCount).fill(null),
    loading: false,
    busy: false,
    spinIdx: 0,
    statusMessage: '',
    notice: null,
    harnesses: [
      {
        id: 'claude',
        name: 'Claude Code',
        vendor: 'Anthropic',
        category: 'CLI Agent',
        installed: true,
        inPath: true,
        installedVersion: '2.1.337',
        latestVersion: '2.1.337',
        updateStatus: 'up-to-date',
        source: 'native (~/.local/bin)',
        activePath: 'C:\\Users\\test\\.local\\bin\\claude.exe',
        arch: 'arm64',
        hostArch: 'arm64',
        archMismatch: false,
        archLabel: 'arm64',
        sizeBytes: 120000000,
        dataBytes: 4000000,
        cacheBytes: 500000,
        runtime: { running: true, pidCount: 1, ramBytes: 150000000 },
        duplicates: [],
        updateAction: { label: 'claude update', cmd: 'claude', args: ['update'] },
      },
      {
        id: 'herdr',
        name: 'Herdr TUI',
        vendor: 'Herdr',
        category: 'Agent TUI',
        installed: true,
        inPath: true,
        installedVersion: '0.9.5',
        latestVersion: '0.9.6',
        updateStatus: 'outdated',
        source: 'binary on PATH',
        activePath: 'C:\\Users\\test\\.local\\bin\\herdr.exe',
        arch: 'x64',
        hostArch: 'arm64',
        archMismatch: true,
        archLabel: 'x64≠arm64',
        sizeBytes: 18000000,
        dataBytes: 100000,
        cacheBytes: 0,
        duplicates: [],
        updateAction: { label: 'herdr update', cmd: 'herdr', args: ['update'] },
      },
    ],
    artifacts: [],
    wslInfo: { available: true, distros: [{ name: 'Ubuntu', state: 'Stopped', version: '2' }] },
    wslScans: new Map(),
    detectDesktopApps: true,
    desktopInfo: {
      apps: [],
      installed: [
        {
          id: 'claude-desktop',
          name: 'Claude Desktop',
          vendor: 'Anthropic',
          category: 'Desktop App',
          version: '1.2.3',
          source: 'MSIX / Store',
          installPath: 'C:\\Program Files\\WindowsApps\\Claude',
          arch: 'arm64',
          hostArch: 'arm64',
          archMismatch: false,
          archLabel: 'arm64',
          harnessId: 'claude',
        },
      ],
      appxAvailable: true,
    },
    processInfo: { available: true, wslVm: { running: false, ramBytes: 0 }, totalAiRamBytes: 150000000, activeProcesses: [] },
    ecosystem: {
      configs: [{ id: 'claude', name: 'Claude Code', configured: true, files: ['~/.claude.json'], primaryPath: '~/.claude.json' }],
      mcpServers: [{ name: 'context7', source: 'Claude Code', transport: 'stdio', target: 'npx', configPath: '~/.claude.json', broken: false, sharedCount: 1 }],
      skills: [{ id: 'tdd', name: 'test-driven-development', description: 'Write tests first', path: '~/.agents/skills/tdd/SKILL.md', paths: ['~/.agents/skills/tdd/SKILL.md'], scopes: ['Universal'] }],
      lsps: [{ id: 'lsp-rust-analyzer', name: 'rust-analyzer', command: 'rust-analyzer', language: 'Rust', source: 'off PATH (bin)', inPath: false, path: '~/.cargo/bin/rust-analyzer.exe', configuredIn: [] }],
    },
    discoverLimit: 10,
    discoverHideInstalled: false,
    tabFilter: { installed: 'all', discover: 'all', doctor: 'all', wsl: 'all', ecosystem: 'all' },
    tabSort: { installed: 'default', discover: 'popular', doctor: 'severity', wsl: 'default', ecosystem: 'type' },
    inspectorScroll: 0,
    filter: '',
    filtering: false,
    modal: null,
    textModal: null,
    confirm: null,
    picker: null,
    actionMenu: null,
    showHelp: false,
  };

  // Verify unified Installed list combines CLI, TUI, and Desktop APP with distinct itemKinds
  const unified = getInstalledUnifiedList(baseState);
  assert.deepEqual(unified.map((x) => x.itemKind), ['cli', 'tui', 'app']);

  for (const mode of ['nerd', 'unicode']) {
    setIconMode(mode);
    for (const [cols, rows] of [[114, 24], [80, 24]]) {
      for (let tab = 0; tab < tabCount; tab++) {
        const hitMap = {};
        const frame = renderFrame({ ...baseState, tab }, cols, rows, hitMap);
        const lines = frame.split('\n');
        assert.ok(lines.length <= rows, `Height overflow tab=${tab} ${cols}x${rows}`);
        for (const l of lines) {
          assert.ok(visibleLength(l) <= cols, `Width overflow tab=${tab} ${cols}x${rows}: ${visibleLength(l)}`);
        }
        // Universal filter pills & sort pill populated on every tab (3-pane Discover populates all 8 categories in rail!)
        assert.ok(Array.isArray(hitMap.filterPills) && hitMap.filterPills.length > 0, `Missing filterPills on tab=${tab}`);
        assert.ok(hitMap.sortPill && hitMap.sortPill.row === 4, `Missing sortPill on tab=${tab}`);
        if (tab === 0) {
          assert.ok(hitMap.rows.length === 3 && hitMap.rows[0].row === 7, 'Unified Installed rows should start at Row 7');
        }
        if (tab === 1 && cols >= 108) {
          assert.equal(hitMap.filterPills.length, 8, '3-pane Discover rail must expose all 8 categories');
          assert.ok(hitMap.discoverHideBtn && hitMap.discoverLimitBtn, '3-pane Discover rail must expose Hide and Limit buttons');
        }
      }
      // Check Confirm, TextModal, Theme Selector, Live RAM Modal, Help, self-update chip, and error notice
      for (const extra of [
        { confirm: { title: 'Test', lines: ['Line 1'], selected: 0 } },
        { textModal: { title: 'Release Notes', subtitle: 'v2.1.337', lines: ['Fixed bug 1', 'Added feature 2'], scrollOffset: 0, url: 'https://example.com' } },
        { themeModal: { themes: listThemes(), selected: 1, originalThemeId: 'copper-slate' } },
        { psModal: true },
        { selfUpdate: { currentVersion: '2.0.0', latestVersion: '2.1.0', updateAvailable: true, isGitCheckout: true } },
        { showHelp: true },
        { notice: { level: 'error', text: 'Failed to remove agy.exe.old: EBUSY resource busy or locked' } },
      ]) {
        const extraHitMap = {};
        const frame = renderFrame({ ...baseState, ...extra }, cols, rows, extraHitMap);
        const lines = frame.split('\n');
        assert.ok(lines.length <= rows);
        for (const l of lines) assert.ok(visibleLength(l) <= cols);
        if (extra.selfUpdate) {
          assert.ok(extraHitMap.selfUpdateBtn && extraHitMap.selfUpdateBtn.row === 1, 'Expected clickable self-update chip');
        }
      }
    }
  }
});

test('ansi: timer glyph widths, setColorEnabled toggle, and OSC-8 hyperlink safety/truncation', () => {
  // Default-text vs VS16 vs default-emoji timer symbols
  assert.equal(visibleLength('⏱'), 1);
  assert.equal(visibleLength('⏲'), 1);
  assert.equal(visibleLength('⏱\uFE0F'), 2);
  assert.equal(visibleLength('⏳'), 2);

  // Runtime color toggle & restoration
  try {
    assert.equal(setColorEnabled(true), true);
    assert.ok(c.red('hello').includes('\x1b['));
    assert.equal(setColorEnabled(false), false);
    assert.equal(isColorEnabled(), false);
    assert.equal(c.red('hello'), 'hello');
    assert.equal(c.bold('hello'), 'hello');
    assert.equal(c.reset, '');
  } finally {
    const restored = setColorEnabled(null);
    assert.equal(restored, !(process.env.NO_COLOR && process.env.NO_COLOR.length > 0));
  }

  // OSC-8 hyperlinks: allow https://, reject javascript:/file:, strip control chars
  const link = formatOsc8Link('Docs', 'https://example.com/docs', { enabled: true });
  assert.equal(link, '\x1b]8;;https://example.com/docs\x07Docs\x1b]8;;\x07');
  assert.equal(visibleLength(link), 4);
  assert.equal(formatOsc8Link('XSS', 'javascript:alert(1)', { enabled: true }), 'XSS');
  assert.equal(formatOsc8Link('Local', 'file:///etc/passwd', { enabled: true }), 'Local');
  const sanitized = formatOsc8Link(
    'Hi\x07\x1b[31mThere\x1b]8;;https://evil.example\x07\x00',
    'https://example.com/\x07path\x1b',
    { enabled: true }
  );
  assert.equal(sanitized, '\x1b]8;;https://example.com/path\x07HiThere\x1b]8;;\x07');

  // truncateVisible must safely close open OSC-8 links before emitting ellipsis
  const longLink = formatOsc8Link('abcdefghij', 'https://example.com/long', { enabled: true });
  const truncLink = truncateVisible(longLink, 5);
  assert.equal(visibleLength(truncLink), 5);
  assert.equal(stripAnsi(truncLink), 'abcd…');
  assert.ok(truncLink.includes('\x1b]8;;\x07…'), 'Expected OSC-8 closing sequence immediately before ellipsis');
});

test('registry: per-URL hashed atomic cache, parseSafeSkillRepo, resolveRegistryInstallAction, status, and diffs', () => {
  // Skill repo slug validation & canonical GitHub URL resolution
  for (const bad of ['../evil', 'a/..', '-bad/repo', 'owner/repo/extra']) {
    assert.equal(parseSafeSkillRepo(bad), null, `Expected parseSafeSkillRepo to reject "${bad}"`);
  }
  const parsed = parseSafeSkillRepo('owner/repo');
  assert.deepEqual(parsed, {
    owner: 'owner',
    repo: 'repo',
    slug: 'owner/repo',
    url: 'https://github.com/owner/repo',
  });
  const skillAct = resolveRegistryInstallAction({ id: 'skill-demo', skillRepo: 'owner/repo' }, 'skill');
  assert.equal(skillAct.cmd, 'npx');
  assert.ok(skillAct.args.includes('https://github.com/owner/repo'));
  const badSkillAct = resolveRegistryInstallAction({ id: 'skill-bad', skillRepo: '../evil' }, 'skill');
  assert.equal(badSkillAct.cmd, null);

  // Per-URL hashed atomic cache files under <tmp>/registry-cache/
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-reg-cache-'));
  try {
    const urlA = 'https://example.com/registry-a.json';
    const urlB = 'https://example.com/registry-b.json';
    const payloadA = {
      schemaVersion: 2,
      updatedAt: '2026-12-01',
      utilities: [{ id: 'util-alpha', name: 'Alpha Util', description: 'First' }],
    };
    const payloadB = {
      schemaVersion: 2,
      updatedAt: '2026-12-02',
      utilities: [{ id: 'util-beta', name: 'Beta Util', description: 'Second' }],
    };

    assert.equal(writeCachedRemoteRegistry(payloadA, urlA, 1700000001000, tmp), true);
    assert.equal(writeCachedRemoteRegistry(payloadB, urlB, 1700000002000, tmp), true);

    const cacheSubdir = path.join(tmp, 'registry-cache');
    const fileA = getRegistryCacheFilePath(urlA, tmp);
    const fileB = getRegistryCacheFilePath(urlB, tmp);
    assert.notEqual(fileA, fileB);
    assert.equal(path.dirname(fileA), cacheSubdir);
    assert.equal(path.dirname(fileB), cacheSubdir);
    assert.equal(fs.existsSync(fileA), true);
    assert.equal(fs.existsSync(fileB), true);
    const filesInCache = fs.readdirSync(cacheSubdir);
    assert.equal(filesInCache.some((f) => f.endsWith('.tmp')), false, 'Atomic rename should leave no .tmp files');

    const readA = readCachedRemoteRegistry(urlA, tmp);
    const readB = readCachedRemoteRegistry(urlB, tmp);
    assert.equal(readA?.data.utilities[0]?.id, 'util-alpha');
    assert.equal(readB?.data.utilities[0]?.id, 'util-beta');

    // getRegistryStatus reports accurate source, cacheFile, timestamps, and merged counts
    const bundled = loadBundledRegistry();
    const statusA = getRegistryStatus({ registryUrl: urlA, cacheDir: tmp });
    assert.equal(statusA.source, 'remote-cached');
    assert.equal(statusA.registryUrl, urlA);
    assert.equal(statusA.cacheFile, fileA);
    assert.equal(statusA.fetchedAt, 1700000001000);
    assert.equal(typeof statusA.cacheAgeMs, 'number');
    assert.equal(statusA.counts.utilities, bundled.utilities.length + 1);

    const statusUncached = getRegistryStatus({ registryUrl: 'https://example.com/uncached.json', cacheDir: tmp });
    assert.equal(statusUncached.source, 'bundled');
    assert.equal(statusUncached.fetchedAt, null);
    assert.equal(statusUncached.cacheAgeMs, null);
    assert.equal(statusUncached.counts.utilities, bundled.utilities.length);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // diffRegistries accurately reports added, updated, and removed entries across categories
  const beforeReg = {
    apps: [{ id: 'app-stay', name: 'Stay' }, { id: 'app-old', name: 'Old' }],
    utilities: [{ id: 'util-mod', name: 'Mod', description: 'v1' }],
    mcps: [],
    skills: [],
    lsps: [],
    harnesses: [],
  };
  const afterReg = {
    apps: [{ id: 'app-stay', name: 'Stay' }],
    utilities: [{ id: 'util-mod', name: 'Mod', description: 'v2' }],
    mcps: [{ id: 'mcp-new', name: 'New MCP' }],
    skills: [],
    lsps: [],
    harnesses: [],
  };
  const diff = diffRegistries(beforeReg, afterReg);
  assert.equal(diff.changed, true);
  assert.equal(diff.added, 1);
  assert.equal(diff.updated, 1);
  assert.equal(diff.removed, 1);
  assert.deepEqual(diff.byCategory.mcps.added, ['mcp-new']);
  assert.deepEqual(diff.byCategory.utilities.updated, ['util-mod']);
  assert.deepEqual(diff.byCategory.apps.removed, ['app-old']);
  assert.equal(diff.beforeCounts.total, 3);
  assert.equal(diff.afterCounts.total, 3);
  assert.equal(diffRegistries(beforeReg, beforeReg).changed, false);
});

test('ecosystem: malformed MCP commands, LSP flag redaction & workspace-relative status, MCP sync matrix, and rules scan', () => {
  // 1. extractJsonMcpServers validates required targets per transport without throwing
  const parsedMcps = extractJsonMcpServers(
    {
      mcpServers: {
        nullCmd: { command: null },
        missingCmd: {},
        localNullCmd: { type: 'local', command: null },
        numCmd: { command: 123 },
        emptyArr: { command: [] },
        nullArr: { command: [null] },
        remoteEmptyUrl: { type: 'http', url: '' },
        remoteMissingUrl: { type: 'sse' },
        remoteTypeMissingUrl: { type: 'remote', url: '   ' },
        validRemote: { url: 'https://mcp.example.com/sse' },
      },
    },
    'Claude Code',
    '/synthetic/config.json',
    { pathEnv: '' }
  );
  assert.equal(parsedMcps.length, 10);
  for (const missingName of ['nullCmd', 'missingCmd', 'localNullCmd']) {
    const entry = parsedMcps.find((m) => m.name === missingName);
    assert.ok(entry, `Expected entry for ${missingName}`);
    assert.equal(entry.command, null);
    assert.equal(entry.commandMissing, true);
    assert.equal(entry.urlMissing, false);
    assert.equal(entry.broken, true);
    assert.equal(entry.status, 'broken');
  }
  for (const badName of ['numCmd', 'emptyArr', 'nullArr']) {
    const entry = parsedMcps.find((m) => m.name === badName);
    assert.ok(entry, `Expected entry for ${badName}`);
    assert.equal(entry.malformedCommand, true);
    assert.equal(entry.commandMissing, true);
    assert.equal(entry.broken, true);
    assert.equal(entry.status, 'broken');
    assert.equal(entry.target, '(invalid command)');
  }
  for (const missingUrlName of ['remoteEmptyUrl', 'remoteMissingUrl', 'remoteTypeMissingUrl']) {
    const entry = parsedMcps.find((m) => m.name === missingUrlName);
    assert.ok(entry, `Expected entry for ${missingUrlName}`);
    assert.equal(entry.url, null);
    assert.equal(entry.urlMissing, true);
    assert.equal(entry.commandMissing, false);
    assert.equal(entry.broken, true);
    assert.equal(entry.status, 'broken');
  }
  const validRemote = parsedMcps.find((m) => m.name === 'validRemote');
  assert.equal(validRemote?.broken, false);
  assert.equal(validRemote?.urlMissing, false);
  assert.equal(validRemote?.status, 'ok');

  // 2. scanLsps redacts space-separated --flag value, preserves valid paths with spaces, and marks workspace-relative
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-eco-hard-'));
  try {
    const spaceDir = path.join(tmp, 'Tool Suite');
    fs.mkdirSync(spaceDir, { recursive: true });
    const spaceBin = path.join(spaceDir, IS_WIN ? 'space-lsp.exe' : 'space-lsp');
    fs.writeFileSync(spaceBin, 'stub');
    if (!IS_WIN) fs.chmodSync(spaceBin, 0o755);

    const ocCfg = path.join(tmp, 'opencode.json');
    fs.writeFileSync(
      ocCfg,
      JSON.stringify({
        lsp: {
          flagArr: { command: ['server --token REDACTED_PLACEHOLDER'] },
          flagStr: { command: 'server --token dummy-val' },
          validSpaced: { command: [spaceBin, '--stdio'] },
          wsLocal: { command: ['./node_modules/.bin/tsserver', '--stdio'] },
        },
      }),
      'utf8'
    );

    const lsps = scanLsps({
      pathEnv: tmp,
      homeDir: tmp,
      opencodeConfigPath: ocCfg,
      registry: { lsps: [] },
    });

    const flagArr = lsps.find((l) => l.language === 'flagArr');
    assert.ok(flagArr);
    assert.equal(flagArr.broken, true);
    assert.equal(flagArr.unparsedCommand, true);
    assert.equal(flagArr.command, '(unparsed command)');
    assert.equal(flagArr.command.includes('REDACTED_PLACEHOLDER'), false);
    assert.equal(flagArr.name.includes('REDACTED_PLACEHOLDER'), false);

    const flagStr = lsps.find((l) => l.language === 'flagStr');
    assert.ok(flagStr);
    assert.equal(flagStr.broken, true);
    assert.equal(flagStr.unparsedCommand, true);
    assert.equal(flagStr.command, '(unparsed command)');
    assert.equal(flagStr.command.includes('dummy-val'), false);

    const validSpaced = lsps.find((l) => l.language === 'validSpaced');
    assert.ok(validSpaced);
    assert.equal(validSpaced.broken, false);
    assert.equal(validSpaced.status, 'ok');
    assert.equal(validSpaced.command, spaceBin);

    const wsLocal = lsps.find((l) => l.language === 'wsLocal');
    assert.ok(wsLocal);
    assert.equal(wsLocal.workspaceRelative, true);
    assert.equal(wsLocal.broken, false);
    assert.equal(wsLocal.status, 'workspace-relative');
    assert.equal(wsLocal.command, './node_modules/.bin/tsserver');
    assert.equal(wsLocal.path, null, 'workspace-relative LSP path must stay null and distinct from configPath');
    assert.equal(wsLocal.configPath, ocCfg);

    const wsPreview = previewEcosystemItem({ kind: 'lsp', name: wsLocal.name, path: wsLocal.path, lsp: wsLocal });
    assert.equal(wsPreview.ok, true);
    const wsPreviewText = wsPreview.lines.join('\n');
    assert.ok(
      wsPreviewText.includes(`Status:       workspace-relative (configured in ${ocCfg})`),
      `Expected workspace-relative status line, got:\n${wsPreviewText}`
    );
    assert.equal(wsPreviewText.includes('Installed (off PATH)'), false);

    // 3. scanRulesFiles detects synthetic global & workspace rules metadata without reading auth files
    const synthHome = path.join(tmp, 'home');
    const synthCwd = path.join(tmp, 'workspace');
    fs.mkdirSync(path.join(synthHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(synthHome, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(synthHome, '.hermes'), { recursive: true });
    fs.mkdirSync(synthCwd, { recursive: true });

    fs.writeFileSync(path.join(synthHome, '.claude', 'CLAUDE.md'), '# Global Claude Rules\n', 'utf8');
    fs.writeFileSync(path.join(synthHome, '.codex', 'AGENTS.md'), '# Global Codex Rules\n', 'utf8');
    fs.writeFileSync(path.join(synthHome, '.hermes', 'SOUL.md'), '# Hermes Soul\n', 'utf8');
    fs.writeFileSync(path.join(synthCwd, 'AGENTS.md'), '# Workspace Rules\n', 'utf8');
    // Synthetic auth files must never be returned by scanRulesFiles
    fs.writeFileSync(path.join(synthHome, '.claude', '.credentials.json'), '{"placeholder":"dummy-val"}', 'utf8');
    fs.writeFileSync(path.join(synthHome, '.codex', 'auth.json'), '{"placeholder":"dummy-val"}', 'utf8');

    const rules = scanRulesFiles({ homeDir: synthHome, cwd: synthCwd });
    const ruleIds = new Set(rules.map((r) => r.id));
    assert.equal(rules.length, 4);
    assert.ok(ruleIds.has('rule-global-claude'));
    assert.ok(ruleIds.has('rule-global-codex'));
    assert.ok(ruleIds.has('rule-global-hermes-soul'));
    assert.ok(ruleIds.has('rule-workspace-agents'));
    for (const r of rules) {
      assert.ok(r.sizeBytes > 0);
      assert.equal(typeof r.modifiedAt, 'string');
      assert.equal(r.path.includes('auth.json') || r.path.includes('.credentials.json'), false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 4. groupMcpServers computes harnesses & missingHarnesses Sync Matrix accurately
  const groups = groupMcpServers(
    [
      { name: 'context7', source: 'Claude Code', transport: 'stdio', broken: false },
      { name: 'context7', source: 'Codex CLI', transport: 'stdio', broken: false },
      { name: 'mcp-github', source: 'Claude Code', transport: 'stdio', broken: false },
      { name: 'github-mcp', source: 'OpenCode', transport: 'http', broken: false },
    ],
    ['claude', 'codex', 'opencode', 'gemini']
  );
  const ctx7 = groups.find((g) => g.canonicalName === 'context7');
  assert.ok(ctx7);
  assert.deepEqual(ctx7.harnesses, ['claude', 'codex']);
  assert.deepEqual(ctx7.missingHarnesses, ['opencode', 'gemini']);
  assert.equal(ctx7.status, 'ok');
  assert.equal(ctx7.hasIssues, false);

  const gh = groups.find((g) => g.canonicalName === 'github');
  assert.ok(gh);
  assert.deepEqual(gh.harnesses, ['claude', 'opencode']);
  assert.deepEqual(gh.missingHarnesses, ['codex', 'gemini']);
  assert.equal(gh.transport, 'mixed');
  assert.equal(gh.transportMismatch, true);
  assert.equal(gh.status, 'mismatch');
  assert.equal(gh.hasIssues, true);
});

test('ecosystem: auth/config preview redaction, Gemini-only Antigravity guard, and Claude Desktop sync matrix', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-eco-r1-'));
  try {
    const homeDir = path.join(tmp, 'home');
    const appDataDir = path.join(tmp, 'appdata');
    const localAppDataDir = path.join(tmp, 'localappdata');
    const hermesDir = IS_WIN ? path.join(localAppDataDir, 'hermes') : path.join(homeDir, '.hermes');
    const claudeDesktopDir = IS_WIN
      ? path.join(appDataDir, 'Claude')
      : process.platform === 'darwin'
        ? path.join(homeDir, 'Library', 'Application Support', 'Claude')
        : path.join(homeDir, '.config', 'Claude');

    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.gemini'), { recursive: true });
    fs.mkdirSync(hermesDir, { recursive: true });
    fs.mkdirSync(claudeDesktopDir, { recursive: true });

    // 1. Auth file detection & Claude credentials-only primaryIsAuth + redacted preview
    assert.equal(isProtectedAuthFile(path.join(homeDir, '.claude', '.credentials.json')), true);
    assert.equal(isProtectedAuthFile(path.join(homeDir, '.codex', 'auth.json')), true);
    assert.equal(isProtectedAuthFile(path.join(homeDir, '.gemini', 'oauth_creds.json')), true);
    assert.equal(isProtectedAuthFile(path.join(homeDir, 'credentials.json')), true);
    assert.equal(isProtectedAuthFile(path.join(homeDir, '.env')), true);
    assert.equal(isProtectedAuthFile(path.join(homeDir, '.codex', 'config.toml')), false);
    assert.equal(isProtectedAuthFile(path.join(hermesDir, 'config.yaml')), false);

    const claudeCreds = path.join(homeDir, '.claude', '.credentials.json');
    fs.writeFileSync(
      claudeCreds,
      JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-SUPER-SECRET-TOKEN' } }),
      'utf8'
    );

    // Gemini-only machine: ~/.gemini/oauth_creds.json + settings.json exist, NO ~/.gemini/antigravity*
    fs.writeFileSync(path.join(homeDir, '.gemini', 'settings.json'), JSON.stringify({ theme: 'dark' }), 'utf8');
    fs.writeFileSync(
      path.join(homeDir, '.gemini', 'oauth_creds.json'),
      JSON.stringify({ refresh_token: 'gemini-super-secret-refresh' }),
      'utf8'
    );

    // Codex config.toml with http_headers secret & Hermes config.yaml with env secret
    const codexToml = path.join(homeDir, '.codex', 'config.toml');
    fs.writeFileSync(
      codexToml,
      [
        'model = "o3"',
        'approval_policy = "on-request"',
        '',
        '[mcp_servers.context7]',
        'command = "npx"',
        '',
        '[mcp_servers.private_api]',
        'url = "https://api.example.com/mcp"',
        '',
        '[mcp_servers.private_api.http_headers]',
        'X-Service-Key = "codex-super-secret-header-999"',
      ].join('\n'),
      'utf8'
    );

    const hermesYaml = path.join(hermesDir, 'config.yaml');
    fs.writeFileSync(
      hermesYaml,
      [
        'model:',
        '  default: claude-sonnet-4',
        'mcp_servers:',
        '  github:',
        '    command: "gh-mcp"',
        '    env:',
        '      GITHUB_TOKEN: "hermes-super-secret-env-888"',
        '      url: "https://env-nested-url-should-not-leak.example.com"',
        '  docs:',
        '    url: https://docs.example.com/mcp',
      ].join('\n'),
      'utf8'
    );

    // Claude Desktop exists with empty MCP config (no context7)
    fs.writeFileSync(path.join(claudeDesktopDir, 'claude_desktop_config.json'), JSON.stringify({ mcpServers: {} }), 'utf8');

    const eco = scanEcosystem({
      homeDir,
      appDataDir,
      localAppDataDir,
      pathEnv: '',
      cwd: tmp,
      registry: { lsps: [] },
    });

    // Claude has only .credentials.json -> primaryIsAuth: true, preview must be protected & never leak secret
    const claudeCfg = eco.configs.find((c) => c.id === 'claude');
    assert.ok(claudeCfg);
    assert.equal(claudeCfg.configured, true);
    assert.equal(claudeCfg.hasAuth, true);
    assert.equal(claudeCfg.hasConfig, false);
    assert.equal(claudeCfg.primaryPath, claudeCreds);
    assert.equal(claudeCfg.primaryIsAuth, true);

    const credPreview = previewEcosystemItem({
      kind: 'config',
      name: claudeCfg.name,
      path: claudeCfg.primaryPath,
      config: claudeCfg,
    });
    assert.equal(credPreview.ok, true);
    assert.equal(credPreview.protected, true);
    assert.equal(credPreview.lines.join('\n').includes('sk-ant-oat01-SUPER-SECRET-TOKEN'), false);

    // Even a non-auth filename with explicit isAuth: true must produce a protected preview
    const customAuthFile = path.join(tmp, 'session-state.txt');
    fs.writeFileSync(customAuthFile, 'RAW_SECRET_PAYLOAD_12345', 'utf8');
    const explicitAuthPreview = previewEcosystemItem({
      kind: 'config',
      name: 'Custom Tool',
      path: customAuthFile,
      isAuth: true,
    });
    assert.equal(explicitAuthPreview.ok, true);
    assert.equal(explicitAuthPreview.protected, true);
    assert.equal(explicitAuthPreview.lines.join('\n').includes('RAW_SECRET_PAYLOAD_12345'), false);

    // 2. Codex TOML & Hermes YAML previews render strict allowlisted summaries with zero raw secrets
    const codexPreview = previewEcosystemItem({ kind: 'config', name: 'OpenAI Codex', path: codexToml });
    assert.equal(codexPreview.ok, true);
    assert.equal(codexPreview.protected, false);
    const codexText = codexPreview.lines.join('\n');
    assert.ok(codexText.includes('context7 (stdio)'));
    assert.ok(codexText.includes('private_api (http)'));
    assert.ok(codexText.includes('mcp_servers'));
    assert.equal(codexText.includes('codex-super-secret-header-999'), false);
    assert.equal(codexText.includes('X-Service-Key'), false);

    const hermesPreview = previewEcosystemItem({ kind: 'config', name: 'Hermes Agent', path: hermesYaml });
    assert.equal(hermesPreview.ok, true);
    assert.equal(hermesPreview.protected, false);
    const hermesText = hermesPreview.lines.join('\n');
    assert.ok(hermesText.includes('github (stdio)'));
    assert.ok(hermesText.includes('docs (http)'));
    assert.ok(hermesText.includes('mcp_servers'));
    assert.equal(hermesText.includes('hermes-super-secret-env-888'), false);
    assert.equal(hermesText.includes('GITHUB_TOKEN'), false);
    assert.equal(hermesText.includes('env-nested-url-should-not-leak'), false);

    // 4. Gemini-only machine must NOT infer Antigravity installation from ~/.gemini/oauth_creds.json alone
    const geminiCfg = eco.configs.find((c) => c.id === 'gemini');
    const agyCfg = eco.configs.find((c) => c.id === 'agy');
    assert.equal(geminiCfg?.configured, true);
    assert.equal(geminiCfg?.hasAuth, true);
    assert.equal(agyCfg?.configured, false);
    assert.equal(agyCfg?.hasAuth, false);
    assert.equal(agyCfg?.hasConfig, false);
    assert.deepEqual(agyCfg?.files, []);

    // 5. Default installedForMatrix includes claude-desktop when claude_desktop_config.json exists
    const ctx7Group = eco.mcpGroups.find((g) => g.canonicalName === 'context7');
    assert.ok(ctx7Group, 'Expected context7 group from Codex config.toml');
    assert.ok(ctx7Group.missingHarnesses.includes('claude-desktop'), 'Expected claude-desktop in missingHarnesses');
    assert.equal(ctx7Group.missingHarnesses.includes('agy'), false, 'Uninstalled agy must not appear in missingHarnesses');

    // Adding a non-auth Claude config prefers it over .credentials.json and clears primaryIsAuth;
    // adding ~/.gemini/antigravity allows Antigravity to recognize shared ~/.gemini/oauth_creds.json
    fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: {} }), 'utf8');
    fs.mkdirSync(path.join(homeDir, '.gemini', 'antigravity'), { recursive: true });
    const eco2 = scanEcosystem({
      homeDir,
      appDataDir,
      localAppDataDir,
      pathEnv: '',
      cwd: tmp,
      registry: { lsps: [] },
    });
    const claudeCfg2 = eco2.configs.find((c) => c.id === 'claude');
    assert.equal(claudeCfg2?.primaryPath, path.join(homeDir, '.claude.json'));
    assert.equal(claudeCfg2?.primaryIsAuth, false);
    const agyCfg2 = eco2.configs.find((c) => c.id === 'agy');
    assert.equal(agyCfg2?.configured, true);
    assert.equal(agyCfg2?.hasConfig, true);
    assert.equal(agyCfg2?.hasAuth, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ecosystem: YAML comment URL redaction, symlink preview protection, Gemini httpUrl, env.PATH lookup, and POSIX exec check', () => {
  // 1. YAML quoted scalars with trailing # comments unquote cleanly and sanitizeDisplayUrl never leaks raw URLs
  const yamlWithComments = [
    'mcp_servers:',
    '  quoted_double:',
    '    url: "https://example.test/mcp?key=placeholder" # local',
    '  quoted_single:',
    "    url: 'https://example.test/sse?mode=placeholder#frag' # comment",
    '  escaped_cmd:',
    '    command: "my\\"cmd" # trailing comment',
    '  single_escaped_cmd:',
    "    command: 'my''cmd' # trailing comment",
  ].join('\n');
  const yamlServers = parseYamlMcpServers(yamlWithComments);
  assert.equal(yamlServers.length, 4);
  const qDouble = yamlServers.find((s) => s.name === 'quoted_double');
  const qSingle = yamlServers.find((s) => s.name === 'quoted_single');
  assert.equal(qDouble?.url, 'https://example.test/mcp?key=placeholder');
  assert.equal(qSingle?.url, 'https://example.test/sse?mode=placeholder#frag');
  assert.equal(yamlServers.find((s) => s.name === 'escaped_cmd')?.command, 'my"cmd');
  assert.equal(yamlServers.find((s) => s.name === 'single_escaped_cmd')?.command, "my'cmd");

  const sanitizedDouble = sanitizeDisplayUrl(qDouble.url);
  assert.equal(sanitizedDouble, 'https://example.test/mcp?key=REDACTED');
  assert.equal(sanitizedDouble.includes('placeholder'), false);
  assert.equal(sanitizeDisplayUrl(qSingle.url), 'https://example.test/sse?mode=REDACTED');
  assert.equal(sanitizeDisplayUrl('"https://example.test/mcp?key=placeholder"'), '(redacted URL)');
  assert.equal(sanitizeDisplayUrl('ftp://user:dummy-val@example.test/mcp'), '(redacted URL)');
  assert.equal(sanitizeDisplayUrl('https://bad host/mcp?key=placeholder'), '(redacted URL)');
  assert.equal(sanitizeDisplayUrl('user:dummy-val@example.test/mcp'), '(redacted URL)');
  assert.equal(sanitizeDisplayUrl('https://example.test/mcp?bare_placeholder#frag'), 'https://example.test/mcp?REDACTED');

  // 2. Gemini httpUrl & endpoint entries classify as http with status ok and redacted query
  const geminiMcps = extractJsonMcpServers(
    {
      mcpServers: {
        geminiStream: { httpUrl: 'https://example.test/stream?key=placeholder' },
        endpointSrv: { endpoint: 'https://example.test/rpc' },
      },
    },
    'Gemini CLI',
    '/synthetic/gemini-settings.json',
    { pathEnv: '' }
  );
  const gStream = geminiMcps.find((m) => m.name === 'geminiStream');
  assert.ok(gStream);
  assert.equal(gStream.transport, 'http');
  assert.equal(gStream.status, 'ok');
  assert.equal(gStream.broken, false);
  assert.equal(gStream.commandMissing, false);
  assert.equal(gStream.urlMissing, false);
  assert.equal(gStream.url, 'https://example.test/stream?key=REDACTED');
  assert.equal(gStream.url.includes('placeholder'), false);

  const epSrv = geminiMcps.find((m) => m.name === 'endpointSrv');
  assert.equal(epSrv?.transport, 'http');
  assert.equal(epSrv?.status, 'ok');
  assert.equal(epSrv?.broken, false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-eco-r2-'));
  try {
    // 3. MCP server env.PATH resolves binary for that server only without leaking env
    const customBinDir = path.join(tmp, 'custom-bin');
    fs.mkdirSync(customBinDir, { recursive: true });
    const fakeBin = path.join(customBinDir, IS_WIN ? 'custom-mcp-bin.exe' : 'custom-mcp-bin');
    fs.writeFileSync(fakeBin, 'stub', 'utf8');
    if (!IS_WIN) fs.chmodSync(fakeBin, 0o755);

    const nonExecFile = path.join(tmp, 'non-exec-mcp');
    fs.writeFileSync(nonExecFile, 'stub', 'utf8');
    if (!IS_WIN) fs.chmodSync(nonExecFile, 0o644);

    const envPathMcps = extractJsonMcpServers(
      {
        mcpServers: {
          withEnvPath: {
            command: 'custom-mcp-bin',
            env: { PATH: customBinDir, DEMO_SETTING: 'dummy-env-placeholder' },
          },
          withoutEnvPath: {
            command: 'custom-mcp-bin',
          },
          explicitExec: {
            command: fakeBin,
          },
          explicitNonExec: {
            command: nonExecFile,
          },
        },
      },
      'Claude Code',
      '/synthetic/claude.json',
      { pathEnv: '' }
    );
    const withEnv = envPathMcps.find((m) => m.name === 'withEnvPath');
    const withoutEnv = envPathMcps.find((m) => m.name === 'withoutEnvPath');
    const explicitExec = envPathMcps.find((m) => m.name === 'explicitExec');
    const explicitNonExec = envPathMcps.find((m) => m.name === 'explicitNonExec');

    assert.equal(withEnv?.status, 'ok');
    assert.equal(withEnv?.broken, false);
    assert.equal(withEnv?.commandMissing, false);
    assert.equal(withEnv?.resolvedPath, fakeBin);
    assert.equal('env' in withEnv, false);
    assert.equal(JSON.stringify(withEnv).includes('dummy-env-placeholder'), false);

    assert.equal(withoutEnv?.status, 'broken');
    assert.equal(withoutEnv?.commandMissing, true);

    assert.equal(explicitExec?.status, 'ok');
    assert.equal(explicitExec?.broken, false);
    if (!IS_WIN) {
      assert.equal(explicitNonExec?.status, 'broken');
      assert.equal(explicitNonExec?.commandMissing, true);
      assert.equal(explicitNonExec?.broken, true);
    }

    // 4. Symlinked AGENTS.md -> auth.json / config.toml / missing target never leaks raw credentials or config text
    const authFile = path.join(tmp, 'auth.json');
    fs.writeFileSync(authFile, JSON.stringify({ account: 'dummy-auth-placeholder' }), 'utf8');
    const tomlFile = path.join(tmp, 'config.toml');
    fs.writeFileSync(
      tomlFile,
      [
        '[mcp_servers.demo]',
        'command = "npx"',
        '[mcp_servers.demo.http_headers]',
        'X-Demo = "dummy-header-placeholder"',
      ].join('\n'),
      'utf8'
    );

    const agentsAuthLink = path.join(tmp, 'AGENTS.md');
    const agentsTomlLink = path.join(tmp, 'CLAUDE.md');
    const brokenLink = path.join(tmp, 'GEMINI.md');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(authFile, agentsAuthLink, 'file');
      fs.symlinkSync(tomlFile, agentsTomlLink, 'file');
      fs.symlinkSync(path.join(tmp, 'does-not-exist.json'), brokenLink, 'file');
      symlinkCreated = true;
    } catch (err) {
      if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
    }
    if (symlinkCreated) {
      const authPrev = previewEcosystemItem({ kind: 'rule', name: 'AGENTS.md', path: agentsAuthLink });
      assert.equal(authPrev.ok, true);
      assert.equal(authPrev.protected, true);
      assert.equal(authPrev.lines.join('\n').includes('dummy-auth-placeholder'), false);

      const tomlPrev = previewEcosystemItem({ kind: 'rule', name: 'CLAUDE.md', path: agentsTomlLink });
      assert.equal(tomlPrev.ok, true);
      assert.equal(tomlPrev.protected, false);
      assert.equal(tomlPrev.subtitle, 'safe config summary');
      const tomlText = tomlPrev.lines.join('\n');
      assert.ok(tomlText.includes('demo (stdio)'));
      assert.equal(tomlText.includes('dummy-header-placeholder'), false);

      const brokenPrev = previewEcosystemItem({ kind: 'rule', name: 'GEMINI.md', path: brokenLink });
      assert.equal(brokenPrev.ok, false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('config: saveConfig / saveConfigSafe persists atomically in temp dir and reports write failures', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cfg-'));
  try {
    const cfgDir = path.join(tmp, 'nested', 'cfg');
    const saved = saveConfig({ theme: 'nord', discoverLimitPerCategory: 7 }, { configDir: cfgDir });
    assert.equal(saved.ok, true);
    assert.equal(saved.path, getConfigPath({ configDir: cfgDir }));
    assert.equal(saved.config.theme, 'nord');
    assert.equal(saved.config.discoverLimitPerCategory, 7);

    const loaded = loadConfig({ configDir: cfgDir });
    assert.equal(loaded.theme, 'nord');
    assert.equal(loaded.discoverLimitPerCategory, 7);

    const safeSaved = saveConfigSafe({ icons: 'unicode' }, { configDir: cfgDir });
    assert.equal(safeSaved.ok, true);
    assert.equal(safeSaved.config.theme, 'nord');
    assert.equal(safeSaved.config.icons, 'unicode');

    // Passing a regular file path as configDir must propagate { ok: false, error } cleanly
    const blockingFile = path.join(tmp, 'not-a-directory');
    fs.writeFileSync(blockingFile, 'occupied', 'utf8');
    const failed = saveConfigSafe({ theme: 'dracula' }, { configDir: blockingFile });
    assert.equal(failed.ok, false);
    assert.equal(typeof failed.error, 'string');
    assert.ok(failed.error.length > 0);
    assert.equal(failed.path, path.join(blockingFile, 'config.json'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('desktop & processes: Linux Zed Editor binary and process guards reject ZFS Event Daemon', () => {
  const noopFs = {
    realpathSync: (p) => p,
    openSync: () => {
      throw new Error('ENOENT');
    },
    existsSync: () => false,
  };

  // Reject ZFS Event Daemon binary paths and getopt-failing /usr/bin/zed
  assert.equal(isLinuxZedEditorBinary('/usr/sbin/zed', { fs: noopFs, desktopEntries: [] }), false);
  assert.equal(isLinuxZedEditorBinary('/sbin/zed', { fs: noopFs, desktopEntries: [] }), false);
  assert.equal(
    isLinuxZedEditorBinary('/usr/bin/zed', {
      fs: { ...noopFs, realpathSync: () => '/usr/sbin/zed' },
      desktopEntries: [],
    }),
    false
  );
  assert.equal(
    isLinuxZedEditorBinary('/usr/bin/zed', {
      fs: noopFs,
      desktopEntries: [],
      spawnSync: () => ({ status: 1, stdout: '', stderr: 'Usage: zed [-FMILZ]' }),
    }),
    false
  );

  // Accept verified Zed Editor binaries
  assert.equal(isLinuxZedEditorBinary('/opt/zed/bin/zed', { fs: noopFs, desktopEntries: [] }), true);
  assert.equal(isLinuxZedEditorBinary('/usr/bin/zeditor', { fs: noopFs, desktopEntries: [] }), true);
  assert.equal(
    isLinuxZedEditorBinary('/usr/bin/zed', {
      fs: noopFs,
      desktopEntries: [],
      spawnSync: () => ({ status: 0, stdout: 'Zed 0.175.0\n', stderr: '' }),
    }),
    true
  );

  // Reject ZFS Event Daemon processes (sbin path, ZFS flags/cmdline, root daemon, or daemon without GUI env)
  assert.equal(
    isLinuxZedEditorProcess({ exePath: '/usr/sbin/zed', cmdlineArgs: ['/usr/sbin/zed', '-F'], uid: 0 }),
    false
  );
  assert.equal(
    isLinuxZedEditorProcess({
      exePath: '/usr/bin/zed',
      cmdline: '/usr/bin/zed\0-F\0-d\0/etc/zfs/zed.d',
      statusTxt: 'Name:\tzed\nUid:\t0\t0\t0\t0\n',
    }),
    false
  );
  assert.equal(
    isLinuxZedEditorProcess(
      { exePath: '/usr/bin/zed', cmdlineArgs: ['/usr/bin/zed'], uid: 0 },
      { verifyZedBinary: () => true }
    ),
    false
  );
  assert.equal(
    isLinuxZedEditorProcess(
      { exePath: '/usr/bin/zed', cmdlineArgs: ['/usr/bin/zed'], uid: 1000, environTxt: 'PATH=/usr/bin\0HOME=/home/dev' },
      { verifyZedBinary: () => true }
    ),
    false
  );

  // Accept verified non-root Zed Editor processes
  assert.equal(
    isLinuxZedEditorProcess({
      exePath: '/opt/zed/libexec/zed-editor',
      cmdlineArgs: ['/opt/zed/libexec/zed-editor'],
      uid: 1000,
    }),
    true
  );
  assert.equal(
    isLinuxZedEditorProcess(
      {
        exePath: '/usr/bin/zed',
        cmdlineArgs: ['/usr/bin/zed', '/home/dev/project'],
        uid: 1000,
        environTxt: 'WAYLAND_DISPLAY=wayland-0\0HOME=/home/dev',
      },
      { verifyZedBinary: () => true }
    ),
    true
  );
});

test('updater: wrapBashPipefail and enforceBashPipefail inject pipefail idempotently for direct bash and WSL', () => {
  const rawScript = 'curl -fsSL https://example.com/install.sh | bash';
  const wrapped = wrapBashPipefail(rawScript);
  assert.equal(wrapped, `set -o pipefail; ${rawScript}`);
  // Idempotent on already-prefixed scripts
  assert.equal(wrapBashPipefail(wrapped), wrapped);
  assert.equal(wrapBashPipefail('set -euo pipefail; echo ok'), 'set -euo pipefail; echo ok');

  // Direct bash -lc invocation
  const direct = enforceBashPipefail('bash', ['-lc', rawScript]);
  assert.equal(direct.cmd, 'bash');
  assert.equal(direct.args[1], wrapped);
  assert.deepEqual(enforceBashPipefail(direct.cmd, direct.args), direct);

  // WSL wrapper: wsl.exe -d Ubuntu -- bash -lc ...
  const wsl = enforceBashPipefail('wsl.exe', ['-d', 'Ubuntu', '--', 'bash', '-lc', rawScript]);
  assert.equal(wsl.cmd, 'wsl.exe');
  assert.equal(wsl.args[5], wrapped);
  assert.deepEqual(enforceBashPipefail(wsl.cmd, wsl.args), wsl);

  // Non-bash commands remain untouched
  const npmCmd = enforceBashPipefail('npm', ['install', '-g', 'example']);
  assert.deepEqual(npmCmd, { cmd: 'npm', args: ['install', '-g', 'example'] });
});

test('wsl: buildWslProbeScript, parseWslProbeOutput, and parseWslLspProbeOutput handle chatter, on/off PATH, and OpenCode LSPs', () => {
  const bundled = loadBundledRegistry();

  // Pure script builder emits all 3 section markers and filters out Windows /mnt/ mounts
  const script = buildWslProbeScript({ registry: bundled });
  assert.ok(script.includes('__HM_SECTION:HARNESSES__'));
  assert.ok(script.includes('__HM_SECTION:LSPS__'));
  assert.ok(script.includes('__HM_SECTION:OPENCODE_LSP__'));
  assert.ok(script.includes('/mnt/[a-zA-Z]'));
  assert.ok(script.includes('typescript-language-server'));
  assert.ok(script.includes('lua-language-server'));

  const distro = 'Ubuntu-24.04';
  const syntheticProbe = [
    'Welcome to Ubuntu 24.04 LTS (GNU/Linux)',
    'Last login: Sat Dec 5 10:00:00 2026 from 127.0.0.1',
    'claude\t/mnt/c/Users/dev/AppData/Local/claude.exe\t9.9.9',
    '__HM_SECTION:HARNESSES__',
    'claude\t/home/dev/.local/bin/claude\t2.1.42 (Claude Code)',
    'codex\t/mnt/c/Windows/System32/codex.exe\t1.0.0',
    '__HM_SECTION:LSPS__',
    'typescript-language-server\t/usr/local/bin/typescript-language-server\t1',
    'rust-analyzer\t/home/dev/.cargo/bin/rust-analyzer\t0',
    'pyright-langserver\t/mnt/c/Users/dev/AppData/Roaming/npm/pyright-langserver\t1',
    '__HM_SECTION:OPENCODE_LSP__',
    'typescript\t0\ttypescript-language-server\t/usr/local/bin/typescript-language-server\t1',
    'rust\t1\t\t\t',
    'go\t0\tgopls\t\t',
    'mycustom\t0\t/home/dev/.local/bin/my-lsp\t/home/dev/.local/bin/my-lsp\t0',
  ].join('\n');

  const parsed = parseWslProbeOutput(syntheticProbe, distro, { registry: bundled });

  // Harnesses: native Linux claude kept; leading profile chatter and /mnt/c Windows binary ignored
  assert.equal(parsed.harnesses.length, 1);
  assert.equal(parsed.harnesses[0].id, 'claude');
  assert.equal(parsed.harnesses[0].distro, distro);
  assert.equal(parsed.harnesses[0].activeCommand, 'claude');
  assert.equal(parsed.harnesses[0].activePath, '/home/dev/.local/bin/claude');
  assert.equal(parsed.harnesses[0].installedVersion, '2.1.42');

  // LSPs: /mnt/c pyright ignored; 4 Linux/OpenCode records returned
  assert.equal(parsed.lsps.length, 4);
  assert.equal(parsed.lsps.some((l) => l.id === 'lsp-pyright'), false);

  const tsLsp = parsed.lsps.find((l) => l.id === 'lsp-typescript');
  assert.deepEqual(tsLsp, {
    id: 'lsp-typescript',
    name: 'TypeScript LSP',
    binary: 'typescript-language-server',
    language: 'TypeScript / JavaScript',
    installed: true,
    path: '/usr/local/bin/typescript-language-server',
    onPath: true,
    offPath: false,
    opencodeConfigured: true,
    opencodeDisabled: false,
    distro,
  });

  const rustLsp = parsed.lsps.find((l) => l.id === 'lsp-rust-analyzer');
  assert.deepEqual(rustLsp, {
    id: 'lsp-rust-analyzer',
    name: 'rust-analyzer',
    binary: 'rust-analyzer',
    language: 'Rust',
    installed: true,
    path: '/home/dev/.cargo/bin/rust-analyzer',
    onPath: false,
    offPath: true,
    opencodeConfigured: true,
    opencodeDisabled: true,
    distro,
  });

  const goLsp = parsed.lsps.find((l) => l.id === 'lsp-gopls');
  assert.deepEqual(goLsp, {
    id: 'lsp-gopls',
    name: 'gopls',
    binary: 'gopls',
    language: 'Go',
    installed: false,
    path: null,
    onPath: false,
    offPath: false,
    opencodeConfigured: true,
    opencodeDisabled: false,
    distro,
  });

  const customLsp = parsed.lsps.find((l) => l.id === 'lsp-wsl-opencode-mycustom');
  assert.deepEqual(customLsp, {
    id: 'lsp-wsl-opencode-mycustom',
    name: 'mycustom LSP',
    binary: 'my-lsp',
    language: 'mycustom',
    installed: true,
    path: '/home/dev/.local/bin/my-lsp',
    onPath: false,
    offPath: true,
    opencodeConfigured: true,
    opencodeDisabled: false,
    distro,
  });

  // parseWslLspProbeOutput matches full sectioned output and also supports direct unsectioned LSP lines
  assert.deepEqual(parseWslLspProbeOutput(syntheticProbe, distro, { registry: bundled }), parsed.lsps);

  const directLsps = parseWslLspProbeOutput(
    [
      'lua-language-server\t/usr/bin/lua-language-server\t1',
      'zls\t/home/dev/.local/bin/zls\t0',
    ].join('\n'),
    distro,
    { registry: bundled }
  );
  assert.deepEqual(directLsps, [
    {
      id: 'lsp-lua',
      name: 'Lua Language Server',
      binary: 'lua-language-server',
      language: 'Lua',
      installed: true,
      path: '/usr/bin/lua-language-server',
      onPath: true,
      offPath: false,
      opencodeConfigured: false,
      opencodeDisabled: false,
      distro,
    },
    {
      id: 'lsp-zls',
      name: 'ZLS (Zig LSP)',
      binary: 'zls',
      language: 'Zig',
      installed: true,
      path: '/home/dev/.local/bin/zls',
      onPath: false,
      offPath: true,
      opencodeConfigured: false,
      opencodeDisabled: false,
      distro,
    },
  ]);
});

test('wsl: parseWslOpenCodeLspConfig parses JSONC and never exposes env, environment, or inline command flags', () => {
  const jsonc = [
    '\uFEFF{',
    '  // Schema URL with // inside a string must remain intact',
    '  "$schema": "https://example.test/opencode-schema.json",',
    '  /* Block comment above LSP config */',
    '  "lsp": {',
    '    "typescript": {',
    '      "command": ["typescript-language-server", "--stdio", "--arg", "PLACEHOLDER_VAL"],',
    '      "env": { "DEMO_VAR": "PLACEHOLDER_ENV_VAL" },',
    '    },',
    '    "rust": {',
    '      "disabled": true,',
    '      "command": ["rust-analyzer", "--log-file", "/tmp/ra.log"],',
    '      "environment": { "OTHER_VAR": "PLACEHOLDER_ENV_TWO" },',
    '    },',
    '    "pyright": false,',
    '    "inlineFlags": {',
    '      "command": "custom-lsp --flag PLACEHOLDER_INLINE_FLAG",',
    '    },',
    '    "flagOnly": {',
    '      "command": ["--stdio"],',
    '    },',
    '    "urlCmd": {',
    '      "command": "https://example.test/not-a-binary",',
    '    },',
    '    "go\\u0007|bad": {',
    '      "command": "/home/dev/go/bin/gopls",',
    '    },',
    '  },',
    '}',
  ].join('\n');

  const entries = parseWslOpenCodeLspConfig(jsonc);
  assert.deepEqual(entries, [
    { key: 'typescript', disabled: false, command: 'typescript-language-server' },
    { key: 'rust', disabled: true, command: 'rust-analyzer' },
    { key: 'pyright', disabled: true, command: null },
    { key: 'inlineFlags', disabled: false, command: null },
    { key: 'flagOnly', disabled: false, command: null },
    { key: 'urlCmd', disabled: false, command: null },
    { key: 'gobad', disabled: false, command: '/home/dev/go/bin/gopls' },
  ]);

  const serialized = JSON.stringify(entries);
  assert.equal(serialized.includes('PLACEHOLDER_VAL'), false);
  assert.equal(serialized.includes('PLACEHOLDER_ENV_VAL'), false);
  assert.equal(serialized.includes('PLACEHOLDER_ENV_TWO'), false);
  assert.equal(serialized.includes('PLACEHOLDER_INLINE_FLAG'), false);
  assert.equal(serialized.includes('--stdio'), false);
  assert.equal(serialized.includes('--log-file'), false);
  for (const entry of entries) {
    assert.deepEqual(Object.keys(entry).sort(), ['command', 'disabled', 'key']);
  }

  // Malformed or empty configs return [] safely without throwing
  assert.deepEqual(parseWslOpenCodeLspConfig(''), []);
  assert.deepEqual(parseWslOpenCodeLspConfig('{ invalid jsonc'), []);
  assert.deepEqual(parseWslOpenCodeLspConfig(JSON.stringify({ lsp: ['not-an-object'] })), []);
});

test('wsl: wsl-cache.json persists lsps alongside harnesses, normalizes legacy entries, and serves stopped distros offline', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-wsl-cache-'));
  try {
    const cacheFile = path.join(tmp, 'wsl-cache.json');

    // Seed a legacy cache entry missing `lsps`
    fs.writeFileSync(
      cacheFile,
      JSON.stringify(
        {
          'Ubuntu-Legacy': {
            distro: 'Ubuntu-Legacy',
            scanned: true,
            cached: true,
            scannedAt: 1700000000000,
            harnesses: [{ id: 'claude', activeCommand: 'claude', installedVersion: '2.0.0' }],
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const loadedLegacy = loadWslCache(cacheFile);
    assert.ok(loadedLegacy['Ubuntu-Legacy']);
    assert.deepEqual(loadedLegacy['Ubuntu-Legacy'].lsps, []);
    assert.equal(loadedLegacy['Ubuntu-Legacy'].harnesses.length, 1);

    // Save a modern distro scan containing both harnesses and lsps
    const sampleLsps = [
      {
        id: 'lsp-typescript',
        name: 'TypeScript LSP',
        binary: 'typescript-language-server',
        language: 'TypeScript / JavaScript',
        installed: true,
        path: '/usr/local/bin/typescript-language-server',
        onPath: true,
        offPath: false,
        opencodeConfigured: true,
        opencodeDisabled: false,
        distro: 'Ubuntu-24.04',
      },
    ];
    saveWslDistroCache(
      'Ubuntu-24.04',
      {
        scanned: true,
        scannedAt: 1700000123000,
        harnesses: [{ id: 'opencode', activeCommand: 'opencode', installedVersion: '1.2.3' }],
        lsps: sampleLsps,
      },
      cacheFile
    );

    // Unscanned / failed results must not overwrite or create cache entries
    saveWslDistroCache('Ubuntu-Failed', { scanned: false, harnesses: [], lsps: [] }, cacheFile);

    const roundTripped = loadWslCache({ cacheFile });
    assert.equal(roundTripped['Ubuntu-Failed'], undefined);
    assert.deepEqual(roundTripped['Ubuntu-Legacy'].lsps, []);
    assert.equal(roundTripped['Ubuntu-24.04'].scanned, true);
    assert.equal(roundTripped['Ubuntu-24.04'].cached, true);
    assert.equal(roundTripped['Ubuntu-24.04'].scannedAt, 1700000123000);
    assert.equal(roundTripped['Ubuntu-24.04'].harnesses[0].id, 'opencode');
    assert.deepEqual(roundTripped['Ubuntu-24.04'].lsps, sampleLsps);

    // scanRunningWslDistros returns cached results for Stopped distros without invoking wsl.exe
    const offlineScan = await scanRunningWslDistros({
      cacheFile,
      wslInfo: {
        available: true,
        error: null,
        distros: [
          { name: 'Ubuntu-24.04', state: 'Stopped', version: '2', isDefault: true },
          { name: 'Ubuntu-Legacy', state: 'Stopped', version: '2', isDefault: false },
          { name: 'Debian-Uncached', state: 'Stopped', version: '2', isDefault: false },
        ],
      },
    });
    assert.equal(offlineScan.available, true);
    assert.equal(offlineScan.scans.size, 2);
    assert.deepEqual(offlineScan.scans.get('Ubuntu-24.04')?.lsps, sampleLsps);
    assert.deepEqual(offlineScan.scans.get('Ubuntu-Legacy')?.lsps, []);
    assert.equal(offlineScan.scans.has('Debian-Uncached'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('themes: loadCustomThemes, reloadThemes, validateCustomTheme, palette fallbacks, rejection warnings, and ANSI stripping', () => {
  // CUSTOM_THEME_TEMPLATE must validate cleanly with zero warnings and full RGB palette
  const tmplCheck = validateCustomTheme(CUSTOM_THEME_TEMPLATE);
  assert.equal(tmplCheck.ok, true);
  assert.deepEqual(tmplCheck.warnings, []);
  assert.equal(tmplCheck.theme.custom, true);
  for (const slot of PALETTE_SLOTS) {
    assert.ok(Array.isArray(tmplCheck.theme.palette[slot]) && tmplCheck.theme.palette[slot].length === 3);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-custom-themes-'));
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-empty-themes-'));
  const themesDir = path.join(tmp, 'themes');
  fs.mkdirSync(themesDir, { recursive: true });
  const defaultPalette = BUILTIN_THEMES[0].palette;

  try {
    // 1. Valid full custom theme (mix of hex strings and RGB tuples)
    const validPath = path.join(themesDir, '01-ocean-breeze.json');
    fs.writeFileSync(
      validPath,
      JSON.stringify({
        id: 'ocean-breeze',
        name: 'Ocean Breeze',
        mode: 'dark',
        description: 'Cool coastal blues',
        palette: {
          accent: '#38bdf8',
          accent2: [129, 140, 248],
          ok: '#34d399',
          warn: '#fbbf24',
          err: '#f87171',
          info: '#60a5fa',
          text: '#e2e8f0',
          subtle: '#94a3b8',
          muted: '#64748b',
          border: '#334155',
          borderFocus: '#38bdf8',
          selBg: '#1e293b',
          tabBg: '#0f172a',
          chipBg: '#0b1120',
        },
      }),
      'utf8'
    );

    // 2. Partial theme (omits id -> derived from filename; omits most palette slots + has one invalid slot)
    const partialPath = path.join(themesDir, '02-Partial_Glow.json');
    fs.writeFileSync(
      partialPath,
      JSON.stringify({
        name: 'Partial Glow',
        palette: {
          accent: '#112233',
          err: 'not-a-color',
        },
      }),
      'utf8'
    );

    // 3. Theme with ANSI escape sequences & control chars in name and description
    const ansiPath = path.join(themesDir, '03-ansi-clean.json');
    fs.writeFileSync(
      ansiPath,
      JSON.stringify({
        id: 'neon-grid',
        name: '\x1b[31mNeon\x1b[0m\t\nGrid\x07\x1b]0;evil-title\x07',
        description: '\x1b[1mBright\x1b[0m\r\nSynth\x00',
        palette: { accent: '#ff00aa' },
      }),
      'utf8'
    );

    // 4. Built-in ID collision -> rejected with warning
    const collisionPath = path.join(themesDir, '04-collision.json');
    fs.writeFileSync(
      collisionPath,
      JSON.stringify({
        id: 'copper-slate',
        name: 'Spoofed Builtin',
        palette: { accent: '#00ff00' },
      }),
      'utf8'
    );

    // 5. Malformed JSON -> rejected with warning
    const malformedPath = path.join(themesDir, '05-malformed.json');
    fs.writeFileSync(malformedPath, '{ "id": "broken", bad json', 'utf8');

    // 6. Oversized > 64 KiB file -> rejected with warning
    const oversizedPath = path.join(themesDir, '06-oversized.json');
    fs.writeFileSync(
      oversizedPath,
      JSON.stringify({
        id: 'huge-theme',
        name: 'Huge Theme',
        description: 'x'.repeat(65 * 1024),
        palette: { accent: '#ffffff' },
      }),
      'utf8'
    );

    // 7. Invalid slug ID (including ANSI/control chars) -> rejected with sanitized warning
    const badSlugPath = path.join(themesDir, '07-bad-slug.json');
    fs.writeFileSync(
      badSlugPath,
      JSON.stringify({
        id: '\x1b[31mInvalid_Slug!\x1b[0m\n\x1b]0;spoof\x07',
        name: 'Bad Slug Theme',
        palette: { accent: '#abcdef' },
      }),
      'utf8'
    );

    // 8. Duplicate custom ID -> second occurrence skipped with warning
    const dupPath = path.join(themesDir, '08-duplicate.json');
    fs.writeFileSync(
      dupPath,
      JSON.stringify({
        id: 'ocean-breeze',
        name: 'Ocean Breeze Clone',
        palette: { accent: '#000000' },
      }),
      'utf8'
    );

    // 9. Reserved custom theme IDs (derived from list.json and explicit default/reset/help) -> rejected
    const reservedListPath = path.join(themesDir, 'list.json');
    fs.writeFileSync(
      reservedListPath,
      JSON.stringify({
        name: 'Reserved List Theme',
        palette: { accent: '#123456' },
      }),
      'utf8'
    );
    for (const reservedId of ['list', 'default', 'reset', 'help']) {
      const rCheck = validateCustomTheme({ id: reservedId, name: 'Reserved', palette: { accent: '#123456' } });
      assert.equal(rCheck.ok, false, `Expected reserved id "${reservedId}" to be rejected`);
      assert.match(rCheck.error, /reserved/i);
    }

    // 10. Grapheme-aware name length check (60 emoji/ZWJ clusters accepted even when UTF-16 length > 60; 61 rejected)
    const emoji60 = validateCustomTheme({ id: 'emoji-ok', name: '🚀'.repeat(60), palette: { accent: '#123456' } });
    assert.equal(emoji60.ok, true);
    const zwj60 = validateCustomTheme({ id: 'zwj-ok', name: '👩‍💻'.repeat(60), palette: { accent: '#123456' } });
    assert.equal(zwj60.ok, true);
    const emoji61 = validateCustomTheme({ id: 'emoji-long', name: '🚀'.repeat(61), palette: { accent: '#123456' } });
    assert.equal(emoji61.ok, false);

    // loadCustomThemes scans temp configDir without mutating global THEMES
    const scanned = loadCustomThemes({ configDir: tmp });
    assert.equal(scanned.dir, themesDir);
    assert.equal(scanned.themes.length, 3);
    assert.deepEqual(
      scanned.themes.map((t) => t.id),
      ['ocean-breeze', '02-partial-glow', 'neon-grid']
    );

    // Verify full custom theme fields
    const ocean = scanned.themes.find((t) => t.id === 'ocean-breeze');
    assert.equal(ocean.custom, true);
    assert.equal(ocean.filePath, path.resolve(validPath));
    assert.deepEqual(ocean.palette.accent, [0x38, 0xbd, 0xf8]);
    assert.deepEqual(ocean.palette.accent2, [129, 140, 248]);

    // Verify partial theme falls back missing & invalid palette slots cleanly to DEFAULT_PALETTE
    const partial = scanned.themes.find((t) => t.id === '02-partial-glow');
    assert.equal(partial.custom, true);
    assert.equal(partial.filePath, path.resolve(partialPath));
    assert.deepEqual(partial.palette.accent, [0x11, 0x22, 0x33]);
    assert.deepEqual(partial.palette.err, defaultPalette.err);
    for (const slot of PALETTE_SLOTS) {
      if (slot !== 'accent') {
        assert.deepEqual(partial.palette[slot], defaultPalette[slot], `Expected default fallback for palette.${slot}`);
      }
    }

    // Verify ANSI & control characters stripped from name & description
    const neon = scanned.themes.find((t) => t.id === 'neon-grid');
    assert.equal(neon.name, 'Neon Grid');
    assert.equal(neon.description, 'Bright Synth');
    assert.equal(/[\x00-\x1f\x7f-\x9f]/.test(neon.name), false);
    assert.equal(/[\x00-\x1f\x7f-\x9f]/.test(neon.description), false);

    // Verify warnings captured for all invalid/skipped files and invalid palette slot
    const warnFor = (filePath) => scanned.warnings.find((w) => w.file === filePath);
    assert.ok(warnFor(partialPath)?.message.includes('palette.err'));
    assert.ok(warnFor(collisionPath)?.message.includes('collides with a built-in'));
    assert.ok(warnFor(malformedPath)?.message.includes('Invalid JSON'));
    assert.ok(warnFor(oversizedPath)?.message.includes('65536'));
    assert.ok(warnFor(badSlugPath)?.message.includes('Invalid theme id'));
    assert.equal(/[\x00-\x1f\x7f-\x9f]/.test(warnFor(badSlugPath).message), false);
    assert.ok(warnFor(dupPath)?.message.includes('Duplicate custom theme id'));
    assert.ok(warnFor(reservedListPath)?.message.includes('reserved'));

    // CLI `hm config theme list` sanitizes warning messages & filenames cleanly
    const themeCliOut = execFileSync(process.execPath, [HM_BIN, 'config', 'theme', 'list'], {
      encoding: 'utf8',
      env: { ...process.env, HM_CONFIG_DIR: tmp, NO_COLOR: '1' },
    });
    assert.ok(themeCliOut.includes('ocean-breeze'));
    assert.ok(themeCliOut.includes('Custom theme warning(s)'));
    assert.equal(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(themeCliOut), false);

    // reloadThemes exposes custom themes through global listThemes() and getThemeById()
    const reloaded = reloadThemes({ configDir: tmp });
    assert.equal(reloaded.customThemes.length, 3);
    assert.ok(listThemeCatalog().some((t) => t.id === 'ocean-breeze' && t.custom === true));
    assert.ok(listThemes().some((t) => t.id === 'ocean-breeze' && t.custom === true));
    assert.equal(getThemeById('ocean-breeze').filePath, path.resolve(validPath));
    assert.equal(getThemeById('02-partial-glow').name, 'Partial Glow');
    assert.equal(getThemeById('neon-grid').name, 'Neon Grid');
    // Built-in theme remains protected from collision
    assert.equal(getThemeById('copper-slate').name, 'Copper Slate');
    assert.equal(Boolean(getThemeById('copper-slate').custom), false);
  } finally {
    reloadThemes({ configDir: emptyDir });
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }

  // Confirm global THEMES was restored cleanly against the isolated empty configDir
  assert.equal(listThemeCatalog().some((t) => t.id === 'ocean-breeze'), false);
  assert.equal(getThemeById('ocean-breeze').id, 'copper-slate');
});

function createIsolatedCliSandbox(prefix = 'hm-cli-wave3-') {
  const isoTmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const isoHome = path.join(isoTmp, 'home');
  const isoAppData = path.join(isoTmp, 'appdata');
  const isoLocalAppData = path.join(isoTmp, 'localappdata');
  const isoXdgConfig = path.join(isoTmp, 'config');
  const isoXdgCache = path.join(isoTmp, 'cache');
  const isoXdgConfigDir = path.join(isoXdgConfig, 'harness-manager');
  const isoXdgCacheDir = path.join(isoXdgCache, 'harness-manager');
  const isoLocalCfgDir = path.join(isoLocalAppData, 'harness-manager');

  for (const d of [isoHome, isoAppData, isoXdgConfigDir, isoXdgCacheDir, isoLocalCfgDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  for (const d of [isoXdgConfigDir, isoLocalCfgDir]) {
    fs.writeFileSync(
      path.join(d, 'config.json'),
      JSON.stringify({ registryUrl: 'https://127.0.0.1:1/registry.json' }),
      'utf8'
    );
  }

  const isoEnv = {};
  const strippedKeys = new Set([
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'XDG_CONFIG_HOME',
    'XDG_CACHE_HOME',
    'HM_CONFIG_DIR',
    'PATH',
    'NO_COLOR',
    'FORCE_COLOR',
    'HM_DEBUG',
    'HM_THEME',
  ]);
  for (const [k, v] of Object.entries(process.env)) {
    if (!strippedKeys.has(k.toUpperCase())) {
      isoEnv[k] = v;
    }
  }
  isoEnv.HOME = isoHome;
  isoEnv.USERPROFILE = isoHome;
  isoEnv.APPDATA = isoAppData;
  isoEnv.LOCALAPPDATA = isoLocalAppData;
  isoEnv.XDG_CONFIG_HOME = isoXdgConfig;
  isoEnv.XDG_CACHE_HOME = isoXdgCache;
  isoEnv.PATH = path.dirname(process.execPath);

  return {
    isoTmp,
    isoHome,
    isoAppData,
    isoLocalAppData,
    isoXdgConfig,
    isoXdgCache,
    isoXdgConfigDir,
    isoXdgCacheDir,
    isoLocalCfgDir,
    isoEnv,
    cleanup() {
      fs.rmSync(isoTmp, { recursive: true, force: true });
    },
  };
}

function runIsolatedHm(args, env) {
  return spawnSync(process.execPath, [HM_BIN, ...args], {
    encoding: 'utf8',
    env,
    stdio: 'pipe',
    shell: false,
    windowsHide: true,
  });
}

test('cli: POSIX exit codes, scoped help, non-TTY/--no-color ANSI suppression, completions, registry status, and --debug stderr isolation', () => {
  const sb = createIsolatedCliSandbox('hm-cli-ux-');
  try {
    // 1. Unknown flag exits with POSIX code 2
    const unknownFlag = runIsolatedHm(['status', '--definitely-unknown'], sb.isoEnv);
    assert.equal(unknownFlag.status, 2);
    assert.match(unknownFlag.stderr, /Unknown or unsupported option/i);

    // 2. Scoped subcommand help exits 0 with usage text
    const regHelp = runIsolatedHm(['registry', '--help'], sb.isoEnv);
    assert.equal(regHelp.status, 0);
    assert.match(regHelp.stdout, /hm registry/i);
    assert.match(regHelp.stdout, /Usage:/i);
    assert.match(regHelp.stdout, /hm registry <status\|update>/i);

    const compHelp = runIsolatedHm(['help', 'completion'], sb.isoEnv);
    assert.equal(compHelp.status, 0);
    assert.match(compHelp.stdout, /hm completion/i);
    assert.match(compHelp.stdout, /Usage:/i);
    assert.match(compHelp.stdout, /hm completion <pwsh\|bash\|zsh>/i);

    // 3. Non-TTY stdout automatically omits ANSI escape codes; --no-color overrides FORCE_COLOR=1
    const nonTty = runIsolatedHm(['registry', 'status'], sb.isoEnv);
    assert.equal(nonTty.status, 0);
    assert.equal(/\x1b\[/.test(nonTty.stdout), false, 'Non-TTY stdout must omit ANSI escape codes');

    const forceColorEnv = { ...sb.isoEnv, FORCE_COLOR: '1' };
    const forcedColor = runIsolatedHm(['registry', 'status'], forceColorEnv);
    assert.equal(forcedColor.status, 0);
    assert.equal(/\x1b\[/.test(forcedColor.stdout), true, 'FORCE_COLOR=1 control should emit ANSI codes');

    const noColorOverride = runIsolatedHm(['registry', 'status', '--no-color'], forceColorEnv);
    assert.equal(noColorOverride.status, 0);
    assert.equal(/\x1b\[/.test(noColorOverride.stdout), false, '--no-color must suppress ANSI even with FORCE_COLOR=1');

    // 4. Shell completions: pwsh, bash, zsh exit 0 with scripts; unsupported fish exits 2
    const pwshComp = runIsolatedHm(['completion', 'pwsh'], sb.isoEnv);
    assert.equal(pwshComp.status, 0);
    assert.ok(pwshComp.stdout.trim().length > 0);
    assert.ok(pwshComp.stdout.includes('Register-ArgumentCompleter'));

    const bashComp = runIsolatedHm(['completion', 'bash'], sb.isoEnv);
    assert.equal(bashComp.status, 0);
    assert.ok(bashComp.stdout.trim().length > 0);
    assert.ok(bashComp.stdout.includes('_hm_completions'));

    const zshComp = runIsolatedHm(['completion', 'zsh'], sb.isoEnv);
    assert.equal(zshComp.status, 0);
    assert.ok(zshComp.stdout.trim().length > 0);
    assert.ok(zshComp.stdout.includes('#compdef hm'));

    const fishComp = runIsolatedHm(['completion', 'fish'], sb.isoEnv);
    assert.equal(fishComp.status, 2);
    assert.match(fishComp.stderr, /Unsupported shell/i);

    // 5. `hm registry status --json` returns valid JSON with expected fields & expanded utility catalog
    const regStatusRes = runIsolatedHm(['registry', 'status', '--json'], sb.isoEnv);
    assert.equal(regStatusRes.status, 0);
    const regStatus = JSON.parse(regStatusRes.stdout);
    assert.equal(typeof regStatus.registryUrl, 'string');
    assert.ok(regStatus.registryUrl.length > 0);
    assert.equal(regStatus.source, 'bundled');
    assert.ok(regStatus.counts.utilities >= 20, `Expected >= 20 utilities, got ${regStatus.counts.utilities}`);
    assert.ok(regStatus.counts.total >= 60, `Expected >= 60 total registry items, got ${regStatus.counts.total}`);

    // Verify ripgrep / fd / jq / gitleaks exist in bundled catalog & discover utils CLI output
    const bundled = loadBundledRegistry();
    const bundledUtilIds = new Set(bundled.utilities.map((u) => u.id));
    for (const expectedId of ['util-ripgrep', 'util-fd', 'util-jq', 'util-gitleaks']) {
      assert.ok(bundledUtilIds.has(expectedId), `Expected ${expectedId} in bundled registry utilities`);
    }
    const discoverUtilsRes = runIsolatedHm(['discover', 'utils', '--limit', 'all', '--no-desktop', '--json'], sb.isoEnv);
    assert.equal(discoverUtilsRes.status, 0);
    const discoveredUtils = JSON.parse(discoverUtilsRes.stdout);
    const discoveredIds = new Set(discoveredUtils.map((u) => u.id));
    for (const expectedId of ['util-ripgrep', 'util-fd', 'util-jq', 'util-gitleaks']) {
      assert.ok(discoveredIds.has(expectedId), `Expected ${expectedId} in hm discover utils output`);
    }

    // 6. `hm --debug registry status --json` logs `[hm:debug` to stderr while keeping stdout strictly valid JSON
    const debugRes = runIsolatedHm(['--debug', 'registry', 'status', '--json'], sb.isoEnv);
    assert.equal(debugRes.status, 0);
    assert.ok(debugRes.stderr.includes('[hm:debug'), 'Expected [hm:debug diagnostics on stderr');
    assert.equal(debugRes.stdout.includes('[hm:debug'), false, 'Debug diagnostics must never pollute stdout');
    const debugJson = JSON.parse(debugRes.stdout);
    assert.equal(debugJson.source, 'bundled');
    assert.ok(debugJson.counts.utilities >= 20);
    assert.ok(debugJson.counts.total >= 60);
  } finally {
    sb.cleanup();
  }
});

test('cli: hm config ignore, reset --yes, and safe non-interactive purge guard', () => {
  const sb = createIsolatedCliSandbox('hm-cli-cfg-');
  try {
    // 1. `hm config ignore codex on` -> `hm config --json` includes `codex`
    const ignoreOn = runIsolatedHm(['config', 'ignore', 'codex', 'on'], sb.isoEnv);
    assert.equal(ignoreOn.status, 0);

    const cfgAfterOn = runIsolatedHm(['config', '--json'], sb.isoEnv);
    assert.equal(cfgAfterOn.status, 0);
    const parsedOn = JSON.parse(cfgAfterOn.stdout);
    assert.ok(Array.isArray(parsedOn.config.ignoredHarnesses));
    assert.ok(parsedOn.config.ignoredHarnesses.includes('codex'));

    // 2. `hm config ignore codex off` removes `codex`
    const ignoreOff = runIsolatedHm(['config', 'ignore', 'codex', 'off'], sb.isoEnv);
    assert.equal(ignoreOff.status, 0);

    const cfgAfterOff = runIsolatedHm(['config', '--json'], sb.isoEnv);
    assert.equal(cfgAfterOff.status, 0);
    const parsedOff = JSON.parse(cfgAfterOff.stdout);
    assert.equal(parsedOff.config.ignoredHarnesses.includes('codex'), false);

    // 3. Re-add ignore & non-default setting, then `hm config reset --yes` resets cleanly
    assert.equal(runIsolatedHm(['config', 'ignore', 'codex', 'on'], sb.isoEnv).status, 0);
    assert.equal(runIsolatedHm(['config', 'theme', 'nord'], sb.isoEnv).status, 0);
    const resetRes = runIsolatedHm(['config', 'reset', '--yes'], sb.isoEnv);
    assert.equal(resetRes.status, 0);

    const cfgAfterReset = runIsolatedHm(['config', '--json'], sb.isoEnv);
    assert.equal(cfgAfterReset.status, 0);
    const parsedReset = JSON.parse(cfgAfterReset.stdout);
    assert.deepEqual(parsedReset.config.ignoredHarnesses, []);
    assert.equal(parsedReset.config.theme, 'copper-slate');
    assert.equal(parsedReset.config.registryUrl, null);

    // 4. `hm config purge` without `--yes` in non-interactive mode refuses with non-zero exit
    //    and leaves config/cache files intact; `--yes` removes ONLY allowlisted hm-owned files/subdirs
    //    and preserves non-owned files like `app/bin/hm.js` inside the harness-manager directory.
    const activeConfigDir = IS_WIN ? sb.isoLocalCfgDir : sb.isoXdgConfigDir;
    const activeCacheDir = IS_WIN ? sb.isoLocalCfgDir : sb.isoXdgCacheDir;
    const appSentinel = path.join(activeConfigDir, 'app', 'bin', 'hm.js');
    const configJsonPath = path.join(activeConfigDir, 'config.json');
    const versionCachePath = path.join(activeCacheDir, 'version-cache.json');
    const regCacheDir = path.join(activeCacheDir, 'registry-cache');
    const regCacheFile = path.join(regCacheDir, 'cached.json');
    const themesDir = path.join(activeConfigDir, 'themes');
    const themeFile = path.join(themesDir, 'custom.json');
    const customHmDir = path.join(sb.isoTmp, 'custom-cfg', 'harness-manager');
    const customSiblingFile = path.join(sb.isoTmp, 'custom-cfg', 'keep-me.txt');
    const localSiblingFile = path.join(sb.isoLocalAppData, 'other-app', 'keep-me.txt');
    const xdgConfigSiblingFile = path.join(sb.isoXdgConfig, 'other-app', 'keep-me.txt');
    const xdgCacheSiblingFile = path.join(sb.isoXdgCache, 'other-app', 'keep-me.txt');

    for (const dir of [
      activeConfigDir,
      activeCacheDir,
      path.dirname(appSentinel),
      regCacheDir,
      themesDir,
      customHmDir,
      path.dirname(localSiblingFile),
      path.dirname(xdgConfigSiblingFile),
      path.dirname(xdgCacheSiblingFile),
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(appSentinel, '// installed hm app sentinel\n', 'utf8');
    fs.writeFileSync(configJsonPath, '{}', 'utf8');
    fs.writeFileSync(versionCachePath, '{}', 'utf8');
    fs.writeFileSync(regCacheFile, '{}', 'utf8');
    fs.writeFileSync(themeFile, '{}', 'utf8');
    fs.writeFileSync(path.join(customHmDir, 'config.json'), '{}', 'utf8');
    for (const sentinel of [customSiblingFile, localSiblingFile, xdgConfigSiblingFile, xdgCacheSiblingFile]) {
      fs.writeFileSync(sentinel, 'preserve', 'utf8');
    }

    const purgeEnv = { ...sb.isoEnv, HM_CONFIG_DIR: customHmDir };

    const purgeRefused = runIsolatedHm(['config', 'purge'], purgeEnv);
    assert.notEqual(purgeRefused.status, 0);
    assert.match(purgeRefused.stderr, /--yes/i);
    assert.equal(fs.existsSync(configJsonPath), true);
    assert.equal(fs.existsSync(regCacheDir), true);
    assert.equal(fs.existsSync(appSentinel), true);
    assert.equal(fs.existsSync(customHmDir), true);

    const purgeYes = runIsolatedHm(['config', 'purge', '--yes'], purgeEnv);
    assert.equal(purgeYes.status, 0);
    assert.equal(fs.existsSync(configJsonPath), false, 'Owned config.json must be deleted');
    assert.equal(fs.existsSync(versionCachePath), false, 'Owned version-cache.json must be deleted');
    assert.equal(fs.existsSync(regCacheDir), false, 'Owned registry-cache/ dir must be deleted');
    assert.equal(fs.existsSync(themesDir), false, 'Owned themes/ dir must be deleted');
    assert.equal(fs.existsSync(appSentinel), true, 'Unowned app/bin/hm.js inside harness-manager dir must survive intact');
    assert.equal(fs.existsSync(activeConfigDir), true, 'Non-empty parent harness-manager dir must survive');
    assert.equal(fs.existsSync(customHmDir), false, 'Emptied HM_CONFIG_DIR harness-manager dir should be removed');

    // Sibling files outside harness-manager directories must remain completely untouched
    for (const sentinel of [customSiblingFile, localSiblingFile, xdgConfigSiblingFile, xdgCacheSiblingFile]) {
      assert.equal(fs.existsSync(sentinel), true, `Sibling file must not be removed: ${sentinel}`);
    }

    // 5. `--debug` registry update logs must redact URL userinfo, query string, and hash fragment
    const debugRedactDir = path.join(sb.isoTmp, 'debug-redact', 'harness-manager');
    fs.mkdirSync(debugRedactDir, { recursive: true });
    fs.writeFileSync(
      path.join(debugRedactDir, 'config.json'),
      JSON.stringify({
        registryUrl: 'https://alice:supersecret@127.0.0.1:1/custom/registry.json?api_key=tok123#frag',
      }),
      'utf8'
    );
    const debugRegUpdate = runIsolatedHm(['--debug', 'registry', 'update'], {
      ...sb.isoEnv,
      HM_CONFIG_DIR: debugRedactDir,
    });
    assert.notEqual(debugRegUpdate.status, 0);
    assert.ok(
      debugRegUpdate.stderr.includes('https://127.0.0.1:1/custom/registry.json'),
      'Expected origin+pathname in debug log'
    );
    for (const secret of ['alice', 'supersecret', 'api_key', 'tok123', '#frag']) {
      assert.equal(
        debugRegUpdate.stderr.includes(secret),
        false,
        `Debug log must redact sensitive URL part: ${secret}`
      );
    }

    // 6. `hm dedupe --yes` refuses unattended deletion when active copy is a shim and leaves duplicates intact
    const shimDir = path.join(sb.isoTmp, 'copilot-shim');
    const realBinDir = path.join(sb.isoTmp, 'real-bin');
    fs.mkdirSync(shimDir, { recursive: true });
    fs.mkdirSync(realBinDir, { recursive: true });
    const shimBin = path.join(shimDir, IS_WIN ? 'copilot.cmd' : 'copilot');
    const realBin = path.join(realBinDir, IS_WIN ? 'copilot.cmd' : 'copilot');
    if (IS_WIN) {
      fs.writeFileSync(shimBin, '@echo off\r\necho copilot not found\r\nexit /b 1\r\n', 'utf8');
      fs.writeFileSync(realBin, '@echo off\r\necho 1.2.3\r\n', 'utf8');
    } else {
      fs.writeFileSync(shimBin, '#!/bin/sh\necho "copilot not found"\nexit 1\n', 'utf8');
      fs.writeFileSync(realBin, '#!/bin/sh\necho "1.2.3"\n', 'utf8');
      fs.chmodSync(shimBin, 0o755);
      fs.chmodSync(realBin, 0o755);
    }
    const dedupeEnv = {
      ...sb.isoEnv,
      PATH: [shimDir, realBinDir, path.dirname(process.execPath)].join(path.delimiter),
    };
    const dedupeRefused = runIsolatedHm(['dedupe', 'copilot', '--yes'], dedupeEnv);
    assert.equal(dedupeRefused.status, 1, 'Expected hm dedupe --yes to refuse when active copy is a shim');
    assert.match(dedupeRefused.stderr, /shim/i);
    assert.equal(fs.existsSync(realBin), true, 'Duplicate real binary must not be deleted when active copy is a shim');
  } finally {
    sb.cleanup();
  }
});

test('tui/input: bracketed paste demuxing, bare Esc flush, SGR mouse, destroyDemuxer cleanup, and installTerminalSafetyHooks', async () => {
  assert.equal(BRACKETED_PASTE_ON, '\x1b[?2004h');
  assert.equal(BRACKETED_PASTE_OFF, '\x1b[?2004l');
  assert.equal(createInputDemuxer, createRawInputDemuxer);

  // 1. Bracketed paste split across chunks invokes onPaste with zero bytes/Enter keys on keyStream
  const rawIn = new PassThrough();
  const pastes = [];
  const mouseEvents = [];
  const rawKeyChunks = [];
  const keypresses = [];

  const keyStream = createRawInputDemuxer(
    rawIn,
    (ev) => mouseEvents.push(ev),
    (text) => pastes.push(text)
  );
  assert.equal(rawIn.listenerCount('data'), 1);

  keyStream.on('data', (chunk) => rawKeyChunks.push(chunk.toString('utf8')));
  readline.emitKeypressEvents(keyStream);
  keyStream.on('keypress', (str, key) => keypresses.push({ str, name: key?.name || null }));

  // Split \x1b[200~hello\nworld\x1b[201~ across both marker and payload boundaries
  rawIn.write('\x1b[20');
  rawIn.write('0~hel');
  rawIn.write('lo\nwo');
  rawIn.write('rld\x1b[20');
  rawIn.write('1~');

  assert.deepEqual(pastes, ['hello\nworld']);
  assert.equal(rawKeyChunks.length, 0, 'Bracketed paste must emit zero bytes to keyStream');
  assert.equal(keypresses.length, 0, 'Bracketed paste must emit zero keypress/Enter events');

  // SGR mouse packets still work cleanly alongside bracketed paste
  rawIn.write('\x1b[<0;14;');
  rawIn.write('8M\x1b[<0;14;8m');
  assert.deepEqual(mouseEvents, [
    { btn: 0, col: 14, row: 8, release: false },
    { btn: 0, col: 14, row: 8, release: true },
  ]);
  assert.equal(rawKeyChunks.length, 0);

  // Bare \x1b still flushes promptly after the short demux flush timeout
  rawIn.write('\x1b');
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(rawKeyChunks.join(''), '\x1b', 'Bare ESC should flush promptly to keyStream');

  // 2. destroyDemuxer() detaches the `data` listener cleanly and stops further processing
  keyStream.destroyDemuxer();
  assert.equal(rawIn.listenerCount('data'), 0);
  keyStream.destroyDemuxer(); // idempotent
  rawIn.write('\x1b[200~ignored\x1b[201~\x1b[<0;1;1Mq');
  assert.equal(pastes.length, 1);
  assert.equal(mouseEvents.length, 2);
  assert.equal(rawKeyChunks.join(''), '\x1b');

  // 3. installTerminalSafetyHooks registers & cleanly uninstalls all 6 listeners on a mock EventEmitter
  //    without leaking listeners on real `process`, and invokes restoreFn idempotently on SIGHUP & unhandledRejection.
  const hookEvents = ['SIGINT', 'SIGTERM', 'SIGHUP', 'exit', 'uncaughtException', 'unhandledRejection'];
  const processCountsBefore = Object.fromEntries(hookEvents.map((ev) => [ev, process.listenerCount(ev)]));

  const mockTarget = new EventEmitter();
  const uninstall = installTerminalSafetyHooks(() => {}, {
    target: mockTarget,
    exitFn: () => {},
  });
  for (const ev of hookEvents) {
    assert.equal(mockTarget.listenerCount(ev), 1, `Expected 1 listener for ${ev}`);
  }
  uninstall();
  for (const ev of hookEvents) {
    assert.equal(mockTarget.listenerCount(ev), 0, `Expected 0 listeners for ${ev} after uninstall`);
  }
  uninstall(); // idempotent

  // SIGHUP invokes restoreFn once (idempotently even if exit fired first), uninstalls listeners, and exits
  const mockSighup = new EventEmitter();
  let sighupRestores = 0;
  const sighupExits = [];
  installTerminalSafetyHooks(
    () => {
      sighupRestores++;
    },
    {
      target: mockSighup,
      exitFn: (code) => sighupExits.push(code),
    }
  );
  mockSighup.emit('exit');
  mockSighup.emit('SIGHUP');
  mockSighup.emit('SIGHUP');
  assert.equal(sighupRestores, 1);
  assert.deepEqual(sighupExits, [128 + (os.constants.signals.SIGHUP || 1)]);
  for (const ev of hookEvents) {
    assert.equal(mockSighup.listenerCount(ev), 0);
  }

  // unhandledRejection invokes restoreFn idempotently, forwards to onFatalError, uninstalls, and exits with 1
  const mockRejection = new EventEmitter();
  let rejRestores = 0;
  const rejExits = [];
  const fatalCalls = [];
  installTerminalSafetyHooks(
    () => {
      rejRestores++;
    },
    {
      target: mockRejection,
      exitFn: (code) => rejExits.push(code),
      onFatalError: (err, kind) => fatalCalls.push({ err, kind }),
    }
  );
  const syntheticErr = new Error('synthetic unhandled rejection');
  mockRejection.emit('unhandledRejection', syntheticErr);
  mockRejection.emit('exit');
  mockRejection.emit('unhandledRejection', syntheticErr);
  assert.equal(rejRestores, 1);
  assert.deepEqual(rejExits, [1]);
  assert.equal(fatalCalls.length, 1);
  assert.equal(fatalCalls[0].err, syntheticErr);
  assert.equal(fatalCalls[0].kind, 'unhandledRejection');
  for (const ev of hookEvents) {
    assert.equal(mockRejection.listenerCount(ev), 0);
  }

  // Verify zero listeners leaked onto real `process`
  for (const ev of hookEvents) {
    assert.equal(process.listenerCount(ev), processCountsBefore[ev], `Unexpected listener leak on real process for ${ev}`);
  }
});
