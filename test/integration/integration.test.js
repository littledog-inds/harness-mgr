import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { IS_WIN } from '../../src/platform.js';
import {
  getBinaryFileSignature,
  applyCachedProbeFallback,
} from '../../src/scanner.js';
import {
  readVersionCache,
  writeVersionCache,
  getCachedInstalledVersion,
  recordInstalledVersionCache,
  hydrateHarnessesFromVersionCache,
  checkLatestVersions,
} from '../../src/versions.js';
import {
  DEFAULT_CONFIG,
  getConfigPath,
  configFileExists,
  loadConfig,
  saveConfigSafe,
  resolveEffectiveUi,
} from '../../src/config.js';
import {
  DEFAULT_THEME_ID,
  loadCustomThemes,
  reloadThemes,
  listThemes,
} from '../../src/themes.js';
import {
  setTheme,
  getTheme,
  setColorEnabled,
  setIconMode,
  visibleLength,
  stripAnsi,
} from '../../src/ansi.js';
import {
  createSettingsModalState,
  getVisibleSettingsRows,
  handleSettingsModalKey,
  buildSettingsModal,
} from '../../src/tui/settings.js';
import {
  determineWelcomeMode,
  createWelcomeModalState,
  handleWelcomeModalKey,
  buildWelcomeModal,
} from '../../src/tui/welcome.js';
import {
  parseTomlMcpServers,
  parseYamlMcpServers,
  parseSkillFrontmatter,
  scanEcosystem,
} from '../../src/ecosystem.js';
import {
  validateConfigSyntax,
  runDoctorDiagnostics,
  buildDoctorReport,
} from '../../src/doctor.js';
import {
  buildDoctorMasterPanel,
  buildDoctorInspectorPanel,
  getDoctorDisplayItems,
} from '../../src/tui/doctor.js';
import {
  buildEcosystemMasterPanel,
  buildEcosystemInspectorPanel,
  getEcosystemItems,
} from '../../src/tui/ecosystem.js';
import {
  loadBundledRegistry,
  writeCachedRemoteRegistry,
  readCachedRemoteRegistry,
  diffRegistries,
  getActiveRegistry,
} from '../../src/registry.js';
import { buildDiscoverCatalog } from '../../src/discover.js';
import {
  createInitialTuiState,
  renderFrame,
  getVisibleTabs,
  getListForTab,
  toggleBatchSelectItem,
  recordNoticeEntry,
  dismissActiveModal,
} from '../../src/tui.js';
import { createCommandPaletteState } from '../../src/tui/palette.js';
import { rmTemp } from '../helpers/rm-temp.js';

// ── Shared Sandbox & Linear Assertion Helpers ────────────────────────────────

function withTempDir(prefix, fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(tmp);
  } finally {
    rmTemp(tmp);
  }
}

async function withTempDirAsync(prefix, fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(tmp);
  } finally {
    rmTemp(tmp);
  }
}

function writeFileFresh(filePath, content, mode = undefined) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: 'utf8', ...(mode !== undefined ? { mode } : {}) });
}

/**
 * Linear O(n) ANSI SGR parser (zero regexes) that detects any foreground/background
 * color SGR parameter (30-39, 40-49, 90-97, 100-107). Structural non-color attributes
 * like bold (1), underline (4), reverse (7), and resets (0, 22, 24, 27) are allowed.
 */
function hasAnsiColorSgr(text) {
  const s = String(text ?? '');
  const n = s.length;
  let i = 0;

  while (i < n) {
    if (s.charCodeAt(i) === 0x1b && i + 1 < n && s.charCodeAt(i + 1) === 0x5b) {
      let j = i + 2;
      while (j < n) {
        const code = s.charCodeAt(j);
        if ((code >= 0x30 && code <= 0x39) || code === 0x3b) {
          j++;
          continue;
        }
        break;
      }
      if (j < n && s.charCodeAt(j) === 0x6d) {
        // Complete CSI ... m SGR sequence
        const paramsStr = s.slice(i + 2, j);
        if (paramsStr.length > 0) {
          const parts = paramsStr.split(';');
          for (let p = 0; p < parts.length; p++) {
            const raw = parts[p];
            if (!raw) continue;
            const val = Number.parseInt(raw, 10);
            if (!Number.isFinite(val)) continue;
            if (
              (val >= 30 && val <= 39) ||
              (val >= 40 && val <= 49) ||
              (val >= 90 && val <= 97) ||
              (val >= 100 && val <= 107)
            ) {
              return true;
            }
          }
        }
        i = j + 1;
        continue;
      }
    }
    i++;
  }
  return false;
}

/**
 * Linear O(n) detector for Unicode Box Drawing characters (U+2500..U+257F).
 */
function hasUnicodeBoxChars(text) {
  const s = String(text ?? '');
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0x2500 && code <= 0x257f) {
      return true;
    }
  }
  return false;
}

/**
 * Linear O(n) detector for OSC 9;4 (taskbar progress) and OSC 0 (window title) escapes.
 */
function hasTerminalOscEscape(text) {
  const s = String(text ?? '');
  return s.includes('\x1b]9;4') || s.includes('\x1b]0;');
}

function assertFrameBoundsAndModes(frame, W, H, { noColor = false, ascii = false, label = '' } = {}) {
  assert.equal(typeof frame, 'string', `${label}: frame must be a string`);
  const lines = frame.split('\n');
  assert.ok(lines.length > 0 && lines.length <= H, `${label}: expected 1..${H} lines, got ${lines.length}`);
  for (let idx = 0; idx < lines.length; idx++) {
    const vis = visibleLength(lines[idx]);
    assert.ok(vis <= W, `${label} line ${idx + 1}: visibleLength ${vis} exceeds viewport width ${W}`);
  }
  if (noColor) {
    assert.equal(hasAnsiColorSgr(frame), false, `${label}: NO_COLOR frame leaked ANSI color SGR codes`);
  }
  if (ascii) {
    assert.equal(hasUnicodeBoxChars(frame), false, `${label}: ASCII frame leaked Unicode box-drawing chars`);
  }
  assert.equal(hasTerminalOscEscape(frame), false, `${label}: pure renderFrame must not emit OSC 9;4 or OSC 0`);
}

function todayIsoDate() {
  return new Date().toISOString().slice(0, 10);
}

// ── Suite 1: Version Cache + Scanner + Latest Version Check Integration ─────

test('Integration 1: Version Cache + Scanner + Latest Version Check end-to-end', async () => {
  await withTempDirAsync('hm-int-versions-', async (tmp) => {
    const cacheDir = path.join(tmp, 'cache');
    const binDir = path.join(tmp, 'bin');
    const binName = IS_WIN ? 'demo-agent.exe' : 'demo-agent';
    const binPath = path.join(binDir, binName);
    writeFileFresh(binPath, '#!/bin/sh\necho 1.2.0\n', 0o755);

    // 1. Compute binary signature & persist installed version cache
    const sig1 = getBinaryFileSignature(binPath);
    assert.ok(sig1, 'Expected valid binary file signature');
    assert.equal(sig1.activePath, binPath);
    assert.ok(sig1.sizeBytes > 0);
    assert.ok(sig1.mtimeMs > 0);

    const makeHarness = (overrides = {}) => ({
      id: 'demo-agent',
      name: 'Demo Agent',
      installed: true,
      installedVersion: '1.2.0',
      latestVersion: null,
      updateStatus: null,
      activePath: binPath,
      binaryMtimeMs: sig1.mtimeMs,
      binarySizeBytes: sig1.sizeBytes,
      latestSource: { type: 'npm', pkg: '@demo/agent' },
      githubRepo: 'demo-org/demo-agent',
      health: 'ok',
      inPath: true,
      ...overrides,
    });

    const initialHarness = makeHarness();
    recordInstalledVersionCache([initialHarness], { cacheDir, now: 1_700_000_000_000 });

    const persisted = readVersionCache({ cacheDir });
    assert.equal(persisted.installedById['demo-agent']?.installedVersion, '1.2.0');
    assert.equal(persisted.installedById['demo-agent']?.mtimeMs, sig1.mtimeMs);
    assert.equal(persisted.installedById['demo-agent']?.sizeBytes, sig1.sizeBytes);

    // 2. Check latest versions with DI fetchJson -> persists latestVersion & stars
    let fetchCalls = 0;
    const liveHarness = makeHarness();
    await checkLatestVersions([liveHarness], {
      cacheDir,
      fetchJson: async (url) => {
        fetchCalls++;
        const parsed = new URL(url);
        if (parsed.hostname === 'registry.npmjs.org') return { version: '1.5.0' };
        if (parsed.hostname === 'api.github.com' && parsed.pathname.startsWith('/repos/')) return { stargazers_count: 4200 };
        return null;
      },
    });
    assert.equal(fetchCalls, 2);
    assert.equal(liveHarness.latestVersion, '1.5.0');
    assert.equal(liveHarness.updateStatus, 'outdated');
    assert.equal(liveHarness.stars, 4200);

    // 3. Hydrate cold-start harness purely from disk cache
    const coldHarness = makeHarness({
      installedVersion: null,
      latestVersion: null,
      updateStatus: null,
      stars: null,
    });
    hydrateHarnessesFromVersionCache([coldHarness], { cacheDir });
    assert.equal(coldHarness.installedVersion, '1.2.0');
    assert.equal(coldHarness.fromVersionCache, true);
    assert.equal(coldHarness.latestVersion, '1.5.0');
    assert.equal(coldHarness.updateStatus, 'outdated');
    assert.equal(coldHarness.stars, 4200);

    // 4. TTL hit: checkLatestVersions without force does not hit network
    let ttlCalls = 0;
    const ttlHarness = makeHarness();
    await checkLatestVersions([ttlHarness], {
      cacheDir,
      fetchJson: async () => {
        ttlCalls++;
        return { version: '9.9.9', stargazers_count: 99999 };
      },
    });
    assert.equal(ttlCalls, 0, 'Expected TTL hit with zero fetchJson calls');
    assert.equal(ttlHarness.latestVersion, '1.5.0');
    assert.equal(ttlHarness.stars, 4200);

    // 5. Offline fallback after TTL expiry retains cached latestVersion
    const expiredCache = readVersionCache({ cacheDir });
    expiredCache['npm:@demo/agent'].ts = Date.now() - 20 * 60 * 1000;
    assert.equal(writeVersionCache(expiredCache, { cacheDir }), true);

    let offlineCalls = 0;
    const offlineHarness = makeHarness({ latestVersion: null });
    await checkLatestVersions([offlineHarness], {
      cacheDir,
      includeStars: false,
      fetchJson: async () => {
        offlineCalls++;
        return null;
      },
    });
    assert.equal(offlineCalls, 1);
    assert.equal(offlineHarness.latestVersion, '1.5.0', 'Offline fallback must preserve cached latestVersion');
    assert.equal(offlineHarness.updateStatus, 'outdated');

    // 6. force: true overwrites cached version and stars
    let forceCalls = 0;
    const forcedHarness = makeHarness();
    await checkLatestVersions([forcedHarness], {
      cacheDir,
      force: true,
      fetchJson: async (url) => {
        forceCalls++;
        const parsed = new URL(url);
        if (parsed.hostname === 'registry.npmjs.org') return { version: '2.0.0' };
        if (parsed.hostname === 'api.github.com' && parsed.pathname.startsWith('/repos/')) return { stargazers_count: 5500 };
        return null;
      },
    });
    assert.equal(forceCalls, 2);
    assert.equal(forcedHarness.latestVersion, '2.0.0');
    assert.equal(forcedHarness.stars, 5500);
    assert.equal(readVersionCache({ cacheDir })['npm:@demo/agent']?.version, '2.0.0');

    // 7. Timed-out probe fallback retains cached version when signature matches, rejects needs-repair
    const cachedEntry = getCachedInstalledVersion('demo-agent', sig1, { cacheDir });
    assert.ok(cachedEntry);
    assert.equal(cachedEntry.installedVersion, '1.2.0');

    const timeoutProbe = applyCachedProbeFallback(
      { version: 'timeout', timedOut: true, health: 'warn', healthNote: '--version timed out' },
      cachedEntry,
      sig1
    );
    assert.equal(timeoutProbe.version, '1.2.0');
    assert.equal(timeoutProbe.fromVersionCache, true);
    assert.equal(timeoutProbe.health, 'ok');
    assert.equal(timeoutProbe.healthNote, null);

    const repairProbe = applyCachedProbeFallback(
      { version: 'unknown', timedOut: true, health: 'needs-repair', healthNote: 'run repair' },
      cachedEntry,
      sig1
    );
    assert.equal(repairProbe.health, 'needs-repair');
    assert.equal(repairProbe.version, 'unknown');
    assert.notEqual(repairProbe.fromVersionCache, true);

    // 8. Modify binary size & mtime -> cache invalidation + fallback miss
    fs.writeFileSync(binPath, '#!/bin/sh\necho 1.3.0-updated-binary-payload\n', 'utf8');
    const bumpedTime = new Date(Date.now() + 10_000);
    fs.utimesSync(binPath, bumpedTime, bumpedTime);
    const sig2 = getBinaryFileSignature(binPath);
    assert.ok(sig2);
    assert.notEqual(sig2.sizeBytes, sig1.sizeBytes);

    assert.equal(getCachedInstalledVersion('demo-agent', sig2, { cacheDir }), null);

    const modifiedHarness = makeHarness({
      installedVersion: null,
      latestVersion: null,
      binaryMtimeMs: sig2.mtimeMs,
      binarySizeBytes: sig2.sizeBytes,
    });
    hydrateHarnessesFromVersionCache([modifiedHarness], { cacheDir });
    assert.equal(modifiedHarness.installedVersion, null, 'Modified binary must invalidate cached installedVersion');
    assert.equal(modifiedHarness.latestVersion, '2.0.0', 'Latest source cache still hydrates cleanly');

    const mismatchedProbe = applyCachedProbeFallback(
      { version: 'timeout', timedOut: true, health: 'warn', healthNote: '--version timed out' },
      cachedEntry,
      sig2
    );
    assert.equal(mismatchedProbe.version, 'timeout');

    // 9. Recording a needs-repair harness purges stale healthy binary signature while keeping latestVersion
    recordInstalledVersionCache(
      [makeHarness({ health: 'needs-repair', updateStatus: 'needs-repair' })],
      { cacheDir }
    );
    const afterRepair = readVersionCache({ cacheDir });
    assert.equal(afterRepair.installedById['demo-agent']?.installedVersion, null);
    assert.equal(afterRepair.installedById['demo-agent']?.latestVersion, '2.0.0');
  });
});

// ── Suite 2: Config + Effective UI + Custom Themes + Welcome/Preferences ────

test('Integration 2: Config + Effective UI + Custom Themes + Welcome/Preferences end-to-end', () => {
  withTempDir('hm-int-config-', (tmp) => {
    const configDir = path.join(tmp, 'config');
    const themesDir = path.join(configDir, 'themes');
    const emptyThemesDir = path.join(tmp, 'empty-themes');
    fs.mkdirSync(emptyThemesDir, { recursive: true });

    try {
      reloadThemes({ themesDir: emptyThemesDir });
      setTheme(DEFAULT_THEME_ID);
      assert.equal(listThemes().some((t) => t.custom), false, 'Isolated theme registry must start without user custom themes');
      // 1. Config persistence & reload + effective UI transitions
      assert.equal(configFileExists({ configDir }), false);

      const saved1 = saveConfigSafe(
        {
          viewMode: 'simple',
          density: 'comfortable',
          icons: 'unicode',
          reducedMotion: false,
        },
        { configDir }
      );
      assert.equal(saved1.ok, true);
      assert.equal(saved1.path, getConfigPath({ configDir }));
      assert.equal(configFileExists({ configDir }), true);

      const loaded1 = loadConfig({ configDir });
      assert.equal(loaded1.viewMode, 'simple');
      assert.equal(loaded1.density, 'comfortable');
      assert.equal(loaded1.icons, 'unicode');
      assert.equal(loaded1.reducedMotion, false);

      const uiSimple = resolveEffectiveUi(loaded1);
      assert.equal(uiSimple.viewMode, 'simple');
      assert.equal(uiSimple.inspectorMode, 'popup');
      assert.equal(uiSimple.showRamChip, false);
      assert.equal(uiSimple.showDoctorChip, false);
      assert.deepEqual(uiSimple.visibleTabIds, ['installed', 'discover']);
      assert.equal(uiSimple.asciiMode, false);

      // Toggle to full + compact + ascii + reducedMotion
      const saved2 = saveConfigSafe(
        {
          viewMode: 'full',
          density: 'compact',
          icons: 'ascii',
          reducedMotion: true,
        },
        { configDir }
      );
      assert.equal(saved2.ok, true);

      const loaded2 = loadConfig({ configDir });
      const uiFull = resolveEffectiveUi(loaded2);
      assert.equal(uiFull.viewMode, 'full');
      assert.equal(uiFull.inspectorMode, 'split');
      assert.equal(uiFull.showRamChip, true);
      assert.equal(uiFull.showDoctorChip, true);
      assert.equal(uiFull.showWslChip, true);
      assert.equal(uiFull.showThemeHint, true);
      assert.deepEqual(uiFull.visibleTabIds, ['installed', 'discover', 'doctor', 'ecosystem']);
      assert.equal(uiFull.density, 'compact');
      assert.equal(uiFull.reducedMotion, true);
      assert.equal(uiFull.asciiMode, true);

      // Toggle back to simple and verify CLI session override takes precedence
      const saved3 = saveConfigSafe({ viewMode: 'simple' }, { configDir });
      assert.equal(saved3.ok, true);
      const uiOverride = resolveEffectiveUi(loadConfig({ configDir }), { viewMode: 'full' });
      assert.equal(uiOverride.viewMode, 'full');
      assert.equal(uiOverride.isCliViewOverride, true);

      // 2. Custom themes (valid + invalid JSON) + theme switch & clean restore
      writeFileFresh(
        path.join(themesDir, 'solar-amber.json'),
        JSON.stringify({
          id: 'solar-amber',
          name: 'Solar Amber',
          mode: 'dark',
          description: 'Warm amber integration test theme',
          palette: {
            accent: '#ffaa33',
            accent2: [120, 180, 240],
            ok: '#66cc88',
            warn: '#ffcc44',
            err: '#ee6677',
            info: '#66aaff',
            text: '#e6ebf2',
          },
        })
      );
      writeFileFresh(path.join(themesDir, 'broken-theme.json'), '{ "id": "broken", "palette": ');

      const loadedThemes = loadCustomThemes({ themesDir });
      assert.equal(loadedThemes.themes.length, 1);
      assert.equal(loadedThemes.themes[0].id, 'solar-amber');
      assert.equal(loadedThemes.themes[0].custom, true);
      assert.deepEqual(loadedThemes.themes[0].palette.accent, [255, 170, 51]);
      assert.ok(loadedThemes.warnings.length >= 1, 'Expected warning for invalid custom theme JSON');

      const reloaded = reloadThemes({ themesDir });
      assert.ok(reloaded.themes.some((t) => t.id === 'solar-amber'));

      setTheme('solar-amber');
      assert.equal(getTheme().id, 'solar-amber');

      setTheme(DEFAULT_THEME_ID);
      assert.equal(getTheme().id, DEFAULT_THEME_ID);

      // 3. Preferences modal: create -> '/' search -> key handling -> save patch -> render
      const currentCfg = loadConfig({ configDir });
      const sm = createSettingsModalState(currentCfg, [
        { id: 'claude', name: 'Claude Code', installed: true, installedVersion: '1.0.20' },
      ]);
      const savedPatches = [];
      const notices = [];
      const callbacks = {
        onSavePatch: (patch) => {
          savedPatches.push(patch);
          const res = saveConfigSafe(patch, { configDir });
          assert.equal(res.ok, true);
        },
        onNotice: (level, text) => notices.push({ level, text }),
      };

      assert.equal(handleSettingsModalKey(sm, '/', { name: '/' }, callbacks), true);
      assert.equal(sm.searchMode, true);
      for (const ch of 'density') {
        assert.equal(handleSettingsModalKey(sm, ch, { name: ch }, callbacks), true);
      }
      assert.equal(sm.searchQuery, 'density');

      const matchedRows = getVisibleSettingsRows(sm, getTheme().name);
      assert.ok(matchedRows.length >= 1);
      assert.equal(matchedRows[0].key, 'density');

      // Exit search typing mode -> toggle density value -> persists to disk
      assert.equal(handleSettingsModalKey(sm, '\r', { name: 'return' }, callbacks), true);
      assert.equal(sm.searchMode, false);
      assert.equal(handleSettingsModalKey(sm, '\r', { name: 'return' }, callbacks), true);
      assert.equal(savedPatches.length, 1);
      assert.equal(savedPatches[0].density, 'comfortable');
      assert.equal(loadConfig({ configDir }).density, 'comfortable');
      assert.ok(notices.some((n) => n.level === 'ok' && n.text.includes('Row Density')));

      const settingsView = buildSettingsModal(sm, 96, 26, getTheme().name);
      assert.ok(settingsView.lines.length > 0 && settingsView.lines.length <= 26);
      for (const line of settingsView.lines) {
        assert.ok(visibleLength(line) <= 96);
      }
      const settingsPlain = stripAnsi(settingsView.lines.join('\n'));
      assert.ok(settingsPlain.includes('Preferences'));
      assert.ok(settingsPlain.includes('Row Density'));

      // 4. Welcome / What's New modal lifecycle
      assert.equal(
        determineWelcomeMode({
          config: DEFAULT_CONFIG,
          configExisted: false,
          currentVersion: '2.4.0',
          isInteractive: true,
        }),
        'first-run'
      );
      assert.equal(
        determineWelcomeMode({
          config: { ...currentCfg, showWhatsNew: true, lastSeenVersion: '2.3.0' },
          configExisted: true,
          currentVersion: '2.4.0',
          isInteractive: true,
        }),
        'whats-new'
      );
      assert.equal(
        determineWelcomeMode({
          config: { ...currentCfg, showWhatsNew: true, lastSeenVersion: '2.4.0' },
          configExisted: true,
          currentVersion: '2.4.0',
          isInteractive: true,
        }),
        null
      );
      assert.equal(
        determineWelcomeMode({
          config: DEFAULT_CONFIG,
          configExisted: false,
          currentVersion: '2.4.0',
          isInteractive: true,
          isCi: true,
        }),
        null
      );

      const wm = createWelcomeModalState({
        mode: 'first-run',
        config: loadConfig({ configDir }),
        whatsNew: {
          version: '2.4.0',
          date: '2026-04-01',
          items: [
            { category: 'Added', text: 'Dedicated end-to-end integration test suite.' },
            { category: 'Changed', text: 'Simple View keeps startup chrome focused and clean.' },
          ],
        },
      });
      let completedPatch = null;
      assert.equal(
        handleWelcomeModalKey(wm, undefined, { name: 'right' }, { onComplete: (p) => { completedPatch = p; } }),
        true
      );
      assert.equal(wm.draftViewMode, 'full');
      assert.equal(
        handleWelcomeModalKey(wm, '\r', { name: 'return' }, { onComplete: (p) => { completedPatch = p; } }),
        true
      );
      assert.deepEqual(completedPatch, { viewMode: 'full' });

      const welcomeMeta = { maxScroll: 0 };
      const welcomeLines = buildWelcomeModal(wm, 84, 24, welcomeMeta);
      assert.ok(welcomeLines.length > 0 && welcomeLines.length <= 24);
      for (const line of welcomeLines) {
        assert.ok(visibleLength(line) <= 84);
      }
      const welcomePlain = stripAnsi(welcomeLines.join('\n'));
      assert.ok(welcomePlain.includes('Welcome to Harness Manager v2.4.0'));
      assert.ok(welcomePlain.includes('Dedicated end-to-end integration test suite.'));
    } finally {
      reloadThemes({ themesDir: emptyThemesDir });
      setTheme(DEFAULT_THEME_ID);
      setIconMode('unicode');
      setColorEnabled(null);
    }
  });
});

// ── Suite 3: Ecosystem + Doctor + Redacted Report Integration ───────────────

test('Integration 3: Ecosystem + Doctor + Redacted Report + Panel rendering end-to-end', () => {
  withTempDir('hm-int-doctor-eco-', (tmp) => {
    const homeDir = path.join(tmp, 'home');
    const localAppDataDir = path.join(homeDir, 'AppData', 'Local');
    const appDataDir = path.join(homeDir, 'AppData', 'Roaming');
    const workDir = path.join(tmp, 'workspace');
    const binDir = path.join(tmp, 'bin');

    // Assemble synthetic secret fixtures dynamically so gitleaks never flags source literals
    const syntheticSkSecret = ['sk', 'secret', 'token', '1234567890'].join('-');
    const syntheticBearerHeader = ['Authorization:', 'Bearer', 'supersecret'].join(' ');

    // Synthetic executable in isolated binDir so valid MCP resolves cleanly
    const validMcpBin = path.join(binDir, IS_WIN ? 'ok-mcp.exe' : 'ok-mcp');
    writeFileFresh(validMcpBin, '#!/bin/sh\nexit 0\n', 0o755);

    // 1. Valid JSON MCP config (.claude.json): 1 healthy MCP + 1 broken MCP
    writeFileFresh(
      path.join(homeDir, '.claude.json'),
      JSON.stringify(
        {
          mcpServers: {
            context7: { command: 'ok-mcp', args: ['--stdio'] },
            brokenTool: { command: 'nonexistent-mcp-binary-xyz' },
          },
        },
        null,
        2
      )
    );

    // 2. Valid TOML MCP config (.codex/config.toml)
    const tomlContent = [
      'model = "gpt-5"',
      '[mcp_servers.codex_fs]',
      'command = "ok-mcp"',
      'transport = "stdio"',
    ].join('\n');
    writeFileFresh(path.join(homeDir, '.codex', 'config.toml'), tomlContent);

    // 3. Valid YAML MCP config (hermes config.yaml)
    const yamlContent = [
      'provider: anthropic',
      'mcp_servers:',
      '  hermes_web:',
      '    url: "https://mcp.example.com/sse"',
      '    transport: sse',
    ].join('\n');
    const hermesHome = IS_WIN ? path.join(localAppDataDir, 'hermes') : path.join(homeDir, '.hermes');
    writeFileFresh(path.join(hermesHome, 'config.yaml'), yamlContent);
    if (IS_WIN) {
      writeFileFresh(path.join(homeDir, '.hermes', 'config.yaml'), yamlContent);
    }

    // 4. Intentionally malformed JSON config (.cursor/mcp.json)
    writeFileFresh(path.join(homeDir, '.cursor', 'mcp.json'), '{\n  "mcpServers": {\n    "broken": \n');

    // 5. Secret-bearing config (.gemini/settings.json valid + .claude/settings.json malformed with secret)
    writeFileFresh(
      path.join(homeDir, '.gemini', 'settings.json'),
      JSON.stringify({
        apiKey: syntheticSkSecret,
        headers: syntheticBearerHeader,
      })
    );
    writeFileFresh(
      path.join(homeDir, '.claude', 'settings.json'),
      `{\n  "token": "${syntheticSkSecret}"\n  "header": "${syntheticBearerHeader}"\n`
    );

    // 6. SKILL.md with YAML frontmatter
    const skillMd = [
      '---',
      'name: integration-skill',
      'description: Verifies skill frontmatter parsing and ecosystem discovery.',
      '---',
      '# Integration Skill',
    ].join('\n');
    writeFileFresh(path.join(homeDir, '.agents', 'skills', 'integration-skill', 'SKILL.md'), skillMd);

    // 7. Project CLAUDE.md rule file
    writeFileFresh(path.join(workDir, 'CLAUDE.md'), '# Project Rules\nAlways keep tests isolated.\n');

    // 8. Synthetic stale lockfile inside trusted harness-owned dir & oversized cache dir + artifact
    const staleLockPath = path.join(homeDir, '.hermes', 'update.lock');
    writeFileFresh(staleLockPath, 'pid=99999\n');

    const bloatCacheDir = path.join(homeDir, '.claude', 'cache');
    const bloatBlobPath = path.join(bloatCacheDir, 'oversized.bin');
    writeFileFresh(bloatBlobPath, 'x'.repeat(4096));

    const artifactPath = path.join(tmp, 'claude.exe.old');
    writeFileFresh(artifactPath, 'old-binary-backup-payload');

    // Direct parser assertions
    const parsedToml = parseTomlMcpServers(tomlContent);
    assert.equal(parsedToml.length, 1);
    assert.equal(parsedToml[0].name, 'codex_fs');
    assert.equal(parsedToml[0].command, 'ok-mcp');

    const parsedYaml = parseYamlMcpServers(yamlContent);
    assert.equal(parsedYaml.length, 1);
    assert.equal(parsedYaml[0].name, 'hermes_web');
    assert.equal(parsedYaml[0].transport, 'sse');

    const parsedSkill = parseSkillFrontmatter(skillMd, 'fallback');
    assert.equal(parsedSkill.name, 'integration-skill');
    assert.equal(parsedSkill.description, 'Verifies skill frontmatter parsing and ecosystem discovery.');

    // End-to-end config syntax validation (zero secret leaks in error messages)
    const syntaxResults = validateConfigSyntax({ homeDir, localAppDataDir });
    const cursorCfg = syntaxResults.find((r) => r.harness === 'cursor' && r.filePath.endsWith('mcp.json'));
    const claudeSettingsCfg = syntaxResults.find((r) => r.harness === 'claude' && r.filePath.endsWith('settings.json'));
    const codexCfg = syntaxResults.find((r) => r.harness === 'codex');
    const hermesCfg = syntaxResults.find((r) => r.harness === 'hermes');
    const geminiCfg = syntaxResults.find((r) => r.harness === 'gemini');

    assert.equal(cursorCfg?.valid, false);
    assert.equal(claudeSettingsCfg?.valid, false);
    assert.equal(codexCfg?.valid, true);
    assert.equal(hermesCfg?.valid, true);
    assert.equal(geminiCfg?.valid, true);
    for (const r of syntaxResults) {
      assert.equal(String(r.errorMessage || '').includes(syntheticSkSecret), false);
      assert.equal(String(r.errorMessage || '').includes('supersecret'), false);
    }

    // End-to-end ecosystem scan inside temp sandbox
    const harnesses = [
      {
        id: 'claude',
        name: 'Claude Code',
        installed: true,
        installedVersion: '1.2.3',
        source: 'native',
        arch: 'x64',
        inPath: true,
        health: 'ok',
        cacheBytes: 8192,
        diskBytes: 8192,
        cacheDirs: [bloatCacheDir],
      },
      {
        id: 'hermes',
        name: 'Hermes Agent',
        installed: true,
        installedVersion: '0.8.0',
        source: 'native',
        arch: 'x64',
        inPath: true,
        health: 'needs-repair',
        healthNote: `Repair needed (${syntheticSkSecret} / ${syntheticBearerHeader})`,
        staleLockPath,
      },
    ];

    const ecosystem = scanEcosystem({
      homeDir,
      cwd: workDir,
      localAppDataDir,
      appDataDir,
      pathEnv: binDir,
      installedHarnesses: harnesses,
    });
    assert.ok(ecosystem.mcpServers.some((m) => m.name === 'context7' && !m.broken));
    assert.ok(ecosystem.mcpServers.some((m) => m.name === 'brokenTool' && m.broken));
    assert.ok(ecosystem.mcpServers.some((m) => m.name === 'codex_fs'));
    assert.ok(ecosystem.mcpServers.some((m) => m.name === 'hermes_web'));
    assert.ok(ecosystem.skills.some((sk) => sk.name === 'integration-skill'));
    assert.ok(ecosystem.rules.some((r) => r.fileName === 'CLAUDE.md' && r.scope === 'workspace'));

    // End-to-end Doctor diagnostics
    const artifacts = [{ name: 'claude.exe.old', path: artifactPath, sizeBytes: 25, type: 'old-binary' }];
    const diagnostics = runDoctorDiagnostics({
      harnesses,
      artifacts,
      ecosystem,
      homeDir,
      localAppDataDir,
      pathEnv: binDir,
      env: {},
      cacheThresholdBytes: 1024,
    });

    const kinds = new Set(diagnostics.items.map((it) => it.kind));
    assert.ok(kinds.has('config-syntax'), 'Doctor must detect malformed JSON config');
    assert.ok(kinds.has('mcp-broken'), 'Doctor must detect broken MCP server');
    assert.ok(kinds.has('stale-lock'), 'Doctor must detect trusted stale lockfile');
    assert.ok(kinds.has('cache-bloat'), 'Doctor must detect cache bloat');
    assert.ok(kinds.has('artifact'), 'Doctor must include leftover artifact');
    assert.ok(diagnostics.summary.errors >= 3);
    assert.ok(diagnostics.summary.warnings >= 2);

    // Build redacted support report & verify zero secret leaks + home redaction
    const report = buildDoctorReport({
      appVersion: '2.4.0',
      homeDir,
      harnesses,
      diagnostics,
    });
    assert.ok(report.includes('# Harness Manager Diagnostic Report'));
    assert.ok(report.includes('## Config Syntax'));
    assert.ok(report.includes('## Diagnostic Checklist'));
    assert.equal(report.includes(syntheticSkSecret), false, 'Doctor report must NEVER leak sk-* token');
    assert.equal(report.includes('supersecret'), false, 'Doctor report must NEVER leak Bearer token');
    assert.ok(report.includes('[REDACTED]'), 'Defense-in-depth redaction must scrub secret patterns');
    assert.equal(report.includes(homeDir), false, 'Doctor report must redact homeDir prefix');

    // Render Doctor & Ecosystem master + inspector panels and verify exact bounds & scrollbars
    const state = createInitialTuiState({
      harnesses,
      artifacts,
      ecosystem,
      doctorDiagnostics: diagnostics,
    });

    const docItems = getDoctorDisplayItems(state);
    assert.ok(docItems.length >= 6, 'Expected enough doctor items to exercise scrollbar on compact panel');
    const docHitMap = {};
    const docMaster = buildDoctorMasterPanel({ ...state, selected: 0 }, 72, 10, docHitMap);
    assert.equal(docMaster.length, 10);
    for (const line of docMaster) {
      assert.equal(visibleLength(line), 72);
    }
    assert.ok(stripAnsi(docMaster.join('\n')).includes('┃'), 'Expected scrollbar thumb on overflowing Doctor master panel');

    const docInspector = buildDoctorInspectorPanel(state, docItems[0], 44, 10, docHitMap);
    assert.equal(docInspector.length, 10);
    for (const line of docInspector) {
      assert.equal(visibleLength(line), 44);
    }

    const ecoItems = getEcosystemItems(state);
    assert.ok(ecoItems.length >= 6, 'Expected enough ecosystem rows to exercise scrollbar on compact panel');
    const ecoHitMap = {};
    const ecoMaster = buildEcosystemMasterPanel({ ...state, selected: [0, 0, 0, 0] }, 72, 10, ecoHitMap);
    assert.equal(ecoMaster.length, 10);
    for (const line of ecoMaster) {
      assert.equal(visibleLength(line), 72);
    }
    assert.ok(stripAnsi(ecoMaster.join('\n')).includes('┃'), 'Expected scrollbar thumb on overflowing Ecosystem master panel');

    const ecoInspector = buildEcosystemInspectorPanel(state, ecoItems[0], 44, 10, ecoHitMap);
    assert.equal(ecoInspector.length, 10);
    for (const line of ecoInspector) {
      assert.equal(visibleLength(line), 44);
    }
  });
});

// ── Suite 4: Discover + Remote Registry Cache + Velocity Integration ────────

test('Integration 4: Discover + Remote Registry Cache + Velocity end-to-end', () => {
  withTempDir('hm-int-discover-', (tmp) => {
    const cacheDir = path.join(tmp, 'cache');
    const registryUrl = 'https://example.invalid/harness-manager/registry.json';
    const today = todayIsoDate();

    const bundled = loadBundledRegistry();
    assert.ok(bundled.apps.length + bundled.mcps.length + bundled.skills.length > 0);

    const remotePayload = {
      schemaVersion: 2,
      updatedAt: today,
      harnesses: [
        {
          id: 'nova-agent',
          name: 'Nova Agent',
          vendor: 'Nova Labs',
          category: 'Coding CLI',
          popularRank: 1,
          stars: 4200,
          starDelta7d: 650,
          starDelta30d: 1800,
          lastPushedAt: today,
          archived: false,
          githubRepo: 'nova-labs/nova-agent',
          addedAt: today,
          homepage: 'https://nova.example.com',
          description: 'Fast new trending coding harness.',
          commands: ['nova-agent-nonexistent-xyz'],
          npmPackages: ['@nova/agent'],
          install: { cmd: 'npm', args: ['install', '-g', '@nova/agent@latest'] },
        },
      ],
      apps: [
        {
          id: 'synth-ide',
          name: 'Synth IDE',
          vendor: 'Synth',
          category: 'Desktop IDE',
          popularRank: 2,
          stars: 9500,
          starDelta7d: 250,
          starDelta30d: 900,
          lastPushedAt: today,
          archived: false,
          addedAt: today,
          desktopId: 'synth-desktop',
          homepage: 'https://synth.example.com',
          description: 'Companion AI desktop IDE.',
        },
      ],
      mcps: [
        {
          id: 'ctx-mcp',
          name: 'Context7 MCP',
          vendor: 'Upstash',
          category: 'Docs MCP',
          popularRank: 3,
          stars: 6100,
          starDelta7d: 20,
          starDelta30d: 420,
          lastPushedAt: today,
          archived: false,
          addedAt: '2025-01-01',
          mcpNames: ['context7'],
          description: 'Live library documentation MCP server.',
        },
        {
          id: 'legacy-mcp',
          name: 'Legacy Archived MCP',
          vendor: 'OldCo',
          category: 'Archive',
          popularRank: 50,
          stars: 800,
          starDelta7d: 500,
          starDelta30d: 1200,
          lastPushedAt: '2024-01-15',
          archived: true,
          addedAt: '2024-01-01',
          mcpNames: ['legacy-mcp'],
          description: 'Archived MCP server that must never appear trending or hot.',
        },
      ],
      skills: [
        {
          id: 'demo-skill-pack',
          name: 'Demo Skill Pack',
          vendor: 'Demo',
          category: 'Skills',
          popularRank: 4,
          stars: 1200,
          starDelta7d: 140,
          lastPushedAt: today,
          archived: false,
          addedAt: today,
          skillIds: ['demo-skill'],
          skillRepo: 'demo-org/demo-skills',
          description: 'Reusable agent skill pack.',
        },
      ],
      utilities: [],
      lsps: [],
    };

    const written = writeCachedRemoteRegistry(remotePayload, registryUrl, Date.now(), cacheDir);
    assert.equal(written, true);

    const cached = readCachedRemoteRegistry(registryUrl, cacheDir);
    assert.ok(cached, 'Expected remote registry cache hit');
    assert.equal(cached.url, registryUrl);
    assert.equal(cached.data.harnesses[0].starDelta7d, 650);
    assert.equal(cached.data.mcps.find((m) => m.id === 'legacy-mcp')?.archived, true);

    // Diff against bundled baseline
    const diff = diffRegistries(bundled, cached.data);
    assert.equal(diff.changed, true);
    assert.ok(diff.added >= 4);
    assert.ok(diff.byCategory.harnesses.added.includes('nova-agent'));
    assert.ok(diff.byCategory.mcps.added.includes('legacy-mcp'));

    // Resolve merged active registry strictly from isolated cacheDir
    const activeRegistry = getActiveRegistry({ registryUrl, cacheDir });
    assert.equal(activeRegistry.source, 'remote-cached');

    // Simulate a refresh at the registry limit without changing the bundled file.
    activeRegistry.skills = activeRegistry.skills.map((skill) =>
      skill.id === 'demo-skill-pack' ? skill : { ...skill, starDelta7d: 10_000_000, starDelta30d: 10_000_000 }
    );

    const syntheticState = {
      harnesses: [
        {
          id: 'claude',
          name: 'Claude Code',
          installed: true,
          category: 'Coding CLI',
          popularRank: 1,
        },
      ],
      desktopInfo: {
        installed: [{ id: 'synth-desktop', name: 'Synth IDE', version: '1.0.0' }],
      },
      ecosystem: {
        mcpServers: [{ name: 'context7', transport: 'stdio' }],
        skills: [{ id: 'demo-skill', name: 'demo-skill' }],
        lsps: [],
      },
    };

    for (const platform of ['win32', 'darwin', 'linux', 'wsl']) {
      const catalog = buildDiscoverCatalog(syntheticState, {
        registry: activeRegistry,
        includeInstalledApps: true,
        includeArchived: true,
        limitPerCategory: 0,
        hostProbes: false,
        platform,
      });

      const nova = catalog.find((it) => it.id === 'nova-agent');
      assert.ok(nova);
      assert.equal(nova.fromRemoteRegistry, true);
      assert.equal(nova.isNew, true);
      assert.equal(nova.isTrending, true);
      assert.equal(nova.isStale, false);
      assert.equal(nova.velocityLabel, '+650/wk');
      assert.equal(nova.alreadyInstalled, false);

      const synthIde = catalog.find((it) => it.id === 'synth-ide');
      if (platform === 'wsl') {
        assert.equal(synthIde, undefined);
      } else {
        assert.ok(synthIde);
        assert.equal(synthIde.alreadyInstalled, true);
        assert.equal(synthIde.isNew, true);
        assert.equal(synthIde.isTrending, true);
      }

      const ctxMcp = catalog.find((it) => it.id === 'ctx-mcp');
      assert.ok(ctxMcp);
      assert.equal(ctxMcp.alreadyInstalled, true);
      assert.equal(ctxMcp.isTrending, true);
      assert.equal(ctxMcp.velocityLabel, '+420/mo');

      const legacyMcp = catalog.find((it) => it.id === 'legacy-mcp');
      assert.ok(legacyMcp);
      assert.equal(legacyMcp.archived, true);
      assert.equal(legacyMcp.isTrending, false, 'Archived items must not be marked trending');
      assert.equal(legacyMcp.isStale, true);
      assert.equal(legacyMcp.velocityLabel, '');

      const skillPack = catalog.find((it) => it.id === 'demo-skill-pack');
      assert.ok(skillPack);
      assert.equal(skillPack.alreadyInstalled, true);
      assert.equal(skillPack.isNew, true);

      // Put Nova last so a missing sort cannot pass on the isolated fixtures.
      const fixtures = [ctxMcp, skillPack, legacyMcp, synthIde, nova].filter(Boolean);
      const fixtureIds = new Set(fixtures.map((it) => it.id));
      const expected = platform === 'wsl'
        ? ['nova-agent', 'demo-skill-pack', 'ctx-mcp']
        : ['nova-agent', 'synth-ide', 'demo-skill-pack', 'ctx-mcp'];
      // A bundled entry can outrank Nova without changing the fixtures' relative order.
      for (const discoverCatalog of [fixtures, catalog]) {
        const tuiState = createInitialTuiState({
          discoverCatalog,
          discoverLimit: 0,
          tabFilter: { installed: 'all', discover: 'hot', doctor: 'all', ecosystem: 'all' },
          tabSort: { installed: 'default', discover: 'trending', doctor: 'severity', ecosystem: 'type' },
        });
        const hotList = getListForTab(tuiState, 'discover');
        const actual = hotList.map((it) => it.id).filter((id) => fixtureIds.has(id));
        assert.deepEqual(actual, expected, `New & Hot in Trending order on ${platform}`);
      }
    }
  });
});

// ── Suite 5: Full TUI Frame & Modal State-Machine Integration ───────────────

test('Integration 5: Full TUI Frame & Modal State-Machine across viewports, modes, tabs, and modals', () => {
  withTempDir('hm-int-tui-', (tmp) => {
    const emptyThemesDir = path.join(tmp, 'empty-themes');
    fs.mkdirSync(emptyThemesDir, { recursive: true });
    reloadThemes({ themesDir: emptyThemesDir });
    setTheme(DEFAULT_THEME_ID);
    try {
    const harnesses = [
      {
        id: 'claude',
        name: 'Claude Code',
        vendor: 'Anthropic',
        category: 'Coding CLI',
        installed: true,
        installedVersion: '1.0.10',
        latestVersion: '1.1.0',
        updateStatus: 'outdated',
        health: 'ok',
        inPath: true,
        arch: 'x64',
        hostArch: 'x64',
        source: 'npm (@anthropic-ai/claude-code)',
        activePath: '/sandbox/bin/claude',
        activeDir: '/sandbox/bin',
        stars: 24500,
        diskBytes: 42 * 1024 * 1024,
        updateAction: { label: 'claude update', cmd: 'claude', args: ['update'] },
      },
      {
        id: 'codex',
        name: 'Codex CLI',
        vendor: 'OpenAI',
        category: 'Coding CLI',
        installed: true,
        installedVersion: '0.42.0',
        latestVersion: '0.42.0',
        updateStatus: 'up-to-date',
        health: 'ok',
        inPath: true,
        arch: 'x64',
        hostArch: 'x64',
        source: 'npm (@openai/codex)',
        activePath: '/sandbox/bin/codex',
        activeDir: '/sandbox/bin',
        stars: 18200,
        diskBytes: 28 * 1024 * 1024,
        updateAction: { label: 'codex update', cmd: 'codex', args: ['update'] },
      },
      {
        id: 'hermes',
        name: 'Hermes Agent',
        vendor: 'Nous',
        category: 'Agent TUI',
        installed: true,
        installedVersion: '0.9.0',
        latestVersion: '1.0.0',
        updateStatus: 'needs-repair',
        health: 'needs-repair',
        healthNote: 'Environment needs repair',
        inPath: true,
        arch: 'x64',
        hostArch: 'x64',
        source: 'native',
        activePath: '/sandbox/bin/hermes',
        activeDir: '/sandbox/bin',
        repairAction: { label: 'hermes pm repair', cmd: 'hermes', args: ['pm', 'repair'] },
      },
    ];

    const desktopInfo = {
      apps: [{ id: 'cursor-app', name: 'Cursor', installed: true, version: '0.50.0', arch: 'x64', hostArch: 'x64' }],
      installed: [{ id: 'cursor-app', name: 'Cursor', installed: true, version: '0.50.0', arch: 'x64', hostArch: 'x64' }],
      appxAvailable: false,
    };

    const discoverCatalog = [
      {
        id: 'opencode',
        key: 'disc:cli:opencode',
        name: 'OpenCode',
        vendor: 'SST',
        category: 'Agent TUI',
        discoverKind: 'tui',
        popularRank: 1,
        stars: 15000,
        starDelta7d: 480,
        isNew: true,
        isTrending: true,
        isStale: false,
        archived: false,
        velocityLabel: '+480/wk',
        via: 'npm',
        alreadyInstalled: false,
        description: 'Open-source terminal coding agent.',
        defaultInstall: { label: 'npm install -g opencode-ai@latest', cmd: 'npm', args: ['install', '-g', 'opencode-ai@latest'] },
      },
      {
        id: 'context7',
        key: 'disc:mcp:context7',
        name: 'Context7 MCP',
        vendor: 'Upstash',
        category: 'MCP',
        discoverKind: 'mcp',
        popularRank: 2,
        stars: 6100,
        starDelta30d: 400,
        isNew: false,
        isTrending: true,
        isStale: false,
        archived: false,
        velocityLabel: '+400/mo',
        via: 'npm',
        alreadyInstalled: true,
        description: 'Up-to-date docs MCP server.',
        defaultInstall: { label: 'npm install -g @upstash/context7-mcp', cmd: 'npm', args: ['install', '-g', '@upstash/context7-mcp'] },
      },
    ];

    const ecosystem = {
      configs: [
        {
          id: 'claude',
          name: 'Claude Code',
          configured: true,
          hasAuth: true,
          hasConfig: true,
          files: ['/sandbox/.claude.json'],
          primaryPath: '/sandbox/.claude.json',
          primaryIsAuth: false,
          configFiles: [{ path: '/sandbox/.claude.json', label: '.claude.json', isAuth: false, exists: true, sizeBytes: 120 }],
        },
      ],
      mcpServers: [
        {
          name: 'context7',
          source: 'Claude Code',
          harnessId: 'claude',
          configPath: '/sandbox/.claude.json',
          transport: 'stdio',
          command: 'context7-mcp',
          target: 'context7-mcp',
          broken: false,
          status: 'ok',
        },
      ],
      mcpGroups: [
        {
          canonicalName: 'context7',
          displayName: 'context7',
          transport: 'stdio',
          transports: ['stdio'],
          harnesses: ['claude'],
          missingHarnesses: ['codex'],
          entries: [{ name: 'context7', source: 'Claude Code', harnessId: 'claude', configPath: '/sandbox/.claude.json', transport: 'stdio', status: 'ok' }],
          brokenCount: 0,
          transportMismatch: false,
          hasIssues: false,
          status: 'ok',
        },
      ],
      skills: [
        {
          id: 'tdd',
          name: 'tdd',
          description: 'Test-driven development workflow',
          scopes: ['Universal (.agents)'],
          path: '/sandbox/.agents/skills/tdd/SKILL.md',
          paths: ['/sandbox/.agents/skills/tdd/SKILL.md'],
        },
      ],
      lsps: [
        {
          id: 'tsserver',
          name: 'TypeScript LS',
          language: 'TypeScript',
          command: 'typescript-language-server',
          inPath: true,
          broken: false,
          status: 'ok',
          configuredIn: ['Claude Code'],
        },
      ],
      rules: [
        {
          id: 'rule-workspace-claude',
          fileName: 'CLAUDE.md',
          path: '/sandbox/workspace/CLAUDE.md',
          harness: 'Claude Code',
          harnessId: 'claude',
          scope: 'workspace',
          sizeBytes: 420,
          mtimeMs: Date.now(),
        },
      ],
    };

    const doctorDiagnostics = {
      items: [
        {
          key: 'repair:hermes',
          kind: 'repair',
          severity: 'error',
          title: 'Hermes Agent needs repair',
          subtitle: 'hermes pm repair',
          detail: 'Environment needs repair',
          harness: harnesses[2],
          path: '/sandbox/bin/hermes',
          sizeBytes: 0,
        },
        {
          key: 'config-syntax:cursor:/sandbox/.cursor/mcp.json',
          kind: 'config-syntax',
          severity: 'error',
          title: 'Invalid JSON: mcp.json (cursor)',
          subtitle: 'line 3',
          detail: 'Unexpected end of JSON input (line 3)',
          harness: 'cursor',
          path: '/sandbox/.cursor/mcp.json',
          sizeBytes: 0,
          configResult: { harness: 'cursor', format: 'json', valid: false, errorLine: 3, errorMessage: 'Unexpected end of JSON input' },
        },
      ],
      summary: {
        total: 2,
        errors: 2,
        warnings: 0,
        info: 0,
        configsChecked: 2,
        configsInvalid: 1,
        configsSkipped: 0,
        toolchainsReady: 4,
        toolchainsTotal: 8,
        deadPathDirs: 0,
        duplicatePathDirs: 0,
        unprobedPathDirs: 0,
        nativeDoctorTargets: 1,
      },
      configSyntax: [],
      pathHygiene: { totalEntries: 2, validDirs: ['/sandbox/bin'], deadDirs: [], duplicates: [], unprobedDirs: [] },
      toolchains: [],
      authPresence: { harnesses: [], envVars: [] },
      nativeDoctorTargets: [],
    };

    const processInfo = {
      totalAiRamBytes: 512 * 1024 * 1024,
      wslVm: { running: false, ramBytes: 0 },
      activeProcesses: [{ name: 'Claude Code', pidCount: 2, ramBytes: 512 * 1024 * 1024 }],
    };

    const baseState = createInitialTuiState({
      harnesses,
      desktopInfo,
      discoverCatalog,
      ecosystem,
      doctorDiagnostics,
      processInfo,
      wslInfo: { available: false, distros: [] },
      filter: 'cl',
      filtering: true,
      toast: { level: 'ok', text: 'Updated 2 harnesses cleanly' },
    });

    // Multi-select batch items + notice history
    toggleBatchSelectItem(baseState, 'installed', { ...harnesses[0], itemKind: 'cli', key: 'cli:claude' });
    toggleBatchSelectItem(baseState, 'installed', { ...harnesses[1], itemKind: 'cli', key: 'cli:codex' });
    assert.equal(baseState.batchSelected.size, 2);

    recordNoticeEntry(baseState, 'ok', 'Updated Claude Code to v1.1.0');
    recordNoticeEntry(baseState, 'warn', 'Doctor found 1 invalid JSON config');
    recordNoticeEntry(baseState, 'error', 'Hermes Agent needs repair');
    assert.equal(baseState.noticeHistory.length, 3);

    const viewports = [
      [120, 34],
      [80, 24],
      [60, 18],
      [50, 14], // <60x18 small terminal guard
    ];

    const renderModes = [
      { name: 'color+unicode', color: true, icons: 'unicode', noColor: false, ascii: false },
      { name: 'NO_COLOR+unicode', color: false, icons: 'unicode', noColor: true, ascii: false },
      { name: 'NO_COLOR+ascii', color: false, icons: 'ascii', noColor: true, ascii: true },
    ];

    const viewModes = ['simple', 'full'];
    const tabIds = ['installed', 'discover', 'doctor', 'ecosystem'];

    const makeModals = (cfg) => [
      {
        name: 'welcomeModal',
        patch: {
          welcomeModal: createWelcomeModalState({
            mode: 'first-run',
            config: cfg,
            whatsNew: {
              version: '2.4.0',
              date: '2026-04-01',
              items: [{ category: 'Added', text: 'Full integration test matrix.' }],
            },
          }),
        },
      },
      {
        name: 'settingsModal',
        patch: { settingsModal: createSettingsModalState(cfg, harnesses) },
      },
      {
        name: 'paletteModal',
        patch: { paletteModal: { ...createCommandPaletteState(), query: 'doc' } },
      },
      {
        name: 'detailPopup',
        patch: { detailPopup: { scroll: 0 } },
      },
      {
        name: 'noticesModal',
        patch: { noticesModal: { scrollOffset: 0 } },
      },
      {
        name: 'themeModal',
        patch: {
          themeModal: {
            themes: listThemes({ themesDir: emptyThemesDir }),
            selected: 1,
            originalThemeId: DEFAULT_THEME_ID,
          },
        },
      },
      {
        name: 'psModal',
        patch: { psModal: true },
      },
      {
        name: 'confirm',
        patch: {
          confirm: {
            title: 'Batch Update (2 selected)',
            lines: ['Update Claude Code 1.0.10 -> 1.1.0', 'Update Codex CLI 0.42.0'],
            selected: 0,
            scrollOffset: 0,
          },
        },
      },
      {
        name: 'textModal',
        patch: {
          textModal: {
            title: 'Release Notes',
            subtitle: 'v2.4.0',
            lines: ['Added integration test coverage.', 'Verified NO_COLOR and ASCII rendering.'],
            scrollOffset: 0,
            url: 'https://github.com/littledog-inds/harness-mgr/releases',
          },
        },
      },
      {
        name: 'showHelp',
        patch: { showHelp: true },
      },
      {
        name: 'modal-batch-progress',
        patch: {
          modal: {
            title: 'Batch Update (2 harnesses)',
            running: true,
            done: false,
            ok: false,
            cancelled: false,
            startedAt: Date.now() - 2500,
            lastOutputAt: Date.now(),
            lines: ['[1/2] Updating Claude Code...', '[1/2] Claude Code updated', '[2/2] Updating Codex CLI...'],
            follow: true,
            scrollOffset: 0,
            progressPct: 50,
            batch: {
              total: 2,
              completed: 1,
              current: 2,
              currentLabel: 'Codex CLI',
              succeeded: 1,
              failed: 0,
            },
          },
        },
      },
    ];

    let renderedCount = 0;

    for (const mode of renderModes) {
      setColorEnabled(mode.color);
      setIconMode(mode.icons);

      for (const [W, H] of viewports) {
        // 1. Cycle all 4 main tabs across both simple & full viewMode
        for (const viewMode of viewModes) {
          const cfg = {
            ...DEFAULT_CONFIG,
            viewMode,
            icons: mode.icons,
          };
          const effectiveUi = resolveEffectiveUi(cfg);

          for (const tabId of tabIds) {
            const tempRevealedTab = effectiveUi.visibleTabIds.includes(tabId) ? null : tabId;
            const tabState = {
              ...baseState,
              config: cfg,
              effectiveUi,
              tempRevealedTab,
              iconInfo: { mode: mode.icons, setting: mode.icons },
            };
            const visibleTabs = getVisibleTabs(tabState);
            const tabIdx = Math.max(0, visibleTabs.findIndex((t) => t.id === tabId));
            tabState.tab = tabIdx;

            const hitMap = {};
            const frame = renderFrame(tabState, W, H, hitMap);
            assertFrameBoundsAndModes(frame, W, H, {
              noColor: mode.noColor,
              ascii: mode.ascii,
              label: `${mode.name} ${W}x${H} ${viewMode} tab=${tabId}`,
            });
            renderedCount++;
          }
        }

        // 2. Cycle all 11 modals on top of full viewMode
        const fullCfg = { ...DEFAULT_CONFIG, viewMode: 'full', icons: mode.icons };
        const fullEffectiveUi = resolveEffectiveUi(fullCfg);
        for (const m of makeModals(fullCfg)) {
          const modalState = {
            ...baseState,
            tab: 0,
            config: fullCfg,
            effectiveUi: fullEffectiveUi,
            iconInfo: { mode: mode.icons, setting: mode.icons },
            ...m.patch,
          };
          const hitMap = {};
          const frame = renderFrame(modalState, W, H, hitMap);
          assertFrameBoundsAndModes(frame, W, H, {
            noColor: mode.noColor,
            ascii: mode.ascii,
            label: `${mode.name} ${W}x${H} modal=${m.name}`,
          });
          renderedCount++;
        }
      }
    }

    // 3 modes * 4 viewports * (8 tab/viewMode combos + 11 modals) = 228 rendered frames verified
    assert.equal(renderedCount, 3 * 4 * (8 + 11));

    // Self-check linear O(n) SGR / box / OSC detectors so invariants are non-vacuous
    assert.equal(hasAnsiColorSgr('\x1b[1m\x1b[4mbold-underline\x1b[24m\x1b[22m'), false);
    assert.equal(hasAnsiColorSgr('\x1b[7mreverse\x1b[27m'), false);
    assert.equal(hasAnsiColorSgr('\x1b[31mred\x1b[39m'), true);
    assert.equal(hasAnsiColorSgr('\x1b[38;2;229;169;60mrgb\x1b[39m'), true);
    assert.equal(hasAnsiColorSgr('\x1b[48;5;236mbg256\x1b[49m'), true);
    assert.equal(hasUnicodeBoxChars('+---+ | ok |'), false);
    assert.equal(hasUnicodeBoxChars('╭───╮'), true);
    assert.equal(hasTerminalOscEscape('\x1b]9;4;1;50\x07'), true);
    assert.equal(hasTerminalOscEscape('\x1b]0;hm\x07'), true);

    // Verify dismissActiveModal clears stacked modal state in priority order
    const dismissState = {
      ...baseState,
      showHelp: true,
      paletteModal: createCommandPaletteState(),
      detailPopup: { scroll: 0 },
    };
    assert.equal(dismissActiveModal(dismissState), 'help');
    assert.equal(dismissState.showHelp, false);
    assert.equal(dismissActiveModal(dismissState), 'palette');
    assert.equal(dismissState.paletteModal, null);
    assert.equal(dismissActiveModal(dismissState), 'detailPopup');
    assert.equal(dismissState.detailPopup, null);
    assert.equal(dismissActiveModal(dismissState), null);
    } finally {
      reloadThemes({ themesDir: emptyThemesDir });
      setColorEnabled(null);
      setIconMode('unicode');
      setTheme(DEFAULT_THEME_ID);
    }
  });
});
