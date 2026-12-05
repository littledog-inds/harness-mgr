import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { readPeArch, readElfArch, readShebangRuntime, evaluateArchMatch } from '../src/arch.js';
import { compareSemver, formatStars } from '../src/versions.js';
import { codePointDisplayWidth, graphemeDisplayWidth, visibleLength, truncateVisible, padRight, wrapText, sanitizeText, setIconMode, renderBox, setTheme, getTheme, listThemes } from '../src/ansi.js';
import { getEffectiveCatalog } from '../src/catalog.js';
import { buildDiscoverCatalog, applyDiscoverCategoryLimit } from '../src/discover.js';
import { buildDynamicProcessRegistry } from '../src/processes.js';
import { getAppVersion } from '../src/self-update.js';
import { validateRegistryPayload, isRecentlyAdded, loadBundledRegistry, refreshRemoteRegistry } from '../src/registry.js';
import { cleanLeftoverArtifacts, buildSafeCmdBatchArgs } from '../src/updater.js';
import { parseTomlMcpServers, parseYamlMcpServers, parseSkillFrontmatter, sanitizeDisplayUrl, scanLsps } from '../src/ecosystem.js';
import { createInputDemuxer, renderFrame, getInstalledUnifiedList } from '../src/tui.js';
import { pruneHarnessCache } from '../src/sessions.js';
import { parseVersionString, resolveUpdateAction } from '../src/scanner.js';
import { IS_WIN } from '../src/platform.js';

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
  const isoConfigDir = path.join(isoTmp, 'config', 'harness-manager');
  const isoLocalCfgDir = path.join(isoTmp, 'localappdata', 'harness-manager');
  // Point isolated test config at an unreachable local HTTPS endpoint so CLI tests never query live GitHub
  // or trigger any remote-registry install even if live registry.json changes.
  for (const d of [isoConfigDir, isoLocalCfgDir]) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify({ registryUrl: 'https://127.0.0.1:1/registry.json' }), 'utf8');
  }
  const isoEnv = {
    ...process.env,
    LOCALAPPDATA: path.join(isoTmp, 'localappdata'),
    APPDATA: path.join(isoTmp, 'appdata'),
    XDG_CONFIG_HOME: path.join(isoTmp, 'config'),
    XDG_CACHE_HOME: path.join(isoTmp, 'cache'),
  };
  try {
    const verOut = execFileSync(process.execPath, [HM_BIN, '--version'], { encoding: 'utf8', env: isoEnv }).trim();
    assert.equal(verOut, `hm v${getAppVersion()}`);

    assert.throws(
      () => execFileSync(process.execPath, [HM_BIN, 'clean', '--theme', '--help'], { stdio: 'pipe', env: isoEnv }),
      (err) => err.status === 1
    );

    assert.throws(
      () => execFileSync(process.execPath, [HM_BIN, 'discover', '--limit', '--help'], { stdio: 'pipe', env: isoEnv }),
      (err) => err.status === 1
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
