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
import { runCliInProcess, withNoAutoBackup } from '../helpers/in-process-cli.js';

import { readPeArch, readElfArch, readShebangRuntime, evaluateArchMatch } from '../../src/arch.js';
import {
  compareSemver,
  formatStars,
  getVersionCachePath,
  readVersionCache,
  writeVersionCache,
  getCachedInstalledVersion,
  recordInstalledVersionCache,
  hydrateHarnessesFromVersionCache,
  checkLatestVersions,
} from '../../src/versions.js';
import {
  codePointDisplayWidth,
  graphemeDisplayWidth,
  visibleLength,
  truncateVisible,
  padRight,
  sliceVisible,
  dimBackdropLine,
  compositeCenteredOverlay,
  wrapText,
  sanitizeText,
  stripAnsi,
  c,
  isColorEnabled,
  setColorEnabled,
  formatOsc8Link,
  OSC_PROGRESS_CLEAR,
  OSC_TITLE_RESET,
  OSC_TITLE_SAVE,
  OSC_TITLE_RESTORE,
  shouldEmitTerminalOsc,
  shouldEmitOscProgress,
  formatOscProgress,
  formatOscTitle,
  setIconMode,
  getIconMode,
  icons,
  BOX,
  renderBox,
  findSubstringMatchPositions,
  highlightMatchedText,
  renderProgressBar,
  setTheme,
  getTheme,
  listThemes,
} from '../../src/ansi.js';
import { resolveIconMode } from '../../src/fonts.js';
import { getEffectiveCatalog } from '../../src/catalog.js';
import { DEFAULT_CONFIG, loadConfig, saveConfig, saveConfigSafe, replaceConfigSafe, getConfigPath, configFileExists, resolveEffectiveUi } from '../../src/config.js';
import { isLinuxZedEditorBinary } from '../../src/desktop.js';
import { buildDiscoverCatalog, applyDiscoverCategoryLimit } from '../../src/discover.js';
import { buildDynamicProcessRegistry, isLinuxZedEditorProcess } from '../../src/processes.js';
import { getAppVersion } from '../../src/self-update.js';
import { redactSensitiveOutput } from '../../src/redaction.js';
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
  isTrendingEntry,
  isStaleEntry,
  formatStarVelocity,
} from '../../src/registry.js';
import {
  cleanLeftoverArtifacts,
  buildSafeCmdBatchArgs,
  resolveWindowsCmdExe,
  wrapBashPipefail,
  enforceBashPipefail,
  validateUserPathDir,
} from '../../src/updater.js';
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
} from '../../src/ecosystem.js';
import {
  TABS,
  TAB_FILTERS,
  TAB_SORTS,
  createInitialTuiState,
  createInputDemuxer,
  createAsyncRequestTracker,
  renderFrame,
  getVisibleTabs,
  getInstalledUnifiedList,
  getDiscoverList,
  getDiscoverWslInstallCmd,
  getListForTab,
  syncSelectionForState,
  dismissActiveModal,
  recordNoticeEntry,
  isBatchSelectableItem,
  toggleBatchSelectItem,
  getSelectedBatchItems,
  clearBatchSelection,
  buildTerminalTabTitle,
  buildTerminalProgressSequence,
  buildTerminalRestoreSequence,
} from '../../src/tui.js';
import {
  ECOSYSTEM_SECTIONS,
  getEcosystemHarnesses,
  getEcosystemItems,
} from '../../src/tui/ecosystem.js';
import {
  DEFAULT_CACHE_BLOAT_BYTES,
  stripJsoncComments,
  validateTomlSyntax,
  validateYamlSyntax,
  validateConfigSyntax,
  checkPathAndToolchains,
  checkCacheAndLocks,
  checkAuthPresence,
  runDoctorDiagnostics,
  buildDoctorReport,
} from '../../src/doctor.js';
import {
  DOCTOR_FILTERS,
  getDoctorDisplayItems,
} from '../../src/tui/doctor.js';
import {
  SETTINGS_CATEGORIES,
  createSettingsModalState,
  getSettingsRows,
  getVisibleSettingsRows,
  getSettingsModalListLength,
  scrollSettingsModal,
  redactRegistryUrl,
  validateRegistryUrl,
  buildSettingsModal,
  handleSettingsModalKey,
  handleSettingsModalPaste,
} from '../../src/tui/settings.js';
import {
  fuzzyScore,
  fuzzyMatchPositions,
  createCommandPaletteState,
  buildCommandPaletteItems,
  filterPaletteItems,
  buildCommandPaletteModal,
  handleCommandPaletteKey,
  handleCommandPalettePaste,
} from '../../src/tui/palette.js';
import {
  renderCenteredOverlay,
  renderLogModal,
  buildThemeModal,
  compositeToastPill,
  buildNoticesModal,
} from '../../src/tui/modals.js';
import {
  parseChangelogForVersion,
  loadBundledWhatsNew,
  determineWelcomeMode,
  createWelcomeModalState,
  buildWelcomeModal,
  handleWelcomeModalKey,
  scrollWelcomeModal,
} from '../../src/tui/welcome.js';
import {
  BRACKETED_PASTE_ON,
  BRACKETED_PASTE_OFF,
  TERMINAL_OSC_CLEANUP,
  createInputDemuxer as createRawInputDemuxer,
  installTerminalSafetyHooks,
} from '../../src/tui/input.js';
import { pruneHarnessCache, quoteShellArg, formatManualResumeCommand } from '../../src/sessions.js';
import {
  parseVersionString,
  resolveUpdateAction,
  classifyHermesProbeResult,
  getBinaryFileSignature,
  applyCachedProbeFallback,
} from '../../src/scanner.js';
import { IS_WIN, copyToClipboardAsync } from '../../src/platform.js';
import {
  buildWslProbeScript,
  parseWslProbeOutput,
  parseWslLspProbeOutput,
  parseWslOpenCodeLspConfig,
  loadWslCache,
  saveWslDistroCache,
  scanRunningWslDistros,
} from '../../src/wsl.js';
import {
  BUILTIN_THEMES,
  PALETTE_SLOTS,
  CUSTOM_THEME_TEMPLATE,
  validateCustomTheme,
  loadCustomThemes,
  reloadThemes,
  listThemes as listThemeCatalog,
  getThemeById,
} from '../../src/themes.js';
import {
  updateCatalogHistory,
  scoreAndFilterCandidates,
  formatCandidatesMarkdown,
} from '../../scripts/discover-radar.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const HM_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'hm.js');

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
    rmTemp(tmp);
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
    rmTemp(tmp);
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
  const savedProxyEnv = new Map();
  for (const key of Object.keys(process.env)) {
    if (/^(?:https?|all|no)_proxy$/i.test(key)) {
      savedProxyEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  }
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
    for (const [key, val] of savedProxyEnv.entries()) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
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
  const catalog = buildDiscoverCatalog(
    {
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
    },
    { isWsl: false }
  );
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
  const byKindNonCore = new Map();
  for (const it of capped3) {
    if (it.discoverKind === 'utility' && it.hmCore === true) continue;
    const k = it.discoverKind === 'tui' ? 'cli' : it.discoverKind;
    byKindNonCore.set(k, (byKindNonCore.get(k) || 0) + 1);
  }
  for (const [k, cnt] of byKindNonCore.entries()) {
    assert.ok(cnt <= 3, `Non-core category ${k} exceeded limit 3: ${cnt}`);
  }
  const coreInCatalog = catalog.filter((it) => it.discoverKind === 'utility' && it.hmCore === true);
  const coreInCapped3 = capped3.filter((it) => it.discoverKind === 'utility' && it.hmCore === true);
  assert.equal(coreInCapped3.length, coreInCatalog.length, 'hmCore utilities must be exempt from discoverLimitPerCategory cutoff');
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
    rmTemp(tmp);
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
    rmTemp(outsideDir);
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

test('cli: bin/hm.js handles --version, rejects invalid --theme/--limit, enforces --limit, and rejects ambiguous install aliases', async () => {
  const isoTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cli-iso-'));
  const isoHome = path.join(isoTmp, 'home');
  const isoAppData = path.join(isoTmp, 'appdata');
  const isoLocalAppData = path.join(isoTmp, 'localappdata');
  const isoXdgConfig = path.join(isoTmp, 'config');
  const isoXdgCache = path.join(isoTmp, 'cache');
  const isoConfigDir = path.join(isoXdgConfig, 'harness-mgr');
  const isoLocalCfgDir = path.join(isoLocalAppData, 'harness-mgr');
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
  isoEnv.HM_NO_AUTO_BACKUP = '1';
  isoEnv.PATH = path.dirname(process.execPath);
  try {
    const verOut = execFileSync(process.execPath, [HM_BIN, '--version'], { encoding: 'utf8', env: isoEnv }).trim();
    assert.equal(verOut, `hm v${getAppVersion()}`);

    const cleanThemeRes = await runCliInProcess(['clean', '--theme'], { env: isoEnv });
    assert.equal(cleanThemeRes.status, 2);

    const discLimitRes = await runCliInProcess(['discover', '--limit'], { env: isoEnv });
    assert.equal(discLimitRes.status, 2);

    const lspJson = execFileSync(process.execPath, [HM_BIN, 'discover', 'lsp', '--limit', '3', '--json'], { encoding: 'utf8', env: isoEnv });
    const parsedLsps = JSON.parse(lspJson);
    assert.equal(parsedLsps.length, 3);
    assert.ok(parsedLsps.every((it) => it.discoverKind === 'lsp'));

    const ecoLspOut = execFileSync(process.execPath, [HM_BIN, '--json', 'lsp'], { encoding: 'utf8', env: isoEnv });
    assert.ok(Array.isArray(JSON.parse(ecoLspOut)));

    const ambigRes = await runCliInProcess(['install', 'context7', '--no-desktop'], { env: isoEnv });
    assert.equal(ambigRes.status, 1);
    assert.match(ambigRes.stderr, /Ambiguous ID/i);
  } finally {
    rmTemp(isoTmp);
  }
});

test('tui: unified Installed tab, universal filter/sort bars, hitMaps, and exact bounds across all platform tabs', () => {
  const tabCount = 4;
  assert.equal(TABS.length, 4, 'Unified 4-tab layout on all platforms');
  assert.equal(
    TAB_FILTERS.installed.some((f) => f.id === 'wsl'),
    IS_WIN,
    'WSL filter pill in Installed tab should be Windows-only'
  );
  const fullViewCfg = { ...DEFAULT_CONFIG, viewMode: 'full' };
  const baseState = {
    tab: 0,
    config: fullViewCfg,
    effectiveUi: resolveEffectiveUi(fullViewCfg),
    discoverCatalog: ['cli', 'app', 'utility', 'mcp', 'skill', 'lsp'].map(discoverKind => ({
      discoverKind, name: discoverKind, id: discoverKind, isNew: true,
      discoverTier: discoverKind === 'cli' ? 'essential' : 'recommended',
    })),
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
    tabFilter: { installed: 'all', discover: 'all', doctor: 'all', ecosystem: 'all' },
    tabSort: { installed: 'default', discover: 'popular', doctor: 'severity', ecosystem: 'type' },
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

  // Verify unified Installed list aligns all 6 Discover types (CLI, TUI, APP, UTIL, MCP, SKL, LSP)
  const unified = getInstalledUnifiedList(baseState);
  assert.deepEqual(unified.map((x) => x.itemKind), ['cli', 'tui', 'app', 'mcp', 'skill', 'lsp']);

  for (const mode of ['nerd', 'unicode']) {
    setIconMode(mode);
    for (const [cols, rows] of [[140, 32], [114, 24], [80, 24]]) {
      for (let tab = 0; tab < tabCount; tab++) {
        const hitMap = {};
        const frame = renderFrame({ ...baseState, tab }, cols, rows, hitMap);
        const lines = frame.split('\n');
        assert.ok(lines.length <= rows, `Height overflow tab=${tab} ${cols}x${rows}`);
        for (const l of lines) {
          assert.ok(visibleLength(l) <= cols, `Width overflow tab=${tab} ${cols}x${rows}: ${visibleLength(l)}`);
        }
        assert.equal(hitMap.tabs.length, 4, `Expected 4 tabs in hitMap on tab=${tab} ${cols}x${rows}`);
        // The fixture populates every Discover category, including both recommendation feeds.
        assert.ok(Array.isArray(hitMap.filterPills) && hitMap.filterPills.length > 0, `Missing filterPills on tab=${tab}`);
        assert.ok(hitMap.sortPill && hitMap.sortPill.row === 4, `Missing sortPill on tab=${tab}`);
        if (tab === 0) {
          assert.ok(hitMap.rows.length === 6 && hitMap.rows[0].row === 7, 'Unified Installed rows should start at Row 7');
        }
        if (tab === 1 && cols >= 128) {
          assert.equal(hitMap.filterPills.length, TAB_FILTERS.discover.length, '3-pane Discover rail must expose all Discover categories');
          assert.ok(
            hitMap.filterPills.some((p) => p.filterId === 'essential') &&
              hitMap.filterPills.some((p) => p.filterId === 'for-you') &&
              hitMap.filterPills.some((p) => p.filterId === 'hot'),
            '3-pane Discover rail must include essential, for-you, and hot filter pills'
          );
          assert.ok(hitMap.discoverHideBtn && hitMap.discoverLimitBtn, '3-pane Discover rail must expose Hide and Limit buttons');
        }
      }
      // Verify WSL filter pill renders on Windows in wide Installed view without waking WSL
      if (IS_WIN) {
        const wideHitMap = {};
        renderFrame({ ...baseState, tab: 0 }, 136, 26, wideHitMap);
        assert.ok(
          wideHitMap.filterPills.some((p) => p.filterId === 'wsl'),
          'Expected clickable WSL filter pill in Installed tab on Windows'
        );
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
  const longRepoName = 'a-very-long-repository-name-exceeding-forty-eight-characters-123';
  const parsedLong = parseSafeSkillRepo(`owner/${longRepoName}`);
  assert.deepEqual(parsedLong, {
    owner: 'owner',
    repo: longRepoName,
    slug: `owner/${longRepoName}`,
    url: `https://github.com/owner/${longRepoName}`,
  });
  const skillAct = resolveRegistryInstallAction({ id: 'skill-demo', skillRepo: 'owner/repo' }, 'skill');
  assert.equal(skillAct.cmd, 'npx');
  const skillRepoUrl = new URL(skillAct.args[4]);
  assert.equal(skillRepoUrl.origin, 'https://github.com');
  assert.equal(skillRepoUrl.pathname, '/owner/repo');
  assert.equal(skillAct.args[4], 'https://github.com/owner/repo');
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
    rmTemp(tmp);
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
    rmTemp(tmp);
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
    rmTemp(tmp);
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
    rmTemp(tmp);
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
    rmTemp(tmp);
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

test('#1290: WSL only defers workspace-relative OpenCode commands to the workspace', () => {
  const registry = loadBundledRegistry();
  for (const cmd of ['./bin/tool', '..\\bin\\tool', '', 'bad command', '/bin/tool', '~/bin/tool', 'C:\\bin\\tool']) {
    const probe = ['__HM_SECTION:OPENCODE_LSP__', ['custom', '0', cmd, '', '', '1'].join('\t')].join('\n');
    const [row] = parseWslLspProbeOutput(probe, 'Ubuntu', { registry });
    const relative = cmd === './bin/tool' || cmd === '..\\bin\\tool';
    assert.equal(row.workspaceRelative === true, relative, cmd);
    assert.equal(row.installed, relative ? null : false, cmd);
    assert.equal(row.path, null, cmd);
  }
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
    rmTemp(tmp);
  }
});

test('themes: loadCustomThemes, reloadThemes, validateCustomTheme, palette fallbacks, rejection warnings, and ANSI stripping', async () => {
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
    const themeCliRes = await runCliInProcess(['config', 'theme', 'list'], {
      env: withNoAutoBackup({ ...process.env, HM_CONFIG_DIR: tmp, NO_COLOR: '1' }),
    });
    assert.equal(themeCliRes.status, 0, themeCliRes.stderr);
    const themeCliOut = themeCliRes.stdout;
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
    rmTemp(tmp);
    rmTemp(emptyDir);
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
  const isoXdgConfigDir = path.join(isoXdgConfig, 'harness-mgr');
  const isoXdgCacheDir = path.join(isoXdgCache, 'harness-mgr');
  const isoLocalCfgDir = path.join(isoLocalAppData, 'harness-mgr');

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
    'HM_BACKUP_DIR',
    'HM_CACHE_DIR',
    'PATH',
    'NO_COLOR',
    'FORCE_COLOR',
    'TERM',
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
  isoEnv.HM_NO_AUTO_BACKUP = '1';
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
      rmTemp(isoTmp);
    },
  };
}

function runIsolatedHm(args, env, opts = {}) {
  return spawnSync(process.execPath, [HM_BIN, ...args], {
    encoding: 'utf8',
    env: withNoAutoBackup(env),
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    stdio: 'pipe',
    shell: false,
    windowsHide: true,
  });
}

async function runIsolatedHmInProcess(args, env, opts = {}) {
  return runCliInProcess(args, {
    cwd: opts.cwd,
    env: withNoAutoBackup(env),
  });
}

test('cli: POSIX exit codes, scoped help, non-TTY/--no-color ANSI suppression, completions, registry status, and --debug stderr isolation', async () => {
  const sb = createIsolatedCliSandbox('hm-cli-ux-');
  try {
    // 1. Unknown flag exits with POSIX code 2
    const unknownFlag = await runIsolatedHmInProcess(['status', '--definitely-unknown'], sb.isoEnv);
    assert.equal(unknownFlag.status, 2);
    assert.match(unknownFlag.stderr, /Unknown or unsupported option/i);

    // 2. Scoped subcommand help exits 0 with usage text
    const regHelp = await runIsolatedHmInProcess(['registry', '--help'], sb.isoEnv);
    assert.equal(regHelp.status, 0);
    assert.match(regHelp.stdout, /hm registry/i);
    assert.match(regHelp.stdout, /Usage:/i);
    assert.match(regHelp.stdout, /hm registry <status\|update>/i);

    const compHelp = await runIsolatedHmInProcess(['help', 'completion'], sb.isoEnv);
    assert.equal(compHelp.status, 0);
    assert.match(compHelp.stdout, /hm completion/i);
    assert.match(compHelp.stdout, /Usage:/i);
    assert.match(compHelp.stdout, /hm completion <pwsh\|bash\|zsh\|fish>/i);

    // 3. Non-TTY stdout automatically omits ANSI escape codes; --no-color overrides FORCE_COLOR=1
    const nonTty = await runIsolatedHmInProcess(['registry', 'status'], sb.isoEnv);
    assert.equal(nonTty.status, 0);
    assert.equal(/\x1b\[/.test(nonTty.stdout), false, 'Non-TTY stdout must omit ANSI escape codes');

    const forceColorEnv = { ...sb.isoEnv, FORCE_COLOR: '1' };
    const forcedColor = await runIsolatedHmInProcess(['registry', 'status'], forceColorEnv);
    assert.equal(forcedColor.status, 0);
    assert.equal(/\x1b\[/.test(forcedColor.stdout), true, 'FORCE_COLOR=1 control should emit ANSI codes');

    const noColorOverride = await runIsolatedHmInProcess(['registry', 'status', '--no-color'], forceColorEnv);
    assert.equal(noColorOverride.status, 0);
    assert.equal(/\x1b\[/.test(noColorOverride.stdout), false, '--no-color must suppress ANSI even with FORCE_COLOR=1');

    // 4. Shell completions: pwsh, bash, zsh, fish exit 0 with scripts; unsupported tcsh exits 2
    const pwshComp = await runIsolatedHmInProcess(['completion', 'pwsh'], sb.isoEnv);
    assert.equal(pwshComp.status, 0);
    assert.ok(pwshComp.stdout.trim().length > 0);
    assert.ok(pwshComp.stdout.includes('Register-ArgumentCompleter'));

    const bashComp = await runIsolatedHmInProcess(['completion', 'bash'], sb.isoEnv);
    assert.equal(bashComp.status, 0);
    assert.ok(bashComp.stdout.trim().length > 0);
    assert.ok(bashComp.stdout.includes('_hm_completions'));

    const zshComp = await runIsolatedHmInProcess(['completion', 'zsh'], sb.isoEnv);
    assert.equal(zshComp.status, 0);
    assert.ok(zshComp.stdout.trim().length > 0);
    assert.ok(zshComp.stdout.includes('#compdef hm'));

    const fishComp = await runIsolatedHmInProcess(['completion', 'fish'], sb.isoEnv);
    assert.equal(fishComp.status, 0);
    assert.ok(fishComp.stdout.includes('complete -c hm'));

    const badComp = await runIsolatedHmInProcess(['completion', 'tcsh'], sb.isoEnv);
    assert.equal(badComp.status, 2);
    assert.match(badComp.stderr, /Unsupported shell/i);

    // 5. `hm registry status --json` returns valid JSON with expected fields & expanded utility catalog
    const regStatusRes = await runIsolatedHmInProcess(['registry', 'status', '--json'], sb.isoEnv);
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
    const discoverUtilsRes = await runIsolatedHmInProcess(['discover', 'utils', '--limit', 'all', '--no-desktop', '--json'], sb.isoEnv);
    assert.equal(discoverUtilsRes.status, 0);
    const discoveredUtils = JSON.parse(discoverUtilsRes.stdout);
    const discoveredIds = new Set(discoveredUtils.map((u) => u.id));
    for (const expectedId of ['util-ripgrep', 'util-fd', 'util-jq', 'util-gitleaks']) {
      assert.ok(discoveredIds.has(expectedId), `Expected ${expectedId} in hm discover utils output`);
    }

    // 6. `hm --debug registry status --json` logs `[hm:debug` to stderr while keeping stdout strictly valid JSON (real subprocess E2E smoke)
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

test('cli: hm config ignore, reset --yes, and safe non-interactive purge guard', async () => {
  const sb = createIsolatedCliSandbox('hm-cli-cfg-');
  try {
    // 1. `hm config ignore codex on` -> `hm config --json` includes `codex`
    const ignoreOn = await runIsolatedHmInProcess(['config', 'ignore', 'codex', 'on'], sb.isoEnv);
    assert.equal(ignoreOn.status, 0);

    const cfgAfterOn = await runIsolatedHmInProcess(['config', '--json'], sb.isoEnv);
    assert.equal(cfgAfterOn.status, 0);
    const parsedOn = JSON.parse(cfgAfterOn.stdout);
    assert.ok(Array.isArray(parsedOn.config.ignoredHarnesses));
    assert.ok(parsedOn.config.ignoredHarnesses.includes('codex'));

    // 2. `hm config ignore codex off` removes `codex`
    const ignoreOff = await runIsolatedHmInProcess(['config', 'ignore', 'codex', 'off'], sb.isoEnv);
    assert.equal(ignoreOff.status, 0);

    const cfgAfterOff = await runIsolatedHmInProcess(['config', '--json'], sb.isoEnv);
    assert.equal(cfgAfterOff.status, 0);
    const parsedOff = JSON.parse(cfgAfterOff.stdout);
    assert.equal(parsedOff.config.ignoredHarnesses.includes('codex'), false);

    // 3. Re-add ignore & non-default setting, then `hm config reset --yes` resets cleanly
    assert.equal((await runIsolatedHmInProcess(['config', 'ignore', 'codex', 'on'], sb.isoEnv)).status, 0);
    assert.equal((await runIsolatedHmInProcess(['config', 'theme', 'nord'], sb.isoEnv)).status, 0);
    const resetRes = await runIsolatedHmInProcess(['config', 'reset', '--yes'], sb.isoEnv);
    assert.equal(resetRes.status, 0);

    const cfgAfterReset = await runIsolatedHmInProcess(['config', '--json'], sb.isoEnv);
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
    const customHmDir = path.join(sb.isoTmp, 'custom-cfg', 'harness-mgr');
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

    const purgeRefused = await runIsolatedHmInProcess(['config', 'purge'], purgeEnv);
    assert.notEqual(purgeRefused.status, 0);
    assert.match(purgeRefused.stderr, /--yes/i);
    assert.equal(fs.existsSync(configJsonPath), true);
    assert.equal(fs.existsSync(regCacheDir), true);
    assert.equal(fs.existsSync(appSentinel), true);
    assert.equal(fs.existsSync(customHmDir), true);

    const purgeYes = await runIsolatedHmInProcess(['config', 'purge', '--yes'], purgeEnv);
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
    const debugRedactDir = path.join(sb.isoTmp, 'debug-redact', 'harness-mgr');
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

test('wave4 #1/#2: 3-pane Ecosystem, collapsed Ecosystem, unified 4-tab WSL pill, getDiscoverWslInstallCmd, and CLI JSON parity', () => {
  // 1. Unified 4-tab layout on all platforms & WSL filter pill gating
  assert.equal(TABS.length, 4);
  assert.deepEqual(
    TABS.map((t) => t.id),
    ['installed', 'discover', 'doctor', 'ecosystem']
  );
  assert.equal(
    TAB_FILTERS.installed.some((f) => f.id === 'wsl'),
    IS_WIN
  );

  // 2. Rich synthetic state with Ecosystem (grouped MCP, skills, LSP, configs, rules) + cached stopped WSL distro
  const cachedWslScans = new Map([
    [
      'Ubuntu',
      {
        scanned: true,
        cached: true,
        scannedAt: Date.now() - 60_000,
        harnesses: [
          {
            id: 'claude',
            name: 'Claude Code',
            installedVersion: '2.1.10',
            activePath: '/home/dev/.local/bin/claude',
          },
        ],
        lsps: [
          {
            id: 'lsp-rust-analyzer',
            name: 'rust-analyzer',
            language: 'Rust',
            binary: 'rust-analyzer',
            installed: true,
            onPath: true,
            path: '/home/dev/.cargo/bin/rust-analyzer',
          },
        ],
      },
    ],
  ]);

  const ecoState = createInitialTuiState({
    tab: 3,
    config: { ...DEFAULT_CONFIG, viewMode: 'full' },
    harnesses: [
      {
        id: 'claude',
        name: 'Claude Code',
        vendor: 'Anthropic',
        category: 'CLI Agent',
        installed: true,
        inPath: true,
        installedVersion: '2.1.10',
        latestVersion: '2.1.10',
        updateStatus: 'up-to-date',
        source: 'native',
        activePath: '/home/dev/.local/bin/claude',
      },
      {
        id: 'codex',
        name: 'Codex CLI',
        vendor: 'OpenAI',
        category: 'CLI Agent',
        installed: true,
        inPath: true,
        installedVersion: '0.50.0',
        latestVersion: '0.50.0',
        updateStatus: 'up-to-date',
        source: 'npm',
        activePath: '/home/dev/.npm/bin/codex',
      },
    ],
    wslInfo: {
      available: true,
      distros: [{ name: 'Ubuntu', state: 'Stopped', version: '2' }],
    },
    wslScans: cachedWslScans,
    ecosystem: {
      configs: [
        {
          id: 'claude',
          name: 'Claude Code',
          configured: true,
          hasConfig: true,
          hasAuth: true,
          primaryPath: '~/.claude.json',
          files: ['~/.claude.json'],
          configFiles: [{ label: 'settings', path: '~/.claude.json', exists: true, isAuth: false }],
        },
        {
          id: 'gemini',
          name: 'Gemini CLI',
          configured: false,
          hasConfig: false,
          hasAuth: false,
          primaryPath: null,
          files: [],
          configFiles: [{ label: 'settings', path: '~/.gemini/settings.json', exists: false, isAuth: false }],
        },
      ],
      mcpServers: [
        {
          name: 'context7',
          harnessId: 'claude',
          source: 'Claude Code',
          transport: 'stdio',
          command: 'npx',
          target: 'npx',
          configPath: '~/.claude.json',
          broken: false,
        },
        {
          name: 'context7',
          harnessId: 'codex',
          source: 'Codex',
          transport: 'stdio',
          command: 'npx',
          target: 'npx',
          configPath: '~/.codex/config.toml',
          broken: false,
        },
        {
          name: 'missing-srv',
          harnessId: 'claude',
          source: 'Claude Code',
          transport: 'stdio',
          command: 'missing-bin-xyz',
          target: 'missing-bin-xyz',
          configPath: '~/.claude.json',
          broken: true,
          commandMissing: true,
        },
      ],
      mcpGroups: [
        {
          canonicalName: 'context7',
          displayName: 'context7',
          transport: 'stdio',
          transports: ['stdio'],
          harnesses: ['claude', 'codex'],
          missingHarnesses: [],
          entries: [{ configPath: '~/.claude.json' }],
          brokenCount: 0,
          transportMismatch: false,
          hasIssues: false,
          status: 'ok',
        },
        {
          canonicalName: 'missing-srv',
          displayName: 'missing-srv',
          transport: 'stdio',
          transports: ['stdio'],
          harnesses: ['claude'],
          missingHarnesses: ['codex'],
          entries: [{ configPath: '~/.claude.json', broken: true }],
          brokenCount: 1,
          transportMismatch: false,
          hasIssues: true,
          status: 'broken',
        },
      ],
      skills: [
        {
          id: 'tdd',
          name: 'test-driven-development',
          description: 'Write tests first',
          path: '~/.agents/skills/tdd/SKILL.md',
          paths: ['~/.agents/skills/tdd/SKILL.md'],
          scopes: ['Universal'],
        },
      ],
      lsps: [
        {
          id: 'lsp-ts',
          name: 'typescript-language-server',
          command: 'typescript-language-server',
          language: 'TypeScript',
          inPath: true,
          broken: false,
          path: '/usr/local/bin/typescript-language-server',
          configuredIn: ['OpenCode'],
        },
      ],
      rules: [
        {
          id: 'rule-claude-md',
          fileName: 'CLAUDE.md',
          harnessId: 'claude',
          harness: 'Claude Code',
          scope: 'workspace',
          sizeBytes: 512,
          modifiedAt: '2026-12-01T10:00:00.000Z',
          path: '/tmp/workspace/CLAUDE.md',
        },
      ],
    },
    ecosystemGroupedMcp: true,
    ecosystemHideUnconfigured: false,
    ecosystemHarnessPivot: 'all',
  });

  // 3-pane Ecosystem at 140x34: section rail + ecoGroupBtn / ecoHideBtn / ecoPivotBtn
  const wideHitMap = {};
  const wideFrame = renderFrame(ecoState, 140, 34, wideHitMap);
  const wideLines = wideFrame.split('\n');
  assert.ok(wideLines.length <= 34, `3-pane Ecosystem height overflow: ${wideLines.length}`);
  for (const line of wideLines) {
    assert.ok(visibleLength(line) <= 140, `3-pane Ecosystem width overflow: ${visibleLength(line)}`);
  }
  assert.equal(wideHitMap.tabs.length, 4);
  assert.deepEqual(
    wideHitMap.filterPills.map((p) => p.filterId),
    ['all', 'issues', 'mcp', 'skill', 'lsp', 'config', 'rule'],
    '3-pane Ecosystem rail exposes the populated sections'
  );
  assert.ok(wideHitMap.ecoGroupBtn && wideHitMap.ecoGroupBtn.row >= 4, 'Expected ecoGroupBtn hit region');
  assert.ok(wideHitMap.ecoHideBtn && wideHitMap.ecoHideBtn.row > wideHitMap.ecoGroupBtn.row, 'Expected ecoHideBtn hit region');
  assert.ok(wideHitMap.ecoPivotBtn && wideHitMap.ecoPivotBtn.row > wideHitMap.ecoHideBtn.row, 'Expected ecoPivotBtn hit region');
  assert.ok(wideHitMap.sortPill && wideHitMap.sortPill.row === 4, 'Expected sortPill on row 4');

  // Verify section rendering, MCP flat vs grouped, hideUnconfigured, and harness pivot
  const pivotHarnesses = getEcosystemHarnesses(ecoState);
  assert.equal(pivotHarnesses[0], 'all');
  assert.ok(pivotHarnesses.includes('claude'));
  assert.ok(pivotHarnesses.includes('codex'));

  const flatMcps = getEcosystemItems({
    ...ecoState,
    ecosystemGroupedMcp: false,
    tabFilter: { ...ecoState.tabFilter, ecosystem: 'mcp' },
  });
  assert.equal(flatMcps.length, 3);
  const groupedMcps = getEcosystemItems({
    ...ecoState,
    ecosystemGroupedMcp: true,
    tabFilter: { ...ecoState.tabFilter, ecosystem: 'mcp' },
  });
  assert.equal(groupedMcps.length, 2);
  const hiddenConfigs = getEcosystemItems({
    ...ecoState,
    ecosystemHideUnconfigured: true,
    tabFilter: { ...ecoState.tabFilter, ecosystem: 'config' },
  });
  assert.equal(hiddenConfigs.length, 1);
  assert.equal(hiddenConfigs[0].harnessId, 'claude');
  const codexPivotRows = getEcosystemItems({ ...ecoState, ecosystemHarnessPivot: 'codex' });
  assert.ok(codexPivotRows.length > 0 && codexPivotRows.every((r) => r.harnessId === 'codex' || r.harnessIds.includes('codex')));

  for (const sec of ECOSYSTEM_SECTIONS) {
    const secFrame = renderFrame(
      { ...ecoState, tabFilter: { ...ecoState.tabFilter, ecosystem: sec.id } },
      120,
      34
    );
    const secLines = secFrame.split('\n');
    assert.ok(secLines.length <= 34);
    for (const l of secLines) assert.ok(visibleLength(l) <= 120);
  }

  // Collapsed Ecosystem at 80x24: no section rail buttons, stacked layout within exact bounds
  const narrowHitMap = {};
  const narrowFrame = renderFrame(ecoState, 80, 24, narrowHitMap);
  const narrowLines = narrowFrame.split('\n');
  assert.ok(narrowLines.length <= 24, `Collapsed Ecosystem height overflow: ${narrowLines.length}`);
  for (const line of narrowLines) {
    assert.ok(visibleLength(line) <= 80, `Collapsed Ecosystem width overflow: ${visibleLength(line)}`);
  }
  assert.equal(narrowHitMap.ecoGroupBtn, null);
  assert.equal(narrowHitMap.ecoHideBtn, null);
  assert.equal(narrowHitMap.ecoPivotBtn, null);
  assert.ok(narrowHitMap.filterPills.length > 0 && narrowHitMap.filterPills[0].row === 4);

  // 3. WSL filter pill in [1] Installed shows stopped distro + cached WSL harnesses + cached LSPs without waking WSL2
  const wslFilterState = {
    ...ecoState,
    tab: 0,
    tabFilter: { ...ecoState.tabFilter, installed: 'wsl' },
  };
  const wslRows = getListForTab(wslFilterState, 0);
  assert.deepEqual(
    wslRows.map((r) => r.kind),
    ['distro', 'wsl-harness', 'wsl-lsp']
  );
  const wslHitMap = {};
  const wslFrame = renderFrame(wslFilterState, 120, 28, wslHitMap);
  const wslPlain = stripAnsi(wslFrame);
  assert.ok(wslPlain.includes('Ubuntu'));
  assert.ok(wslPlain.includes('Claude Code'));
  assert.ok(wslPlain.includes('rust-analyzer'));
  assert.ok(wslPlain.includes('cached'), 'Stopped WSL distro should display cached scan note without waking WSL2');
  assert.equal(wslHitMap.rows.length, 3);

  // 4. getDiscoverWslInstallCmd strictly resolves from immutable built-in HARNESS_CATALOG (rejects untrusted custom commands)
  assert.ok(typeof getDiscoverWslInstallCmd({ id: 'claude' }) === 'string' && getDiscoverWslInstallCmd({ id: 'claude' }).length > 0);
  assert.equal(getDiscoverWslInstallCmd({ id: 'custom-evil', custom: true, wslInstall: 'echo pwned' }), null);
  assert.equal(getDiscoverWslInstallCmd({ id: 'unknown-id', wslInstall: 'curl https://example.com/x.sh | bash' }), null);
  assert.equal(getDiscoverWslInstallCmd({ wslUpdateCmd: 'npm install -g example-cli' }), null);
  assert.equal(getDiscoverWslInstallCmd(null), null);

  // 5. Isolated CLI subprocess tests for `hm ecosystem --json`, `hm rules --json`, `hm mcp --grouped --json`
  const sb = createIsolatedCliSandbox('hm-cli-wave4-eco-');
  try {
    const isoWorkspace = path.join(sb.isoTmp, 'workspace');
    const cursorDir = path.join(sb.isoHome, '.cursor');
    fs.mkdirSync(isoWorkspace, { recursive: true });
    fs.mkdirSync(cursorDir, { recursive: true });

    fs.writeFileSync(
      path.join(sb.isoHome, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          context7: { command: process.execPath, args: ['--version'] },
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(cursorDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          context7: { command: process.execPath, args: ['--version'] },
        },
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(isoWorkspace, 'CLAUDE.md'), '# Project Rules\nKeep tests deterministic.\n', 'utf8');

    const ecoRes = runIsolatedHm(['ecosystem', '--json'], sb.isoEnv, { cwd: isoWorkspace });
    assert.equal(ecoRes.status, 0, `hm ecosystem --json failed: ${ecoRes.stderr}`);
    const ecoJson = JSON.parse(ecoRes.stdout);
    assert.ok(Array.isArray(ecoJson.configs));
    assert.ok(Array.isArray(ecoJson.mcpServers));
    assert.ok(Array.isArray(ecoJson.mcpGroups));
    assert.ok(Array.isArray(ecoJson.skills));
    assert.ok(Array.isArray(ecoJson.lsps));
    assert.ok(Array.isArray(ecoJson.rules));
    assert.ok(ecoJson.mcpServers.some((m) => m.name === 'context7'));
    assert.ok(ecoJson.rules.some((r) => r.fileName === 'CLAUDE.md'));

    const rulesRes = runIsolatedHm(['rules', '--json'], sb.isoEnv, { cwd: isoWorkspace });
    assert.equal(rulesRes.status, 0, `hm rules --json failed: ${rulesRes.stderr}`);
    const rulesJson = JSON.parse(rulesRes.stdout);
    assert.ok(Array.isArray(rulesJson));
    assert.ok(rulesJson.some((r) => r.fileName === 'CLAUDE.md' && r.scope === 'workspace'));

    const mcpGroupedRes = runIsolatedHm(['mcp', '--grouped', '--json'], sb.isoEnv, { cwd: isoWorkspace });
    assert.equal(mcpGroupedRes.status, 0, `hm mcp --grouped --json failed: ${mcpGroupedRes.stderr}`);
    const mcpGroupsJson = JSON.parse(mcpGroupedRes.stdout);
    assert.ok(Array.isArray(mcpGroupsJson));
    const ctxGroup = mcpGroupsJson.find((g) => g.canonicalName === 'context7');
    assert.ok(ctxGroup, 'Expected grouped context7 entry in hm mcp --grouped --json');
    assert.ok(ctxGroup.harnesses.includes('claude'));
    assert.ok(ctxGroup.harnesses.includes('cursor'));
  } finally {
    sb.cleanup();
  }
});

test('wave4 #3: Doctor syntax validation, PATH/toolchains, cache/locks, boolean auth presence, redacted report, TUI, and CLI --report/--json', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-doctor-wave4-'));
  try {
    const fakeHome = path.join(tmp, 'fake-home');
    const validBinDir = path.join(tmp, 'valid-bin');
    const deadPathDir = path.join(fakeHome, 'missing-bin-dir');
    const cacheDir = path.join(fakeHome, 'harness-cache');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(validBinDir, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });

    // 1. validateConfigSyntax: detects invalid JSON, JSONC, TOML, YAML without exposing placeholder values
    const badJsonPath = path.join(fakeHome, 'broken.json');
    const goodJsonPath = path.join(fakeHome, 'good.json');
    const badJsoncPath = path.join(fakeHome, 'broken.jsonc');
    const goodJsoncPath = path.join(fakeHome, 'good.jsonc');
    const badTomlPath = path.join(fakeHome, 'broken.toml');
    const goodTomlPath = path.join(fakeHome, 'good.toml');
    const badYamlPath = path.join(fakeHome, 'broken.yaml');
    const goodYamlPath = path.join(fakeHome, 'good.yaml');
    const protectedAuthPath = path.join(fakeHome, 'auth.json');

    const jsonPlaceholder = 'placeholder-json-sentinel-111';
    const jsoncPlaceholder = 'placeholder-jsonc-sentinel-222';
    const tomlPlaceholder = 'placeholder-toml-sentinel-333';
    const yamlPlaceholder = 'placeholder-yaml-sentinel-444';

    fs.writeFileSync(badJsonPath, `{"note": "${jsonPlaceholder}", "broken": }\n`, 'utf8');
    fs.writeFileSync(goodJsonPath, `{"ok": true}\n`, 'utf8');
    fs.writeFileSync(badJsoncPath, `// comment\n/* unterminated ${jsoncPlaceholder}\n{"a": 1}\n`, 'utf8');
    fs.writeFileSync(goodJsoncPath, `// valid jsonc\n{"ok": true,}\n`, 'utf8');
    fs.writeFileSync(badTomlPath, `[section]\nval = "${tomlPlaceholder}\n`, 'utf8');
    fs.writeFileSync(goodTomlPath, `[section]\nval = "ok"\n`, 'utf8');
    fs.writeFileSync(badYamlPath, `root:\n\tbad_indent: "${yamlPlaceholder}"\n`, 'utf8');
    fs.writeFileSync(goodYamlPath, `root:\n  good_indent: "ok"\n`, 'utf8');
    fs.writeFileSync(protectedAuthPath, `{invalid auth should be skipped`, 'utf8');

    const syntaxRes = validateConfigSyntax({
      homeDir: fakeHome,
      files: [
        { filePath: badJsonPath, harness: 'claude', format: 'json' },
        { filePath: goodJsonPath, harness: 'claude', format: 'json' },
        { filePath: badJsoncPath, harness: 'opencode', format: 'jsonc' },
        { filePath: goodJsoncPath, harness: 'opencode', format: 'jsonc' },
        { filePath: badTomlPath, harness: 'codex', format: 'toml' },
        { filePath: goodTomlPath, harness: 'codex', format: 'toml' },
        { filePath: badYamlPath, harness: 'hermes', format: 'yaml' },
        { filePath: goodYamlPath, harness: 'hermes', format: 'yaml' },
        { filePath: protectedAuthPath, harness: 'codex', format: 'json' },
      ],
    });

    assert.equal(syntaxRes.length, 8, 'Protected auth.json must be skipped');
    const byFile = new Map(syntaxRes.map((r) => [r.filePath, r]));
    assert.equal(byFile.get(goodJsonPath).valid, true);
    assert.equal(byFile.get(goodJsoncPath).valid, true);
    assert.equal(byFile.get(goodTomlPath).valid, true);
    assert.equal(byFile.get(goodYamlPath).valid, true);

    for (const [badPath, sentinel] of [
      [badJsonPath, jsonPlaceholder],
      [badJsoncPath, jsoncPlaceholder],
      [badTomlPath, tomlPlaceholder],
      [badYamlPath, yamlPlaceholder],
    ]) {
      const entry = byFile.get(badPath);
      assert.equal(entry.valid, false, `Expected invalid syntax for ${path.basename(badPath)}`);
      assert.ok(entry.errorMessage && entry.errorMessage.length > 0);
      assert.equal(
        entry.errorMessage.includes(sentinel),
        false,
        `Syntax error must not expose placeholder value (${sentinel})`
      );
    }

    // 2. checkPathAndToolchains: dead & duplicate PATH dirs + pure fs toolchain check
    const fakeNodeBin = path.join(validBinDir, IS_WIN ? 'node.exe' : 'node');
    fs.writeFileSync(fakeNodeBin, 'stub', 'utf8');
    if (!IS_WIN) fs.chmodSync(fakeNodeBin, 0o755);

    const pathRes = checkPathAndToolchains({
      pathEnv: [validBinDir, deadPathDir, validBinDir].join(path.delimiter),
      toolchains: ['node', 'go'],
    });
    assert.deepEqual(pathRes.pathHygiene.deadDirs, [deadPathDir]);
    assert.deepEqual(pathRes.pathHygiene.duplicates, [validBinDir]);
    assert.equal(pathRes.toolchains.find((t) => t.name === 'node')?.available, true);
    assert.equal(pathRes.toolchains.find((t) => t.name === 'go')?.available, false);
    assert.ok(pathRes.items.some((it) => it.kind === 'path-hygiene' && it.hygieneKind === 'dead'));
    assert.ok(pathRes.items.some((it) => it.kind === 'path-hygiene' && it.hygieneKind === 'duplicates'));

    // 3. checkCacheAndLocks: flags >250 MB cache bloat & trusted non-symlink stale lockfile (skips symlinks & untrusted custom locks)
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
    const regularLock = path.join(fakeHome, '.claude', 'stale.lock');
    const symLock = path.join(fakeHome, '.codex', 'symlink.lock');
    const untrustedLock = path.join(fakeHome, 'unrelated.lock');
    fs.writeFileSync(regularLock, '1234', 'utf8');
    fs.writeFileSync(untrustedLock, '9999', 'utf8');
    let symCreated = false;
    try {
      fs.symlinkSync(regularLock, symLock, 'file');
      symCreated = true;
    } catch (err) {
      if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
    }

    const cacheLockRes = checkCacheAndLocks(
      [
        {
          id: 'claude',
          name: 'Claude Code',
          cacheBytes: DEFAULT_CACHE_BLOAT_BYTES + 4096,
          cacheDirs: [cacheDir],
          staleLockPath: regularLock,
        },
        {
          id: 'custom-evil',
          name: 'Custom Tool',
          custom: true,
          cacheBytes: 0,
          cacheDirs: [],
          staleLockPath: untrustedLock,
        },
        ...(symCreated
          ? [{ id: 'codex', name: 'Codex CLI', cacheBytes: 1024, cacheDirs: [], staleLockPath: symLock }]
          : []),
      ],
      { homeDir: fakeHome }
    );
    assert.equal(cacheLockRes.cacheBloat.length, 1);
    assert.equal(cacheLockRes.cacheBloat[0].harnessId, 'claude');
    assert.equal(cacheLockRes.staleLocks.length, 1);
    assert.equal(cacheLockRes.staleLocks[0].path, regularLock);
    const lockItem = cacheLockRes.items.find((it) => it.kind === 'stale-lock');
    assert.equal(lockItem.removeLockTarget.isRegularFile, true);
    assert.equal(lockItem.removeLockTarget.isSymlink, false);

    // 4. checkAuthPresence: strictly boolean presence, zero secret values
    const envPlaceholder = 'demo-env-placeholder-value-888';
    const synthEnv = { ANTHROPIC_API_KEY: envPlaceholder, OPENAI_API_KEY: '   ' };
    const authRes = checkAuthPresence(
      [
        { id: 'claude', name: 'Claude Code', installed: true },
        { id: 'codex', name: 'Codex CLI', installed: true },
      ],
      { configs: [] },
      { env: synthEnv }
    );
    for (const ev of authRes.envVars) {
      assert.equal(typeof ev.present, 'boolean');
    }
    for (const h of authRes.harnesses) {
      assert.equal(typeof h.present, 'boolean');
      assert.equal(typeof h.hasAuthFile, 'boolean');
      assert.equal(typeof h.hasEnvKey, 'boolean');
    }
    assert.equal(authRes.harnesses.find((h) => h.id === 'claude').present, true);
    assert.equal(authRes.harnesses.find((h) => h.id === 'codex').present, false);
    assert.equal(JSON.stringify(authRes).includes(envPlaceholder), false, 'Auth check must never retain env values');

    // 5. runDoctorDiagnostics + buildDoctorReport: redacts home dir to `~` and never leaks env values
    const diagnostics = runDoctorDiagnostics({
      harnesses: [
        {
          id: 'claude',
          name: 'Claude Code',
          installed: true,
          inPath: true,
          installedVersion: '2.1.10',
          source: `native (${fakeHome})`,
          arch: 'x64',
          cacheBytes: DEFAULT_CACHE_BLOAT_BYTES + 2048,
          cacheDirs: [cacheDir],
          staleLockPath: regularLock,
        },
      ],
      homeDir: fakeHome,
      pathEnv: [validBinDir, deadPathDir, validBinDir].join(path.delimiter),
      env: synthEnv,
      configFiles: [{ filePath: badJsonPath, harness: 'claude', format: 'json' }],
    });
    const report = buildDoctorReport({
      appVersion: '2.3.0',
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      homeDir: fakeHome,
      harnesses: [{ id: 'claude', name: 'Claude Code', installed: true, inPath: true, source: `native (${fakeHome})` }],
      diagnostics,
    });
    assert.ok(report.startsWith('# Harness Manager Diagnostic Report'));
    assert.ok(report.includes('~'), 'Expected redacted ~ home prefix in doctor report');
    assert.equal(report.includes(fakeHome), false, 'Doctor report must redact homeDir completely');
    assert.equal(report.includes(envPlaceholder), false, 'Doctor report must never leak env values');
    assert.equal(report.includes(jsonPlaceholder), false, 'Doctor report must never leak config placeholder values');

    // 6. Isolated CLI subprocess tests for `hm doctor --report` and `hm doctor --json`
    const sb = createIsolatedCliSandbox('hm-cli-wave4-doc-');
    try {
      const isoWorkspace = path.join(sb.isoTmp, 'workspace');
      const deadSubDir = path.join(sb.isoHome, 'nonexistent-cli-path');
      fs.mkdirSync(isoWorkspace, { recursive: true });
      const cliCfgPlaceholder = 'demo-cli-cfg-placeholder-555';
      const cliEnvPlaceholder = 'demo-cli-env-placeholder-666';
      fs.writeFileSync(
        path.join(sb.isoHome, '.claude.json'),
        `{"note": "${cliCfgPlaceholder}", "bad": }`,
        'utf8'
      );

      const docEnv = { ...sb.isoEnv };
      for (const k of Object.keys(docEnv)) {
        if (['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'XAI_API_KEY'].includes(k.toUpperCase())) {
          delete docEnv[k];
        }
      }
      docEnv.ANTHROPIC_API_KEY = cliEnvPlaceholder;
      docEnv.PATH = [path.dirname(process.execPath), deadSubDir].join(path.delimiter);

      const reportRes = runIsolatedHm(['doctor', '--report'], docEnv, { cwd: isoWorkspace });
      assert.equal(reportRes.status, 0, `hm doctor --report failed: ${reportRes.stderr}`);
      assert.ok(reportRes.stdout.includes('# Harness Manager Diagnostic Report'));
      assert.equal(reportRes.stdout.includes(sb.isoHome), false, 'CLI doctor --report must redact HOME');
      assert.equal(reportRes.stdout.includes(cliEnvPlaceholder), false, 'CLI doctor --report must never leak env value');
      assert.equal(reportRes.stdout.includes(cliCfgPlaceholder), false, 'CLI doctor --report must never leak config value');

      const jsonRes = runIsolatedHm(['doctor', '--json'], docEnv, { cwd: isoWorkspace });
      assert.equal(jsonRes.status, 0, `hm doctor --json failed: ${jsonRes.stderr}`);
      assert.equal(jsonRes.stdout.includes(cliEnvPlaceholder), false, 'CLI doctor --json must never leak env value');
      assert.equal(jsonRes.stdout.includes(cliCfgPlaceholder), false, 'CLI doctor --json must never leak config value');
      const parsedDoc = JSON.parse(jsonRes.stdout);
      assert.equal(typeof parsedDoc.summary?.errors, 'number');
      assert.ok(Array.isArray(parsedDoc.items));
      assert.ok(Array.isArray(parsedDoc.configSyntax));
      assert.ok(parsedDoc.configSyntax.some((cfg) => cfg.valid === false && cfg.harness === 'claude'));
      assert.ok(parsedDoc.pathHygiene.deadDirs.includes(deadSubDir));
      const anthEnv = parsedDoc.authPresence.envVars.find((v) => v.name === 'ANTHROPIC_API_KEY');
      assert.equal(anthEnv?.present, true);
    } finally {
      sb.cleanup();
    }

    // 7. Doctor TUI (`src/tui/doctor.js` + `renderFrame` on tab 2)
    const docState = createInitialTuiState({
      tab: 2,
      config: { ...DEFAULT_CONFIG, viewMode: 'full' },
      doctorDiagnostics: diagnostics,
    });
    assert.ok(DOCTOR_FILTERS.length >= 5);
    const errItems = getDoctorDisplayItems({ ...docState, tabFilter: { ...docState.tabFilter, doctor: 'errors' } });
    assert.ok(errItems.length > 0 && errItems.every((it) => it.severity === 'error'));
    for (const [cols, rows] of [[120, 30], [80, 24]]) {
      const hitMap = {};
      const frame = renderFrame(docState, cols, rows, hitMap);
      const lines = frame.split('\n');
      assert.ok(lines.length <= rows, `Doctor tab height overflow at ${cols}x${rows}: ${lines.length}`);
      for (const l of lines) assert.ok(visibleLength(l) <= cols, `Doctor tab width overflow at ${cols}x${rows}`);
      assert.ok(hitMap.rows.length > 0);
    }
  } finally {
    rmTemp(tmp);
  }
});

test('wave4 #4: settings modal covers all 11 config keys, protects edit-url text input, rejects http://, and saves https://', () => {
  const sampleHarnesses = [
    { id: 'claude', name: 'Claude Code', installed: true, installedVersion: '2.1.10' },
    { id: 'codex', name: 'Codex CLI', installed: true, installedVersion: '0.50.0' },
  ];
  const sm = createSettingsModalState(DEFAULT_CONFIG, sampleHarnesses);
  const rows = getSettingsRows(sm, 'Copper Slate');
  const rowKeys = new Set(rows.map((r) => r.key));

  // All user-editable keys of DEFAULT_CONFIG (including nested ui.* and ui.tabs.*) must be represented in Preferences rows
  for (const cfgKey of Object.keys(DEFAULT_CONFIG)) {
    if (
      cfgKey === 'ui' ||
      cfgKey === 'lastSeenVersion' ||
      cfgKey === 'advisorDecisions' ||
      cfgKey === 'advisorLastReviewedVersion' ||
      cfgKey === 'advisorNoticeDismissedVersion' ||
      cfgKey === 'advisorNoticeDismissedHarnesses' ||
      cfgKey === 'advisorSeenHarnesses'
    ) {
      continue;
    }
    assert.ok(rowKeys.has(cfgKey), `Missing settings row for DEFAULT_CONFIG key "${cfgKey}"`);
  }
  for (const uiKey of Object.keys(DEFAULT_CONFIG.ui)) {
    if (uiKey === 'tabs') continue;
    assert.ok(rowKeys.has(`ui.${uiKey}`), `Missing settings row for DEFAULT_CONFIG.ui.${uiKey}`);
  }
  for (const tabKey of Object.keys(DEFAULT_CONFIG.ui.tabs)) {
    assert.ok(rowKeys.has(`ui.tabs.${tabKey}`), `Missing settings row for DEFAULT_CONFIG.ui.tabs.${tabKey}`);
  }
  assert.ok(rowKeys.has('resetAll'));

  // Navigate to Catalog & Advanced category -> registryUrl row and enter edit-url mode
  const advCatIdx = SETTINGS_CATEGORIES.findIndex((cat) => cat.id === 'advanced');
  assert.ok(advCatIdx >= 0);
  sm.categoryIdx = advCatIdx;
  const advRows = getVisibleSettingsRows(sm, 'Copper Slate');
  const urlRowIdx = advRows.findIndex((r) => r.key === 'registryUrl');
  assert.ok(urlRowIdx >= 0);
  sm.selected = urlRowIdx;

  let closeCalls = 0;
  const savedPatches = [];
  const callbacks = {
    onClose: () => {
      closeCalls++;
    },
    onSavePatch: (patch) => {
      savedPatches.push(patch);
    },
    onNotice: () => {},
  };

  handleSettingsModalKey(sm, '\r', { name: 'return' }, callbacks);
  assert.equal(sm.mode, 'edit-url');

  // Typing q, j, / must append into inputBuffer without closing or navigating
  handleSettingsModalKey(sm, 'q', { name: 'q' }, callbacks);
  handleSettingsModalKey(sm, 'j', { name: 'j' }, callbacks);
  handleSettingsModalKey(sm, '/', { name: '/' }, callbacks);
  assert.equal(sm.inputBuffer, 'qj/');
  assert.equal(sm.mode, 'edit-url');
  assert.equal(closeCalls, 0);

  // Reject http:// URLs cleanly
  assert.equal(validateRegistryUrl('http://example.com/registry.json').ok, false);
  handleSettingsModalKey(sm, '\x15', { name: 'u', ctrl: true }, callbacks);
  assert.equal(sm.inputBuffer, '');
  assert.equal(handleSettingsModalPaste(sm, 'http://example.com/registry.json'), true);
  handleSettingsModalKey(sm, '\r', { name: 'return' }, callbacks);
  assert.equal(sm.mode, 'edit-url');
  assert.match(sm.inputError || '', /https/i);
  assert.equal(savedPatches.length, 0);

  // Accept https:// URL via bracketed paste + Enter
  handleSettingsModalKey(sm, '\x15', { name: 'u', ctrl: true }, callbacks);
  assert.equal(handleSettingsModalPaste(sm, 'https://example.com/custom/registry.json\r\n'), true);
  assert.equal(sm.inputBuffer, 'https://example.com/custom/registry.json');
  handleSettingsModalKey(sm, '\r', { name: 'return' }, callbacks);
  assert.equal(sm.mode, 'main');
  assert.equal(sm.inputError, null);
  assert.equal(sm.configSnapshot.registryUrl, 'https://example.com/custom/registry.json');
  assert.deepEqual(savedPatches, [{ registryUrl: 'https://example.com/custom/registry.json' }]);

  // Verify all 5 settings modes render within exact bounds
  for (const mode of ['main', 'edit-url', 'pick-pin', 'pick-ignore', 'confirm-reset']) {
    const built = buildSettingsModal({ ...sm, mode }, 90, 24, 'Copper Slate');
    assert.ok(built.lines.length <= 24, `Settings mode=${mode} height overflow`);
    for (const line of built.lines) {
      assert.ok(visibleLength(line) <= 90, `Settings mode=${mode} width overflow`);
    }
  }
});

test('wave4 #5/#6/#8: palette fuzzyScore/input/badges, log FOLLOW/PAUSED/restart bar, and custom theme [custom] tag', () => {
  // 1. fuzzyScore strict tier ordering
  const exact = fuzzyScore('doctor', 'doctor');
  const prefix = fuzzyScore('doc', 'doctor');
  const wordBoundary = fuzzyScore('doc', 'run doctor');
  const innerSub = fuzzyScore('oct', 'doctor');
  const subsequence = fuzzyScore('dtr', 'doctor');
  const noMatch = fuzzyScore('zzz', 'doctor');

  assert.equal(exact, 1000);
  assert.ok(exact > prefix);
  assert.ok(prefix > wordBoundary);
  assert.ok(wordBoundary > innerSub);
  assert.ok(innerSub > subsequence);
  assert.ok(subsequence > 0);
  assert.equal(noMatch, null);

  // 2. Command Palette registry includes Refresh Discover Catalog & Self-update hm badge when updateAvailable
  const executed = [];
  const paletteItems = buildCommandPaletteItems(
    {
      selfUpdate: { updateAvailable: true, latestVersion: '9.9.9' },
      wslInfo: { available: true, distros: [{ name: 'Ubuntu', state: 'Stopped', version: '2' }] },
    },
    {
      refreshDiscover: () => executed.push('refresh-discover'),
      selfUpdate: () => executed.push('self-update'),
    }
  );
  const refreshDiscoverItem = paletteItems.find((it) => it.label === 'Refresh Discover Catalog');
  assert.ok(refreshDiscoverItem, 'Expected "Refresh Discover Catalog" in Command Palette');
  const selfUpdateItem = paletteItems.find((it) => it.id === 'action:self-update');
  assert.ok(selfUpdateItem, 'Expected "Self-update hm" in Command Palette');
  assert.match(selfUpdateItem.label, /Self-update hm/);
  assert.equal(selfUpdateItem.badge, 'v9.9.9');
  assert.equal(selfUpdateItem.badgeTone, 'warn');

  // 3. Typing q, j, / edits query instead of closing; paste collapses newlines without executing
  const pm = createCommandPaletteState();
  let paletteCloses = 0;
  const pCb = {
    onClose: () => {
      paletteCloses++;
    },
    onRender: () => {},
  };
  handleCommandPaletteKey(pm, paletteItems, 'q', { name: 'q' }, pCb);
  handleCommandPaletteKey(pm, paletteItems, 'j', { name: 'j' }, pCb);
  handleCommandPaletteKey(pm, paletteItems, '/', { name: '/' }, pCb);
  assert.equal(pm.query, 'qj/');
  assert.equal(paletteCloses, 0);

  handleCommandPaletteKey(pm, paletteItems, '\x15', { name: 'u', ctrl: true }, pCb);
  assert.equal(pm.query, '');
  assert.equal(handleCommandPalettePaste(pm, 'refresh\ndiscover'), true);
  assert.equal(pm.query, 'refresh discover');
  const filtered = filterPaletteItems(paletteItems, pm.query);
  assert.equal(filtered[0]?.id, 'action:refresh-discover');
  const builtPal = buildCommandPaletteModal(pm, paletteItems, 90, 24);
  assert.ok(builtPal.lines.length <= 24);
  for (const l of builtPal.lines) assert.ok(visibleLength(l) <= 90);

  handleCommandPaletteKey(pm, filtered, '\r', { name: 'return' }, pCb);
  assert.equal(paletteCloses, 1);
  assert.deepEqual(executed, ['refresh-discover']);

  // 4. renderLogModal: [FOLLOW], [PAUSED · +N], and Restart hm now bar
  const logLines = Array.from({ length: 30 }, (_, i) => `log line ${i + 1}`);
  const now = Date.now();

  const followBox = renderLogModal(
    { title: 'Live Output', lines: logLines, startedAt: now, lastOutputAt: now, running: true, follow: true },
    90,
    14,
    0
  );
  assert.ok(stripAnsi(followBox.join('\n')).includes('[FOLLOW]'));

  const pausedBox = renderLogModal(
    {
      title: 'Live Output',
      lines: logLines,
      startedAt: now,
      lastOutputAt: now,
      running: true,
      follow: false,
      scrollOffset: 0,
    },
    90,
    14,
    0
  );
  // totalH=14 -> boxInnerH=12 -> footerRows=2 -> viewportH=10 -> unseenLines = 30 - 10 = 20
  assert.ok(stripAnsi(pausedBox.join('\n')).includes('[PAUSED · +20]'));

  const restartBox = renderLogModal(
    {
      title: 'Self-update hm',
      lines: ['Updated cleanly.'],
      startedAt: now,
      lastOutputAt: now,
      running: false,
      done: true,
      ok: true,
      allowRestart: true,
      follow: true,
      finalElapsed: '0.4',
    },
    90,
    14,
    0
  );
  const restartPlain = stripAnsi(restartBox.join('\n'));
  assert.ok(restartPlain.includes('Restart hm now'));
  assert.ok(restartPlain.includes('[FOLLOW]'));

  // 5. buildThemeModal displays [custom] tag on custom themes
  const builtThemes = buildThemeModal(
    {
      themes: [
        { id: 'copper-slate', name: 'Copper Slate', mode: 'dark', description: 'Built-in', ansiOnly: true },
        { id: 'custom-aurora', name: 'Custom Aurora', mode: 'dark', description: 'User theme', custom: true, ansiOnly: true },
      ],
      selected: 1,
      originalThemeId: 'copper-slate',
    },
    84,
    16
  );
  const themePlain = stripAnsi(builtThemes.lines.join('\n'));
  assert.ok(themePlain.includes('[custom]'), 'Expected [custom] tag on custom theme row and header');
  assert.ok(themePlain.includes('Custom Aurora [custom]'));
});

test('wave4 #8/#12/#15: NO_COLOR compliance, <60x18 clamp, pure renderFrame, and deterministic state transitions', () => {
  const sampleHarnesses = [
    {
      id: 'alpha',
      name: 'Alpha CLI',
      vendor: 'Test',
      category: 'CLI Agent',
      installed: true,
      inPath: true,
      installedVersion: '1.0.0',
      latestVersion: '1.1.0',
      updateStatus: 'outdated',
      source: 'native',
      activePath: '/bin/alpha',
    },
    {
      id: 'beta',
      name: 'Beta CLI',
      vendor: 'Test',
      category: 'CLI Agent',
      installed: true,
      inPath: true,
      installedVersion: '2.0.0',
      latestVersion: '2.0.0',
      updateStatus: 'up-to-date',
      source: 'native',
      activePath: '/bin/beta',
    },
    {
      id: 'gamma',
      name: 'Gamma CLI',
      vendor: 'Test',
      category: 'CLI Agent',
      installed: true,
      inPath: true,
      installedVersion: '3.0.0',
      latestVersion: '3.0.0',
      updateStatus: 'up-to-date',
      source: 'native',
      activePath: '/bin/gamma',
    },
  ];

  // 1. NO_COLOR compliance across all 4 tabs + Settings + Palette + Log modal
  const baseNoColorState = createInitialTuiState({
    config: { ...DEFAULT_CONFIG, viewMode: 'full' },
    harnesses: sampleHarnesses,
    discoverCatalog: [
      { id: 'demo-cli', name: 'Demo CLI', discoverKind: 'cli', description: 'Demo tool', popularRank: 1 },
    ],
    ecosystem: {
      configs: [{ id: 'alpha', name: 'Alpha CLI', configured: true, hasConfig: true, hasAuth: false, files: ['~/.alpha.json'] }],
      mcpServers: [{ name: 'ctx', harnessId: 'alpha', source: 'Alpha CLI', transport: 'stdio', target: 'npx', broken: false }],
      mcpGroups: [],
      skills: [],
      lsps: [],
      rules: [],
    },
  });

  const colorSgrRe = /\x1b\[(?:[0-9;]*[349][0-9]|38;|48;)m|\x1b\[[34]8;/;
  setColorEnabled(false);
  try {
    const scenarios = [
      { label: 'tab-0', state: { ...baseNoColorState, tab: 0 } },
      { label: 'tab-1', state: { ...baseNoColorState, tab: 1 } },
      { label: 'tab-2', state: { ...baseNoColorState, tab: 2 } },
      { label: 'tab-3', state: { ...baseNoColorState, tab: 3 } },
      { label: 'settings', state: { ...baseNoColorState, settingsModal: createSettingsModalState(DEFAULT_CONFIG, sampleHarnesses) } },
      { label: 'palette', state: { ...baseNoColorState, paletteModal: createCommandPaletteState() } },
      {
        label: 'log-restart',
        state: {
          ...baseNoColorState,
          modal: {
            title: 'Self-update hm',
            lines: ['Done.'],
            startedAt: Date.now(),
            lastOutputAt: Date.now(),
            running: false,
            done: true,
            ok: true,
            allowRestart: true,
            follow: true,
            finalElapsed: '0.2',
          },
        },
      },
    ];

    for (const sc of scenarios) {
      const frame = renderFrame(sc.state, 120, 30);
      assert.equal(colorSgrRe.test(frame), false, `NO_COLOR leaked ANSI color SGR in ${sc.label}`);
      assert.equal(/\x1b\[[0-9;]*3[0-9]m/.test(frame), false, `NO_COLOR leaked 3x SGR in ${sc.label}`);
      assert.equal(/\x1b\[38;/.test(frame), false, `NO_COLOR leaked 38; SGR in ${sc.label}`);
      const lines = frame.split('\n');
      assert.ok(lines.length <= 30, `NO_COLOR height overflow in ${sc.label}`);
      for (const l of lines) {
        assert.ok(visibleLength(l) <= 120, `NO_COLOR width overflow in ${sc.label}: ${visibleLength(l)}`);
      }
    }
  } finally {
    setColorEnabled(null);
  }

  // 2. Small-terminal clamp (<60x18) strictly obeys physical cols x rows
  for (const [cols, rows] of [[40, 10], [20, 5], [59, 18], [60, 17]]) {
    const hitMap = {};
    const frame = renderFrame(baseNoColorState, cols, rows, hitMap);
    const lines = frame.split('\n');
    assert.ok(lines.length <= rows, `Small-terminal height overflow at ${cols}x${rows}: ${lines.length}`);
    for (const line of lines) {
      assert.ok(visibleLength(line) <= cols, `Small-terminal width overflow at ${cols}x${rows}: ${visibleLength(line)}`);
    }
    assert.equal(hitMap.tabs.length, 0);
    assert.equal(hitMap.rows.length, 0);
    assert.equal(hitMap.ecoGroupBtn, null);
  }

  // 3. Pure renderFrame(): getDiscoverList({ discoverCatalog: null }) returns [] without building catalog on render
  assert.deepEqual(getDiscoverList({ discoverCatalog: null }), []);
  const pureState = createInitialTuiState({ tab: 1, discoverCatalog: null });
  const pureFrame = renderFrame(pureState, 110, 26);
  assert.ok(pureFrame.length > 0);
  assert.equal(pureState.discoverCatalog, null, 'renderFrame must remain pure and never lazily build discoverCatalog');

  // 4. Deterministic state transitions: syncSelectionForState, dismissActiveModal, createAsyncRequestTracker
  const selState = createInitialTuiState({
    tab: 0,
    harnesses: [...sampleHarnesses],
    selected: [2, 0, 0, 0],
    selectedKey: ['cli:gamma', null, null, null],
  });
  // Reordering preserves key tracking
  selState.harnesses = [sampleHarnesses[2], sampleHarnesses[0], sampleHarnesses[1]];
  assert.equal(syncSelectionForState(selState, 0), 0);
  assert.equal(selState.selectedKey[0], 'cli:gamma');

  // Deleting selected item clamps cleanly to valid neighbor and updates selectedKey
  selState.harnesses = [sampleHarnesses[0], sampleHarnesses[1]];
  selState.selected[0] = 2;
  selState.selectedKey[0] = 'cli:gamma';
  assert.equal(syncSelectionForState(selState, 0), 1);
  assert.equal(selState.selected[0], 1);
  assert.equal(selState.selectedKey[0], 'cli:beta');

  // Deleting all items resets cleanly
  selState.harnesses = [];
  assert.equal(syncSelectionForState(selState, 0), 0);
  assert.equal(selState.selectedKey[0], null);

  // dismissActiveModal Esc restoration (including theme revert, settings sub-mode step-back, and running log guard)
  const origTheme = getTheme().id;
  try {
    setTheme('nord');
    const modalState = createInitialTuiState({
      themeModal: { themes: listThemes(), selected: 0, originalThemeId: origTheme },
      settingsModal: { ...createSettingsModalState(DEFAULT_CONFIG, []), mode: 'edit-url', inputError: 'err' },
      paletteModal: createCommandPaletteState(),
      modal: { title: 'Running', running: true, lines: [] },
    });

    assert.equal(dismissActiveModal(modalState), 'theme');
    assert.equal(modalState.themeModal, null);
    assert.equal(getTheme().id, origTheme, 'Dismissing theme modal must revert live preview theme');

    assert.equal(dismissActiveModal(modalState), 'settings-sub');
    assert.equal(modalState.settingsModal.mode, 'main');
    assert.equal(modalState.settingsModal.inputError, null);

    assert.equal(dismissActiveModal(modalState), 'settings');
    assert.equal(modalState.settingsModal, null);

    assert.equal(dismissActiveModal(modalState), 'palette');
    assert.equal(modalState.paletteModal, null);

    assert.equal(dismissActiveModal(modalState), null, 'Running log modal must not dismiss on Esc');
    assert.ok(modalState.modal);

    modalState.modal.running = false;
    assert.equal(dismissActiveModal(modalState), 'modal');
    assert.equal(modalState.modal, null);
  } finally {
    setTheme(origTheme);
  }

  // createAsyncRequestTracker discards stale and invalidated async responses
  const tracker = createAsyncRequestTracker();
  assert.equal(tracker.isCurrent(0), false);
  const req1 = tracker.next();
  assert.equal(tracker.isCurrent(req1), true);
  const req2 = tracker.next();
  assert.equal(tracker.isCurrent(req1), false, 'Stale request ID must be discarded');
  assert.equal(tracker.isCurrent(req2), true);
  tracker.invalidate();
  assert.equal(tracker.isCurrent(req2), false, 'Invalidated request ID must be discarded');
});

test('doctor hardening: projected --json fields, constructor harness ID, strict JSONC/TOML validation, and unprobed WSL UNC PATH', () => {
  // 1. hm doctor --json projects explicit diagnostic fields ONLY (no raw harness, updateAction, removeAction, fixArchAction)
  const sb = createIsolatedCliSandbox('hm-cli-doc-proj-');
  try {
    const isoWorkspace = path.join(sb.isoTmp, 'workspace');
    const fakeLocalBin = path.join(sb.isoHome, '.local', 'bin');
    fs.mkdirSync(isoWorkspace, { recursive: true });
    fs.mkdirSync(fakeLocalBin, { recursive: true });

    // Place a stub `claude` binary in ~/.local/bin (off PATH, no auth) so `items`, `authPresence.items`,
    // and `nativeDoctorTargets` are all populated during `hm doctor --json`.
    const fakeClaudeBin = path.join(fakeLocalBin, IS_WIN ? 'claude.cmd' : 'claude');
    fs.writeFileSync(
      fakeClaudeBin,
      IS_WIN ? '@echo claude v2.1.10\r\n' : '#!/bin/sh\necho "claude v2.1.10"\n',
      'utf8'
    );
    if (!IS_WIN) fs.chmodSync(fakeClaudeBin, 0o755);

    const docEnv = { ...sb.isoEnv };
    for (const k of Object.keys(docEnv)) {
      if (['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'XAI_API_KEY'].includes(k.toUpperCase())) {
        delete docEnv[k];
      }
    }

    const jsonRes = runIsolatedHm(['doctor', '--json'], docEnv, { cwd: isoWorkspace });
    assert.equal(jsonRes.status, 0, `hm doctor --json failed: ${jsonRes.stderr}`);
    assert.equal(jsonRes.stdout.includes('"updateAction"'), false, 'hm doctor --json must not serialize updateAction');
    assert.equal(jsonRes.stdout.includes('"removeAction"'), false, 'hm doctor --json must not serialize removeAction');
    assert.equal(jsonRes.stdout.includes('"fixArchAction"'), false, 'hm doctor --json must not serialize fixArchAction');

    const parsedDoc = JSON.parse(jsonRes.stdout);
    const allowedItemKeys = new Set([
      'key',
      'kind',
      'fixTier',
      'fixTierBadge',
      'severity',
      'title',
      'subtitle',
      'detail',
      'guidance',
      'harnessId',
      'harnessName',
      'path',
      'sizeBytes',
      // #595: node-eol / node-outdated items project manager, upgrade commands and reinstall hint.
      'nodeUpgrade',
    ]);
    assert.ok(parsedDoc.items.length > 0, 'Expected diagnostic items in hm doctor --json');
    assert.ok(
      parsedDoc.items.some((it) => it.harnessId === 'claude'),
      'Expected at least one projected diagnostic item for claude'
    );
    for (const item of parsedDoc.items) {
      assert.equal('harness' in item, false, 'Projected item must not contain raw .harness');
      assert.equal('updateAction' in item, false, 'Projected item must not contain .updateAction');
      assert.equal('removeAction' in item, false, 'Projected item must not contain .removeAction');
      assert.equal('fixArchAction' in item, false, 'Projected item must not contain .fixArchAction');
      for (const k of Object.keys(item)) {
        assert.ok(allowedItemKeys.has(k), `Unexpected key "${k}" on projected doctor item`);
      }
    }

    const allowedAuthItemKeys = new Set([
      'harnessId',
      'harnessName',
      'hasAuthFile',
      'envVarsPresent',
      'authenticated',
    ]);
    assert.ok(parsedDoc.authPresence.items.length > 0, 'Expected projected authPresence.items for unauthenticated claude');
    for (const authItem of parsedDoc.authPresence.items) {
      assert.equal('harness' in authItem, false, 'Projected authPresence item must not contain raw .harness');
      assert.equal('updateAction' in authItem, false, 'Projected authPresence item must not contain .updateAction');
      for (const k of Object.keys(authItem)) {
        assert.ok(allowedAuthItemKeys.has(k), `Unexpected key "${k}" on projected authPresence item`);
      }
    }

    const allowedTargetKeys = new Set(['id', 'name', 'command']);
    assert.ok(parsedDoc.nativeDoctorTargets.length > 0, 'Expected nativeDoctorTargets to include claude');
    for (const target of parsedDoc.nativeDoctorTargets) {
      assert.equal('harness' in target, false, 'Projected nativeDoctorTarget must not contain raw .harness');
      assert.equal('updateAction' in target, false, 'Projected nativeDoctorTarget must not contain .updateAction');
      for (const k of Object.keys(target)) {
        assert.ok(allowedTargetKeys.has(k), `Unexpected key "${k}" on projected nativeDoctorTarget`);
      }
    }
  } finally {
    sb.cleanup();
  }

  // 2. checkAuthPresence with custom harness ID 'constructor' does not throw
  const ctorAuth = checkAuthPresence(
    [{ id: 'constructor', name: 'Custom Constructor Harness', installed: true }],
    { configs: [] },
    { env: {} }
  );
  assert.equal(ctorAuth.harnesses.length, 1);
  assert.equal(ctorAuth.harnesses[0].id, 'constructor');
  assert.equal(ctorAuth.harnesses[0].present, false);
  assert.deepEqual(ctorAuth.harnesses[0].expectedEnvVars, []);

  // 3. stripJsoncComments('[,]') and stripJsoncComments('{,}') remain invalid JSON; bare TOML values fail
  for (const invalidJsonc of ['[,]', '{,}']) {
    const stripped = stripJsoncComments(invalidJsonc);
    if (stripped.ok) {
      assert.throws(
        () => JSON.parse(stripped.text),
        SyntaxError,
        `Expected stripJsoncComments(${invalidJsonc}) to remain invalid JSON`
      );
    }
  }
  assert.equal(validateTomlSyntax('model = gpt').valid, false);

  // 4. checkPathAndToolchains skips \\wsl.localhost\Ubuntu\usr\bin as unprobed without marking it dead or calling stat
  const tmpBin = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-wsl-path-'));
  try {
    const wslUncDir = '\\\\wsl.localhost\\Ubuntu\\usr\\bin';
    const statTargets = [];
    const origStatSync = fs.statSync;
    fs.statSync = (...args) => {
      statTargets.push(String(args[0] ?? ''));
      return origStatSync.apply(fs, args);
    };
    let wslPathRes;
    try {
      wslPathRes = checkPathAndToolchains({
        platform: 'win32',
        delimiter: ';',
        pathEnv: [tmpBin, wslUncDir].join(';'),
        toolchains: ['node'],
      });
    } finally {
      fs.statSync = origStatSync;
    }
    assert.equal(
      wslPathRes.pathHygiene.deadDirs.includes(wslUncDir),
      false,
      'WSL UNC PATH entry must not be marked dead'
    );
    assert.equal(
      wslPathRes.pathHygiene.validDirs.includes(wslUncDir),
      false,
      'WSL UNC PATH entry must be skipped as unprobed rather than marked valid'
    );
    assert.equal(
      statTargets.some((t) => t.toLowerCase().includes('wsl.localhost')),
      false,
      'WSL UNC PATH entry must never trigger fs.statSync'
    );
    if (Array.isArray(wslPathRes.pathHygiene.unprobedDirs)) {
      assert.ok(
        wslPathRes.pathHygiene.unprobedDirs.includes(wslUncDir),
        'Expected WSL UNC PATH entry in pathHygiene.unprobedDirs'
      );
    }
  } finally {
    rmTemp(tmpBin);
  }
});

test('pr2 #23 config: saveConfigSafe rejects corrupt config on merge, writes through dangling symlink, and replaceConfigSafe drops obsolete keys', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cfg-p23-'));
  try {
    // 1. saveConfigSafe rejects corrupt existing config.json on merge without clobbering it or leaking raw file content
    const corruptDir = path.join(tmp, 'corrupt');
    fs.mkdirSync(corruptDir, { recursive: true });
    const corruptFile = path.join(corruptDir, 'config.json');
    const corruptSentinel = 'demo-corrupt-marker-999';
    const corruptContent = `{ broken: "${corruptSentinel}"`;
    fs.writeFileSync(corruptFile, corruptContent, 'utf8');

    const corruptRes = saveConfigSafe({ theme: 'nord' }, { configDir: corruptDir });
    assert.equal(corruptRes.ok, false);
    assert.equal(corruptRes.code, 'ECONFIGPARSE');
    assert.equal(
      corruptRes.error.includes(corruptSentinel),
      false,
      'ECONFIGPARSE error must never leak raw excerpts from malformed config.json'
    );
    assert.equal(fs.readFileSync(corruptFile, 'utf8'), corruptContent);

    // Non-object JSON is also rejected cleanly on merge
    const arrayDir = path.join(tmp, 'array-cfg');
    fs.mkdirSync(arrayDir, { recursive: true });
    const arrayFile = path.join(arrayDir, 'config.json');
    fs.writeFileSync(arrayFile, '["not-an-object"]', 'utf8');
    const arrayRes = saveConfigSafe({ theme: 'nord' }, { configDir: arrayDir });
    assert.equal(arrayRes.ok, false);
    assert.equal(arrayRes.code, 'ECONFIGINVALID');
    assert.equal(fs.readFileSync(arrayFile, 'utf8'), '["not-an-object"]');

    // 2. saveConfigSafe writes cleanly through a dangling symlink (when platform permits symlink creation)
    const linkDir = path.join(tmp, 'link-dir');
    fs.mkdirSync(linkDir, { recursive: true });
    const danglingTarget = path.join(tmp, 'dotfiles', 'nested', 'real-config.json');
    const linkConfigPath = path.join(linkDir, 'config.json');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(danglingTarget, linkConfigPath, 'file');
      symlinkCreated = true;
    } catch (err) {
      if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
    }

    if (symlinkCreated) {
      const linkSave = saveConfigSafe({ theme: 'dracula', mouse: false }, { configDir: linkDir });
      assert.equal(linkSave.ok, true, `Expected dangling symlink write to succeed: ${linkSave.error}`);
      assert.equal(linkSave.config.theme, 'dracula');
      assert.equal(fs.lstatSync(linkConfigPath).isSymbolicLink(), true, 'Config symlink itself must be preserved');
      assert.equal(fs.existsSync(danglingTarget), true, 'Target behind dangling symlink must be created');
      const targetParsed = JSON.parse(fs.readFileSync(danglingTarget, 'utf8'));
      assert.equal(targetParsed.theme, 'dracula');
      assert.equal(targetParsed.mouse, false);
    }

    // 3. replaceConfigSafe atomically replaces config, dropping obsolete unknown keys and recovering corrupt files
    const replaceDir = path.join(tmp, 'replace-dir');
    fs.mkdirSync(replaceDir, { recursive: true });
    const replaceFile = path.join(replaceDir, 'config.json');
    fs.writeFileSync(
      replaceFile,
      JSON.stringify({ theme: 'nord', obsoleteKey: 'legacy-value', staleNum: 42 }),
      'utf8'
    );

    const mergeRes = saveConfigSafe({ mouse: false }, { configDir: replaceDir });
    assert.equal(mergeRes.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(replaceFile, 'utf8')).obsoleteKey, 'legacy-value');

    const repRes = replaceConfigSafe({ ...DEFAULT_CONFIG, theme: 'tokyo-night' }, { configDir: replaceDir });
    assert.equal(repRes.ok, true);
    assert.equal(repRes.config.theme, 'tokyo-night');
    const rawReplaced = JSON.parse(fs.readFileSync(replaceFile, 'utf8'));
    assert.equal(rawReplaced.theme, 'tokyo-night');
    assert.equal(rawReplaced.mouse, DEFAULT_CONFIG.mouse);
    assert.equal('obsoleteKey' in rawReplaced, false, 'replaceConfigSafe must drop unknown obsolete keys');
    assert.equal('staleNum' in rawReplaced, false, 'replaceConfigSafe must drop stale unknown keys');
    assert.equal(
      fs.readdirSync(replaceDir).some((f) => f.endsWith('.tmp')),
      false,
      'Atomic replacement must not leave temp files behind'
    );

    // replaceConfigSafe also replaces corrupt JSON cleanly
    const recoverRes = replaceConfigSafe(DEFAULT_CONFIG, { configDir: corruptDir });
    assert.equal(recoverRes.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(corruptFile, 'utf8')).theme, DEFAULT_CONFIG.theme);

    // 4. saveConfigSafe and replaceConfigSafe preserve custom harness IDs 'prototype' and 'constructor' in pinnedVersions
    const specialKeysDir = path.join(tmp, 'special-keys');
    fs.mkdirSync(specialKeysDir, { recursive: true });
    const specialSave = saveConfigSafe(
      { pinnedVersions: { prototype: '1.2.3', constructor: '4.5.6' } },
      { configDir: specialKeysDir }
    );
    assert.equal(specialSave.ok, true);
    assert.equal(Object.hasOwn(specialSave.config.pinnedVersions, 'prototype'), true);
    assert.equal(Object.hasOwn(specialSave.config.pinnedVersions, 'constructor'), true);
    assert.equal(specialSave.config.pinnedVersions.prototype, '1.2.3');
    assert.equal(specialSave.config.pinnedVersions.constructor, '4.5.6');

    const specialReplace = replaceConfigSafe(
      { ...DEFAULT_CONFIG, pinnedVersions: { prototype: '2.0.0', constructor: '5.0.0' } },
      { configDir: specialKeysDir }
    );
    assert.equal(specialReplace.ok, true);
    const specialOnDisk = JSON.parse(fs.readFileSync(path.join(specialKeysDir, 'config.json'), 'utf8'));
    assert.equal(Object.hasOwn(specialOnDisk.pinnedVersions, 'prototype'), true);
    assert.equal(Object.hasOwn(specialOnDisk.pinnedVersions, 'constructor'), true);
    assert.equal(specialOnDisk.pinnedVersions.prototype, '2.0.0');
    assert.equal(specialOnDisk.pinnedVersions.constructor, '5.0.0');
  } finally {
    rmTemp(tmp);
  }
});

test('pr2 #23 sessions: quoteShellArg and formatManualResumeCommand quote metacharacters on POSIX and Windows', () => {
  // Safe args stay unquoted
  assert.equal(quoteShellArg('--resume', 'linux'), '--resume');
  assert.equal(quoteShellArg('--resume', 'win32'), '--resume');

  // Spaces (POSIX single-quote; Windows PowerShell single-quote)
  assert.equal(quoteShellArg('my project/dir name', 'linux'), "'my project/dir name'");
  assert.equal(quoteShellArg('my project\\dir name', 'win32'), "'my project\\dir name'");

  // $, %VAR%, backticks, semicolons (no expansion in PowerShell single quotes or POSIX single quotes)
  assert.equal(quoteShellArg('a$HOME`id`;rm -rf /', 'linux'), "'a$HOME`id`;rm -rf /'");
  assert.equal(quoteShellArg('a$HOME%TEMP%`id`;rm -rf /', 'win32'), "'a$HOME%TEMP%`id`;rm -rf /'");

  // Single and double quotes (PowerShell doubles single quotes to '')
  assert.equal(quoteShellArg(`it's "fine"`, 'linux'), `'it'\\''s "fine"'`);
  assert.equal(quoteShellArg(`it's "fine"`, 'win32'), `'it''s "fine"'`);

  // Newlines (\n and \r\n) must never emit raw line breaks
  const posixNl = quoteShellArg('line1\nline2\r\nend', 'linux');
  assert.equal(posixNl, "$'line1\\nline2\\r\\nend'");
  assert.equal(/[\r\n]/.test(posixNl), false);

  const winNl = quoteShellArg('line1\nline2\r\nend', 'win32');
  assert.equal(winNl, `('line1' + "\`n" + 'line2' + "\`r\`n" + 'end')`);
  assert.equal(/[\r\n]/.test(winNl), false);

  // NUL bytes stripped cleanly
  assert.equal(quoteShellArg('abc\0def', 'linux'), 'abcdef');
  assert.equal(quoteShellArg('abc\0def', 'win32'), 'abcdef');

  // formatManualResumeCommand with cwd and special characters
  const posixCmd = formatManualResumeCommand('claude', ['--resume', 'sess;echo $USER`id`'], {
    platform: 'linux',
    cwd: "/tmp/my 'proj'\ndir",
  });
  assert.equal(posixCmd, "cd $'/tmp/my \\'proj\\'\\ndir' && claude --resume 'sess;echo $USER`id`'");

  const winCmd = formatManualResumeCommand('claude', ['--resume', 'sess;echo $env:USER%TEMP%`id`\n"q"'], {
    platform: 'win32',
    cwd: "C:\\Work Dir\\$proj's",
  });
  assert.equal(
    winCmd,
    `Set-Location -LiteralPath 'C:\\Work Dir\\$proj''s'; & claude --resume ('sess;echo $env:USER%TEMP%\`id\`' + "\`n" + '"q"')`
  );

  // Without cwd
  assert.equal(
    formatManualResumeCommand('codex', ['resume', 'id with space'], { platform: 'linux' }),
    "codex resume 'id with space'"
  );
  assert.equal(
    formatManualResumeCommand('codex', ['resume', 'id with space'], { platform: 'win32' }),
    "& codex resume 'id with space'"
  );
});

test('pr2 #23 platform: copyToClipboardAsync resolves false on stalled timeout and falls through to succeeding candidate', async () => {
  // Empty input returns false without invoking spawn
  let emptySpawnCalls = 0;
  assert.equal(
    await copyToClipboardAsync('', {
      candidates: [['clip', []]],
      spawn: () => {
        emptySpawnCalls++;
        return null;
      },
    }),
    false
  );
  assert.equal(emptySpawnCalls, 0);

  // 1. Stalled child resolves false promptly on timeout and is killed cleanly
  const killSignals = [];
  let stalledStdin = null;
  const startMs = Date.now();
  const timeoutOk = await copyToClipboardAsync('timeout-test-payload', {
    candidates: [['stalled-clip', []]],
    timeoutMs: 30,
    spawn: () => {
      const child = new EventEmitter();
      stalledStdin = new PassThrough();
      child.stdin = stalledStdin;
      child.kill = (sig) => {
        killSignals.push(sig);
      };
      // Never emits 'close' or 'error'
      return child;
    },
  });
  const elapsedMs = Date.now() - startMs;
  assert.equal(timeoutOk, false);
  assert.ok(elapsedMs < 1000, `Expected non-blocking prompt timeout, took ${elapsedMs}ms`);
  assert.deepEqual(killSignals, ['SIGKILL']);
  assert.equal(stalledStdin.destroyed, true);

  // 2. Falls through erroring, stalled, and non-zero candidates to succeeding candidate
  const tried = [];
  let receivedPayload = '';
  const fallthroughOk = await copyToClipboardAsync('copied-text-ok', {
    candidates: [
      ['missing-clip', []],
      ['stalled-clip', []],
      ['failing-clip', ['--clipboard']],
      ['working-clip', ['--input']],
    ],
    timeoutMs: 25,
    spawn: (cmd, args) => {
      tried.push([cmd, args]);
      const child = new EventEmitter();
      const stdin = new PassThrough();
      child.stdin = stdin;
      child.kill = () => {};

      if (cmd === 'missing-clip') {
        process.nextTick(() => child.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' })));
      } else if (cmd === 'stalled-clip') {
        // Stalls until timeout
      } else if (cmd === 'failing-clip') {
        process.nextTick(() => child.emit('close', 1, null));
      } else if (cmd === 'working-clip') {
        const chunks = [];
        stdin.on('data', (c) => chunks.push(c));
        stdin.on('finish', () => {
          receivedPayload = Buffer.concat(chunks).toString('utf8');
          child.emit('close', 0, null);
        });
      }
      return child;
    },
  });

  assert.equal(fallthroughOk, true);
  assert.deepEqual(tried, [
    ['missing-clip', []],
    ['stalled-clip', []],
    ['failing-clip', ['--clipboard']],
    ['working-clip', ['--input']],
  ]);
  assert.equal(receivedPayload, 'copied-text-ok');
});

test('pr2 #23 processes: isLinuxZedEditorProcess prioritizes verified Zed binary over /etc/zfs/zed.d/zed.rc file args while rejecting /usr/sbin/zed and daemon flags', () => {
  // Unambiguous Zed Editor binaries opening /etc/zfs/zed.d/zed.rc must be recognized as Zed Editor
  assert.equal(
    isLinuxZedEditorProcess({
      exePath: '/opt/zed/bin/zed',
      cmdlineArgs: ['/opt/zed/bin/zed', '/etc/zfs/zed.d/zed.rc'],
      uid: 1000,
    }),
    true
  );
  assert.equal(
    isLinuxZedEditorProcess({
      exePath: '/home/dev/.local/bin/zed',
      cmdlineArgs: ['zed', '/etc/zfs/zed.d/zed.rc'],
      uid: 1000,
    }),
    true
  );

  // Usr-merged /usr/bin/zed with verified Zed binary identity + GUI env editing /etc/zfs/zed.d/zed.rc
  assert.equal(
    isLinuxZedEditorProcess(
      {
        exePath: '/usr/bin/zed',
        cmdlineArgs: ['/usr/bin/zed', '/etc/zfs/zed.d/zed.rc'],
        uid: 1000,
        environTxt: 'WAYLAND_DISPLAY=wayland-0\0HOME=/home/dev',
      },
      { verifyZedBinary: () => true }
    ),
    true
  );

  // Usr-merged /usr/bin/zed without positive binary verification or with root UID or without GUI env is rejected
  assert.equal(
    isLinuxZedEditorProcess(
      {
        exePath: '/usr/bin/zed',
        cmdlineArgs: ['/usr/bin/zed', '/etc/zfs/zed.d/zed.rc'],
        uid: 1000,
        environTxt: 'DISPLAY=:0',
      },
      { verifyZedBinary: () => false }
    ),
    false
  );
  assert.equal(
    isLinuxZedEditorProcess(
      {
        exePath: '/usr/bin/zed',
        cmdlineArgs: ['/usr/bin/zed'],
        uid: 0,
        environTxt: 'DISPLAY=:0',
      },
      { verifyZedBinary: () => true }
    ),
    false
  );
  assert.equal(
    isLinuxZedEditorProcess(
      {
        exePath: '/usr/bin/zed',
        cmdlineArgs: ['/usr/bin/zed'],
        uid: 1000,
        environTxt: 'PATH=/usr/sbin:/usr/bin',
      },
      { verifyZedBinary: () => true }
    ),
    false
  );

  // Explicit /usr/sbin/zed, /sbin/zed, and daemon flags (-F, -M, -I, -L, -Z) are always rejected
  assert.equal(
    isLinuxZedEditorProcess(
      { exePath: '/usr/sbin/zed', cmdlineArgs: ['/usr/sbin/zed', '-F'], uid: 1000 },
      { verifyZedBinary: () => true }
    ),
    false
  );
  assert.equal(
    isLinuxZedEditorProcess(
      { exePath: '/sbin/zed', cmdlineArgs: ['/sbin/zed'], uid: 1000 },
      { verifyZedBinary: () => true }
    ),
    false
  );
  assert.equal(
    isLinuxZedEditorProcess(
      { exePath: '/opt/zed/bin/zed', cmdlineArgs: ['/opt/zed/bin/zed', '-F'], uid: 1000 },
      { verifyZedBinary: () => true }
    ),
    false
  );
  assert.equal(
    isLinuxZedEditorProcess(
      { exePath: '/usr/bin/zed', cmdlineArgs: ['/usr/sbin/zed', '/etc/zfs/zed.d/zed.rc'], uid: 1000 },
      { verifyZedBinary: () => true }
    ),
    false
  );
  assert.equal(
    isLinuxZedEditorProcess({
      exePath: '/usr/local/bin/zed',
      cmdlineArgs: ['zed', '/etc/zfs/zed.d/zed.rc'],
      uid: 1000,
    }),
    false
  );
  assert.equal(
    isLinuxZedEditorProcess(
      {
        exePath: '/usr/local/bin/zed',
        cmdlineArgs: ['zed', '/etc/zfs/zed.d/zed.rc'],
        uid: 1000,
      },
      { verifyZedBinary: () => true }
    ),
    true
  );
});

test('pr2 #26 cli: hm config reset --yes drops obsolete keys and hm config purge --yes unlinks symlinked config.json safely', async (t) => {
  const sb = createIsolatedCliSandbox('hm-cli-p26-');
  try {
    const activeCfgDir = IS_WIN ? sb.isoLocalCfgDir : sb.isoXdgConfigDir;
    const cfgFile = path.join(activeCfgDir, 'config.json');

    // 1. Seed config.json with obsolete unknown keys, then `hm config reset --yes` drops them via replaceConfigSafe
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        theme: 'nord',
        obsoleteLegacyOption: 'should-vanish',
        deprecatedNested: { a: 1 },
      }),
      'utf8'
    );

    const resetRes = await runIsolatedHmInProcess(['config', 'reset', '--yes'], sb.isoEnv);
    assert.equal(resetRes.status, 0, `hm config reset --yes failed: ${resetRes.stderr}`);

    const rawAfterReset = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.equal(rawAfterReset.theme, DEFAULT_CONFIG.theme);
    assert.equal('obsoleteLegacyOption' in rawAfterReset, false, 'hm config reset --yes must drop obsolete keys');
    assert.equal('deprecatedNested' in rawAfterReset, false, 'hm config reset --yes must drop unknown nested keys');

    // 2. `hm config purge --yes` unlinks symlinked config.json without touching its external target
    const dotfilesDir = path.join(sb.isoTmp, 'dotfiles');
    fs.mkdirSync(dotfilesDir, { recursive: true });
    const targetFile = path.join(dotfilesDir, 'hm-config.json');
    const sentinelBody = '{"theme":"dracula","sentinel":"keep-target-intact"}\n';
    fs.writeFileSync(targetFile, sentinelBody, 'utf8');

    fs.unlinkSync(cfgFile);
    try {
      fs.symlinkSync(targetFile, cfgFile, 'file');
    } catch (err) {
      if (IS_WIN && ['EPERM', 'EACCES'].includes(err.code)) return t.skip('file symlink creation needs Windows privilege');
      throw err;
    }

    const purgeRes = await runIsolatedHmInProcess(['config', 'purge', '--yes', '--json'], sb.isoEnv);
    assert.ifError(purgeRes.error);
    if (purgeRes.status !== 0) {
      // JSON errors go to stdout; an early process failure may only write stderr.
      const detail = [purgeRes.stdout, purgeRes.stderr].filter(Boolean).join('\n')
        .replaceAll(JSON.stringify(sb.isoTmp).slice(1, -1), '<sandbox>').replaceAll(sb.isoTmp, '<sandbox>');
      assert.fail(`hm config purge exited ${purgeRes.status ?? purgeRes.signal}: ${redactSensitiveOutput(detail)}`);
    }
    const purgeJson = JSON.parse(purgeRes.stdout);
    assert.equal(purgeJson.ok, true);
    assert.ok(
      Array.isArray(purgeJson.unlinkedSymlinks) &&
        purgeJson.unlinkedSymlinks.some((u) => u.path === cfgFile && u.targetUntouched === true),
      'Expected unlinkedSymlinks entry reporting targetUntouched: true'
    );
    assert.throws(() => fs.lstatSync(cfgFile), { code: 'ENOENT' });
    assert.equal(fs.readFileSync(targetFile, 'utf8'), sentinelBody);
  } finally {
    sb.cleanup();
  }
});

test('pr2 #26 input: createInputDemuxer retains partial bracketed paste opener across >500ms pause while bare ESC flushes quickly', async () => {
  const input = new PassThrough();
  const keyChunks = [];
  const pastes = [];
  const keyStream = createRawInputDemuxer(
    input,
    () => {},
    (pasted) => pastes.push(pasted)
  );
  keyStream.on('data', (chunk) => keyChunks.push(chunk.toString('utf8')));

  try {
    // 1. Bare ESC flushes promptly (~30ms)
    input.write('\x1b');
    assert.equal(keyChunks.length, 0);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(keyChunks.join(''), '\x1b');
    assert.equal(pastes.length, 0);

    // 2. Partial bracketed paste opener (\x1b[200) stays buffered across >500ms pause (550ms)
    //    and disambiguates cleanly when `~` + payload + closing marker arrive
    keyChunks.length = 0;
    input.write('\x1b[200');
    await new Promise((r) => setTimeout(r, 550));
    assert.equal(keyChunks.length, 0, 'Partial bracketed paste opener must not flush during long pause');
    assert.equal(pastes.length, 0);

    input.write('~pasted line 1\npasted line 2\x1b[201~');
    assert.equal(keyChunks.length, 0, 'Completed bracketed paste must not leak any keypresses');
    assert.deepEqual(pastes, ['pasted line 1\npasted line 2']);
  } finally {
    keyStream.cleanup();
    input.end();
  }
});

test('pr2 #28 doctor: strict TOML arrays, YAML nesting vs continuation, auth n/a status, and Markdown cell escaping', () => {
  // 1. validateTomlSyntax array comma enforcement
  assert.equal(validateTomlSyntax('args = ["one" "two"]').valid, false);
  assert.equal(validateTomlSyntax('args = [, "one"]').valid, false);
  assert.equal(validateTomlSyntax('args = ["one", , "two"]').valid, false);
  assert.equal(validateTomlSyntax('args = ["one", "two",]').valid, true);
  assert.equal(validateTomlSyntax('args = []').valid, true);
  assert.equal(
    validateTomlSyntax(['args = [', '  "one", # first arg', '  "two",', ']'].join('\n')).valid,
    true
  );

  // 2. validateYamlSyntax rejects mapping/sequence nested under non-plain scalar while allowing YAML 1.2 folded plain scalars & multiline quoted sequence items
  const nestedMapUnderScalar = validateYamlSyntax('model: a\n  nested: b');
  assert.equal(nestedMapUnderScalar.valid, false);
  assert.equal(nestedMapUnderScalar.errorLine, 2);

  const nestedSeqUnderQuotedScalar = validateYamlSyntax('model: "a"\n  - item');
  assert.equal(nestedSeqUnderQuotedScalar.valid, false);
  assert.equal(nestedSeqUnderQuotedScalar.errorLine, 2);

  const sameIndentSeqUnderScalar = validateYamlSyntax('model: a\n- item');
  assert.equal(sameIndentSeqUnderScalar.valid, false);
  assert.equal(sameIndentSeqUnderScalar.errorLine, 2);

  assert.equal(validateYamlSyntax('description: hello\n  world').valid, true);
  assert.equal(validateYamlSyntax('description: first\n  - second').valid, true);
  assert.equal(validateYamlSyntax("- 'first line\n  second line'").valid, true);
  assert.equal(
    validateYamlSyntax(
      ['provider:', '  name: openai', '  models:', '    - gpt-5', '    - name: mini', '      enabled: true'].join('\n')
    ).valid,
    true
  );

  // 3. checkAuthPresence omits missing-auth warnings (status: 'n/a') when a harness declares no auth file or env var
  const authRes = checkAuthPresence(
    [
      { id: 'herdr', name: 'Herdr', installed: true },
      { id: 'claude', name: 'Claude Code', installed: true },
    ],
    {
      configs: [
        {
          id: 'herdr',
          hasAuth: false,
          configFiles: [{ path: '/tmp/herdr.json', isAuth: false }],
        },
      ],
    },
    { env: {} }
  );
  const herdrAuth = authRes.harnesses.find((h) => h.id === 'herdr');
  const claudeAuth = authRes.harnesses.find((h) => h.id === 'claude');
  assert.equal(herdrAuth?.present, false);
  assert.equal(herdrAuth?.status, 'n/a');
  assert.equal(authRes.items.some((it) => it.key === 'auth:herdr'), false);
  assert.equal(claudeAuth?.status, 'missing');
  assert.equal(authRes.items.some((it) => it.key === 'auth:claude'), true);

  // 4. buildDoctorReport escapes both `\` and `|` cleanly in Markdown cells
  const report = buildDoctorReport({
    appVersion: '2.4|0\\dev',
    platform: 'linux',
    arch: 'x64',
    nodeVersion: 'v22.0.0',
    homeDir: '/home/tester',
    harnesses: [
      {
        id: 'custom',
        name: 'Pipe|Name\\Test',
        installed: true,
        installedVersion: '1.0\\a|b',
        health: 'ok',
        source: 'native\\dir|alt',
        arch: 'x64',
        inPath: true,
      },
    ],
    diagnostics: {
      items: [],
      summary: {
        errors: 0,
        warnings: 0,
        info: 0,
        configsChecked: 1,
        configsInvalid: 0,
        configsSkipped: 0,
        toolchainsReady: 1,
        toolchainsTotal: 1,
        deadPathDirs: 0,
        duplicatePathDirs: 0,
      },
      configSyntax: [
        {
          filePath: '/etc/demo/a|b\\c.json',
          harness: 'custom',
          format: 'json',
          valid: true,
          status: 'valid',
        },
      ],
      pathHygiene: { totalEntries: 1, validDirs: ['/usr/bin'], deadDirs: [], duplicates: [], unprobedDirs: [] },
      toolchains: [{ name: 'node', available: true, path: '/usr/bin/node', essential: true }],
      authPresence: authRes,
    },
  });

  assert.ok(report.includes('| Pipe\\|Name\\\\Test | 1.0\\\\a\\|b | ok | native\\\\dir\\|alt | x64 | yes |'));
  assert.ok(report.includes('| `/etc/demo/a\\|b\\\\c.json` | custom | json | valid |'));
  assert.ok(report.includes('| Herdr | harness | n/a |'));
});

test('pr2 #28 settings & updater: masked edit-url credentials, scrollSettingsModal clamping, and validateUserPathDir rejections', () => {
  const sampleHarnesses = [
    { id: 'alpha', name: 'Alpha', installed: true, installedVersion: '1.0.0' },
    { id: 'beta', name: 'Beta', installed: true, installedVersion: '2.0.0' },
    { id: 'gamma', name: 'Gamma', installed: true, installedVersion: '3.0.0' },
  ];
  const secretUrl = 'https://alice:s3cr3tPass@registry.example.com/custom/registry.json?token=tok_xyz#frag';
  assert.equal(redactRegistryUrl(secretUrl), 'https://registry.example.com/custom/registry.json');

  // 1. Opening edit-url keeps saved credentials masked (blank inputBuffer, redacted preview, blank Enter preserves URL)
  const sm = createSettingsModalState({ ...DEFAULT_CONFIG, registryUrl: secretUrl }, sampleHarnesses);
  sm.categoryIdx = SETTINGS_CATEGORIES.findIndex((cat) => cat.id === 'advanced');
  const advRows = getVisibleSettingsRows(sm, 'Copper Slate');
  sm.selected = advRows.findIndex((r) => r.key === 'registryUrl');

  const savedPatches = [];
  const notices = [];
  const callbacks = {
    onSavePatch: (patch) => savedPatches.push(patch),
    onNotice: (level, text) => notices.push({ level, text }),
  };

  handleSettingsModalKey(sm, '\r', { name: 'return' }, callbacks);
  assert.equal(sm.mode, 'edit-url');
  assert.equal(sm.inputBuffer, '', 'edit-url must never prefill raw saved URL containing credentials');

  const editViewPlain = stripAnsi(buildSettingsModal(sm, 96, 24, 'Copper Slate').lines.join('\n'));
  const currentLine = editViewPlain.split('\n').find((line) => line.includes('Current:'));
  assert.ok(currentLine, 'Expected Current: preview line in edit-url modal');
  const currentVal = currentLine.split('Current:')[1].replace(/│\s*$/, '').trim();
  assert.equal(currentVal, 'https://registry.example.com/custom/registry.json (masked)');
  for (const leaked of ['alice', 's3cr3tPass', 'tok_xyz', '#frag']) {
    assert.equal(editViewPlain.includes(leaked), false, `edit-url view must not expose "${leaked}"`);
  }

  // Blank Enter preserves existing URL without saving/clearing
  handleSettingsModalKey(sm, '\r', { name: 'return' }, callbacks);
  assert.equal(sm.mode, 'main');
  assert.equal(sm.configSnapshot.registryUrl, secretUrl);
  assert.equal(savedPatches.length, 0);
  assert.ok(notices.some((n) => /unchanged/i.test(n.text)));

  // 2. scrollSettingsModal clamps cleanly across all scrollable lists (main items, pick-pin, pick-ignore)
  sm.mode = 'main';
  const mainLen = getSettingsModalListLength(sm);
  assert.equal(mainLen, advRows.length);
  sm.selected = 0;
  sm.scrollStart = 999;
  assert.equal(scrollSettingsModal(sm, 999), true);
  assert.equal(sm.selected, mainLen - 1);
  assert.equal(sm.scrollStart, mainLen - 1);
  assert.equal(scrollSettingsModal(sm, -999), true);
  assert.equal(sm.selected, 0);

  for (const subMode of ['pick-pin', 'pick-ignore']) {
    sm.mode = subMode;
    assert.equal(getSettingsModalListLength(sm), 3);
    sm.subSelected = 0;
    sm.subScrollStart = 99;
    assert.equal(scrollSettingsModal(sm, 50), true);
    assert.equal(sm.subSelected, 2);
    assert.equal(sm.subScrollStart, 2);
    assert.equal(scrollSettingsModal(sm, -50), true);
    assert.equal(sm.subSelected, 0);
  }

  // Non-scrollable modes return false
  sm.mode = 'edit-url';
  assert.equal(scrollSettingsModal(sm, 1), false);
  sm.mode = 'confirm-reset';
  assert.equal(scrollSettingsModal(sm, 1), false);

  // Empty sub-list clamps safely to 0
  const emptySm = createSettingsModalState(DEFAULT_CONFIG, []);
  emptySm.mode = 'pick-pin';
  emptySm.subSelected = 5;
  emptySm.subScrollStart = 5;
  assert.equal(scrollSettingsModal(emptySm, 3), true);
  assert.equal(emptySm.subSelected, 0);
  assert.equal(emptySm.subScrollStart, 0);

  // 3. validateUserPathDir rejects path.delimiter (`;`/`:`) and control chars (`\n`, `\r`, `\0`, `\x1b`)
  assert.equal(validateUserPathDir('C:\\bin;C:\\evil', ';').ok, false);
  assert.equal(validateUserPathDir('/usr/local/bin:/tmp/evil', ':').ok, false);
  assert.equal(validateUserPathDir(`/valid/a${path.delimiter}/valid/b`).ok, false);
  assert.equal(validateUserPathDir('/home/dev/.local/bin\n/evil', ':').ok, false);
  assert.equal(validateUserPathDir('/home/dev/.local/bin\r/evil', ':').ok, false);
  assert.equal(validateUserPathDir('C:\\Users\\dev\\bin\0evil', ';').ok, false);
  assert.equal(validateUserPathDir('/home/dev/.local/bin\x1b[31m', ':').ok, false);
  assert.equal(validateUserPathDir('   ', ':').ok, false);
  assert.equal(validateUserPathDir(null, ';').ok, false);

  const okWin = validateUserPathDir(' C:\\Users\\dev\\.local\\bin ', ';');
  assert.deepEqual(okWin, { ok: true, dir: 'C:\\Users\\dev\\.local\\bin' });
  const okPosix = validateUserPathDir(' /home/dev/.local/bin ', ':');
  assert.deepEqual(okPosix, { ok: true, dir: ' /home/dev/.local/bin ' });

  // 4. resolveWindowsCmdExe returns a trusted absolute cmd.exe path and validates drive-letter fallback safely
  if (IS_WIN) {
    const nativeCmd = resolveWindowsCmdExe();
    assert.ok(typeof nativeCmd === 'string' && nativeCmd.length > 0);
    assert.equal(path.win32.isAbsolute(nativeCmd), true);
    assert.match(nativeCmd, /^[A-Za-z]:\\Windows\\System32\\cmd\.exe$/i);
  }
  const makeMockFs = (existingPaths) => ({
    statSync(p) {
      if (existingPaths.has(p)) return { isFile: () => true };
      const err = new Error('ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
  });
  assert.equal(
    resolveWindowsCmdExe({
      fs: makeMockFs(new Set(['D:\\Windows\\System32\\cmd.exe'])),
      env: { ComSpec: 'C:\\evil\\cmd.exe', SystemRoot: 'D:\\Windows' },
      processCwd: 'C:\\work',
    }),
    'D:\\Windows\\System32\\cmd.exe'
  );
  assert.equal(
    resolveWindowsCmdExe({
      fs: makeMockFs(new Set(['D:\\Windows\\System32\\cmd.exe'])),
      env: { ComSpec: 'C:\\evil\\cmd.exe', SystemRoot: 'D:\\Windows' },
      processCwd: 'D:\\Windows\\System32',
    }),
    null,
    'resolveWindowsCmdExe must reject cmd.exe inside current working directory'
  );
  assert.equal(
    resolveWindowsCmdExe({
      fs: makeMockFs(new Set(['C:\\CustomWin\\System32\\cmd.exe'])),
      env: { ComSpec: 'C:\\CustomWin\\System32\\cmd.exe', SystemRoot: 'C:\\CustomWin' },
      processCwd: 'C:\\work',
    }),
    null,
    'resolveWindowsCmdExe must reject non-<Drive>:\\Windows SystemRoot and untrusted ComSpec'
  );
});

test('v25 task1 config: DEFAULT_CONFIG extensions, configFileExists, deep ui normalization, nested merge, and resolveEffectiveUi', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-v25-cfg-'));
  try {
    assert.equal(configFileExists({ configDir: dir }), false);

    // Defaults resolve to Simple View
    const fresh = loadConfig({ configDir: dir });
    assert.equal(fresh.viewMode, 'simple');
    assert.equal(fresh.density, 'comfortable');
    assert.equal(fresh.reducedMotion, false);
    assert.equal(fresh.showWhatsNew, true);
    assert.equal(fresh.lastSeenVersion, null);

    const effSimple = resolveEffectiveUi(fresh);
    assert.equal(effSimple.viewMode, 'simple');
    assert.equal(effSimple.showRamChip, false);
    assert.equal(effSimple.showDoctorChip, false);
    assert.equal(effSimple.showWslChip, false);
    assert.equal(effSimple.showThemeHint, false);
    assert.equal(effSimple.inspectorMode, 'popup');
    assert.deepEqual(effSimple.visibleTabIds, ['installed', 'discover']);
    assert.equal(effSimple.isCliViewOverride, false);

    // CLI session override to Full without mutating config
    const effFullCli = resolveEffectiveUi(fresh, { viewMode: 'full' });
    assert.equal(effFullCli.viewMode, 'full');
    assert.equal(effFullCli.showRamChip, true);
    assert.equal(effFullCli.showDoctorChip, true);
    assert.equal(effFullCli.showWslChip, true);
    assert.equal(effFullCli.showThemeHint, true);
    assert.equal(effFullCli.inspectorMode, 'split');
    assert.deepEqual(effFullCli.visibleTabIds, ['installed', 'discover', 'doctor', 'ecosystem']);
    assert.equal(effFullCli.isCliViewOverride, true);

    // Explicit ui overrides survive viewMode switch (lossless V toggle)
    const r1 = saveConfigSafe({ ui: { showRamChip: true, tabs: { doctor: true } } }, { configDir: dir });
    assert.equal(r1.ok, true);
    assert.equal(configFileExists({ configDir: dir }), true);
    const r2 = saveConfigSafe({ ui: { tabs: { discover: false } } }, { configDir: dir });
    assert.equal(r2.ok, true);
    const merged = loadConfig({ configDir: dir });
    assert.equal(merged.ui.showRamChip, true);
    assert.equal(merged.ui.tabs.doctor, true);
    assert.equal(merged.ui.tabs.discover, false);
    assert.deepEqual(resolveEffectiveUi(merged).visibleTabIds, ['installed', 'doctor']);
    assert.deepEqual(resolveEffectiveUi({ ...merged, viewMode: 'full' }).visibleTabIds, ['installed', 'doctor', 'ecosystem']);

    // Non-ASCII iconOverride (--unicode / --nerd) clears asciiMode even when saved config has icons: 'ascii'
    assert.equal(resolveEffectiveUi({ ...fresh, icons: 'ascii' }).asciiMode, true);
    assert.equal(resolveEffectiveUi({ ...fresh, icons: 'ascii' }, { iconOverride: 'unicode' }).asciiMode, false);
    assert.equal(resolveEffectiveUi({ ...fresh, icons: 'ascii' }, { iconOverride: 'nerd' }).asciiMode, false);
    assert.equal(resolveEffectiveUi({ ...fresh, icons: 'unicode' }, { iconOverride: 'ascii' }).asciiMode, true);

    // Review Focus #1: malformed / partial ui object normalizes safely without throwing
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({ viewMode: 'bogus', density: 'huge', lastSeenVersion: 'not-semver', ui: { showRamChip: 'yes', showWslChip: true, inspectorMode: 'side', tabs: null } }),
      'utf8'
    );
    const bad = loadConfig({ configDir: dir });
    assert.equal(bad.viewMode, 'simple');
    assert.equal(bad.density, 'comfortable');
    assert.equal(bad.lastSeenVersion, null);
    assert.equal(bad.ui.showRamChip, null);
    assert.equal(bad.ui.showWslChip, true);
    assert.equal(bad.ui.inspectorMode, null);
    assert.equal(bad.ui.tabs.doctor, null);
    assert.equal(resolveEffectiveUi(bad).showWslChip, true);
    assert.equal(resolveEffectiveUi(bad).showRamChip, false);
  } finally {
    rmTemp(dir);
  }
});

test('v25 task2 ansi & fonts: ascii icon mode switches icons and BOX to 7-bit ASCII and restores Unicode cleanly', () => {
  const prevMode = getIconMode();
  const prevEnv = process.env.HM_ICONS;
  try {
    delete process.env.HM_ICONS;
    const res = resolveIconMode('ascii', null);
    assert.equal(res.mode, 'ascii');
    assert.equal(res.setting, 'ascii');

    const resCli = resolveIconMode('unicode', 'ascii');
    assert.equal(resCli.mode, 'ascii');
    assert.equal(resCli.setting, 'ascii');

    process.env.HM_ICONS = 'ascii';
    const resEnv = resolveIconMode('auto', null);
    assert.equal(resEnv.mode, 'ascii');
    assert.equal(resEnv.setting, 'ascii');
    delete process.env.HM_ICONS;

    setIconMode('ascii');
    assert.equal(getIconMode(), 'ascii');
    for (const [k, v] of Object.entries(icons)) {
      assert.match(v, /^[\x20-\x7e]+$/, `icons.${k} must be printable 7-bit ASCII`);
    }
    for (const [k, v] of Object.entries(BOX)) {
      assert.match(v, /^[\x20-\x7e]+$/, `BOX.${k} must be printable 7-bit ASCII`);
    }
    const boxLines = renderBox({ title: 'Prefs', width: 24, height: 4, content: ['hello'] });
    assert.equal(boxLines.length, 4);
    for (const line of boxLines) {
      assert.equal(visibleLength(line), 24);
      assert.match(stripAnsi(line), /^[\x20-\x7e]+$/);
    }

    // Review Focus #2: restoring unicode restores Unicode box-drawing borders completely
    setIconMode('unicode');
    assert.equal(getIconMode(), 'unicode');
    assert.equal(BOX.tl, '╭');
    assert.equal(BOX.h, '─');
    assert.equal(BOX.v, '│');
  } finally {
    if (prevEnv === undefined) delete process.env.HM_ICONS;
    else process.env.HM_ICONS = prevEnv;
    setIconMode(prevMode);
  }
});

test('v25 task3 welcome: parseChangelogForVersion, determineWelcomeMode triggers, and pure modal interactions', () => {
  const sampleChangelog = [
    '# Changelog',
    '## [Unreleased]',
    '### Added',
    '- **Simple View:** Uncluttered default layout with `V` toggle and [docs](https://example.com).',
    '## [2.4.0] - 2026-12-05',
    '### Added',
    '- **3-Pane Ecosystem:** Section rail and sync matrix.',
    '### Security',
    '- **Zero-Alert CodeQL:** Fixed all alerts.',
  ].join('\n');

  const parsed240 = parseChangelogForVersion(sampleChangelog, '2.4.0');
  assert.equal(parsed240.version, '2.4.0');
  assert.equal(parsed240.date, '2026-12-05');
  assert.equal(parsed240.items.length, 2);
  assert.equal(parsed240.items[0].category, 'Added');
  assert.ok(!parsed240.items[0].text.includes('**'));
  assert.equal(parsed240.items[1].category, 'Security');

  // Review Focus #3: future version falls back to Unreleased, missing/empty changelog never throws
  const parsed250 = parseChangelogForVersion(sampleChangelog, '2.5.0');
  assert.equal(parsed250.version, '2.5.0');
  assert.ok(parsed250.items.length >= 1);
  assert.ok(!parsed250.items[0].text.includes('`'));
  assert.ok(!parsed250.items[0].text.includes(']('));
  assert.ok(parsed250.items[0].text.includes('docs'));

  // Empty Unreleased falls back to first released [x.y.z] section
  const emptyUnreleasedChangelog = [
    '# Changelog',
    '## [Unreleased]',
    '',
    '## [2.4.0] - 2026-12-05',
    '### Added',
    '- **Fallback Item:** Extracted when Unreleased is empty.',
  ].join('\n');
  const parsedFallback = parseChangelogForVersion(emptyUnreleasedChangelog, '2.5.0');
  assert.equal(parsedFallback.version, '2.5.0');
  assert.equal(parsedFallback.date, '2026-12-05');
  assert.equal(parsedFallback.items.length, 1);

  const parsedEmpty = parseChangelogForVersion('', '2.5.0');
  assert.equal(parsedEmpty.version, '2.5.0');
  assert.ok(Array.isArray(parsedEmpty.items));

  // Bundled CHANGELOG.md loader (single-FD bounded read + safe missing/dir fallbacks)
  const bundled = loadBundledWhatsNew('2.4.0');
  assert.equal(bundled.version, '2.4.0');
  assert.ok(bundled.items.length >= 1, 'real bundled CHANGELOG.md should parse items for 2.4.0');
  const bundledFuture = loadBundledWhatsNew('2.5.0');
  assert.equal(bundledFuture.version, '2.5.0');
  assert.ok(bundledFuture.items.length >= 1, 'real bundled CHANGELOG.md should fall back cleanly for 2.5.0');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-v25-welcome-'));
  try {
    const missingRes = loadBundledWhatsNew('2.5.0', { changelogPath: path.join(tmpDir, 'does-not-exist.md') });
    assert.equal(missingRes.version, '2.5.0');
    assert.equal(missingRes.date, null);
    assert.ok(missingRes.items.length >= 1, 'missing changelog must return safe fallback items');

    const dirRes = loadBundledWhatsNew('2.5.0', { changelogPath: tmpDir });
    assert.equal(dirRes.version, '2.5.0');
    assert.ok(dirRes.items.length >= 1, 'directory path must return safe fallback items');

    // Bounded 256 KB read cap: >300 KB file still parses top section without throwing
    const hugePath = path.join(tmpDir, 'HUGE_CHANGELOG.md');
    const hugeContent =
      '# Changelog\n## [2.5.0] - 2026-12-06\n### Added\n- **Top Item:** Within cap.\n' +
      '- ' +
      'x'.repeat(300 * 1024) +
      '\n';
    fs.writeFileSync(hugePath, hugeContent, 'utf8');
    const hugeRes = loadBundledWhatsNew('2.5.0', { changelogPath: hugePath });
    assert.equal(hugeRes.version, '2.5.0');
    assert.ok(hugeRes.items.some((it) => it.text.includes('Within cap.')));
  } finally {
    rmTemp(tmpDir);
  }

  // Trigger matrix: first-run vs upgrade whats-new vs same version vs muted vs CI/CLI suppressed
  assert.equal(determineWelcomeMode({ config: DEFAULT_CONFIG, configExisted: false, currentVersion: '2.5.0', isInteractive: true, isCi: false, envNoWelcome: false, cliViewOverride: null }), 'first-run');
  assert.equal(determineWelcomeMode({ config: { ...DEFAULT_CONFIG, lastSeenVersion: '2.4.0', showWhatsNew: true }, configExisted: true, currentVersion: '2.5.0', isInteractive: true, isCi: false, envNoWelcome: false, cliViewOverride: null }), 'whats-new');
  assert.equal(determineWelcomeMode({ config: { ...DEFAULT_CONFIG, lastSeenVersion: null, showWhatsNew: true }, configExisted: true, currentVersion: '2.5.0', isInteractive: true, isCi: false, envNoWelcome: false, cliViewOverride: null }), 'whats-new');
  assert.equal(determineWelcomeMode({ config: { ...DEFAULT_CONFIG, lastSeenVersion: '2.5.0', showWhatsNew: true }, configExisted: true, currentVersion: '2.5.0', isInteractive: true, isCi: false, envNoWelcome: false, cliViewOverride: null }), null);
  assert.equal(determineWelcomeMode({ config: { ...DEFAULT_CONFIG, lastSeenVersion: '2.6.0', showWhatsNew: true }, configExisted: true, currentVersion: '2.5.0', isInteractive: true, isCi: false, envNoWelcome: false, cliViewOverride: null }), null);
  assert.equal(determineWelcomeMode({ config: { ...DEFAULT_CONFIG, lastSeenVersion: '2.4.0', showWhatsNew: false }, configExisted: true, currentVersion: '2.5.0', isInteractive: true, isCi: false, envNoWelcome: false, cliViewOverride: null }), null);
  assert.equal(determineWelcomeMode({ config: DEFAULT_CONFIG, configExisted: false, currentVersion: '2.5.0', isInteractive: false, isCi: false, envNoWelcome: false, cliViewOverride: null }), null);
  assert.equal(determineWelcomeMode({ config: DEFAULT_CONFIG, configExisted: false, currentVersion: '2.5.0', isInteractive: true, isCi: true, envNoWelcome: false, cliViewOverride: null }), null);
  assert.equal(determineWelcomeMode({ config: DEFAULT_CONFIG, configExisted: false, currentVersion: '2.5.0', isInteractive: true, isCi: false, envNoWelcome: true, cliViewOverride: null }), null);
  assert.equal(determineWelcomeMode({ config: DEFAULT_CONFIG, configExisted: false, currentVersion: '2.5.0', isInteractive: true, isCi: false, envNoWelcome: false, cliViewOverride: 'simple' }), null);

  // Modal rendering & key handling (first-run setup + whats-new + manual)
  const wm = createWelcomeModalState({ mode: 'first-run', config: DEFAULT_CONFIG, whatsNew: parsed240 });
  const lines = buildWelcomeModal(wm, 100, 30);
  assert.ok(lines.length > 6);
  assert.ok(lines.length <= 30);
  for (const line of lines) assert.ok(visibleLength(line) <= 100);

  let completed = null;
  let skipped = false;
  let previewedTheme = null;
  let previewedIcons = null;
  let openedPrefs = false;
  let quitCount = 0;

  handleWelcomeModalKey(wm, '', { name: 'right' }, { onPreviewTheme: () => {}, onPreviewIcons: () => {} });
  assert.equal(wm.draftViewMode, 'full');
  handleWelcomeModalKey(wm, '\r', { name: 'return' }, { onComplete: (patch) => { completed = patch; } });
  assert.equal(completed.viewMode, 'full');
  handleWelcomeModalKey(wm, '\x1b', { name: 'escape' }, { onSkip: () => { skipped = true; } });
  assert.equal(skipped, true);

  // Down to Color Theme & Icon Set with live previews
  handleWelcomeModalKey(wm, '', { name: 'down' }, {});
  handleWelcomeModalKey(wm, '', { name: 'right' }, { onPreviewTheme: (id) => { previewedTheme = id; } });
  assert.ok(typeof previewedTheme === 'string' && previewedTheme.length > 0);
  handleWelcomeModalKey(wm, '', { name: 'down' }, {});
  handleWelcomeModalKey(wm, '', { name: 'right' }, { onPreviewIcons: (m) => { previewedIcons = m; } });
  assert.equal(previewedIcons, 'nerd');
  assert.equal(wm.draftIcons, 'nerd');

  // Comma opens Preferences, q closes Welcome via onSkip (not quitting app), Ctrl+C invokes onQuit cleanly
  let qSkipped = false;
  handleWelcomeModalKey(wm, ',', { name: ',' }, { onOpenPrefs: () => { openedPrefs = true; } });
  assert.equal(openedPrefs, true);
  handleWelcomeModalKey(wm, 'q', { name: 'q' }, {
    onSkip: () => { qSkipped = true; },
    onQuit: () => { quitCount++; },
  });
  assert.equal(qSkipped, true, 'q in Welcome modal must close Welcome via onSkip, not exit app');
  assert.equal(quitCount, 0, 'q in Welcome modal must not invoke onQuit');
  handleWelcomeModalKey(wm, '\x03', { name: 'c', ctrl: true }, { onQuit: () => { quitCount++; } });
  assert.equal(quitCount, 1);

  // whats-new & manual modes, narrow viewport, scroll clamping, NO_COLOR & ASCII safety
  const prevColor = isColorEnabled();
  const prevIcons = getIconMode();
  try {
    const wnState = createWelcomeModalState({ mode: 'whats-new', config: DEFAULT_CONFIG, whatsNew: bundled });
    const wnLines = buildWelcomeModal(wnState, 80, 22);
    assert.ok(wnLines.length > 6 && wnLines.length <= 22);
    for (const l of wnLines) assert.ok(visibleLength(l) <= 80);
    assert.ok(stripAnsi(wnLines.join('\n')).includes("What's New"));
    scrollWelcomeModal(wnState, 5);
    assert.ok(wnState.scroll > 0);
    scrollWelcomeModal(wnState, -999);
    assert.equal(wnState.scroll, 0);

    const manualState = createWelcomeModalState({ mode: 'manual', config: DEFAULT_CONFIG, whatsNew: parsed240 });
    setColorEnabled(false);
    setIconMode('ascii');
    const narrowLines = buildWelcomeModal(manualState, 54, 16);
    assert.ok(narrowLines.length > 6 && narrowLines.length <= 16);
    for (const l of narrowLines) {
      assert.ok(visibleLength(l) <= 54, `narrow welcome line overflow: ${visibleLength(l)}`);
      assert.match(stripAnsi(l), /^[\x20-\x7e]*$/, `ascii mode line must stay 7-bit ASCII: ${stripAnsi(l)}`);
    }

    // Session override preservation: manual Welcome initialized from active session values passes ONLY changed fields on Enter
    const sessionWm = createWelcomeModalState({
      mode: 'manual',
      config: DEFAULT_CONFIG,
      whatsNew: parsed240,
      sessionOverrides: { viewMode: 'full' },
      activeTheme: 'nord',
      activeIcons: 'ascii',
    });
    assert.equal(sessionWm.draftViewMode, 'full');
    assert.equal(sessionWm.draftTheme, 'nord');
    assert.equal(sessionWm.draftIcons, 'ascii');
    let unchangedPatch = null;
    handleWelcomeModalKey(sessionWm, '\r', { name: 'return' }, { onComplete: (p) => { unchangedPatch = p; } });
    assert.deepEqual(unchangedPatch, {}, 'Unchanged manual Welcome Enter must pass empty patch to preserve session overrides');

    // Editing only Color Theme passes ONLY { theme } in onComplete patch; Esc reverts theme & icons to session values
    let revertedTheme = null;
    let revertedIcons = null;
    handleWelcomeModalKey(sessionWm, '', { name: 'down' }, {});
    handleWelcomeModalKey(sessionWm, '', { name: 'right' }, {});
    let themeOnlyPatch = null;
    handleWelcomeModalKey(sessionWm, '\r', { name: 'return' }, { onComplete: (p) => { themeOnlyPatch = p; } });
    assert.deepEqual(Object.keys(themeOnlyPatch), ['theme']);
    handleWelcomeModalKey(sessionWm, '', { name: 'down' }, {});
    handleWelcomeModalKey(sessionWm, '', { name: 'right' }, {});
    handleWelcomeModalKey(sessionWm, '\x1b', { name: 'escape' }, {
      onPreviewTheme: (t) => { revertedTheme = t; },
      onPreviewIcons: (ic) => { revertedIcons = ic; },
      onSkip: () => {},
    });
    assert.equal(revertedTheme, 'nord');
    assert.equal(revertedIcons, 'ascii');

    // Exact rendered maxScroll clamping on 60x18 reaches final CHANGELOG line with zero overscroll drift
    setIconMode('unicode');
    const longNotes = {
      version: '2.5.0',
      date: '2026-12-06',
      items: Array.from({ length: 12 }, (_, idx) => ({
        category: idx % 2 === 0 ? 'Added' : 'Fixed',
        text:
          idx === 11
            ? 'Final release highlight line REACHABLE_TAIL_SENTINEL with enough text to wrap cleanly on 60 columns.'
            : `Detailed changelog entry #${idx + 1} describing feature improvements across narrow terminal layouts.`,
      })),
    };
    const scrollWm = createWelcomeModalState({ mode: 'whats-new', config: DEFAULT_CONFIG, whatsNew: longNotes });
    scrollWm.tab = 1; // This Release lists every item; Overview is a digest
    const metaTop = { maxScroll: 0 };
    buildWelcomeModal(scrollWm, 60, 18, metaTop);
    assert.ok(metaTop.maxScroll > 0, 'Expected positive rendered maxScroll on 60x18');
    handleWelcomeModalKey(scrollWm, '', { name: 'end' }, {}, { maxScroll: metaTop.maxScroll });
    assert.equal(scrollWm.scroll, metaTop.maxScroll);
    handleWelcomeModalKey(scrollWm, '', { name: 'down' }, {}, { maxScroll: metaTop.maxScroll });
    assert.equal(scrollWm.scroll, metaTop.maxScroll, 'Down at bottom must clamp strictly to rendered maxScroll');
    const bottomPlain = stripAnsi(buildWelcomeModal(scrollWm, 60, 18).join('\n'));
    assert.ok(bottomPlain.includes('REACHABLE_TAIL_SENTINEL'), 'Scrolling to exact maxScroll must reveal final highlight line');
  } finally {
    setColorEnabled(prevColor);
    setIconMode(prevIcons);
  }
});

test('v25 task4 preferences: 2-pane categories, tri-state overrides, / search input isolation, modified dot, and Backspace single-setting reset', () => {
  const sm = createSettingsModalState(DEFAULT_CONFIG, []);
  const allRows = getSettingsRows(sm, 'Copper Slate');
  const keys = new Set(allRows.map((r) => r.key));
  for (const reqKey of [
    'viewMode', 'ui.inspectorMode', 'density', 'ui.showRamChip', 'ui.showDoctorChip', 'ui.showWslChip', 'ui.showThemeHint',
    'ui.tabs.installed', 'ui.tabs.discover', 'ui.tabs.doctor', 'ui.tabs.ecosystem',
    'theme', 'icons', 'reducedMotion', 'mouse',
    'detectDesktopApps', 'keepLatestOldBackup', 'pinnedVersions', 'ignoredHarnesses',
    'discoverLimitPerCategory', 'registryUrl', 'showWhatsNew', 'openWelcome', 'customHarnesses', 'updateOverrides', 'resetAll',
  ]) {
    assert.ok(keys.has(reqKey), `Preferences must include ${reqKey}`);
  }

  // Tri-state cycle on ui.showRamChip (null -> true -> false -> null) and Backspace single reset
  const patches = [];
  const cb = { onSavePatch: (p) => { patches.push(p); return true; }, onClose: () => {}, onOpenWelcome: () => {} };
  const viewRows = getVisibleSettingsRows(sm, 'Copper Slate');
  const ramIdx = viewRows.findIndex((r) => r.key === 'ui.showRamChip');
  assert.ok(ramIdx >= 0);
  sm.selected = ramIdx;
  handleSettingsModalKey(sm, '', { name: 'right' }, cb);
  assert.equal(sm.configSnapshot.ui.showRamChip, true);
  assert.equal(getVisibleSettingsRows(sm, 'Copper Slate')[ramIdx].modified, true);

  // Backspace resets only ui.showRamChip back to null (Auto)
  handleSettingsModalKey(sm, '', { name: 'backspace' }, cb);
  assert.equal(sm.configSnapshot.ui.showRamChip, null);
  assert.equal(getVisibleSettingsRows(sm, 'Copper Slate')[ramIdx].modified, false);

  // Review Focus #4: / search isolates q, V, Space, Backspace; first Esc clears search, second Esc closes
  let closed = false;
  const cbClose = { ...cb, onClose: () => { closed = true; } };
  handleSettingsModalKey(sm, '/', {}, cbClose);
  assert.equal(sm.searchMode, true);
  for (const ch of 'doctor') handleSettingsModalKey(sm, ch, {}, cbClose);
  assert.equal(sm.searchQuery, 'doctor');
  assert.equal(closed, false);
  const filtered = getVisibleSettingsRows(sm, 'Copper Slate');
  assert.ok(filtered.some((r) => r.key === 'ui.tabs.doctor'));
  assert.ok(filtered.some((r) => r.key === 'ui.showDoctorChip'));
  handleSettingsModalKey(sm, 'q', {}, cbClose);
  assert.equal(closed, false);
  assert.equal(sm.searchQuery, 'doctorq');
  handleSettingsModalKey(sm, '', { name: 'backspace' }, cbClose);
  assert.equal(sm.searchQuery, 'doctor');
  handleSettingsModalKey(sm, '\x1b', { name: 'escape' }, cbClose);
  assert.equal(sm.searchQuery, '');
  assert.equal(sm.searchMode, false);
  assert.equal(closed, false);
  handleSettingsModalKey(sm, '\x1b', { name: 'escape' }, cbClose);
  assert.equal(closed, true);

  // 2-pane render bounds on wide (100x30) and narrow (64x22)
  const sm2 = createSettingsModalState(DEFAULT_CONFIG, []);
  for (const [w, h] of [[100, 30], [64, 22]]) {
    const out = buildSettingsModal(sm2, w, h, 'Copper Slate');
    assert.ok(out.lines.length <= h, `Preferences modal height overflow at ${w}x${h}`);
    for (const line of out) assert.ok(visibleLength(line) <= w);
  }

  // Category list, CLI flag override label, tri-state inspector, locked Installed tab, onOpenWelcome, Tab/[/], paste in search, ASCII/NO_COLOR safety
  assert.deepEqual(
    SETTINGS_CATEGORIES.map((cat) => cat.id),
    ['view', 'tabs', 'appearance', 'updates', 'advanced', 'shortcuts']
  );

  const smCli = createSettingsModalState(DEFAULT_CONFIG, [], { sessionOverrides: { viewMode: 'full' } });
  const cliViewRows = getVisibleSettingsRows(smCli, 'Copper Slate');
  const viewModeRow = cliViewRows.find((r) => r.key === 'viewMode');
  assert.match(viewModeRow.displayValue, /Full \(CLI flag\)/);
  const inspRow = cliViewRows.find((r) => r.key === 'ui.inspectorMode');
  assert.equal(inspRow.displayValue, 'Auto (Split)');
  smCli.selected = cliViewRows.findIndex((r) => r.key === 'ui.inspectorMode');
  handleSettingsModalKey(smCli, '', { name: 'right' }, cb);
  assert.equal(smCli.configSnapshot.ui.inspectorMode, 'popup');
  handleSettingsModalKey(smCli, '', { name: 'right' }, cb);
  assert.equal(smCli.configSnapshot.ui.inspectorMode, 'split');
  handleSettingsModalKey(smCli, '', { name: 'backspace' }, cb);
  assert.equal(smCli.configSnapshot.ui.inspectorMode, null);

  // Tab toggles focus between categories and items; scrollSettingsModal clamps categories pane
  assert.equal(smCli.focusPane, 'items');
  handleSettingsModalKey(smCli, '\t', { name: 'tab' }, cb);
  assert.equal(smCli.focusPane, 'categories');
  assert.equal(getSettingsModalListLength(smCli), 6);
  assert.equal(scrollSettingsModal(smCli, 99), true);
  assert.equal(smCli.categoryIdx, 5);
  assert.equal(scrollSettingsModal(smCli, -99), true);
  assert.equal(smCli.categoryIdx, 0);

  // [ and ] switch categories; Tabs category has locked Installed row
  handleSettingsModalKey(smCli, ']', {}, cb);
  assert.equal(smCli.categoryIdx, 1);
  smCli.focusPane = 'items';
  const tabsRows = getVisibleSettingsRows(smCli, 'Copper Slate');
  assert.equal(tabsRows[0].key, 'ui.tabs.installed');
  assert.equal(tabsRows[0].displayValue, 'ON (Always)');
  assert.equal(tabsRows[0].modified, false);

  // openWelcome triggers onOpenWelcome callback
  let welcomeOpened = 0;
  smCli.categoryIdx = 4;
  const advVisible = getVisibleSettingsRows(smCli, 'Copper Slate');
  smCli.selected = advVisible.findIndex((r) => r.key === 'openWelcome');
  handleSettingsModalKey(smCli, '\r', { name: 'return' }, { ...cb, onOpenWelcome: () => { welcomeOpened++; } });
  assert.equal(welcomeOpened, 1);

  // Narrow (<76-col) Tab guard: Tab must not trap focus in invisible categories pane
  const smNarrow = createSettingsModalState(DEFAULT_CONFIG, []);
  handleSettingsModalKey(smNarrow, '\t', { name: 'tab' }, cb, { isTwoPane: false });
  assert.equal(smNarrow.focusPane, 'items', 'Tab in single-pane (<76 col) mode must keep focus in items pane');

  // View Mode CLI override cycles from displayed effective.viewMode ('full' -> 'simple') and clears session override
  const smOverride = createSettingsModalState(DEFAULT_CONFIG, [], { sessionOverrides: { viewMode: 'full' } });
  const overridePatches = [];
  const ovCb = { onSavePatch: (p) => { overridePatches.push(p); }, onClose: () => {} };
  smOverride.selected = 0;
  handleSettingsModalKey(smOverride, '\r', { name: 'return' }, ovCb);
  assert.deepEqual(overridePatches, [{ viewMode: 'simple' }]);
  assert.equal(smOverride.configSnapshot.viewMode, 'simple');
  assert.equal(smOverride.sessionOverrides.viewMode, null);

  // Grapheme-safe search clipping: combining accents must never detach onto ellipsis
  const smComb = createSettingsModalState(DEFAULT_CONFIG, []);
  smComb.searchMode = true;
  smComb.searchQuery = 'cafe\u0301 '.repeat(14) + 'end';
  const combPlain = stripAnsi(buildSettingsModal(smComb, 62, 20, 'Copper Slate').lines.join('\n'));
  assert.ok(!combPlain.includes('…\u0301'), 'Search header clipping must not detach combining acute accent onto ellipsis');

  // Search mode consumes V, Space, and bracketed paste safely without closing or resetting
  smCli.categoryIdx = 0;
  handleSettingsModalKey(smCli, '/', {}, cb);
  handleSettingsModalKey(smCli, 'V', {}, cb);
  handleSettingsModalKey(smCli, ' ', { name: 'space' }, cb);
  assert.equal(handleSettingsModalPaste(smCli, 'mode\n'), true);
  assert.equal(smCli.searchQuery, 'V mode ');
  // Tab while search query is active keeps focus in items
  handleSettingsModalKey(smCli, '\r', { name: 'return' }, cb);
  handleSettingsModalKey(smCli, '\t', { name: 'tab' }, cb, { isTwoPane: true });
  assert.equal(smCli.focusPane, 'items');

  // ASCII + NO_COLOR strict 7-bit clean rendering across wide and narrow viewports
  const prevColor = isColorEnabled();
  const prevIcons = getIconMode();
  try {
    setColorEnabled(false);
    setIconMode('ascii');
    for (const [w, h] of [[100, 30], [64, 22]]) {
      const asciiOut = buildSettingsModal(smCli, w, h, 'Copper Slate');
      assert.ok(asciiOut.lines.length <= h);
      for (const l of asciiOut.lines) {
        assert.ok(visibleLength(l) <= w, `ascii preferences width overflow at ${w}x${h}`);
        assert.match(stripAnsi(l), /^[\x20-\x7e]*$/, `ascii preferences must stay 7-bit ASCII: ${stripAnsi(l)}`);
      }
    }
  } finally {
    setColorEnabled(prevColor);
    setIconMode(prevIcons);
  }
});

test('v25 task5 tui: Simple View chrome, visibleTabs hiding & tempRevealedTab, Space/I centered detail popup, V toggle, reducedMotion, and Welcome modal', () => {
  const baseState = createInitialTuiState({
    config: DEFAULT_CONFIG,
    effectiveUi: resolveEffectiveUi(DEFAULT_CONFIG),
    harnesses: [
      { id: 'claude', name: 'Claude Code', installed: true, installedVersion: '2.1.0', latestVersion: '2.2.0', updateStatus: 'outdated', health: 'ok', itemKind: 'cli', vendor: 'Anthropic', category: 'CLI', description: 'Anthropic CLI' },
    ],
    processInfo: { totalAiRamBytes: 2 * 1024 ** 3, byHarness: new Map(), wslVm: { running: true, ramBytes: 1024 ** 3 } },
    wslInfo: { available: true, distros: [{ name: 'Ubuntu', state: 'Running', version: '2' }] },
    doctorDiagnostics: { items: [{ id: 'd1', severity: 'warn', title: 'Sample warning' }], summary: { errors: 0, warnings: 1 } },
  });

  // Simple View default with actionable Doctor findings: hides RAM, WSL, installed count, Theme name;
  // surfaces actionable Doctor indicator chip with quick-jump key while keeping 2 tabs until opened
  const hitMap = {};
  const simpleLines = renderFrame(baseState, 120, 32, hitMap).split('\n');
  const row1 = stripAnsi(simpleLines[0]);
  const row2 = stripAnsi(simpleLines[1]);
  assert.ok(!row1.includes('AI 2'), 'Simple View must hide RAM chip');
  assert.ok(row1.includes('1 to fix'), 'Simple View must surface actionable Doctor findings indicator (#296)');
  assert.ok(hitMap.topChips.some((ch) => ch.id === 'doctor'), 'Simple View Doctor alert chip must be clickable');
  assert.ok(!row1.includes('WSL'), 'Simple View must hide WSL chip');
  assert.ok(!row1.includes('1 CLI'), 'Pure Simple View must hide installed count chip');
  assert.ok(row2.includes('Installed') && row2.includes('Discover'));
  assert.ok(!row2.includes('Doctor') && !row2.includes('Ecosystem'));
  assert.ok(/(\[P\]|\bP\b)\s+prefs/.test(row2), 'Row 2 must render P prefs shortcut');
  assert.ok(hitMap.prefsBtn && hitMap.prefsBtn.row === 2);
  assert.ok(!hitMap.topChips.some((ch) => ch.id === 'theme'), 'Simple View hides the theme pill');
  assert.ok(!/(\[t\]|\bt\b)\s+\w/.test(row2), 'Row 2 never renders the t theme hint (#754)');
  assert.equal(hitMap.inspectorBounds, null, 'Simple View hides right split Inspector pane');
  assert.equal(hitMap.tabs.length, 2);

  // Clean Simple View (0 actionable Doctor findings) stays uncluttered with no Doctor chip
  const cleanSimpleState = {
    ...baseState,
    doctorDiagnostics: { items: [], summary: { errors: 0, warnings: 0 } },
  };
  const cleanHitMap = {};
  const cleanRow1 = stripAnsi(renderFrame(cleanSimpleState, 120, 32, cleanHitMap).split('\n')[0]);
  assert.ok(!cleanRow1.includes('doctor'), 'Clean Simple View with 0 actionable findings must hide Doctor chip');
  assert.ok(!cleanHitMap.topChips.some((ch) => ch.id === 'doctor'), 'Clean Simple View must not register Doctor chip hitbox');

  // Width gating: prefsHint gated at W >= 78, Row 1 theme pill gated at W >= 104
  const narrowChromeHit = {};
  renderFrame(baseState, 74, 24, narrowChromeHit);
  assert.equal(narrowChromeHit.prefsBtn, null, 'prefsHint should be hidden when W < 78');

  // Full View: shows all 4 tabs, top-bar chips, and split Inspector
  const fullCfg = { ...DEFAULT_CONFIG, viewMode: 'full' };
  const fullState = { ...baseState, config: fullCfg, effectiveUi: resolveEffectiveUi(fullCfg) };
  const fullHit = {};
  const fullLines = renderFrame(fullState, 120, 32, fullHit).split('\n');
  const fullRow1 = stripAnsi(fullLines[0]);
  const fullRow2 = stripAnsi(fullLines[1]);
  assert.ok(fullRow1.includes('1 CLI'), 'Full View shows installed count chip');
  assert.ok(fullRow1.includes('AI ') && fullRow1.includes('doctor'));
  assert.ok(fullRow2.includes('Doctor') && fullRow2.includes('Ecosystem'));
  assert.ok(fullHit.topChips.some((ch) => ch.id === 'theme'), 'Full View shows the theme pill in Row 1 at W >= 104 (#754)');
  assert.ok(!('themeBtn' in fullHit), 'Row 2 no longer registers a theme button (#754)');
  assert.ok(fullHit.inspectorBounds !== null);
  assert.equal(fullHit.tabs.length, 4);

  const midFullHit = {};
  renderFrame(fullState, 100, 28, midFullHit);
  assert.ok(!midFullHit.topChips.some((ch) => ch.id === 'theme'), 'theme pill should be hidden when W < 104');
  assert.ok(midFullHit.prefsBtn !== null, 'prefsHint remains visible at W = 100');

  // Centered detail popup renders cleanly over Simple View without mutating state and reports detailPopupMaxScroll
  const popupHit = {};
  const popupState = { ...baseState, detailPopup: { scroll: 0 } };
  const popupLines = renderFrame(popupState, 120, 32, popupHit).split('\n');
  assert.equal(popupLines.length, 32);
  for (const l of popupLines) assert.ok(visibleLength(l) <= 120);
  assert.ok(stripAnsi(popupLines.join('\n')).includes('Claude Code'));
  assert.ok(Number.isInteger(popupHit.detailPopupMaxScroll) && popupHit.detailPopupMaxScroll >= 0);

  // Doctor detail popup scrolls when detailPopup.scroll > 0 on a long diagnostic and reports detailPopupMaxScroll > 0
  const longDocItem = {
    key: 'cfg:claude',
    kind: 'config-syntax',
    severity: 'error',
    title: 'Claude Code invalid JSON',
    path: '/Users/dev/.claude/settings.json',
    configResult: {
      harness: 'Claude Code',
      format: 'json',
      status: 'invalid',
      path: '/Users/dev/.claude/settings.json',
      errorLine: 42,
      errorMessage:
        'Unexpected trailing comma near line 42 column 9 inside deeply nested MCP server configuration block; remove extra comma before closing brace to restore parsing — TAIL_MARKER_SENTINEL',
    },
    detail: 'Fix syntax error in settings.json — TAIL_MARKER_SENTINEL',
  };
  const docPopupBase = {
    ...baseState,
    tempRevealedTab: 'doctor',
    tab: 2,
    doctorDiagnostics: { items: [longDocItem], summary: { errors: 1, warnings: 0 } },
    detailPopup: { scroll: 0 },
  };
  const docTopHit = {};
  const docTopFrame = stripAnsi(renderFrame(docPopupBase, 66, 18, docTopHit));
  assert.ok(
    Number.isInteger(docTopHit.detailPopupMaxScroll) && docTopHit.detailPopupMaxScroll > 0,
    `Expected Doctor detail popup to report positive detailPopupMaxScroll, got ${docTopHit.detailPopupMaxScroll}`
  );
  const docScrolledHit = {};
  const docScrolledFrame = stripAnsi(
    renderFrame({ ...docPopupBase, detailPopup: { scroll: docTopHit.detailPopupMaxScroll } }, 66, 18, docScrolledHit)
  );
  assert.notEqual(docScrolledFrame, docTopFrame, 'Doctor detail popup must visibly scroll when detailPopup.scroll > 0');
  assert.ok(
    docScrolledFrame.includes('TAIL_MARKER_SENTINEL'),
    'Scrolling Doctor detail popup to detailPopupMaxScroll should reveal tail diagnostic text'
  );
  assert.equal(docScrolledHit.detailPopupMaxScroll, docTopHit.detailPopupMaxScroll);
  // Doctor popup omits split-view action footers and [ ] scroll hints, showing popup controls instead
  assert.ok(!docTopFrame.includes('[ ]'), 'Doctor detail popup must omit split-pane [ ] hint');
  assert.ok(!docTopFrame.includes('batch doctors') && !docTopFrame.includes('copy report'));
  assert.ok(docTopFrame.includes('Scroll') && docTopFrame.includes('Copy') && docTopFrame.includes('Actions'));

  // Transient copy notice renders in footer even while detailPopup is open
  const popupNoticeLines = renderFrame(
    { ...docPopupBase, notice: { level: 'ok', text: 'Copied path: /Users/dev/.claude/settings.json' } },
    100,
    22
  ).split('\n');
  assert.ok(
    stripAnsi(popupNoticeLines[popupNoticeLines.length - 1]).includes('Copied path:'),
    'Footer must display transient copy notice while detailPopup is open'
  );

  // Ecosystem detail popup also reports non-negative integer detailPopupMaxScroll and uses popup controls
  const ecoPopupHit = {};
  const ecoPopupState = {
    ...baseState,
    tempRevealedTab: 'ecosystem',
    tab: 2,
    ecosystem: {
      configs: [{ id: 'claude', name: 'Claude Code', configured: true, hasConfig: true, hasAuth: true, files: ['~/.claude.json'] }],
      mcpServers: [],
      mcpGroups: [],
      skills: [],
      lsps: [],
      rules: [],
    },
    detailPopup: { scroll: 0 },
  };
  const ecoPopupPlain = stripAnsi(renderFrame(ecoPopupState, 100, 22, ecoPopupHit));
  assert.ok(Number.isInteger(ecoPopupHit.detailPopupMaxScroll) && ecoPopupHit.detailPopupMaxScroll >= 0);
  assert.ok(!ecoPopupPlain.includes('files & actions'), 'Ecosystem detail popup must replace split-view shortcuts with popup controls');
  assert.ok(
    (ecoPopupHit.detailPopupMaxScroll > 0 ? ecoPopupPlain.includes('Scroll') : !ecoPopupPlain.includes('Scroll')) &&
      ecoPopupPlain.includes('Copy') &&
      ecoPopupPlain.includes('Actions')
  );

  // Review Focus #5: tempRevealedTab shows hidden Doctor tab with · marker, and reducedMotion disables spinner without touching log output
  const revealedState = {
    ...baseState,
    tempRevealedTab: 'doctor',
    tab: 2,
    loading: true,
    config: { ...DEFAULT_CONFIG, reducedMotion: true },
    effectiveUi: resolveEffectiveUi({ ...DEFAULT_CONFIG, reducedMotion: true }),
  };
  const revHit = {};
  const revLines = renderFrame(revealedState, 120, 32, revHit).split('\n');
  assert.equal(revHit.tabs.length, 3);
  assert.ok(stripAnsi(revLines[1]).includes('Doctor·'), 'Temp revealed tab should show subtle · marker');
  assert.ok(!/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(stripAnsi(revLines[0])), 'reducedMotion must not draw Braille spinner');
  assert.ok(!/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(stripAnsi(revLines.join('\n'))), 'reducedMotion must not draw Braille spinner anywhere in frame');

  // reducedMotion log modal replaces only running indicator glyph, never rewriting Braille chars inside command output
  const logModalState = {
    ...baseState,
    config: { ...DEFAULT_CONFIG, reducedMotion: true },
    effectiveUi: resolveEffectiveUi({ ...DEFAULT_CONFIG, reducedMotion: true }),
    modal: {
      title: 'Installing test',
      running: true,
      startedAt: Date.now(),
      lastOutputAt: Date.now(),
      lines: ['⠋ Downloading tarball...', 'Done'],
      follow: true,
    },
  };
  const logFramePlain = stripAnsi(renderFrame(logModalState, 90, 20));
  assert.ok(logFramePlain.includes('⠋ Downloading tarball...'), 'Command output Braille chars must remain untouched under reducedMotion');
  assert.ok(logFramePlain.includes('… running'), 'Running indicator must use static ellipsis under reducedMotion');

  // Compact density renders cleanly and yields more row capacity than comfortable
  const compactCfg = { ...DEFAULT_CONFIG, density: 'compact' };
  const compactState = { ...baseState, config: compactCfg, effectiveUi: resolveEffectiveUi(compactCfg) };
  const compactHit = {};
  const compactLines = renderFrame(compactState, 120, 32, compactHit).split('\n');
  assert.equal(compactLines.length, 32);
  for (const l of compactLines) assert.ok(visibleLength(l) <= 120);
  assert.ok(compactHit.rows.length === 1 && compactHit.rows[0].row === 6, 'Compact density should omit header divider row (rows start at Row 6)');

  // Welcome modal renders cleanly inside renderFrame without mutating state and reports welcomeMaxScroll
  const welcomeModal = createWelcomeModalState({
    mode: 'first-run',
    config: DEFAULT_CONFIG,
    whatsNew: { version: '2.5.0', date: '2026-12-06', items: [{ category: 'Added', text: 'Simple View default' }] },
  });
  const welcomeHit = {};
  const welcomeFrame = renderFrame({ ...baseState, welcomeModal }, 120, 32, welcomeHit);
  const welcomeLines = welcomeFrame.split('\n');
  assert.equal(welcomeLines.length, 32);
  for (const l of welcomeLines) assert.ok(visibleLength(l) <= 120);
  assert.ok(stripAnsi(welcomeFrame).includes('Welcome to Harness Manager'));
  assert.ok(Number.isInteger(welcomeHit.welcomeMaxScroll) && welcomeHit.welcomeMaxScroll >= 0);

  // Command palette includes new View/Prefs/Details/Welcome entries and routes hidden tabs via onSelectTabId
  const calls = [];
  const paletteItems = buildCommandPaletteItems(baseState, {
    toggleViewMode: () => calls.push('toggleViewMode'),
    openSettings: () => calls.push('openSettings'),
    openDetailPopup: () => calls.push('openDetailPopup'),
    openWelcome: () => calls.push('openWelcome'),
    toggleDensity: () => calls.push('toggleDensity'),
    toggleReducedMotion: () => calls.push('toggleReducedMotion'),
    onSelectTabId: (id) => calls.push(`tab:${id}`),
  });
  const titles = paletteItems.map((it) => (it.label || '').toLowerCase());
  assert.ok(titles.some((t) => t.includes('simple') || t.includes('full view')));
  assert.ok(titles.some((t) => t.includes('welcome') || t.includes('what')));
  assert.ok(titles.some((t) => t.includes('detail')));
  assert.ok(titles.some((t) => t.includes('density')));
  assert.ok(titles.some((t) => t.includes('reduced motion')));
  const docNav = paletteItems.find((it) => it.id === 'nav:doctor');
  docNav.run();
  assert.deepEqual(calls, ['tab:doctor']);

  // getVisibleTabs respects Simple/Full presets, custom ui.tabs overrides, and tempRevealedTab without duplicates
  assert.deepEqual(getVisibleTabs(baseState).map((t) => t.id), ['installed', 'discover']);
  assert.deepEqual(getVisibleTabs(fullState).map((t) => t.id), ['installed', 'discover', 'doctor', 'ecosystem']);
  const tempTabs = getVisibleTabs({ ...baseState, tempRevealedTab: 'doctor' });
  assert.deepEqual(tempTabs.map((t) => t.id), ['installed', 'discover', 'doctor']);
  assert.equal(tempTabs[2].temp, true);
  assert.equal(tempTabs[2].num, '3');
  // tempRevealedTab already visible does not duplicate
  assert.equal(getVisibleTabs({ ...fullState, tempRevealedTab: 'doctor' }).length, 4);

  // Canonical selection slots stay isolated when hiding/showing tabs (e.g. Discover hidden, Doctor at visible index 1)
  const customTabCfg = {
    ...DEFAULT_CONFIG,
    ui: { ...DEFAULT_CONFIG.ui, tabs: { discover: false, doctor: true, ecosystem: false } },
  };
  const hiddenDiscState = createInitialTuiState({
    config: customTabCfg,
    tab: 1, // Visible index 1 is Doctor!
    selected: [0, 3, 0, 0],
    selectedKey: [null, 'disc-item-3', null, null],
    doctorDiagnostics: {
      items: [
        { key: 'doc-1', id: 'd1', severity: 'error', title: 'First issue' },
        { key: 'doc-2', id: 'd2', severity: 'warn', title: 'Second issue' },
      ],
      summary: { errors: 1, warnings: 1 },
    },
  });
  hiddenDiscState.selected[2] = 1; // Canonical slot 2 = Doctor
  syncSelectionForState(hiddenDiscState, 1);
  assert.equal(hiddenDiscState.selected[1], 3, 'Discover canonical selection slot must remain untouched');
  assert.equal(hiddenDiscState.selected[2], 1, 'Doctor canonical selection slot must track Doctor selection');
  assert.equal(hiddenDiscState.selectedKey[2], 'doc-2');

  // Simple View Discover (2-pane Rail | Wide List at W>=104, 1-pane at W<104) hides right split Inspector
  const discPopupHitWide = {};
  const discoverCatalog = [{ id: 'tool', name: 'Tool', discoverKind: 'cli', isTrending: true }];
  const discWideLines = renderFrame({ ...baseState, tab: 1, discoverCatalog }, 120, 30, discPopupHitWide).split('\n');
  assert.equal(discWideLines.length, 30);
  for (const l of discWideLines) assert.ok(visibleLength(l) <= 120);
  assert.equal(discPopupHitWide.inspectorBounds, null);
  assert.equal(discPopupHitWide.filterPills.length, 3, 'Discover 2-pane popup mode keeps left category rail at W>=104');
  assert.ok(
    discPopupHitWide.filterPills.some((p) => p.filterId === 'hot'),
    'Discover 2-pane popup mode rail must include hot filter pill'
  );

  const discPopupHitNarrow = {};
  const discNarrowLines = renderFrame({ ...baseState, tab: 1 }, 90, 26, discPopupHitNarrow).split('\n');
  assert.equal(discNarrowLines.length, 26);
  for (const l of discNarrowLines) assert.ok(visibleLength(l) <= 90);
  assert.equal(discPopupHitNarrow.inspectorBounds, null);

  // Help overlay documents V, Space/I, Preferences, and Welcome/What's New
  const helpPlain = stripAnsi(renderFrame({ ...baseState, showHelp: true }, 120, 32));
  assert.ok(helpPlain.includes('Simple / Full View'));
  assert.ok(helpPlain.includes('Space') && helpPlain.includes('Preferences'));
  assert.ok(helpPlain.includes('Welcome'));

  // dismissActiveModal cleanly closes welcomeModal (reverting previewed theme + icons) and detailPopup
  const prevDismissIcons = getIconMode();
  const prevDismissTheme = getTheme().id;
  try {
    setIconMode('ascii');
    setTheme('nord');
    const previewWm = createWelcomeModalState({
      mode: 'manual',
      config: DEFAULT_CONFIG,
      whatsNew: { version: '2.5.0', items: [] },
      activeTheme: prevDismissTheme,
      activeIcons: 'unicode',
    });
    previewWm.draftTheme = 'nord';
    previewWm.draftIcons = 'ascii';
    const dismissState = createInitialTuiState({
      welcomeModal: previewWm,
      detailPopup: { scroll: 2 },
    });
    assert.equal(dismissActiveModal(dismissState), 'welcome');
    assert.equal(dismissState.welcomeModal, null);
    assert.equal(getIconMode(), 'unicode', 'dismissActiveModal must revert originalIcons alongside originalTheme');
    assert.equal(getTheme().id, prevDismissTheme);
    assert.equal(dismissActiveModal(dismissState), 'detailPopup');
    assert.equal(dismissState.detailPopup, null);
  } finally {
    setIconMode(prevDismissIcons);
    setTheme(prevDismissTheme);
  }
});

test('v25 task6 cli: --simple/--full validation, hm config view/density/icons ascii/reduced-motion/whats-new, reset preserves lastSeenVersion, and completions', async () => {
  const sb = createIsolatedCliSandbox('hm-v25-cli-');
  try {
    // Conflicting --simple --full exits 2 with a clear stderr error
    const conflict = await runIsolatedHmInProcess(['--simple', '--full'], sb.isoEnv);
    assert.equal(conflict.status, 2);
    assert.match(conflict.stderr, /Conflicting options/i);

    // hm config view / density / icons ascii / reduced-motion / whats-new
    assert.equal((await runIsolatedHmInProcess(['config', 'view', 'full'], sb.isoEnv)).status, 0);
    assert.equal((await runIsolatedHmInProcess(['config', 'density', 'compact'], sb.isoEnv)).status, 0);
    assert.equal((await runIsolatedHmInProcess(['config', 'icons', 'ascii'], sb.isoEnv)).status, 0);
    assert.equal((await runIsolatedHmInProcess(['config', 'reduced-motion', 'on'], sb.isoEnv)).status, 0);
    assert.equal((await runIsolatedHmInProcess(['config', 'whats-new', 'off'], sb.isoEnv)).status, 0);

    // Invalid value exits 2
    assert.equal((await runIsolatedHmInProcess(['config', 'view', 'invalid'], sb.isoEnv)).status, 2);
    assert.equal((await runIsolatedHmInProcess(['config', 'reduced-motion', 'maybe'], sb.isoEnv)).status, 2);
    assert.equal((await runIsolatedHmInProcess(['config', 'density', 'tiny'], sb.isoEnv)).status, 2);
    assert.equal((await runIsolatedHmInProcess(['config', 'icons', 'emoji'], sb.isoEnv)).status, 2);
    assert.equal((await runIsolatedHmInProcess(['config', 'whats-new', 'maybe'], sb.isoEnv)).status, 2);

    // Verify JSON output reflects all persisted fields
    const shown = await runIsolatedHmInProcess(['config', '--json'], sb.isoEnv);
    assert.equal(shown.status, 0);
    const parsed = JSON.parse(shown.stdout);
    assert.equal(parsed.config.viewMode, 'full');
    assert.equal(parsed.config.density, 'compact');
    assert.equal(parsed.config.icons, 'ascii');
    assert.equal(parsed.config.reducedMotion, true);
    assert.equal(parsed.config.showWhatsNew, false);

    // Verify plain-text hm config & hm config show output surface new fields
    const shownPlain = await runIsolatedHmInProcess(['config'], sb.isoEnv);
    assert.equal(shownPlain.status, 0);
    assert.match(shownPlain.stdout, /viewMode:/);
    assert.match(shownPlain.stdout, /density:/);
    assert.match(shownPlain.stdout, /reducedMotion:/);
    assert.match(shownPlain.stdout, /showWhatsNew:/);
    assert.match(shownPlain.stdout, /lastSeenVersion:/);

    const shownSub = await runIsolatedHmInProcess(['config', 'show'], sb.isoEnv);
    assert.equal(shownSub.status, 0);
    assert.match(shownSub.stdout, /viewMode:/);
    const shownSubJson = await runIsolatedHmInProcess(['config', 'show', '--json'], sb.isoEnv);
    assert.equal(shownSubJson.status, 0);
    assert.equal(JSON.parse(shownSubJson.stdout).config.viewMode, 'full');

    // --ascii global flag works on non-TUI commands like `hm --ascii config` and `hm --ascii status` (zero Unicode rules)
    const asciiShow = await runIsolatedHmInProcess(['--ascii', 'config'], sb.isoEnv);
    assert.equal(asciiShow.status, 0);
    assert.match(asciiShow.stdout, /active: ascii/);
    const asciiStatus = await runIsolatedHmInProcess(['--ascii', 'status'], sb.isoEnv);
    assert.equal(asciiStatus.status, 0);
    assert.ok(!asciiStatus.stdout.includes('─'), 'hm --ascii status must output pure ASCII rules with zero ─');
    assert.ok(asciiStatus.stdout.includes('----'), 'hm --ascii status must draw ASCII horizontal table rule');

    // --simple / --full session flags are accepted globally
    assert.equal((await runIsolatedHmInProcess(['--simple', '--help'], sb.isoEnv)).status, 0);
    assert.equal((await runIsolatedHmInProcess(['--full', '--help'], sb.isoEnv)).status, 0);

    // hm config reset --yes restores defaults AND stamps lastSeenVersion
    const resetRes = await runIsolatedHmInProcess(['config', 'reset', '--yes', '--json'], sb.isoEnv);
    assert.equal(resetRes.status, 0);
    const afterReset = JSON.parse((await runIsolatedHmInProcess(['config', '--json'], sb.isoEnv)).stdout);
    assert.equal(afterReset.config.viewMode, 'simple');
    assert.equal(afterReset.config.density, 'comfortable');
    assert.equal(afterReset.config.reducedMotion, false);
    assert.equal(afterReset.config.showWhatsNew, true);
    assert.equal(afterReset.config.lastSeenVersion, getAppVersion());

    // Shell completion includes new config subactions and global flags
    for (const sh of ['pwsh', 'bash', 'zsh']) {
      const comp = await runIsolatedHmInProcess(['completion', sh], sb.isoEnv);
      assert.equal(comp.status, 0);
      assert.ok(comp.stdout.includes('show') && comp.stdout.includes('reduced-motion') && comp.stdout.includes('whats-new') && comp.stdout.includes('density'));
      assert.ok(comp.stdout.includes('--simple') && comp.stdout.includes('--full') && comp.stdout.includes('--ascii'));
    }
  } finally {
    sb.cleanup();
  }
});

test('issue40 registry & discover velocity', () => {
  // 1. validateRegistryPayload preserves & bounds momentum/health fields and rejects invalid values
  const validated = validateRegistryPayload({
    schemaVersion: 2,
    apps: [
      {
        id: 'valid-radar-app',
        name: 'Valid Radar App',
        starDelta7d: 1250.9,
        starDelta30d: -45.4,
        lastPushedAt: '2026-11-01',
        archived: true,
        githubRepo: 'octocat/Hello-World.git',
      },
      {
        id: 'invalid-radar-app',
        name: 'Invalid Radar App',
        starDelta7d: 10_000_001,
        starDelta30d: -10_000_001,
        lastPushedAt: '2026-11-01T12:00:00Z',
        archived: 'yes',
        githubRepo: '../evil/repo',
      },
    ],
  });
  assert.ok(validated && validated.apps.length === 2);
  const [validEntry, invalidEntry] = validated.apps;
  assert.equal(validEntry.starDelta7d, 1250);
  assert.equal(validEntry.starDelta30d, -45);
  assert.equal(validEntry.lastPushedAt, '2026-11-01');
  assert.equal(validEntry.archived, true);
  assert.equal(validEntry.githubRepo, 'octocat/Hello-World');

  assert.equal(invalidEntry.starDelta7d, null);
  assert.equal(invalidEntry.starDelta30d, null);
  assert.equal(invalidEntry.lastPushedAt, null);
  assert.equal(invalidEntry.archived, false);
  assert.equal(invalidEntry.githubRepo, null);

  // 2. isTrendingEntry, isStaleEntry, and formatStarVelocity thresholds & archived handling
  assert.equal(isTrendingEntry({ starDelta7d: 100 }), true);
  assert.equal(isTrendingEntry({ starDelta30d: 300 }), true);
  assert.equal(isTrendingEntry({ starDelta7d: 99, starDelta30d: 299 }), false);
  assert.equal(isTrendingEntry({ starDelta7d: 1200, archived: true }), false);

  const refNow = Date.parse('2026-06-01T00:00:00Z');
  assert.equal(isStaleEntry({ lastPushedAt: '2025-05-01' }, 365, refNow), true);
  assert.equal(isStaleEntry({ lastPushedAt: '2026-04-01' }, 365, refNow), false);
  assert.equal(isStaleEntry({ archived: true, lastPushedAt: '2026-05-30' }, 365, refNow), true);

  assert.equal(formatStarVelocity({ starDelta7d: 1200 }), '+1.2k/wk');
  assert.equal(formatStarVelocity({ starDelta7d: 40, starDelta30d: 350 }), '+350/mo');
  assert.equal(formatStarVelocity({ starDelta7d: 49, starDelta30d: 149 }), '');
  assert.equal(formatStarVelocity({ starDelta7d: 1200, archived: true }), '');

  // 3. buildDiscoverCatalog propagates momentum/health fields and bundled registry meets coverage minimums
  const syntheticCatalog = buildDiscoverCatalog(
    { harnesses: [], desktopInfo: { installed: [] }, ecosystem: { mcpServers: [], skills: [] } },
    {
      registry: {
        apps: [],
        utilities: [
          {
            id: 'trend-util',
            name: 'Trend Util',
            starDelta7d: 1200,
            starDelta30d: 2500,
            lastPushedAt: '2026-11-15',
            archived: false,
            githubRepo: 'org/trend-util',
            homepage: 'https://github.com/org/trend-util',
            description: 'Trending utility',
          },
          {
            id: 'archived-util',
            name: 'Archived Util',
            starDelta7d: 500,
            lastPushedAt: '2020-01-01',
            archived: true,
            githubRepo: 'org/archived-util',
            homepage: 'https://github.com/org/archived-util',
            description: 'Archived utility',
          },
        ],
        mcps: [],
        skills: [],
        lsps: [],
        harnesses: [],
      },
      includeArchived: true,
    }
  );
  const trendItem = syntheticCatalog.find((it) => it.id === 'trend-util');
  const archivedItem = syntheticCatalog.find((it) => it.id === 'archived-util');
  assert.ok(trendItem && trendItem.isTrending === true && trendItem.velocityLabel === '+1.2k/wk' && trendItem.archived === false);
  assert.ok(archivedItem && archivedItem.archived === true && archivedItem.isTrending === false && archivedItem.isStale === true && archivedItem.velocityLabel === '');

  const bundled = loadBundledRegistry();
  const totalBundled =
    bundled.apps.length +
    bundled.utilities.length +
    bundled.mcps.length +
    bundled.skills.length +
    bundled.lsps.length +
    bundled.harnesses.length;
  assert.ok(bundled.apps.length >= 18, `Expected >= 18 Apps, got ${bundled.apps.length}`);
  assert.ok(bundled.mcps.length >= 20, `Expected >= 20 MCPs, got ${bundled.mcps.length}`);
  assert.ok(bundled.skills.length >= 18, `Expected >= 18 Skills, got ${bundled.skills.length}`);
  assert.ok(bundled.lsps.length >= 18, `Expected >= 18 LSPs, got ${bundled.lsps.length}`);
  assert.ok(totalBundled >= 95, `Expected >= 95 total bundled entries, got ${totalBundled}`);
});

test('issue40 discover-radar offline helpers', () => {
  // 1. updateCatalogHistory computes 7d/30d star deltas, enforces maxSnapshots rolling cap, and avoids mutation
  const initialHistory = {
    schemaVersion: 1,
    snapshots: [
      { date: '2026-01-01', stars: { 'alpha-mcp': 100 } },
      { date: '2026-01-15', stars: { 'alpha-mcp': 200 } },
      { date: '2026-02-01', stars: { 'alpha-mcp': 500 } },  // 30d window relative to 2026-03-03
      { date: '2026-02-24', stars: { 'alpha-mcp': 900 } },  // 7d window relative to 2026-03-03
      { date: '2026-02-28', stars: { 'alpha-mcp': 1050 } },
    ],
  };
  const regSnapshot = {
    mcps: [{ id: 'alpha-mcp', stars: 1250 }],
  };
  const histResult = updateCatalogHistory(initialHistory, regSnapshot, '2026-03-03', 4);
  assert.equal(initialHistory.snapshots.length, 5, 'updateCatalogHistory must not mutate input history');
  assert.equal(histResult.history.snapshots.length, 4, 'maxSnapshots rolling cap must retain 4 most recent snapshots');
  assert.deepEqual(
    histResult.history.snapshots.map((s) => s.date),
    ['2026-02-01', '2026-02-24', '2026-02-28', '2026-03-03']
  );
  assert.deepEqual(histResult.deltas.get('alpha-mcp'), { starDelta7d: 350, starDelta30d: 750 });

  // 1b. Nearest-age snapshot selection (7d beats 14d; 28d beats 42d) & observedIds filtering
  const nearestHistory = {
    schemaVersion: 1,
    snapshots: [
      { date: '2026-01-20', stars: { 'alpha-mcp': 100, 'beta-mcp': 100 } }, // 42d relative to 2026-03-03
      { date: '2026-02-03', stars: { 'alpha-mcp': 550, 'beta-mcp': 300 } }, // 28d relative to 2026-03-03 (beats 42d)
      { date: '2026-02-17', stars: { 'alpha-mcp': 800, 'beta-mcp': 350 } }, // 14d relative to 2026-03-03
      { date: '2026-02-24', stars: { 'alpha-mcp': 950, 'beta-mcp': 400 } }, // 7d relative to 2026-03-03 (beats 14d)
    ],
  };
  const observedReg = {
    mcps: [
      { id: 'alpha-mcp', stars: 1250 },
      { id: 'beta-mcp', stars: 600 },
    ],
  };
  const nearestResult = updateCatalogHistory(
    nearestHistory,
    observedReg,
    '2026-03-03',
    8,
    new Set(['alpha-mcp'])
  );
  assert.deepEqual(nearestResult.deltas.get('alpha-mcp'), { starDelta7d: 300, starDelta30d: 700 });
  assert.deepEqual(nearestResult.deltas.get('beta-mcp'), { starDelta7d: null, starDelta30d: null });
  const todaySnap = nearestResult.history.snapshots.find((s) => s.date === '2026-03-03');
  assert.ok(todaySnap && todaySnap.stars['alpha-mcp'] === 1250);
  assert.equal(Object.hasOwn(todaySnap.stars, 'beta-mcp'), false, 'unobserved ID must not be recorded in today snapshot');

  // 2. scoreAndFilterCandidates filters forks, archived, awesome-lists, duplicates, low-stars, and non-HTTPS URLs
  const filtered = scoreAndFilterCandidates(
    [
      { full_name: 'org/good-mcp', stargazers_count: 420, category: 'mcps', pushed_at: '2026-03-01', description: 'Fast | <MCP>' },
      { full_name: 'org/good-mcp', stargazers_count: 410, category: 'mcps', pushed_at: '2026-03-01', description: 'Duplicate lower stars' },
      { full_name: 'org/forked-mcp', stargazers_count: 900, fork: true, category: 'mcps' },
      { full_name: 'org/archived-mcp', stargazers_count: 900, archived: true, category: 'mcps' },
      { full_name: 'org/awesome-mcp-list', stargazers_count: 4000, category: 'mcps' },
      { full_name: 'existing/tracked-mcp', stargazers_count: 1500, category: 'mcps' },
      { full_name: 'org/http-mcp', stargazers_count: 800, category: 'mcps', html_url: 'http://github.com/org/http-mcp' },
      { full_name: 'org/bad-home-mcp', stargazers_count: 800, category: 'mcps', homepage: 'http://example.com' },
      { full_name: 'org/tiny-mcp', stargazers_count: 40, category: 'mcps' },
    ],
    new Set(['Existing/Tracked-MCP']),
    { minStars: 150, limit: 10, now: '2026-03-03' }
  );
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].githubRepo, 'org/good-mcp');
  assert.equal(filtered[0].stars, 420);

  // 3. formatCandidatesMarkdown escapes Markdown table pipes, backslashes, angle brackets, links, images, and @mentions
  const md = formatCandidatesMarkdown(
    [
      {
        category: 'mcps',
        githubRepo: 'org/good-mcp',
        stars: 420,
        pushedAt: '2026-03-01',
        description: 'Fast | <script>alert(1)</script> \\ [evil](https://evil.example) ![img](https://evil.example/x.png) @everyone',
        source: 'github-search',
      },
    ],
    [
      {
        id: 'old-app',
        name: 'Old | <App> @team [link](https://example.com)',
        githubRepo: 'org/old-app',
        archived: true,
        stale: true,
        lastPushedAt: '2024-01-01',
      },
    ]
  );
  assert.ok(md.includes('### New Candidates to Review'));
  assert.ok(
    md.includes(
      'Fast \\| &lt;script&gt;alert\\(1\\)&lt;/script&gt; \\\\ \\[evil\\]\\(https://evil.example\\) \\!\\[img\\]\\(https://evil.example/x.png\\) &#64;everyone'
    )
  );
  assert.ok(!md.includes('[evil](https://evil.example)'));
  assert.ok(!md.includes('![img](https://evil.example/x.png)'));
  assert.ok(!md.includes('@everyone'));
  assert.ok(md.includes('### Archived / Stale Catalog Entries'));
  assert.ok(md.includes('Old \\| &lt;App&gt; &#64;team \\[link\\]\\(https://example.com\\)'));
});

test('issue40 tui & cli discover radar', () => {
  // 1. TAB_FILTERS.discover and TAB_SORTS.discover include New & Hot and Trending
  assert.ok(TAB_FILTERS.discover.some((f) => f.id === 'hot' && f.label === 'New & Hot'));
  assert.ok(TAB_SORTS.discover.some((s) => s.id === 'trending' && s.label === 'Trending'));

  // 2. Discover HOT / velocity & ARCHIVED badges and Row 2 P prefs button render within bounds (including NO_COLOR + ascii)
  const prevColor = isColorEnabled();
  const prevIcons = getIconMode();
  try {
    const fullCfg = { ...DEFAULT_CONFIG, viewMode: 'full' };
    const state = createInitialTuiState({
      config: fullCfg,
      tab: 1,
      tabSort: { discover: 'trending' },
      discoverCatalog: [
        {
          id: 'hot-radar-util',
          name: 'Hot Radar',
          discoverKind: 'utility',
          stars: 3400,
          starDelta7d: 1200,
          isTrending: true,
          isNew: false,
          archived: false,
          velocityLabel: '+1.2k/wk',
          via: 'npm',
          alreadyInstalled: false,
          key: 'disc:util:hot-radar-util',
        },
        {
          id: 'arch-radar-util',
          name: 'Archived Radar',
          discoverKind: 'utility',
          stars: 410,
          isTrending: false,
          isNew: false,
          archived: true,
          velocityLabel: '',
          via: 'npm',
          alreadyInstalled: false,
          key: 'disc:util:arch-radar-util',
        },
      ],
    });

    for (const [colorOn, iconMode] of [[true, 'unicode'], [false, 'ascii']]) {
      setColorEnabled(colorOn);
      setIconMode(iconMode);
      const hitMap = {};
      const frame = renderFrame(state, 120, 28, hitMap);
      const lines = frame.split('\n');
      assert.ok(lines.length <= 28);
      for (const l of lines) {
        assert.ok(visibleLength(l) <= 120, `Width overflow (${iconMode}, color=${colorOn}): ${visibleLength(l)}`);
        if (!colorOn) {
          let hasColorSgr = false;
          for (const m of l.matchAll(/\x1b\[([0-9;]*)m/g)) {
            const codes = m[1] ? m[1].split(';').map(Number) : [0];
            if (codes.some((n) => (n >= 30 && n <= 49) || (n >= 90 && n <= 109))) {
              hasColorSgr = true;
              break;
            }
          }
          assert.equal(hasColorSgr, false, 'NO_COLOR frame must emit zero ANSI color SGR escapes');
          assert.ok(!/[┌┐└┘─│┬┴├┤┼]/.test(stripAnsi(l)), `ascii mode must use ASCII box drawing: ${stripAnsi(l)}`);
        }
      }
      const plain = stripAnsi(frame);
      const row2 = stripAnsi(lines[1]);
      assert.ok(plain.includes('HOT +1.2k/wk'), 'Discover list must render HOT + velocity badge');
      assert.ok(plain.includes('ARCHIVED'), 'Discover list must render ARCHIVED badge');
      assert.ok(plain.includes('New & Hot'), 'Discover rail must include New & Hot');
      assert.ok(plain.includes('Trending'), 'Discover sort pill must show Trending');
      assert.ok(hitMap.prefsBtn && hitMap.prefsBtn.row === 2);
      assert.ok(/(\[P\]|\bP\b)\s+prefs/.test(row2), 'Row 2 must render P prefs button');
    }
  } finally {
    setColorEnabled(prevColor);
    setIconMode(prevIcons);
  }

  // 3. Isolated CLI: hm discover --new --json, hm discover --trending --json, and hm completion pwsh
  const sb = createIsolatedCliSandbox('hm-issue40-cli-');
  try {
    const seededRemote = {
      schemaVersion: 2,
      updatedAt: '2026-12-01',
      utilities: [
        {
          id: 'cli-hot-radar',
          name: 'CLI Hot Radar',
          category: 'Utility',
          popularRank: 50,
          stars: 2100,
          starDelta7d: 1200,
          starDelta30d: 2600,
          lastPushedAt: '2026-12-01',
          archived: false,
          githubRepo: 'org/cli-hot-radar',
          homepage: 'https://github.com/org/cli-hot-radar',
          description: 'Synthetic trending radar utility',
        },
        {
          id: 'cli-arch-radar',
          name: 'CLI Archived Radar',
          category: 'Utility',
          popularRank: 1,
          stars: 9500,
          starDelta7d: 2000,
          lastPushedAt: '2023-01-01',
          archived: true,
          githubRepo: 'org/cli-arch-radar',
          homepage: 'https://github.com/org/cli-arch-radar',
          description: 'Synthetic archived radar utility',
        },
        {
          id: 'cli-warm-radar',
          name: 'CLI Warm Radar',
          category: 'Utility',
          popularRank: 40,
          stars: 9000,
          starDelta7d: 60,
          lastPushedAt: '2026-11-25',
          archived: false,
          githubRepo: 'org/cli-warm-radar',
          homepage: 'https://github.com/org/cli-warm-radar',
          description: 'Synthetic sub-trending velocity utility',
        },
      ],
    };
    for (const cacheDir of [sb.isoLocalCfgDir, sb.isoXdgCacheDir]) {
      writeCachedRemoteRegistry(seededRemote, 'https://127.0.0.1:1/registry.json', Date.now(), cacheDir);
    }

    const discNew = runIsolatedHm(['discover', 'utils', '--new', '--limit', 'all', '--json'], sb.isoEnv);
    assert.equal(discNew.status, 0);
    const newItems = JSON.parse(discNew.stdout);
    assert.ok(Array.isArray(newItems) && newItems.some((it) => it.id === 'cli-hot-radar' && it.isTrending === true && it.velocityLabel === '+1.2k/wk'));
    assert.ok(newItems.every((it) => !it.archived && (it.isNew || it.isTrending)));

    const discTrend = runIsolatedHm(['discover', 'utils', '--trending', '--limit', 'all', '--json'], sb.isoEnv);
    assert.equal(discTrend.status, 0);
    const trendItems = JSON.parse(discTrend.stdout);
    const hotIdx = trendItems.findIndex((it) => it.id === 'cli-hot-radar');
    const warmIdx = trendItems.findIndex((it) => it.id === 'cli-warm-radar');
    assert.ok(hotIdx >= 0 && warmIdx >= 0 && hotIdx < warmIdx, 'Trending sort must place higher momentum first');
    assert.equal(trendItems.some((it) => it.id === 'cli-arch-radar'), false, 'Discover must exclude archived items');

    const discPlain = runIsolatedHm(['discover', 'utils', '--limit', 'all'], { ...sb.isoEnv, NO_COLOR: '1' });
    assert.equal(discPlain.status, 0);
    assert.ok(discPlain.stdout.includes('[HOT +1.2k/wk]'), 'Trending item must show [HOT ...] badge in CLI');
    assert.ok(discPlain.stdout.includes('[+60/wk]'), 'Non-trending item with velocity must show velocity without HOT');
    assert.equal(discPlain.stdout.includes('[HOT +60/wk]'), false, 'Non-trending item must never show HOT badge');

    const compPwsh = runIsolatedHm(['completion', 'pwsh'], sb.isoEnv);
    assert.equal(compPwsh.status, 0);
    assert.ok(compPwsh.stdout.includes('--new') && compPwsh.stdout.includes('--trending'));
  } finally {
    sb.cleanup();
  }
});

test('scanner: classifyHermesProbeResult handles repair errors, timeouts with partial version, and healthy output', () => {
  const repair = classifyHermesProbeResult(
    { code: 1, timedOut: false, stdout: '', stderr: 'ERROR: run hermes pm repair' },
    { hasLockFile: true, fallbackVer: '0.4.0', lockPath: '/tmp/hermes.lock' }
  );
  assert.equal(repair?.health, 'needs-repair');
  assert.equal(repair?.version, '0.4.0');
  assert.equal(repair?.staleLockPath, '/tmp/hermes.lock');

  const healthyWithLock = classifyHermesProbeResult(
    { code: 0, timedOut: false, stdout: 'Hermes Agent v0.23.6\n', stderr: '' },
    { hasLockFile: true, lockPath: '/tmp/hermes.lock' }
  );
  assert.equal(healthyWithLock?.health, 'ok');
  assert.equal(healthyWithLock?.version, '0.23.6');
  assert.equal(healthyWithLock?.staleLockPath, null);

  const slowAgentOk = classifyHermesProbeResult(
    { code: null, timedOut: true, stdout: 'Hermes Agent v0.23.6\n', stderr: '' },
    { hasLockFile: true, lockPath: '/tmp/hermes.lock' }
  );
  assert.equal(slowAgentOk?.health, 'ok');
  assert.equal(slowAgentOk?.version, '0.23.6');
  assert.equal(slowAgentOk?.staleLockPath, null);

  const slowShortOk = classifyHermesProbeResult(
    { code: null, timedOut: true, stdout: 'hermes 0.4.2\n', stderr: '' },
    { hasLockFile: true, lockPath: '/tmp/hermes.lock' }
  );
  assert.equal(slowShortOk?.health, 'ok');
  assert.equal(slowShortOk?.version, '0.4.2');
  assert.equal(slowShortOk?.staleLockPath, null);

  const pythonTimeout = classifyHermesProbeResult(
    { code: null, timedOut: true, stdout: 'Using CPython 3.12.4\n', stderr: '' },
    { hasLockFile: true, fallbackVer: '0.23.5', lockPath: '/tmp/hermes.lock' }
  );
  assert.equal(pythonTimeout?.health, 'needs-repair');
  assert.equal(pythonTimeout?.version, '0.23.5');
  assert.equal(pythonTimeout?.staleLockPath, '/tmp/hermes.lock');

  const lockTimeout = classifyHermesProbeResult({ code: null, timedOut: true, stdout: '', stderr: '' }, { hasLockFile: true, lockPath: '/tmp/hermes.lock' });
  assert.equal(lockTimeout?.health, 'needs-repair');
  assert.equal(lockTimeout?.staleLockPath, '/tmp/hermes.lock');

  assert.equal(classifyHermesProbeResult({ code: 1, timedOut: false, stdout: '', stderr: 'not found' }), null);
});

test('waveA #43: version cache hit, mtime/size invalidation, timeout fallback, offline fallback, force overwrite, and corrupt cache resilience', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-wavea43-'));
  const cacheDir = path.join(tmpDir, 'cache');
  const binPath = path.join(tmpDir, 'claude-fake.exe');
  try {
    fs.writeFileSync(binPath, 'binary-v1');
    const sig1 = getBinaryFileSignature(binPath);
    assert.ok(sig1 && sig1.activePath === binPath && sig1.sizeBytes === 9 && Number.isFinite(sig1.mtimeMs));

    const recordedAt = 1_750_000_000_000;
    recordInstalledVersionCache(
      [
        {
          id: 'claude',
          installed: true,
          installedVersion: '2.1.10',
          activePath: binPath,
          binaryMtimeMs: sig1.mtimeMs,
          binarySizeBytes: sig1.sizeBytes,
        },
        {
          id: 'unknown-skip',
          installed: true,
          installedVersion: 'timeout',
          activePath: binPath,
          binaryMtimeMs: sig1.mtimeMs,
          binarySizeBytes: sig1.sizeBytes,
        },
      ],
      { cacheDir, now: recordedAt }
    );

    const cachePath = getVersionCachePath(cacheDir);
    assert.ok(fs.existsSync(cachePath), 'version-cache.json must be written inside isolated temp cacheDir');
    const diskCache = readVersionCache({ cacheDir });
    assert.equal(diskCache.schemaVersion, 2);
    assert.equal(diskCache.installedById.claude?.installedVersion, '2.1.10');
    assert.equal(diskCache.installedById['unknown-skip'], undefined, 'timeout/unknown versions must not be cached');

    // Exact signature hit
    const hit = getCachedInstalledVersion('claude', sig1, { cacheDir });
    assert.ok(hit);
    assert.equal(hit.installedVersion, '2.1.10');
    assert.equal(hit.checkedAt, recordedAt);

    // mtime / size / path invalidation
    assert.equal(getCachedInstalledVersion('claude', { ...sig1, mtimeMs: sig1.mtimeMs + 1000 }, { cacheDir }), null);
    assert.equal(getCachedInstalledVersion('claude', { ...sig1, sizeBytes: sig1.sizeBytes + 1 }, { cacheDir }), null);
    assert.equal(
      getCachedInstalledVersion('claude', { ...sig1, activePath: path.join(tmpDir, 'other.exe') }, { cacheDir }),
      null
    );

    // Timeout & unknown probe fallback honors signature match and preserves needs-repair / shim-only
    const timedOutFallback = applyCachedProbeFallback(
      { version: 'timeout', health: 'warn', healthNote: '--version timed out', timedOut: true },
      hit,
      sig1
    );
    assert.equal(timedOutFallback.version, '2.1.10');
    assert.equal(timedOutFallback.health, 'ok');
    assert.equal(timedOutFallback.healthNote, null);
    assert.equal(timedOutFallback.fromVersionCache, true);

    const unknownFallback = applyCachedProbeFallback(
      { version: 'unknown', health: 'warn', healthNote: 'probe failed', timedOut: false },
      hit,
      sig1
    );
    assert.equal(unknownFallback.version, '2.1.10');
    assert.equal(unknownFallback.fromVersionCache, true);

    const repairUntouched = applyCachedProbeFallback(
      { version: 'unknown', health: 'needs-repair', healthNote: 'run repair', timedOut: true },
      hit,
      sig1
    );
    assert.equal(repairUntouched.health, 'needs-repair');
    assert.equal(repairUntouched.version, 'unknown');

    const shimUntouched = applyCachedProbeFallback(
      { version: 'unknown', health: 'shim-only', healthNote: 'shim', timedOut: false },
      hit,
      sig1
    );
    assert.equal(shimUntouched.health, 'shim-only');

    const sigMismatchNoFallback = applyCachedProbeFallback(
      { version: 'timeout', health: 'warn', healthNote: '--version timed out', timedOut: true },
      hit,
      { ...sig1, sizeBytes: sig1.sizeBytes + 4 }
    );
    assert.equal(sigMismatchNoFallback.version, 'timeout');

    // Hydrate frame-1 items from cache (installedById + source latestVersion)
    const seeded = readVersionCache({ cacheDir });
    seeded.installedById.claude.latestVersion = '2.2.0';
    seeded['npm:@openai/codex'] = { version: '0.99.0', ts: Date.now() };
    writeVersionCache(seeded, { cacheDir });

    const hydrated = hydrateHarnessesFromVersionCache(
      [
        {
          id: 'claude',
          installed: true,
          inPath: true,
          health: 'warn',
          healthNote: '--version timed out',
          installedVersion: null,
          latestVersion: null,
          activePath: binPath,
          binaryMtimeMs: sig1.mtimeMs,
          binarySizeBytes: sig1.sizeBytes,
          latestSource: { type: 'npm', pkg: '@anthropic-ai/claude-code' },
        },
        {
          id: 'codex',
          installed: true,
          inPath: true,
          health: 'ok',
          installedVersion: '0.99.0',
          latestVersion: null,
          latestSource: { type: 'npm', pkg: '@openai/codex' },
        },
      ],
      { cacheDir }
    );
    assert.equal(hydrated[0].installedVersion, '2.1.10');
    assert.equal(hydrated[0].latestVersion, '2.2.0');
    assert.equal(hydrated[0].fromVersionCache, true);
    assert.equal(hydrated[0].health, 'ok');
    assert.equal(hydrated[0].updateStatus, 'outdated');
    assert.equal(hydrated[1].latestVersion, '0.99.0');
    assert.equal(hydrated[1].updateStatus, 'up-to-date');

    // Real file mutation invalidates cached installedVersion
    fs.writeFileSync(binPath, 'binary-v2-longer');
    const sig2 = getBinaryFileSignature(binPath);
    assert.notEqual(sig2.sizeBytes, sig1.sizeBytes);
    assert.equal(getCachedInstalledVersion('claude', sig2, { cacheDir }), null);

    // checkLatestVersions: live fetch -> TTL cache hit -> offline fallback -> force overwrite (0 network calls)
    let fetchCalls = 0;
    const claudeItem = {
      id: 'claude',
      installed: true,
      installedVersion: '2.1.10',
      latestVersion: null,
      latestSource: { type: 'npm', pkg: '@anthropic-ai/claude-code' },
      health: 'ok',
    };
    await checkLatestVersions([claudeItem], {
      cacheDir,
      includeStars: false,
      force: true,
      fetchJson: async () => {
        fetchCalls += 1;
        return { version: '2.3.0' };
      },
    });
    assert.equal(fetchCalls, 1);
    assert.equal(claudeItem.latestVersion, '2.3.0');
    assert.equal(claudeItem.updateStatus, 'outdated');

    // TTL hit skips fetchJson completely
    const ttlItem = { ...claudeItem, latestVersion: null };
    await checkLatestVersions([ttlItem], {
      cacheDir,
      includeStars: false,
      force: false,
      fetchJson: async () => {
        fetchCalls += 1;
        return { version: '9.9.9' };
      },
    });
    assert.equal(fetchCalls, 1, 'TTL cache hit must skip fetchJson');
    assert.equal(ttlItem.latestVersion, '2.3.0');

    // Offline fallback preserves cached version when fetchJson returns null even with force: true
    const offlineItem = { ...claudeItem, latestVersion: null };
    await checkLatestVersions([offlineItem], {
      cacheDir,
      includeStars: false,
      force: true,
      fetchJson: async () => null,
    });
    assert.equal(offlineItem.latestVersion, '2.3.0', 'offline failure must preserve last known cached version');

    // Force overwrite updates disk cache cleanly after upgrade
    const upgradedItem = { ...claudeItem, installedVersion: '2.4.0', latestVersion: null };
    await checkLatestVersions([upgradedItem], {
      cacheDir,
      includeStars: false,
      force: true,
      fetchJson: async () => ({ version: '2.4.0' }),
    });
    assert.equal(upgradedItem.latestVersion, '2.4.0');
    assert.equal(upgradedItem.updateStatus, 'up-to-date');
    assert.equal(readVersionCache({ cacheDir }).installedById.claude?.latestVersion, '2.4.0');

    // Corrupt JSON resilience (fresh isolated subdir avoids shared-path reuse)
    const corruptDir = path.join(tmpDir, 'corrupt-cache');
    fs.mkdirSync(corruptDir, { recursive: true });
    fs.writeFileSync(getVersionCachePath(corruptDir), '{corrupt json!!!', 'utf8');
    const afterCorrupt = readVersionCache({ cacheDir: corruptDir });
    assert.deepEqual(afterCorrupt, { schemaVersion: 2, installedById: {} });

    // Oversized (>256 KiB) file resilience
    const oversizedDir = path.join(tmpDir, 'oversized-cache');
    fs.mkdirSync(oversizedDir, { recursive: true });
    fs.writeFileSync(getVersionCachePath(oversizedDir), ' '.repeat(260 * 1024), 'utf8');
    const afterOversized = readVersionCache({ cacheDir: oversizedDir });
    assert.deepEqual(afterOversized, { schemaVersion: 2, installedById: {} });

    // Prototype pollution & ANSI sanitization resilience (literal JSON string so JSON.parse creates __proto__ own properties)
    const protoDir = path.join(tmpDir, 'proto-cache');
    fs.mkdirSync(protoDir, { recursive: true });
    const protoFixtureJson =
      `{"schemaVersion":2,"__proto__":{"polluted":true},"constructor":{"polluted":true},` +
      `"installedById":{"__proto__":{"installedVersion":"9.9.9"},` +
      `"claude":{"installedVersion":"\\u001b[31m2.5.0\\u001b[0m","activePath":${JSON.stringify(binPath)},` +
      `"mtimeMs":${JSON.stringify(sig2.mtimeMs)},"sizeBytes":${JSON.stringify(sig2.sizeBytes)},` +
      `"checkedAt":${JSON.stringify(recordedAt)},"latestVersion":"timeout"}},` +
      `"npm:@anthropic-ai/claude-code":{"version":"\\u001b]0;evil\\u00072.6.0","ts":${JSON.stringify(recordedAt)}}}`;
    assert.ok(protoFixtureJson.includes('"__proto__"'), 'fixture must contain literal __proto__ JSON keys');
    fs.writeFileSync(getVersionCachePath(protoDir), protoFixtureJson, 'utf8');
    const sanitized = readVersionCache({ cacheDir: protoDir });
    assert.equal(({}).polluted, undefined);
    assert.equal(Object.hasOwn(sanitized, '__proto__'), false);
    assert.equal(Object.hasOwn(sanitized.installedById, '__proto__'), false);
    assert.equal(sanitized.installedById.claude?.installedVersion, '2.5.0');
    assert.equal(sanitized.installedById.claude?.latestVersion, null);
    assert.equal(sanitized['npm:@anthropic-ai/claude-code']?.version, '2.6.0');
  } finally {
    rmTemp(tmpDir);
  }
});

test('waveA #44: sliceVisible wide-grapheme safety, compositeCenteredOverlay dimmed backdrop + shadow, NO_COLOR/ASCII, and centered modals in renderFrame', () => {
  const prevColor = isColorEnabled();
  const prevIcons = getIconMode();
  try {
    setColorEnabled(true);
    setIconMode('unicode');

    // 1. sliceVisible wide-grapheme boundary safety (CJK + ZWJ emoji + ANSI/OSC-8)
    assert.equal(sliceVisible('abcdef', 1, 4, { plain: true }), 'bcd');
    assert.equal(sliceVisible('ab', 0, 5, { plain: true }), 'ab   ');
    // 'A中文B' columns: A=[0,1), 中=[1,3), 文=[3,5), B=[5,6)
    const cjkStartSplit = sliceVisible('A中文B', 2, 5, { plain: true });
    assert.equal(cjkStartSplit, ' 文');
    assert.equal(visibleLength(cjkStartSplit), 3);
    const cjkEndSplit = sliceVisible('A中文B', 0, 2, { plain: true });
    assert.equal(cjkEndSplit, 'A ');
    assert.equal(visibleLength(cjkEndSplit), 2);
    // ZWJ emoji '👩‍💻' occupies 2 cells
    const emojiSplit = sliceVisible('hi👩‍💻ok', 3, 6, { plain: true });
    assert.equal(emojiSplit, ' ok');
    assert.equal(visibleLength(emojiSplit), 3);
    // Styled ANSI + OSC-8 preserves exact width and closes open escape sequences
    const styledInput = '\x1b[32mHello\x1b]8;;https://example.com\x07World\x1b]8;;\x07\x1b[0m';
    const styledSlice = sliceVisible(styledInput, 3, 8);
    assert.equal(visibleLength(styledSlice), 5);
    assert.equal(stripAnsi(styledSlice), 'loWor');
    assert.ok(styledSlice.endsWith('\x1b[0m') && styledSlice.includes('\x1b]8;;\x07'));

    // 2. dimBackdropLine & compositeCenteredOverlay with dimmed backdrop + drop shadow
    const dimmed = dimBackdropLine('\x1b[32mBackground text\x1b[0m', 24);
    assert.equal(visibleLength(dimmed), 24);
    assert.ok(dimmed.includes('\x1b[2m'), 'dimBackdropLine must apply dim styling when color is enabled');
    assert.equal(stripAnsi(dimmed), 'Background text         ');

    const W = 40;
    const H = 12;
    const bgLines = Array.from({ length: H }, (_, i) => `BG-ROW-${String(i).padStart(2, '0')} ` + 'abcdefghij'.repeat(4));
    const modalBox = renderBox({ title: 'Modal', width: 20, height: 6, content: [' Hello ', ' World ', '', ''], focused: true });
    const comp = compositeCenteredOverlay(bgLines, modalBox, W, H, { withMeta: true });
    assert.equal(comp.lines.length, H);
    assert.equal(comp.modalW, 20);
    assert.equal(comp.modalH, 6);
    assert.equal(comp.fullModalH, 6);
    assert.equal(comp.topPad, 3);
    assert.equal(comp.leftPad, 10);
    // Clipped overlay reports fullModalH separately from clipped modalH
    const tallModal = renderBox({
      title: 'Tall',
      width: 20,
      height: 16,
      content: Array.from({ length: 14 }, (_, i) => `Row ${i}`),
      focused: true,
    });
    const clippedComp = compositeCenteredOverlay(bgLines, tallModal, W, H, { withMeta: true });
    assert.equal(clippedComp.modalH, H);
    assert.equal(clippedComp.fullModalH, 16);
    for (const row of comp.lines) {
      assert.equal(visibleLength(row), W, 'every composited row must match exact target width');
    }
    assert.ok(stripAnsi(comp.lines[0]).startsWith('BG-ROW-00'), 'top backdrop row must retain live background text');
    assert.ok(comp.lines[0].includes('\x1b[2m'), 'backdrop must be dimmed');
    assert.ok(stripAnsi(comp.lines[4]).startsWith('BG-ROW-04 '), 'left of modal must retain dimmed live backdrop');
    assert.ok(stripAnsi(comp.lines[4]).includes('Hello'), 'modal content must be composited in center');
    // renderCenteredOverlay delegates cleanly when bgLines array is passed
    const viaHelper = renderCenteredOverlay(W, H, modalBox, true, bgLines);
    assert.deepEqual(viaHelper, comp);

    // 3. NO_COLOR and ASCII mode behavior
    setColorEnabled(false);
    const noColorDim = dimBackdropLine('\x1b[31mRed BG\x1b[0m', 12);
    assert.equal(noColorDim.includes('\x1b'), false, 'NO_COLOR dimBackdropLine must emit zero ANSI escapes');
    assert.equal(noColorDim, 'Red BG      ');
    const noColorModalBox = renderBox({ title: 'Modal', width: 20, height: 6, content: [' Hello ', ' World ', '', ''], focused: true });
    const noColorComp = compositeCenteredOverlay(bgLines, noColorModalBox, W, H);
    for (const row of noColorComp) {
      assert.equal(row.includes('\x1b'), false, 'NO_COLOR compositeCenteredOverlay must emit zero ANSI escapes');
      assert.equal(visibleLength(row), W);
    }
    assert.ok(noColorComp[0].startsWith('BG-ROW-00'));

    setColorEnabled(true);
    setIconMode('ascii');
    const asciiComp = compositeCenteredOverlay(bgLines, modalBox, W, H);
    for (const row of asciiComp) {
      assert.equal(visibleLength(row), W);
      assert.equal(row.includes('\x1b[48;2;14;16;22m'), false, 'ASCII mode must disable drop shadow');
    }

    // 4. Centered modals in renderFrame() preserve live backdrop, hitMap, textModal sizing, log modal full-body, and <60x18 clamp
    setIconMode('unicode');
    const baseState = createInitialTuiState({
      harnesses: [
        {
          id: 'claude',
          name: 'Claude Code',
          vendor: 'Anthropic',
          category: 'CLI Agent',
          installed: true,
          inPath: true,
          installedVersion: '2.1.0',
          latestVersion: '2.2.0',
          updateStatus: 'outdated',
          health: 'ok',
          source: 'npm (@anthropic-ai/claude-code)',
          activePath: '/usr/local/bin/claude',
          duplicates: [],
        },
      ],
    });

    // Help modal overlays dimmed live background (still contains Installed / Claude Code backdrop + Help box)
    const helpHit = {};
    const helpFrame = renderFrame({ ...baseState, showHelp: true }, 100, 28, helpHit);
    const helpPlain = stripAnsi(helpFrame);
    assert.ok(helpPlain.includes('Keyboard Shortcuts'));
    assert.ok(helpPlain.includes('Claude Code') || helpPlain.includes('Installed'), 'backdrop behind Help modal must remain visible');
    assert.ok(helpFrame.includes('\x1b[2m'), 'backdrop behind Help modal must be dimmed');
    assert.equal(helpHit.rows.length, 0, 'background rows must not populate hitMap while modal is open');
    for (const line of helpFrame.split('\n')) {
      assert.ok(visibleLength(line) <= 100);
    }

    // Confirm modal hitMap preserved
    const confirmHit = {};
    const confirmFrame = renderFrame(
      {
        ...baseState,
        confirm: { title: 'Update Claude Code', lines: ['Run update?'], selected: 0 },
      },
      100,
      28,
      confirmHit
    );
    assert.ok(stripAnsi(confirmFrame).includes('Confirm · Update Claude Code'));
    assert.ok(confirmHit.confirmBtns && confirmHit.confirmBtns.row > 3);
    assert.equal(confirmHit.rows.length, 0);

    // Clipped/short terminal (80x18) with 15 confirmation lines keeps buttons visible and hitMap aligned on button row
    const shortConfirmHit = {};
    const shortConfirmFrame = renderFrame(
      {
        ...baseState,
        confirm: {
          title: 'Update All Harnesses',
          lines: Array.from({ length: 15 }, (_, i) => `Confirm body line ${i + 1}`),
          selected: 0,
        },
      },
      80,
      18,
      shortConfirmHit
    );
    const shortConfirmLines = shortConfirmFrame.split('\n').map((l) => stripAnsi(l));
    assert.ok(shortConfirmLines.some((l) => l.includes('[y] Confirm & Run')), 'short confirm modal must keep confirm button visible');
    assert.ok(shortConfirmHit.confirmMaxScroll > 0, 'overflowing confirm body lines must expose scroll range');
    assert.ok(shortConfirmLines.some((l) => l.includes('/15 (↑↓)')), 'overflowing confirm modal must show scroll range indicator');
    assert.ok(shortConfirmHit.confirmBtns && shortConfirmHit.confirmBtns.row > 3, 'visible confirm button row must be registered in hitMap');
    const hitLineText = shortConfirmLines[shortConfirmHit.confirmBtns.row - 1] || '';
    assert.ok(
      hitLineText.includes('[y] Confirm & Run') && hitLineText.includes('Cancel'),
      `hitMap.confirmBtns.row (${shortConfirmHit.confirmBtns.row}) must land on the button row, got: ${JSON.stringify(hitLineText)}`
    );
    // Scrolling to the bottom reveals the final target line (line 15) while keeping buttons visible
    const scrolledConfirmFrame = renderFrame(
      {
        ...baseState,
        confirm: {
          title: 'Update All Harnesses',
          lines: Array.from({ length: 15 }, (_, i) => `Confirm body line ${i + 1}`),
          selected: 0,
          scrollOffset: shortConfirmHit.confirmMaxScroll,
        },
      },
      80,
      18
    );
    const scrolledPlain = stripAnsi(scrolledConfirmFrame);
    assert.ok(scrolledPlain.includes('Confirm body line 15'), 'scrolling confirm modal must reveal final target line');
    assert.ok(scrolledPlain.includes('[y] Confirm & Run'), 'scrolled confirm modal must keep buttons visible');

    // Detail popup hitMap preserved
    const detailHit = {};
    const detailFrame = renderFrame(
      { ...baseState, detailPopup: { scroll: 0 } },
      100,
      28,
      detailHit
    );
    assert.ok(detailHit.detailPopupBounds && detailHit.detailPopupBounds.startCol > 1);
    assert.ok(detailFrame.includes('\x1b[2m'));
    assert.equal(detailHit.rows.length, 0);

    // textModal: centered with backdrop when W >= 72 && bodyH >= 14, full-body when smaller
    const textModalState = {
      ...baseState,
      textModal: { title: 'Release Notes', subtitle: 'v2.2.0', lines: ['Line one', 'Line two'], scrollOffset: 0 },
    };
    const wideTextFrame = renderFrame(textModalState, 100, 28);
    assert.ok(stripAnsi(wideTextFrame).includes('Release Notes'));
    assert.ok(wideTextFrame.includes('\x1b[2m'), 'wide textModal must composite over dimmed backdrop');
    const narrowTextFrame = renderFrame(textModalState, 66, 18);
    const narrowBodyTop = stripAnsi(narrowTextFrame.split('\n')[2]);
    assert.ok(narrowBodyTop.startsWith('╭'), 'narrow textModal (<72 cols) must stay full-body');
    assert.equal(visibleLength(narrowBodyTop), 66);

    // Live output log modal stays full-body
    const logFrame = renderFrame(
      {
        ...baseState,
        modal: {
          title: 'Updating Claude Code',
          lines: ['Downloading...'],
          running: true,
          done: false,
          ok: false,
          cancelled: false,
          startedAt: Date.now(),
          lastOutputAt: Date.now(),
          follow: true,
        },
      },
      100,
      28
    );
    const logBodyTop = stripAnsi(logFrame.split('\n')[2]);
    assert.ok(logBodyTop.startsWith('╭') && logBodyTop.includes('Updating Claude Code'), 'log modal must remain full-body');
    assert.equal(visibleLength(logBodyTop), 100);

    // <60x18 clamp preserved even with modal open
    const smallFrame = renderFrame({ ...baseState, showHelp: true }, 50, 14);
    assert.ok(stripAnsi(smallFrame).includes('Terminal Too Small'));
  } finally {
    setColorEnabled(prevColor);
    setIconMode(prevIcons);
  }
});

test('waveA #49: OSC 9;4 progress, OSC 0 title sanitization, TTY/CI/reducedMotion gating, buildTerminalTabTitle/ProgressSequence, and exit cleanup', () => {
  // 1. formatOscProgress states, clamping, and reducedMotion gating
  assert.equal(formatOscProgress('clear'), OSC_PROGRESS_CLEAR);
  assert.equal(formatOscProgress('clear', 0, { reducedMotion: true }), OSC_PROGRESS_CLEAR);
  assert.equal(formatOscProgress('normal', 42), '\x1b]9;4;1;42\x07');
  assert.equal(formatOscProgress('normal', -15), '\x1b]9;4;1;0\x07');
  assert.equal(formatOscProgress('normal', 150), '\x1b]9;4;1;100\x07');
  assert.equal(formatOscProgress('normal', 42.6), '\x1b]9;4;1;43\x07');
  assert.equal(formatOscProgress('error', 100), '\x1b]9;4;2;100\x07');
  assert.equal(formatOscProgress('indeterminate'), '\x1b]9;4;3\x07');
  assert.equal(formatOscProgress('indeterminate', 0, { reducedMotion: true }), '');
  assert.equal(formatOscProgress('paused', 55), '\x1b]9;4;4;55\x07');
  assert.equal(formatOscProgress('unknown-state', 50), '');
  assert.equal(formatOscProgress('normal', 50, { enabled: false }), '');

  // 2. formatOscTitle sanitization, control-sequence stripping, and 96-char cap (no split surrogate)
  assert.equal(formatOscTitle('hm · up to date'), '\x1b]0;hm · up to date\x07');
  assert.equal(formatOscTitle(''), OSC_TITLE_RESET);
  assert.equal(formatOscTitle(null), OSC_TITLE_RESET);
  assert.equal(formatOscTitle('ignored', { enabled: false }), '');
  const evilTitle = formatOscTitle('hm \x1b]0;pwn\x07 \x1b[31mred\x1b[0m \x00\x07\x1b\\line\n\t\x9bclean');
  assert.ok(evilTitle.startsWith('\x1b]0;') && evilTitle.endsWith('\x07'));
  const innerTitle = evilTitle.slice(4, -1);
  assert.equal(/[\x00-\x1f\x7f-\x9f]/.test(innerTitle), false, 'sanitized OSC 0 title must contain zero control chars');
  assert.equal(innerTitle.includes('pwn'), false, 'injected OSC sequence must be stripped');
  assert.ok(innerTitle.includes('red') && innerTitle.includes('clean'));
  const longWithEmoji = 'a'.repeat(95) + '🚀' + 'tail';
  const capped = formatOscTitle(longWithEmoji).slice(4, -1);
  assert.ok(capped.length <= 96);
  const lastCode = capped.charCodeAt(capped.length - 1);
  assert.equal(lastCode >= 0xd800 && lastCode <= 0xdbff, false, 'capped OSC title must not leave a lone high surrogate');

  // 3. shouldEmitTerminalOsc TTY / TERM=dumb / CI gating
  assert.equal(shouldEmitTerminalOsc({ isTTY: false, env: {} }), false);
  assert.equal(shouldEmitTerminalOsc({ isTTY: true, env: { TERM: 'dumb' } }), false);
  assert.equal(shouldEmitTerminalOsc({ isTTY: true, env: { CI: 'true', TERM: 'xterm-256color' } }), false);
  assert.equal(shouldEmitTerminalOsc({ isTTY: true, env: { CI: '1', TERM: 'xterm-256color' } }), false);
  assert.equal(shouldEmitTerminalOsc({ isTTY: true, env: { CI: 'false', TERM: 'xterm-256color' } }), true);
  assert.equal(shouldEmitTerminalOsc({ isTTY: true, env: { CI: '0', TERM: 'xterm-256color' } }), true);
  assert.equal(shouldEmitTerminalOsc({ isTTY: true, env: { TERM: 'xterm-256color' } }), true);

  // 3b. shouldEmitOscProgress gates OSC 9;4 separately so iTerm2 / plain xterm are not spammed
  assert.equal(shouldEmitOscProgress({ isTTY: true, env: { TERM: 'xterm-256color', TERM_PROGRAM: 'iTerm.app' } }), false);
  assert.equal(shouldEmitOscProgress({ isTTY: true, env: { TERM: 'xterm-256color' } }), false);
  assert.equal(shouldEmitOscProgress({ isTTY: true, env: { WT_SESSION: '1234', TERM: 'xterm-256color' } }), true);
  assert.equal(shouldEmitOscProgress({ isTTY: true, env: { TERM_PROGRAM: 'ghostty', TERM: 'xterm-ghostty' } }), true);
  assert.equal(shouldEmitOscProgress({ isTTY: true, env: { TERM_PROGRAM: 'WezTerm' } }), true);
  assert.equal(shouldEmitOscProgress({ isTTY: true, env: { WT_SESSION: '1234', HM_OSC_PROGRESS: '0' } }), false);
  assert.equal(shouldEmitOscProgress({ isTTY: true, env: { TERM: 'xterm-256color', HM_OSC_PROGRESS: '1' } }), true);

  // 4. buildTerminalTabTitle & buildTerminalProgressSequence across all lifecycle states
  const emptyState = createInitialTuiState();
  assert.equal(buildTerminalTabTitle(emptyState), 'hm');
  assert.equal(buildTerminalProgressSequence(emptyState), OSC_PROGRESS_CLEAR);

  const loadingState = createInitialTuiState({ loading: true, statusMessage: 'Scanning harnesses…' });
  assert.equal(buildTerminalTabTitle(loadingState), 'hm · Scanning harnesses…');
  assert.equal(buildTerminalProgressSequence(loadingState), '\x1b]9;4;3\x07');

  const reducedMotionLoading = createInitialTuiState({
    loading: true,
    effectiveUi: { ...resolveEffectiveUi(DEFAULT_CONFIG), reducedMotion: true },
  });
  assert.equal(buildTerminalTabTitle(reducedMotionLoading), 'hm · Scanning…');
  assert.equal(buildTerminalProgressSequence(reducedMotionLoading), '');

  const runningModalIndet = createInitialTuiState({
    modal: { title: '\x1b[33mUpdating Codex\x1b[0m', running: true, done: false, ok: false, cancelled: false },
  });
  assert.equal(buildTerminalTabTitle(runningModalIndet), 'hm · Updating Codex');
  assert.equal(buildTerminalProgressSequence(runningModalIndet), '\x1b]9;4;3\x07');

  const runningModalPct = createInitialTuiState({
    modal: { title: 'Installing', running: true, progressPct: 68, done: false, ok: false, cancelled: false },
  });
  assert.equal(buildTerminalProgressSequence(runningModalPct), '\x1b]9;4;1;68\x07');

  const failedModal = createInitialTuiState({
    modal: { title: 'Update', running: false, done: true, ok: false, cancelled: false },
  });
  assert.equal(buildTerminalProgressSequence(failedModal), '\x1b]9;4;2;100\x07');

  const cancelledModal = createInitialTuiState({
    modal: { title: 'Update', running: false, done: true, ok: false, cancelled: true },
  });
  assert.equal(buildTerminalProgressSequence(cancelledModal), OSC_PROGRESS_CLEAR);

  const upToDateState = createInitialTuiState({
    harnesses: [
      { id: 'claude', installed: true, ignored: false, updateStatus: 'up-to-date', health: 'ok' },
      { id: 'codex', installed: true, ignored: false, updateStatus: 'ahead', health: 'ok' },
    ],
  });
  assert.equal(buildTerminalTabTitle(upToDateState), 'hm · up to date');

  // Pinned/managed alone must NOT claim "up to date" without verified comparisons
  const pinnedOnlyState = createInitialTuiState({
    harnesses: [{ id: 'claude', installed: true, ignored: false, updateStatus: 'pinned', health: 'ok' }],
  });
  assert.equal(buildTerminalTabTitle(pinnedOnlyState), 'hm');

  // Unknown version status must NOT falsely claim "up to date"
  const unknownOnlyState = createInitialTuiState({
    harnesses: [{ id: 'claude', installed: true, ignored: false, updateStatus: 'unknown', health: 'ok' }],
  });
  assert.equal(buildTerminalTabTitle(unknownOnlyState), 'hm');

  const mixedUnknownState = createInitialTuiState({
    harnesses: [
      { id: 'claude', installed: true, ignored: false, updateStatus: 'up-to-date', health: 'ok' },
      { id: 'codex', installed: true, ignored: false, updateStatus: 'unknown', health: 'ok' },
    ],
  });
  assert.equal(buildTerminalTabTitle(mixedUnknownState), 'hm');

  const mixedState = createInitialTuiState({
    harnesses: [
      { id: 'claude', installed: true, ignored: false, updateStatus: 'outdated', health: 'ok' },
      { id: 'codex', installed: true, ignored: false, updateStatus: 'outdated', health: 'ok' },
      { id: 'ignored-cli', installed: true, ignored: true, updateStatus: 'outdated', health: 'ok' },
      { id: 'hermes', installed: true, ignored: false, updateStatus: 'needs-repair', health: 'needs-repair' },
      { id: 'not-inst', installed: false, ignored: false, updateStatus: 'not-installed', health: 'not-installed' },
    ],
  });
  assert.equal(buildTerminalTabTitle(mixedState), 'hm · 2 updates, 1 repair');

  const singleUpdateState = createInitialTuiState({
    harnesses: [{ id: 'claude', installed: true, ignored: false, updateStatus: 'outdated', health: 'ok' }],
  });
  assert.equal(buildTerminalTabTitle(singleUpdateState), 'hm · 1 update');

  // 5. Title stack constants, TERMINAL_OSC_CLEANUP, safety-hook restoration, and renderFrame purity
  assert.equal(OSC_TITLE_SAVE, '\x1b[22;0t');
  assert.equal(OSC_TITLE_RESTORE, '\x1b[23;0t');
  assert.equal(TERMINAL_OSC_CLEANUP, OSC_PROGRESS_CLEAR + OSC_TITLE_RESTORE);

  for (const sig of ['SIGINT', 'SIGTERM', 'uncaughtException', 'unhandledRejection']) {
    const fakeProc = new EventEmitter();
    const writes = [];
    const exitCodes = [];
    const uninstall = installTerminalSafetyHooks(
      () => {
        writes.push(buildTerminalRestoreSequence({ oscTitleEnabled: true, oscProgressEnabled: true }));
      },
      {
        target: fakeProc,
        exitFn: (code) => exitCodes.push(code),
        onFatalError: () => {},
      }
    );
    fakeProc.emit(sig, new Error('boom'));
    uninstall();
    assert.equal(writes.length, 1, `${sig} must invoke restore once`);
    assert.ok(writes[0].includes(OSC_PROGRESS_CLEAR), `${sig} restore must emit OSC 9;4 clear`);
    assert.ok(writes[0].includes(OSC_TITLE_RESTORE), `${sig} restore must emit title stack restore`);
    assert.equal(exitCodes.length, 1);
  }
  assert.equal(
    buildTerminalRestoreSequence({ oscTitleEnabled: true, oscProgressEnabled: false }).includes(OSC_PROGRESS_CLEAR),
    false,
    'restore must not emit OSC 9;4 clear when OSC progress was disabled'
  );

  // renderFrame() must stay 100% pure: zero OSC 9;4 or OSC 0 sequences inside rendered frame output
  for (const st of [emptyState, loadingState, runningModalPct, failedModal, mixedState]) {
    const frame = renderFrame(st, 100, 28);
    assert.equal(frame.includes('\x1b]9;4;'), false, 'renderFrame must never emit OSC 9;4');
    assert.equal(frame.includes('\x1b]0;'), false, 'renderFrame must never emit OSC 0');
  }
});

test('waveB #45: highlightMatchedText, fuzzyMatchPositions, Command Palette & Preferences & tab / search highlighting (color + NO_COLOR + graphemes)', () => {
  const prevColor = isColorEnabled();
  const prevIcon = getIconMode();
  const prevTheme = getTheme().id;

  try {
    setColorEnabled(true);
    setIconMode('unicode');
    setTheme('tokyonight');

    // 1. findSubstringMatchPositions: case-insensitive full match + multi-word token fallback
    assert.deepEqual(findSubstringMatchPositions('Claude Code', 'cod'), [7, 8, 9]);
    assert.deepEqual(findSubstringMatchPositions('OpenCode CLI', 'cli open'), [0, 1, 2, 3, 9, 10, 11]);
    assert.deepEqual(findSubstringMatchPositions('Claude Code', ''), []);
    assert.deepEqual(findSubstringMatchPositions('Claude Code', 'zzzz'), []);

    // 2. fuzzyMatchPositions: prefix, word-boundary, ordered subsequence, multi-word fallback, miss
    assert.deepEqual(fuzzyMatchPositions('theme', 'Theme Selector'), [0, 1, 2, 3, 4]);
    assert.deepEqual(fuzzyMatchPositions('sel', 'Theme Selector'), [6, 7, 8]);
    assert.deepEqual(fuzzyMatchPositions('ots', 'Open Theme Selector'), [0, 5, 11]);
    assert.ok(fuzzyMatchPositions('mcp eco', 'Ecosystem → MCP Servers').length >= 6);
    assert.deepEqual(fuzzyMatchPositions('zzz', 'Theme Selector'), []);

    // 3. highlightMatchedText: color mode + grapheme cluster preservation
    const colored = highlightMatchedText('Claude Code', 'cod', { baseStyle: (s) => c.white(s) });
    assert.equal(stripAnsi(colored), 'Claude Code');
    assert.equal(visibleLength(colored), visibleLength('Claude Code'));
    assert.ok(colored.includes('\x1b[4m'), 'color mode highlight must underline matched characters');

    // Combining-mark & emoji grapheme safety: never split combining accent or wide emoji
    const graphemeText = '🚀 Cafe\u0301 CLI';
    const graphemeHighlighted = highlightMatchedText(graphemeText, 'cafe');
    assert.equal(stripAnsi(graphemeHighlighted), graphemeText);
    assert.equal(visibleLength(graphemeHighlighted), visibleLength(graphemeText));
    assert.ok(
      graphemeHighlighted.includes('Cafe\u0301'),
      'combining accent must stay attached to base grapheme when highlighted'
    );

    // 4. NO_COLOR mode: underline-only highlighting, zero ANSI color SGR codes
    setColorEnabled(false);
    const monoHighlighted = highlightMatchedText('Claude Code', 'cod');
    assert.equal(stripAnsi(monoHighlighted), 'Claude Code');
    assert.equal(visibleLength(monoHighlighted), visibleLength('Claude Code'));
    assert.ok(monoHighlighted.includes('\x1b[4mCod\x1b[24m'), 'NO_COLOR highlight must use underline-only span');
    assert.equal(
      /\x1b\[(?:3[0-9]|4[0-9]|9[0-9]|38;|48;)/.test(monoHighlighted),
      false,
      'NO_COLOR highlight must emit zero color SGR codes'
    );

    // 5. Command Palette & Preferences search highlighting in both color & NO_COLOR
    for (const colorMode of [true, false]) {
      setColorEnabled(colorMode);
      const pm = { ...createCommandPaletteState(), query: 'thm' };
      const paletteItems = buildCommandPaletteItems(createInitialTuiState());
      const builtPalette = buildCommandPaletteModal(pm, paletteItems, 90, 22);
      const paletteJoined = builtPalette.lines.join('\n');
      assert.ok(
        paletteJoined.includes('\x1b[4m'),
        `Command Palette must highlight fuzzy-matched label characters (color=${colorMode})`
      );
      for (const line of builtPalette.lines) {
        assert.ok(visibleLength(line) <= 90, `Palette line exceeded bounds (color=${colorMode})`);
      }

      const sm = createSettingsModalState(DEFAULT_CONFIG, []);
      sm.searchQuery = 'theme';
      sm.searchMode = true;
      const builtSettings = buildSettingsModal(sm, 94, 24, 'Tokyo Night');
      const settingsJoined = builtSettings.lines.join('\n');
      assert.ok(
        settingsJoined.includes('\x1b[4m'),
        `Preferences search must highlight matched setting labels (color=${colorMode})`
      );
      for (const line of builtSettings.lines) {
        assert.ok(visibleLength(line) <= 94, `Settings line exceeded bounds (color=${colorMode})`);
      }
    }

    // 6. Main tabs (`Installed` + `Discover`) active `/` search highlighting across color, NO_COLOR, and ASCII
    const tabState = createInitialTuiState({
      effectiveUi: resolveEffectiveUi({ ...DEFAULT_CONFIG, viewMode: 'full' }),
      filter: 'clau',
      harnesses: [
        {
          id: 'claude',
          name: 'Claude Code',
          vendor: 'Anthropic',
          category: 'CLI Agent',
          installed: true,
          installedVersion: '2.1.0',
          latestVersion: '2.2.0',
          updateStatus: 'outdated',
          inPath: true,
          source: 'npm',
          updateAction: { cmd: 'npm', args: ['i', '-g', '@anthropic-ai/claude-code'], label: 'npm i -g' },
        },
        {
          id: 'codex',
          name: 'OpenAI Codex',
          vendor: 'OpenAI',
          category: 'CLI Agent',
          installed: true,
          installedVersion: '1.0.0',
          latestVersion: '1.0.0',
          updateStatus: 'up-to-date',
          inPath: true,
          source: 'npm',
        },
      ],
      desktopInfo: {
        apps: [],
        installed: [
          {
            id: 'claude-desktop',
            name: 'Claude Desktop',
            vendor: 'Anthropic',
            version: '1.3.0',
            source: 'MSIX',
            arch: 'x64',
          },
        ],
        appxAvailable: true,
      },
      discoverCatalog: [
        {
          id: 'claude-code',
          name: 'Claude Code',
          vendor: 'Anthropic',
          discoverKind: 'cli',
          category: 'CLI Agent',
          stars: 42000,
          via: 'npm',
          defaultInstall: { cmd: 'npm', args: ['i', '-g', '@anthropic-ai/claude-code'], label: 'npm i -g' },
        },
        {
          id: 'claude-squad',
          name: 'Claude Squad',
          vendor: 'Community',
          discoverKind: 'tui',
          category: 'Agent TUI',
          stars: 5000,
          via: 'brew',
          defaultInstall: { cmd: 'brew', args: ['install', 'claude-squad'], label: 'brew install' },
        },
      ],
    });

    for (const [colorMode, iconMode] of [
      [true, 'unicode'],
      [false, 'unicode'],
      [false, 'ascii'],
    ]) {
      setColorEnabled(colorMode);
      setIconMode(iconMode);
      for (const tabIdx of [0, 1]) {
        tabState.tab = tabIdx;
        // Put selection on row 1 so row 0 is unselected (verifying underline under NO_COLOR as well as color)
        tabState.selected = [1, 1, 0, 0];
        tabState.selectedKey = [null, null, null, null];
        const frame = renderFrame(tabState, 108, 24);
        assert.ok(
          frame.includes('\x1b[4m'),
          `tab=${tabIdx} must highlight matched name chars for active / filter (color=${colorMode}, icon=${iconMode})`
        );
        for (const line of frame.split('\n')) {
          assert.ok(
            visibleLength(line) <= 108,
            `tab=${tabIdx} line exceeded 108 cols (color=${colorMode}, icon=${iconMode})`
          );
        }
      }
    }
  } finally {
    setColorEnabled(prevColor);
    setIconMode(prevIcon);
    setTheme(prevTheme);
  }
});

test('waveB #46: renderBox embedded right-border scrollbars (Unicode/ASCII/NO_COLOR) and focus-aware pane elevation across tabs & modals', () => {
  const prevColor = isColorEnabled();
  const prevIcon = getIconMode();
  const prevTheme = getTheme().id;

  try {
    setColorEnabled(true);
    setIconMode('unicode');
    setTheme('tokyonight');

    // 1. renderBox scrollbar omits thumb when total <= visible
    const noOverflow = renderBox({
      title: 'List',
      width: 32,
      height: 10,
      content: ['a', 'b', 'c'],
      focused: true,
      scrollbar: { offset: 0, visible: 8, total: 3 },
    });
    assert.equal(noOverflow.length, 10);
    for (const row of noOverflow) {
      assert.equal(visibleLength(row), 32);
    }
    assert.equal(stripAnsi(noOverflow.join('\n')).includes('┃'), false, 'no thumb when content fits');

    // 2. renderBox scrollbar thumb advances monotonically with offset in Unicode mode
    const findThumbRows = (boxLines, glyph) =>
      boxLines
        .slice(1, -1)
        .map((l, idx) => (stripAnsi(l).endsWith(glyph) ? idx : -1))
        .filter((i) => i >= 0);

    const topBox = renderBox({
      title: 'Scroll',
      width: 34,
      height: 12,
      content: Array.from({ length: 10 }, (_, i) => `row ${i}`),
      focused: true,
      scrollbar: { offset: 0, visible: 10, total: 50 },
    });
    const midBox = renderBox({
      title: 'Scroll',
      width: 34,
      height: 12,
      content: Array.from({ length: 10 }, (_, i) => `row ${i}`),
      focused: true,
      scrollbar: { offset: 20, visible: 10, total: 50 },
    });
    const botBox = renderBox({
      title: 'Scroll',
      width: 34,
      height: 12,
      content: Array.from({ length: 10 }, (_, i) => `row ${i}`),
      focused: true,
      scrollbar: { offset: 40, visible: 10, total: 50 },
    });

    const topThumbs = findThumbRows(topBox, '┃');
    const midThumbs = findThumbRows(midBox, '┃');
    const botThumbs = findThumbRows(botBox, '┃');
    assert.ok(topThumbs.length >= 1, 'top scrollbar must render ┃ thumb');
    assert.equal(topThumbs[0], 0, 'offset=0 thumb must start at top interior row');
    assert.ok(midThumbs[0] > topThumbs[0], 'mid offset thumb must move down');
    assert.ok(botThumbs[botThumbs.length - 1] === 9, 'max offset thumb must reach bottom interior row');
    for (const box of [topBox, midBox, botBox]) {
      for (const row of box) assert.equal(visibleLength(row), 34);
    }

    // 3. Focus-aware pane elevation: focused border differs from dimmed inactive border in color mode
    const focusedBox = renderBox({ title: 'Focused', width: 28, height: 6, content: ['hi'], focused: true });
    const dimmedBox = renderBox({
      title: 'Inactive',
      width: 28,
      height: 6,
      content: ['hi'],
      focused: false,
      dimInactive: true,
    });
    assert.notEqual(
      focusedBox[0].slice(0, 24),
      dimmedBox[0].slice(0, 24),
      'focused border color must visually differentiate from dimInactive border'
    );

    // 4. ASCII & NO_COLOR scrollbar variants
    setIconMode('ascii');
    setColorEnabled(false);
    const asciiBox = renderBox({
      title: 'ASCII',
      width: 30,
      height: 10,
      content: ['1', '2', '3', '4', '5', '6', '7', '8'],
      focused: true,
      scrollbar: { offset: 12, visible: 8, total: 32 },
    });
    assert.ok(findThumbRows(asciiBox, '#').length >= 1, 'ASCII scrollbar must render # thumb');
    assert.equal(asciiBox.join('\n').includes('┃'), false, 'ASCII scrollbar must not emit Unicode ┃');
    assert.equal(/\x1b\[/.test(asciiBox.join('\n')), false, 'NO_COLOR renderBox must emit zero ANSI escapes');
    for (const row of asciiBox) assert.equal(visibleLength(row), 30);

    // 5. Full renderFrame integration across Installed, Discover 3-pane, and Detail Popup
    setColorEnabled(true);
    setIconMode('unicode');
    const manyHarnesses = Array.from({ length: 24 }, (_, i) => ({
      id: `tool-${i}`,
      name: `Tool ${i + 1}`,
      vendor: 'Vendor',
      category: 'CLI Agent',
      installed: true,
      installedVersion: '1.0.0',
      latestVersion: '1.2.0',
      updateStatus: 'outdated',
      inPath: true,
      source: 'npm',
      activePath: `/usr/local/bin/tool-${i}`,
      updateAction: { cmd: 'npm', args: ['i', '-g', `tool-${i}`], label: `npm i -g tool-${i}` },
      healthNote: 'Extended diagnostic note line to ensure inspector panel has rich content.',
    }));
    const manyDiscover = Array.from({ length: 24 }, (_, i) => ({
      id: `disc-${i}`,
      name: `Discover Tool ${i + 1}`,
      vendor: 'Community',
      discoverKind: 'cli',
      category: 'CLI Agent',
      stars: 1000 + i * 50,
      via: 'npm',
      description: 'An AI coding harness for testing embedded scrollbars across 3-pane layouts.',
      defaultInstall: { cmd: 'npm', args: ['i', '-g', `disc-${i}`], label: `npm i -g disc-${i}` },
    }));

    const fullState = createInitialTuiState({
      effectiveUi: resolveEffectiveUi({ ...DEFAULT_CONFIG, viewMode: 'full' }),
      discoverLimit: 0,
      harnesses: manyHarnesses,
      discoverCatalog: manyDiscover,
    });

    // Installed split layout (120x22) -> overflowing master list renders embedded ┃ scrollbar
    fullState.tab = 0;
    const instFrame = renderFrame(fullState, 120, 22);
    assert.ok(stripAnsi(instFrame).includes('┃'), 'overflowing Installed master pane must embed ┃ scrollbar');
    for (const line of instFrame.split('\n')) assert.ok(visibleLength(line) <= 120);

    // Discover 3-pane layout (140x22) -> rail dimmed, center focused with scrollbar, inspector dimmed
    fullState.tab = 1;
    const discFrame = renderFrame(fullState, 140, 22);
    assert.ok(stripAnsi(discFrame).includes('┃'), 'overflowing Discover master pane must embed ┃ scrollbar');
    for (const line of discFrame.split('\n')) assert.ok(visibleLength(line) <= 140);

    // Detail popup modal renders cleanly with exact bounds
    fullState.tab = 0;
    fullState.detailPopup = { scroll: 0 };
    const popupFrame = renderFrame(fullState, 90, 20);
    for (const line of popupFrame.split('\n')) assert.ok(visibleLength(line) <= 90);
  } finally {
    setColorEnabled(prevColor);
    setIconMode(prevIcon);
    setTheme(prevTheme);
  }
});

test('waveB #47: floating bottom-right compositeToastPill, bounded noticeHistory ring buffer, and scrollable Activity & Notices modal', () => {
  const prevColor = isColorEnabled();
  const prevIcon = getIconMode();
  const prevTheme = getTheme().id;

  try {
    setColorEnabled(true);
    setIconMode('unicode');
    setTheme('tokyonight');

    // 1. recordNoticeEntry ring buffer (newest first, capped at 50, sanitized, ignores blank)
    const st = createInitialTuiState();
    assert.equal(recordNoticeEntry(st, 'info', '   '), null, 'whitespace-only notice is ignored');
    assert.equal(st.noticeHistory.length, 0);
    assert.equal(st.toast, null);

    for (let i = 1; i <= 65; i++) {
      const level = i % 4 === 0 ? 'error' : i % 3 === 0 ? 'warn' : i % 2 === 0 ? 'ok' : 'info';
      recordNoticeEntry(st, level, `\x1b[31mNotice #${i}\x1b[0m`, { ts: 1700000000000 + i * 1000 });
    }
    assert.equal(st.noticeHistory.length, 50, 'noticeHistory must cap at 50 entries');
    assert.equal(st.noticeHistory[0].text, 'Notice #65', 'newest notice must be at index 0');
    assert.equal(st.noticeHistory[49].text, 'Notice #16', 'oldest retained notice must be #16');
    assert.equal(st.toast.text, 'Notice #65', 'active toast reflects latest recorded notice');
    assert.equal(st.toast.text.includes('\x1b['), false, 'notice text must be ANSI-sanitized');

    // 2. compositeToastPill exact bounds, background preservation, NO_COLOR & ASCII & small-screen clamp
    const bgLines = Array.from({ length: 14 }, (_, r) =>
      padRight(`LEFT-CONTENT-ROW-${String(r).padStart(2, '0')} ` + '.'.repeat(60), 84)
    );
    const composited = compositeToastPill(bgLines, { level: 'ok', text: 'Copied report' }, 84, 14);
    assert.equal(composited.length, 14);
    for (let r = 0; r < 14; r++) {
      assert.equal(visibleLength(composited[r]), 84, `composited row ${r} must be exact width 84`);
    }
    assert.ok(stripAnsi(composited[13]).includes('LEFT-CONTENT-ROW-13'), 'left background must stay visible');
    assert.ok(stripAnsi(composited[13]).includes('Copied report'), 'toast message must appear in bottom-right');
    assert.ok(stripAnsi(composited[13]).includes('[N]'), 'toast pill should include [N] hint when space allows');
    assert.deepEqual(composited.slice(0, 13), bgLines.slice(0, 13), 'rows above the banner remain untouched');

    // Small-screen clamp (<60x8) returns bodyLines unmodified
    const tinyLines = ['abc', 'def'];
    assert.equal(compositeToastPill(tinyLines, { level: 'ok', text: 'Hi' }, 50, 14), tinyLines);
    assert.equal(compositeToastPill(tinyLines, { level: 'ok', text: 'Hi' }, 80, 6), tinyLines);

    // NO_COLOR + ASCII pill
    setColorEnabled(false);
    setIconMode('ascii');
    const monoPill = compositeToastPill(bgLines, { level: 'warn', text: 'Fallback mode active' }, 84, 14);
    for (const row of monoPill) {
      assert.equal(visibleLength(row), 84);
      assert.equal(/\x1b\[/.test(row), false, 'NO_COLOR toast pill must emit zero ANSI escapes');
    }
    assert.ok(monoPill[13].includes('Fallback mode active'));
    assert.ok(!/[^\x20-\x7e]/.test(monoPill[13]), 'ASCII toast banner is pure ASCII');

    // 3. buildNoticesModal empty state + populated scrollable state
    setColorEnabled(true);
    setIconMode('unicode');
    const emptyMeta = { maxScroll: 99 };
    const emptyModal = buildNoticesModal({ scrollOffset: 0 }, [], 86, 20, emptyMeta);
    assert.equal(emptyMeta.maxScroll, 0);
    assert.ok(stripAnsi(emptyModal.join('\n')).includes('No activity notices recorded'));

    const scrollMeta = { maxScroll: 0 };
    const topModal = buildNoticesModal({ scrollOffset: 0 }, st.noticeHistory, 86, 16, scrollMeta);
    assert.ok(scrollMeta.maxScroll > 0, '50 notices in 16-row modal must be scrollable');
    assert.ok(stripAnsi(topModal.join('\n')).includes('Notice #65'), 'scrollOffset=0 shows newest entry');
    assert.ok(stripAnsi(topModal.join('\n')).includes('┃'), 'scrollable notices modal embeds scrollbar thumb');

    const botModal = buildNoticesModal({ scrollOffset: scrollMeta.maxScroll }, st.noticeHistory, 86, 16);
    assert.ok(stripAnsi(botModal.join('\n')).includes('Notice #16'), 'scrolling to maxScroll reaches oldest entry');

    // 4. renderFrame integration: toast composites on main view, hidden when modal is open, noticesModal + dismissActiveModal
    const frameWithToast = renderFrame(st, 96, 24);
    assert.ok(stripAnsi(frameWithToast).includes('Notice #65'), 'main view composites floating toast pill');
    for (const line of frameWithToast.split('\n')) assert.ok(visibleLength(line) <= 96);

    st.showHelp = true;
    const frameWithHelp = renderFrame(st, 96, 24);
    assert.equal(
      stripAnsi(frameWithHelp).includes('Notice #65'),
      false,
      'floating toast pill must not composite on top of an open modal'
    );
    st.showHelp = false;

    const hitMap = {};
    st.noticesModal = { scrollOffset: 0 };
    const noticesFrame = renderFrame(st, 96, 24, hitMap);
    const noticesPlain = stripAnsi(noticesFrame);
    assert.ok(noticesPlain.includes('Activity & Notices'), 'noticesModal renders centered Activity & Notices popup');
    assert.ok(hitMap.noticesMaxScroll > 0, 'renderFrame records hitMap.noticesMaxScroll');
    assert.ok(noticesPlain.includes('clear log'), 'footer shows noticesModal key hints');
    for (const line of noticesFrame.split('\n')) assert.ok(visibleLength(line) <= 96);

    assert.equal(dismissActiveModal(st), 'notices', 'dismissActiveModal dismisses noticesModal');
    assert.equal(st.noticesModal, null);
  } finally {
    setColorEnabled(prevColor);
    setIconMode(prevIcon);
    setTheme(prevTheme);
  }
});

test('waveB #48: multi-select checkboxes on Installed/Discover, renderProgressBar Unicode/ASCII bounds, and batch determinate progress bar in renderLogModal', () => {
  const prevColor = isColorEnabled();
  const prevIcon = getIconMode();
  const prevTheme = getTheme().id;

  try {
    setColorEnabled(true);
    setIconMode('unicode');
    setTheme('tokyonight');

    const claude = {
      id: 'claude',
      name: 'Claude Code',
      vendor: 'Anthropic',
      category: 'CLI Agent',
      installed: true,
      installedVersion: '2.0.0',
      latestVersion: '2.1.0',
      updateStatus: 'outdated',
      inPath: true,
      source: 'npm',
      updateAction: { cmd: 'npm', args: ['i', '-g', '@anthropic-ai/claude-code'], label: 'npm i -g' },
    };
    const codex = {
      id: 'codex',
      name: 'OpenAI Codex',
      vendor: 'OpenAI',
      category: 'CLI Agent',
      installed: true,
      installedVersion: '1.0.0',
      latestVersion: '1.1.0',
      updateStatus: 'outdated',
      inPath: true,
      source: 'npm',
      updateAction: { cmd: 'npm', args: ['i', '-g', '@openai/codex'], label: 'npm i -g' },
    };
    const manualCli = {
      id: 'manual-cli',
      name: 'Manual CLI',
      vendor: 'Local',
      category: 'CLI Agent',
      installed: true,
      installedVersion: '0.1.0',
      updateStatus: 'managed',
      inPath: true,
      source: 'manual',
    };
    const desktopApp = {
      id: 'cursor-app',
      name: 'Cursor',
      vendor: 'Anysphere',
      version: '0.45.0',
      source: 'Install',
      arch: 'x64',
    };
    const discA = {
      id: 'claude',
      name: 'Claude Code',
      vendor: 'Anthropic',
      discoverKind: 'cli',
      category: 'CLI Agent',
      stars: 42000,
      via: 'npm',
      defaultInstall: { cmd: 'npm', args: ['i', '-g', '@anthropic-ai/claude-code'], label: 'npm i -g' },
    };
    const discB = {
      id: 'aider',
      name: 'Aider',
      vendor: 'Paul Gauthier',
      discoverKind: 'cli',
      category: 'CLI Agent',
      stars: 28000,
      via: 'pip',
      defaultInstall: { cmd: 'pip', args: ['install', 'aider-chat'], label: 'pip install aider-chat' },
    };
    const discManual = {
      id: 'manual-web',
      name: 'Web Only Tool',
      vendor: 'Web',
      discoverKind: 'app',
      category: 'Desktop App',
      stars: 900,
      via: 'web',
    };

    const st = createInitialTuiState({
      harnesses: [claude, codex, manualCli],
      desktopInfo: { apps: [], installed: [desktopApp], appxAvailable: true },
      discoverCatalog: [discA, discB, discManual],
    });

    // 1. Pure batch-selection helpers & cross-tab key isolation (same id 'claude' on Installed vs Discover)
    const instList = getInstalledUnifiedList(st);
    const instClaude = instList.find((x) => x.id === 'claude');
    const instCodex = instList.find((x) => x.id === 'codex');
    const instManual = instList.find((x) => x.id === 'manual-cli');
    const instApp = instList.find((x) => x.itemKind === 'app');

    assert.equal(isBatchSelectableItem('installed', instClaude), true);
    assert.equal(isBatchSelectableItem('installed', instManual), false);
    assert.equal(isBatchSelectableItem('installed', instApp), false);
    assert.equal(isBatchSelectableItem('installed', { kind: 'wsl-harness', installed: true, updateAction: { cmd: 'x' } }), false);
    assert.equal(isBatchSelectableItem('discover', discA), true);
    assert.equal(isBatchSelectableItem('discover', discManual), false);
    assert.equal(isBatchSelectableItem('doctor', instClaude), false);

    assert.equal(toggleBatchSelectItem(st, 'installed', instApp), false, 'desktop app cannot be toggled');
    assert.equal(toggleBatchSelectItem(st, 'installed', instClaude), true);
    assert.equal(toggleBatchSelectItem(st, 'installed', instCodex), true);
    assert.deepEqual(
      getSelectedBatchItems(st, 'installed').map((x) => x.id),
      ['claude', 'codex']
    );
    assert.equal(
      getSelectedBatchItems(st, 'discover').length,
      0,
      'selecting Installed claude (cli:claude) must not collide with Discover claude'
    );

    // 2. Installed tab checkboxes, selected count chip, footer batch hints, and narrow 60x20 bounds
    for (const [colorMode, iconMode, expectMark] of [
      [true, 'unicode', '[✓]'],
      [false, 'unicode', '[✓]'],
      [false, 'ascii', '[*]'],
    ]) {
      setColorEnabled(colorMode);
      setIconMode(iconMode);
      st.tab = 0;
      for (const [cols, rows] of [
        [60, 20],
        [110, 26],
      ]) {
        const frame = renderFrame(st, cols, rows);
        const plain = stripAnsi(frame);
        assert.ok(plain.includes(expectMark), `Installed must render ${expectMark} (${iconMode}, ${cols}x${rows})`);
        assert.ok(plain.includes('2 selected'), `Installed rightTitle must show 2 selected (${cols}x${rows})`);
        // #754: at 60 cols the footer uses compact labels so all five items fit (`u sel (2)`).
        const batchVerb = cols >= 80 ? 'update selected (2)' : 'sel (2)';
        assert.ok(plain.includes(batchVerb), `Installed footer must show ${batchVerb} (${cols}x${rows})`);
        for (const line of frame.split('\n')) {
          assert.ok(
            visibleLength(line) <= cols,
            `Installed batch row overflowed ${cols} cols (${iconMode}, color=${colorMode})`
          );
        }
      }
    }

    // Toggle one off -> remaining 1 selected, then test Discover batch selection
    assert.equal(toggleBatchSelectItem(st, 'installed', instCodex), false);
    assert.deepEqual(getSelectedBatchItems(st, 'installed').map((x) => x.id), ['claude']);

    setColorEnabled(true);
    setIconMode('unicode');
    toggleBatchSelectItem(st, 'discover', discA);
    toggleBatchSelectItem(st, 'discover', discB);
    assert.deepEqual(getSelectedBatchItems(st, 'discover').map((x) => x.id), ['claude', 'aider']);
    st.tab = 1;
    const discFrame = renderFrame(st, 108, 24);
    const discPlain = stripAnsi(discFrame);
    assert.ok(discPlain.includes('[✓]'), 'Discover selected rows render [✓]');
    assert.ok(discPlain.includes('2 selected'), 'Discover rightTitle shows 2 selected');
    assert.ok(discPlain.includes('install selected (2)'), 'Discover footer shows install selected (2)');
    for (const line of discFrame.split('\n')) assert.ok(visibleLength(line) <= 108);

    clearBatchSelection(st);
    assert.equal(st.batchSelected.size, 0);
    assert.equal(getSelectedBatchItems(st, 'installed').length, 0);
    assert.equal(getSelectedBatchItems(st, 'discover').length, 0);

    // 3. renderProgressBar exact cell width across Unicode, ASCII, NO_COLOR, and clamped bounds
    for (const [colorMode, iconMode, expectedChars] of [
      [true, 'unicode', /^[━╸─]+$/],
      [false, 'unicode', /^[━╸─]+$/],
      [false, 'ascii', /^[=>-]+$/],
    ]) {
      setColorEnabled(colorMode);
      setIconMode(iconMode);
      for (const cur of [-10, 0, 25, 50, 75, 100, 180]) {
        const bar = renderProgressBar(cur, 100, 16);
        assert.equal(visibleLength(bar), 16, `progress bar width must be exact 16 (cur=${cur}, ${iconMode})`);
        assert.match(stripAnsi(bar), expectedChars, `progress bar glyphs must match mode (${iconMode})`);
        if (!colorMode) {
          assert.equal(/\x1b\[/.test(bar), false, 'NO_COLOR progress bar must emit zero ANSI escapes');
        }
      }
    }

    // 4. renderLogModal batch determinate progress bar + OSC 9;4 lockstep parity
    const now = Date.now();
    const runningBatchModal = {
      title: 'Update Selected (4)',
      lines: ['=== [2/4] Updating OpenAI Codex ===', 'Downloading package…'],
      running: true,
      done: false,
      ok: false,
      cancelled: false,
      startedAt: now - 1500,
      lastOutputAt: now,
      follow: true,
      scrollOffset: 0,
      progressPct: 25,
      batch: {
        current: 2,
        total: 4,
        completed: 1,
        succeeded: 1,
        failed: 0,
        currentLabel: 'Updating OpenAI Codex',
      },
    };
    assert.equal(
      buildTerminalProgressSequence(createInitialTuiState({ modal: runningBatchModal })),
      '\x1b]9;4;1;25\x07',
      'OSC 9;4 progress advances in lockstep with modal progressPct'
    );

    for (const [colorMode, iconMode] of [
      [true, 'unicode'],
      [false, 'ascii'],
    ]) {
      setColorEnabled(colorMode);
      setIconMode(iconMode);
      const modalLines = renderLogModal(runningBatchModal, 84, 18, 0);
      assert.equal(modalLines.length, 18);
      for (const line of modalLines) {
        assert.equal(visibleLength(line), 84, `batch renderLogModal line must be exact width 84 (${iconMode})`);
      }
      const plain = stripAnsi(modalLines.join('\n'));
      assert.ok(plain.includes('2/4 (25%)'), `batch modal must display determinate progress (${iconMode})`);
      assert.ok(plain.includes('Updating OpenAI Codex'), 'batch modal displays currentLabel');
    }

    // Completed batch modal summary bar
    setColorEnabled(true);
    setIconMode('unicode');
    const doneBatchModal = {
      ...runningBatchModal,
      running: false,
      done: true,
      ok: false,
      progressPct: 100,
      finalElapsed: '8.4',
      batch: { current: 4, total: 4, completed: 4, succeeded: 3, failed: 1, currentLabel: 'Done' },
    };
    const doneLines = renderLogModal(doneBatchModal, 84, 18, 0);
    const donePlain = stripAnsi(doneLines.join('\n'));
    assert.ok(donePlain.includes('4/4'), 'completed batch header shows total count');
    assert.ok(donePlain.includes('3 ok'), 'completed batch header shows succeeded count');
    assert.ok(donePlain.includes('1 failed'), 'completed batch header shows failed count');
    for (const line of doneLines) assert.equal(visibleLength(line), 84);
  } finally {
    setColorEnabled(prevColor);
    setIconMode(prevIcon);
    setTheme(prevTheme);
  }
});
