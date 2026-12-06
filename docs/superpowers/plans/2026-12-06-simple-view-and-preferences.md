# Simple View, Categorized Preferences Dialog & Welcome / What's New Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Simple View the clean default TUI experience with a centered detail popup (`Space` / `I`), evolve `[,]` into a 2-pane categorized Preferences dialog with `/` search and per-setting reset, add accessibility/density controls (`density`, `reducedMotion`, `icons: 'ascii'`), add a re-openable offline `CHANGELOG.md`-powered Welcome / What's New card, and ship full CLI parity.

**Architecture:** Extend `src/config.js` with `viewMode` (`'simple'`), global ergonomics (`density`, `reducedMotion`, `showWhatsNew`, `lastSeenVersion`), and nullable `ui` chrome/tab overrides resolved via a single pure `resolveEffectiveUi(config, sessionOverrides)` function. Build the Welcome/What's New card in a focused new module (`src/tui/welcome.js`), evolve `src/tui/settings.js` in-place into a 2-pane categorized Preferences dialog reusing `fuzzyScore` from `src/tui/palette.js`, and wire Simple View chrome, visible-tab filtering, `Space`/`I` centered detail popup (reusing `buildInspectorPanel` content), and `V` toggle into `src/tui.js` + `bin/hm.js`.

**Tech Stack:** Node.js >= 20 ESM, zero runtime npm dependencies, `node:test` + `node:assert/strict`, existing pure-render ANSI engine (`src/ansi.js`).

**Spec:** [docs/superpowers/specs/2026-12-06-simple-view-and-preferences-design.md](../specs/2026-12-06-simple-view-and-preferences-design.md)

## Global Constraints

- Zero runtime npm dependencies (`package.json` `dependencies` stays empty; Node.js >= 20 ESM only).
- Pure `renderFrame(state, cols, rows, hitMap)`: zero filesystem, network, or process I/O during draw; `config`, `effectiveUi`, and `whatsNew` live on `state`.
- RAM-safe WSL2: never wake stopped WSL2 distros during startup, scans, or tests.
- Security & zero secret leaks: keep `config.json` atomic `0600` writes, secret-safe `ECONFIGPARSE`, masked Registry URL editing (never prefilling credentials), single-FD bounded reads for `CHANGELOG.md`, `shell: false`, and `sanitizeText()` on all displayed text.
- Grapheme-safe `src/ansi.js` width/truncation (`visibleLength`, `truncateVisible`, `padRight`, `wrapText`), `NO_COLOR` compliance, `<60x18` small-terminal clamp, and full terminal restoration on exit/signals.
- Keybinding compatibility: `V` (Shift+V) toggles Simple ↔ Full; `Space` / `I` (Shift+I) opens the centered detail popup; `,` opens Preferences; `v` stays Release Notes/Preview and `i` stays Install.
- Every commit goes through `npm run lint`, `npm test` (100% isolated from host `HOME`/`USERPROFILE`/`PATH`/network), and the live `.githooks/pre-commit` gate (never `--no-verify`).

## Review Focus

1. **Malformed or partial `ui` config in existing `config.json`** (e.g., `ui: "bad"`, `ui: { tabs: null, showRamChip: "yes", inspectorMode: "side" }`) — must normalize safely to `null` (inherit preset) per invalid field without throwing or discarding valid sibling keys (pinned in Task 1).
2. **Switching `icons` to `'ascii'` and back to `'unicode'`/`'nerd'`** — must toggle both `icons` and `BOX` borders cleanly with zero stale ASCII borders left behind and exact `visibleLength` bounds (pinned in Task 2).
3. **Missing, empty, or future-version `CHANGELOG.md` and read-only `config.json` on Welcome dismiss** — `parseChangelogForVersion()` must never throw and returns clean fallback highlights; failed persistence on Welcome dismiss must still close the card with a non-blocking notice rather than trapping the user (pinned in Task 3 & Task 5).
4. **Typing `q`, `V`, `Space`, or `Backspace` inside Preferences `/` search or `edit-url`** — printable keys edit text only and never trigger quit, View Mode toggle, row toggle, or per-item reset; first `Esc` clears search, second `Esc` closes Preferences (pinned in Task 4).
5. **Hiding the currently active tab (`Doctor` / `Ecosystem`) via `V` or Preferences, or pressing hidden tab numbers `3`/`4`** — active tab must fall back cleanly to `Installed` (`0`), hidden tab hotkeys must be no-ops, `hitMap.tabs` must map strictly to `visibleTabs`, and Command Palette `:doctor` must reveal via `tempRevealedTab` cleanly (pinned in Task 5).

---

## File Structure

- **Modify `src/config.js`**: Extend `DEFAULT_CONFIG`, add `configFileExists(opts)`, deep `ui` / `ui.tabs` normalization, `resolveEffectiveUi(config, sessionOverrides)`, and `mergeConfigPatch()` handling nested `ui` patches cleanly.
- **Modify `src/ansi.js` & `src/fonts.js`**: Add `ICONS_ASCII`, `BOX_ASCII`, and `'ascii'` mode support in `setIconMode()` and `resolveIconMode()` (including `HM_ICONS=ascii`).
- **Create `src/tui/welcome.js`**: Offline single-FD bounded `CHANGELOG.md` reader (`readBundledChangelog()`, `parseChangelogForVersion()`), startup trigger decision (`determineWelcomeMode()`), state/render/key handlers for `first-run`, `whats-new`, and `manual` Welcome / What's New card modes.
- **Modify `src/tui/settings.js`**: Evolve `[,]` Settings modal into a 2-pane categorized Preferences dialog (`View & Chrome`, `Tabs`, `Appearance`, `Updates & Harnesses`, `Catalog & Advanced`) with `/` fuzzy search, `•` modified-from-default markers, `Backspace` per-setting reset, tri-state `Auto / ON / OFF` controls, and existing sub-modals (`edit-url`, `pick-pin`, `pick-ignore`, `confirm-reset`).
- **Modify `src/tui/palette.js`**: Add View Mode, Preferences, Centered Detail Popup, Welcome & What's New, Row Density, Reduced Motion, and ASCII icon commands; keep `Go to Doctor` / `Go to Ecosystem` accessible when tabs are hidden.
- **Modify `src/tui.js`**: Wire `effectiveUi`, dynamic `visibleTabs` + `tempRevealedTab`, clean Simple View Row 1/Row 2 (`[,] prefs`), `Discover`/`Ecosystem` `Rail | Wide List` layout in `popup` mode, `Space`/`I` centered detail popup reusing Inspector builders, `V` lossless toggle, `reducedMotion` static indicator + timer gating, `density` layout spacing, Welcome / What's New modal lifecycle, and Help modal keymap updates.
- **Modify `bin/hm.js`**: Add `--simple` / `--full` (and `--ascii`) CLI flags with mutual-exclusion exit code `2`, `hm config view|density|icons ascii|reduced-motion|whats-new`, updated `hm config show` / `--json` / `reset --yes` (preserving `lastSeenVersion`), `COMMAND_SPECS`, help text, and shell completions.
- **Modify `test/hm.test.js` & `README.md`**: Isolated unit/TUI/CLI tests for all 6 tasks and updated Quick Reference / Preferences docs in `README.md`.

---

### Task 1: Config Schema, `configFileExists`, Deep `ui` Normalization & `resolveEffectiveUi`

**Files:**
- Modify: `src/config.js:1-110, 290-404`
- Test: `test/hm.test.js`

**Interfaces:**
- Consumes: Existing `DEFAULT_CONFIG`, `loadConfig`, `saveConfigSafe`, `replaceConfigSafe` in `src/config.js`.
- Produces (exported from `src/config.js`):
  - `DEFAULT_CONFIG` extended with: `viewMode: 'simple'`, `density: 'comfortable'`, `reducedMotion: false`, `showWhatsNew: true`, `lastSeenVersion: null`, `ui: { showRamChip: null, showDoctorChip: null, showWslChip: null, showThemeHint: null, inspectorMode: null, tabs: { discover: null, doctor: null, ecosystem: null } }`.
  - `configFileExists(opts = {}) -> boolean` (uses `fs.lstatSync(getConfigPath(opts))`; returns `false` only on `ENOENT`).
  - `resolveEffectiveUi(config = {}, sessionOverrides = {}) -> { viewMode, showRamChip, showDoctorChip, showWslChip, showThemeHint, inspectorMode, tabs: { installed: true, discover, doctor, ecosystem }, visibleTabIds: string[], density, reducedMotion, asciiMode, isCliViewOverride: boolean }`.
  - `saveConfigSafe(patch, opts)` deep-merges nested `patch.ui` and `patch.ui.tabs` with existing `ui` rather than wiping sibling `ui` fields!

- [ ] **Step 1: Write the failing test in `test/hm.test.js`**

Add test `v25 task1 config: DEFAULT_CONFIG extensions, configFileExists, deep ui normalization, nested merge, and resolveEffectiveUi`:
```js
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
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test --test-name-pattern="v25 task1 config" test/hm.test.js`
Expected: FAIL (`configFileExists` / `resolveEffectiveUi` not exported).

- [ ] **Step 3: Implement `DEFAULT_CONFIG` extensions, `configFileExists`, deep `normalizeUi`, nested `ui` merge in `saveConfigSafe`, and `resolveEffectiveUi` in `src/config.js`**

- Add `SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,64})?$/`, `normalizeTriBool(val)` (`true | false | null`), `normalizeInspectorMode(val)` (`'split' | 'popup' | null`), and `normalizeUi(rawUi)` producing a fresh cloned `{ showRamChip, showDoctorChip, showWslChip, showThemeHint, inspectorMode, tabs: { discover, doctor, ecosystem } }`.
- Update `createDefaultConfig()` and `normalizeConfig(raw)` to normalize `viewMode`, `density`, `icons` (`'auto' | 'nerd' | 'unicode' | 'ascii'`), `reducedMotion`, `showWhatsNew`, `lastSeenVersion`, and `ui`.
- In `writeConfigAtomic()`, when merging `existing` with `cleanPatch`, deep-merge `ui` and `ui.tabs` (so saving `{ ui: { tabs: { doctor: true } } }` preserves existing `ui.showRamChip` and `ui.tabs.discover`).
- Export `configFileExists(opts = {})` and `resolveEffectiveUi(config = {}, sessionOverrides = {})` computing `visibleTabIds` in canonical order `['installed', 'discover', 'doctor', 'ecosystem']`.

- [ ] **Step 4: Run tests and lint to verify pass**

Run: `npm run lint && node --test --test-name-pattern="config:|v25 task1 config" test/hm.test.js`
Expected: PASS (0 failures, lint green).

- [ ] **Step 5: Commit**

```bash
git add src/config.js test/hm.test.js
git commit -m "feat(config): add viewMode presets, ui overrides, and resolveEffectiveUi"
```

---

### Task 2: ASCII-Only Icons & Borders (`src/ansi.js`, `src/fonts.js`)

**Files:**
- Modify: `src/ansi.js:150-240`
- Modify: `src/fonts.js:165-190`
- Test: `test/hm.test.js`

**Interfaces:**
- Consumes: Existing `BOX`, `icons`, `setIconMode`, `getIconMode`, `renderBox` in `src/ansi.js`; `resolveIconMode` in `src/fonts.js`.
- Produces:
  - `setIconMode(mode)` in `src/ansi.js` accepts `'nerd' | 'unicode' | 'ascii'`, mutating both `icons` (`ICONS_NERD` / `ICONS_UNICODE` / `ICONS_ASCII`) and `BOX` (`BOX_ASCII` when `'ascii'`, `BOX_UNICODE` otherwise).
  - `resolveIconMode(configSetting, cliOverride)` in `src/fonts.js` supports `'ascii'` from `cliOverride`, `process.env.HM_ICONS=ascii`, or `configSetting === 'ascii'`, returning `{ mode: 'ascii', setting: 'ascii', detection }`.

- [ ] **Step 1: Write the failing test in `test/hm.test.js`**

Add test `v25 task2 ansi & fonts: ascii icon mode switches icons and BOX to 7-bit ASCII and restores Unicode cleanly`:
```js
test('v25 task2 ansi & fonts: ascii icon mode switches icons and BOX to 7-bit ASCII and restores Unicode cleanly', () => {
  const prevMode = getIconMode();
  try {
    const res = resolveIconMode('ascii', null);
    assert.equal(res.mode, 'ascii');
    assert.equal(res.setting, 'ascii');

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
    setIconMode(prevMode);
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test --test-name-pattern="v25 task2 ansi" test/hm.test.js`
Expected: FAIL (`resolveIconMode('ascii')` falls through to auto; `BOX` stays Unicode).

- [ ] **Step 3: Implement `ICONS_ASCII`, `BOX_ASCII`, `setIconMode('ascii')` in `src/ansi.js` and `'ascii'` handling in `src/fonts.js`**

- In `src/ansi.js`: split `BOX_UNICODE` and `BOX_ASCII = { tl: '+', tr: '+', bl: '+', br: '+', h: '-', v: '|', teeL: '+', teeR: '+', cross: '+' }` while keeping exported `BOX` as a mutable object initialized from `BOX_UNICODE`; define `ICONS_ASCII` with exact same keys as `ICONS_UNICODE` using printable 7-bit ASCII; update `setIconMode(mode)` so `'ascii'` assigns `ICONS_ASCII` + `BOX_ASCII`, and `'nerd'`/`'unicode'` restore `BOX_UNICODE`.
- In `src/fonts.js`: allow `'ascii'` in `HM_ICONS` env parsing and return `{ mode: 'ascii', setting: 'ascii', detection }` when `effectiveSetting === 'ascii'`.

- [ ] **Step 4: Run tests and lint to verify pass**

Run: `npm run lint && node --test --test-name-pattern="ansi:|v25 task2 ansi" test/hm.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/ansi.js src/fonts.js test/hm.test.js
git commit -m "feat(ansi): add ascii icon and border mode for accessible terminals"
```

---

### Task 3: Offline `CHANGELOG.md` Parser & Re-openable Welcome / What's New Card (`src/tui/welcome.js`)

**Files:**
- Create: `src/tui/welcome.js`
- Test: `test/hm.test.js`

**Interfaces:**
- Consumes: `DEFAULT_CONFIG` (`src/config.js`), `compareSemver` (`src/versions.js`), `c`, `theme`, `BOX`, `icons`, `padRight`, `truncateVisible`, `visibleLength`, `wrapText`, `renderBox`, `sanitizeText`, `getTheme`, `listThemes` (`src/ansi.js`), `isEnterKey`, `isUpKey`, `isDownKey`, `isLeftKey`, `isRightKey` (`src/tui/input.js`).
- Produces (exported from `src/tui/welcome.js`):
  - `parseChangelogForVersion(markdownText, targetVersion) -> { version: string, date: string | null, items: Array<{ category: string, text: string }> }`
  - `loadBundledWhatsNew(targetVersion, opts = {}) -> { version: string, date: string | null, items: Array<{ category: string, text: string }> }` (single-FD `openSync` + `fstatSync` + bounded `readSync` up to 256 KB; never throws, returns safe fallback items if file is missing/unreadable).
  - `determineWelcomeMode({ config, configExisted, currentVersion, isInteractive, isCi, envNoWelcome, cliViewOverride }) -> 'first-run' | 'whats-new' | null`
  - `createWelcomeModalState({ mode, config, whatsNew }) -> WelcomeModalState`
  - `buildWelcomeModal(wm, totalW, totalH) -> string[]` (100% pure, zero I/O, exact line widths).
  - `handleWelcomeModalKey(wm, str, key, callbacks) -> boolean` (`callbacks`: `{ onPreviewTheme, onPreviewIcons, onComplete, onSkip, onOpenPrefs, onQuit }`).

- [ ] **Step 1: Write the failing test in `test/hm.test.js`**

Add test `v25 task3 welcome: parseChangelogForVersion, determineWelcomeMode triggers, and pure modal interactions`:
```js
test('v25 task3 welcome: parseChangelogForVersion, determineWelcomeMode triggers, and pure modal interactions', () => {
  const sampleChangelog = [
    '# Changelog',
    '## [Unreleased]',
    '### Added',
    '- **Simple View:** Uncluttered default layout.',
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

  // Review Focus #3: future version falls back to Unreleased, missing/empty changelog never throws
  const parsed250 = parseChangelogForVersion(sampleChangelog, '2.5.0');
  assert.equal(parsed250.version, '2.5.0');
  assert.ok(parsed250.items.length >= 1);
  const parsedEmpty = parseChangelogForVersion('', '2.5.0');
  assert.equal(parsedEmpty.version, '2.5.0');
  assert.ok(Array.isArray(parsedEmpty.items));

  // Trigger matrix: first-run vs upgrade whats-new vs same version vs muted vs CI/CLI suppressed
  assert.equal(determineWelcomeMode({ config: DEFAULT_CONFIG, configExisted: false, currentVersion: '2.5.0', isInteractive: true, isCi: false, envNoWelcome: false, cliViewOverride: null }), 'first-run');
  assert.equal(determineWelcomeMode({ config: { ...DEFAULT_CONFIG, lastSeenVersion: '2.4.0', showWhatsNew: true }, configExisted: true, currentVersion: '2.5.0', isInteractive: true, isCi: false, envNoWelcome: false, cliViewOverride: null }), 'whats-new');
  assert.equal(determineWelcomeMode({ config: { ...DEFAULT_CONFIG, lastSeenVersion: '2.5.0', showWhatsNew: true }, configExisted: true, currentVersion: '2.5.0', isInteractive: true, isCi: false, envNoWelcome: false, cliViewOverride: null }), null);
  assert.equal(determineWelcomeMode({ config: { ...DEFAULT_CONFIG, lastSeenVersion: '2.4.0', showWhatsNew: false }, configExisted: true, currentVersion: '2.5.0', isInteractive: true, isCi: false, envNoWelcome: false, cliViewOverride: null }), null);
  assert.equal(determineWelcomeMode({ config: DEFAULT_CONFIG, configExisted: false, currentVersion: '2.5.0', isInteractive: false, isCi: false, envNoWelcome: false, cliViewOverride: null }), null);
  assert.equal(determineWelcomeMode({ config: DEFAULT_CONFIG, configExisted: false, currentVersion: '2.5.0', isInteractive: true, isCi: true, envNoWelcome: false, cliViewOverride: null }), null);
  assert.equal(determineWelcomeMode({ config: DEFAULT_CONFIG, configExisted: false, currentVersion: '2.5.0', isInteractive: true, isCi: false, envNoWelcome: false, cliViewOverride: 'simple' }), null);

  // Modal rendering & key handling (first-run setup + whats-new + manual)
  const wm = createWelcomeModalState({ mode: 'first-run', config: DEFAULT_CONFIG, whatsNew: parsed240 });
  const lines = buildWelcomeModal(wm, 100, 30);
  assert.ok(lines.length > 6);
  for (const line of lines) assert.ok(visibleLength(line) <= 100);

  let completed = null;
  let skipped = false;
  handleWelcomeModalKey(wm, '', { name: 'right' }, { onPreviewTheme: () => {}, onPreviewIcons: () => {} });
  assert.equal(wm.draftViewMode, 'full');
  handleWelcomeModalKey(wm, '\r', { name: 'return' }, { onComplete: (patch) => { completed = patch; } });
  assert.equal(completed.viewMode, 'full');
  handleWelcomeModalKey(wm, '\x1b', { name: 'escape' }, { onSkip: () => { skipped = true; } });
  assert.equal(skipped, true);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test --test-name-pattern="v25 task3 welcome" test/hm.test.js`
Expected: FAIL (`src/tui/welcome.js` does not exist).

- [ ] **Step 3: Implement `src/tui/welcome.js`**

- Implement `parseChangelogForVersion(markdownText, targetVersion)`: find `## [<targetVersion>]` header, else `## [Unreleased]` if non-empty, else first `## [x.y.z]`; strip inline markdown (`**`, `` ` ``, `[text](url)` -> `text`), sanitize with `sanitizeText()`, return `{ version: targetVersion, date, items }`.
- Implement `loadBundledWhatsNew(targetVersion, opts)` using single-FD `openSync` + `fstatSync` + bounded `readSync` (256 KB cap, closed in `finally`) from `new URL('../../CHANGELOG.md', import.meta.url)` (overridable via `opts.changelogPath` for tests).
- Implement `determineWelcomeMode(...)` following the exact 3-mode spec in §5.5 (using `compareSemver(currentVersion, config.lastSeenVersion) > 0` or `config.lastSeenVersion === null` on existing config).
- Implement pure `createWelcomeModalState`, `buildWelcomeModal` (supporting `first-run`, `whats-new`, and `manual` modes with live setup rows for `View Mode`, `Color Theme`, `Icon Set` + scrollable What's New highlights + `[ Get Started ]`/`[ Continue ]` / `[ Skip ]` / `[ Open Preferences (,) ]`), and `handleWelcomeModalKey` (with `q` / `Ctrl+C` invoking `onQuit` cleanly).

- [ ] **Step 4: Run tests and lint to verify pass**

Run: `npm run lint && node --test --test-name-pattern="v25 task3 welcome" test/hm.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/tui/welcome.js test/hm.test.js
git commit -m "feat(tui): add offline changelog parser and Welcome / What's New card"
```

---

### Task 4: Categorized 2-Pane Preferences Dialog (`src/tui/settings.js`)

**Files:**
- Modify: `src/tui/settings.js:1-1299`
- Test: `test/hm.test.js`

**Interfaces:**
- Consumes: `DEFAULT_CONFIG`, `resolveEffectiveUi` (`src/config.js`), `fuzzyScore` (`src/tui/palette.js`), `ICON_MODES` extended to `['auto', 'nerd', 'unicode', 'ascii']`.
- Produces (exported from `src/tui/settings.js`, backward-compatible with existing exports):
  - `SETTINGS_CATEGORIES`: `['view', 'tabs', 'appearance', 'updates', 'advanced']` (`View & Chrome`, `Tabs`, `Appearance`, `Updates & Harnesses`, `Catalog & Advanced`).
  - `createSettingsModalState(config, harnesses = [], opts = {})` (accepts optional `opts.sessionOverrides` so CLI `--simple`/`--full` displays as `(CLI flag)`; initializes `categoryIdx: 0`, `focusPane: 'items'`, `searchMode: false`, `searchQuery: ''`).
  - `getSettingsRows(sm, currentThemeName)` (returns all rows across all 5 categories, each tagged with `categoryId`, `modified: boolean`, and `defaultValue` / `resetPatch`, keeping full key coverage of all 11 original keys + all new keys).
  - `getVisibleSettingsRows(sm, currentThemeName)` (returns rows for active category, or fuzzy-filtered rows across ALL categories when `sm.searchQuery` is non-empty).
  - `buildSettingsModal(sm, totalW, totalH, currentThemeName)` (2-pane `Categories | Controls` at `W >= 76`, collapsed category header at `W < 76`; renders `/` search bar, `•` modified markers, tri-state `Auto (OFF/ON)` / `ON` / `OFF` badges, locked `Installed: ON (Always)` row, and existing sub-modals `edit-url`, `pick-pin`, `pick-ignore`, `confirm-reset`).
  - `handleSettingsModalKey(sm, str, key, callbacks)` + `handleSettingsModalPaste(sm, text)` (adds `onOpenWelcome` callback; `/` enters search; `Tab`/`[`/`]` toggles category vs items focus; `←`/`→` cycles enum/tri-state; `Backspace` resets single highlighted setting to default; text input in `searchMode` and `edit-url` strictly consumes printable keys).
  - `scrollSettingsModal(sm, delta)` (clamps categories pane, items pane, and all sub-modals cleanly).

- [ ] **Step 1: Write the failing test in `test/hm.test.js`**

Add test `v25 task4 preferences: 2-pane categories, tri-state overrides, / search input isolation, modified dot, and Backspace single-setting reset`:
```js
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
    for (const line of out) assert.ok(visibleLength(line) <= w);
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test --test-name-pattern="v25 task4 preferences" test/hm.test.js`
Expected: FAIL (`getVisibleSettingsRows` not exported / new keys missing).

- [ ] **Step 3: Evolve `src/tui/settings.js` into the 2-pane categorized Preferences dialog**

- Add `ICON_MODES = ['auto', 'nerd', 'unicode', 'ascii']`, `SETTINGS_CATEGORIES`, tri-state (`null | true | false` and `null | 'popup' | 'split'`) formatting helpers showing inherited preset (`Auto (OFF)` / `Auto (ON)` / `Auto (Popup)` / `Auto (Split)`), and `modified` flag comparison against `DEFAULT_CONFIG`.
- Add `getVisibleSettingsRows(sm, currentThemeName)` using `fuzzyScore` across all categories when `sm.searchQuery` is non-empty, or filtering by active `SETTINGS_CATEGORIES[sm.categoryIdx]` otherwise.
- Implement 2-pane `buildSettingsModal` (`joinHorizontal` of left category rail + right controls list when `W >= 76`; single-pane with compact category pill bar when `W < 76`), rendering `/` search input, `•` modified indicator, locked `Installed` tab row, and bottom contextual hint + footer (`↑↓ Move · ←→/Enter Change · / Search · Backspace Reset · Tab Pane · Esc Close`).
- Update `handleSettingsModalKey` and `handleSettingsModalPaste` so `searchMode` and `edit-url` strictly consume text input and pasted text (never firing `q`, `Backspace` reset, or global shortcuts), `Backspace` in `items` mode resets only the selected setting to default, and `wave4 #4` compatibility is preserved (selecting `registryUrl` by index or category works cleanly — verify `wave4 #4` test and keep `getSettingsRows()` returning all rows cleanly!).

- [ ] **Step 4: Run tests and lint to verify pass**

Run: `npm run lint && node --test --test-name-pattern="wave4 #4|pr2 #28 settings|v25 task4 preferences" test/hm.test.js`
Expected: PASS (all existing settings tests + new task 4 test green).

- [ ] **Step 5: Commit**

```bash
git add src/tui/settings.js test/hm.test.js
git commit -m "feat(tui): upgrade settings modal into categorized 2-pane Preferences dialog"
```

---

### Task 5: Simple View Chrome, Visible Tabs, Centered Detail Popup, `V` Toggle, Density, Reduced Motion & Welcome Lifecycle (`src/tui.js`, `src/tui/palette.js`)

**Files:**
- Modify: `src/tui/palette.js:220-530`
- Modify: `src/tui.js:120-200, 280-360, 745-1180, 1530-1610, 1915-2100, 3150-3420, 4950-5300`
- Test: `test/hm.test.js`

**Interfaces:**
- Consumes: `configFileExists`, `resolveEffectiveUi`, `DEFAULT_CONFIG`, `saveConfigSafe`, `replaceConfigSafe` (`src/config.js`); `loadBundledWhatsNew`, `determineWelcomeMode`, `createWelcomeModalState`, `buildWelcomeModal`, `handleWelcomeModalKey` (`src/tui/welcome.js`); `createSettingsModalState`, `getVisibleSettingsRows`, `buildSettingsModal`, `handleSettingsModalKey`, `scrollSettingsModal` (`src/tui/settings.js`).
- Produces:
  - `createInitialTuiState(overrides)` includes `config`, `sessionUiOverrides`, `effectiveUi`, `tempRevealedTab: null`, `detailPopup: null`, `welcomeModal: null`, `whatsNew: null`.
  - `getVisibleTabs(state) -> Array<{ id, label, iconKey, num, temp?: boolean }>` exported from `src/tui.js` for deterministic testing.
  - `runTui(opts)` accepts `opts.viewModeOverride` (`'simple' | 'full' | null`), computes `configExisted` before `loadConfig()`, loads `whatsNew = loadBundledWhatsNew(appVersion)` once, opens `welcomeModal` when `determineWelcomeMode(...)` returns `'first-run' | 'whats-new'`, and respects `reducedMotion` by not starting the 120ms spinner interval.

- [ ] **Step 1: Write the failing test in `test/hm.test.js`**

Add test `v25 task5 tui: Simple View chrome, visibleTabs hiding & tempRevealedTab, Space/I centered detail popup, V toggle, reducedMotion, and Welcome modal`:
```js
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

  // Simple View default: hides RAM, Doctor chip, WSL chip, Theme name; shows [,] prefs + 2 tabs only
  const hitMap = {};
  const simpleLines = renderFrame(baseState, 120, 32, hitMap);
  const row1 = stripAnsi(simpleLines[0]);
  const row2 = stripAnsi(simpleLines[1]);
  assert.ok(!row1.includes('AI 2'), 'Simple View must hide RAM chip');
  assert.ok(!row1.includes('doctor'), 'Simple View must hide Doctor chip');
  assert.ok(!row1.includes('WSL'), 'Simple View must hide WSL chip');
  assert.ok(row2.includes('Installed') && row2.includes('Discover'));
  assert.ok(!row2.includes('Doctor') && !row2.includes('Ecosystem'));
  assert.ok(row2.includes('prefs'));
  assert.ok(hitMap.prefsBtn && hitMap.prefsBtn.row === 2);
  assert.equal(hitMap.themeBtn, null);
  assert.equal(hitMap.inspectorBounds, null, 'Simple View hides right split Inspector pane');
  assert.equal(hitMap.tabs.length, 2);

  // Full View: shows all 4 tabs, top-bar chips, and split Inspector
  const fullCfg = { ...DEFAULT_CONFIG, viewMode: 'full' };
  const fullState = { ...baseState, config: fullCfg, effectiveUi: resolveEffectiveUi(fullCfg) };
  const fullHit = {};
  const fullLines = renderFrame(fullState, 120, 32, fullHit);
  const fullRow1 = stripAnsi(fullLines[0]);
  const fullRow2 = stripAnsi(fullLines[1]);
  assert.ok(fullRow1.includes('AI ') && fullRow1.includes('doctor'));
  assert.ok(fullRow2.includes('Doctor') && fullRow2.includes('Ecosystem'));
  assert.ok(fullHit.inspectorBounds !== null);
  assert.equal(fullHit.tabs.length, 4);

  // Centered detail popup renders cleanly over Simple View without mutating state
  const popupState = { ...baseState, detailPopup: { scroll: 0 } };
  const popupLines = renderFrame(popupState, 120, 32);
  assert.equal(popupLines.length, 32);
  for (const l of popupLines) assert.ok(visibleLength(l) <= 120);
  assert.ok(stripAnsi(popupLines.join('\n')).includes('Claude Code'));

  // Review Focus #5: tempRevealedTab shows hidden Doctor tab cleanly, and reducedMotion disables Braille spinner
  const revealedState = { ...baseState, tempRevealedTab: 'doctor', tab: 2, loading: true, config: { ...DEFAULT_CONFIG, reducedMotion: true }, effectiveUi: resolveEffectiveUi({ ...DEFAULT_CONFIG, reducedMotion: true }) };
  const revHit = {};
  const revLines = renderFrame(revealedState, 120, 32, revHit);
  assert.equal(revHit.tabs.length, 3);
  assert.ok(stripAnsi(revLines[1]).includes('Doctor'));
  assert.ok(!/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(stripAnsi(revLines[0])), 'reducedMotion must not draw Braille spinner');

  // Command palette includes new View/Prefs/Details/Welcome entries
  const paletteItems = buildCommandPaletteItems(baseState, {
    toggleViewMode: () => {}, openSettings: () => {}, openDetailPopup: () => {}, openWelcome: () => {},
  });
  const titles = paletteItems.map((it) => it.title.toLowerCase());
  assert.ok(titles.some((t) => t.includes('simple') || t.includes('full view')));
  assert.ok(titles.some((t) => t.includes('welcome') || t.includes('what')));
  assert.ok(titles.some((t) => t.includes('detail')));
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test --test-name-pattern="v25 task5 tui" test/hm.test.js`
Expected: FAIL (Row 1 still renders RAM/Doctor/WSL chips; `hitMap.prefsBtn` missing; Inspector always open).

- [ ] **Step 3: Wire Simple View, visible tabs, centered detail popup, `V` toggle, Preferences callbacks, Welcome lifecycle, and Command Palette in `src/tui.js` & `src/tui/palette.js`**

- In `src/tui/palette.js`: add entries for `Toggle Simple / Full View` (`V`), `Open Preferences` (`,`), `Inspect Selected Item Details` (`Space` / `I`), `Show Welcome & What's New`, `Toggle Row Density`, `Toggle Reduced Motion`, and `Cycle Icon & Border Set`; route `Go to Doctor` / `Go to Ecosystem` cleanly through `onSelectTabId(tabId)` so hidden tabs open via `tempRevealedTab`.
- In `src/tui.js`:
  - Add `getVisibleTabs(state)` returning canonical visible tabs (+ `tempRevealedTab` if not already visible), and update `clampTabIndex`, `getTabId`, `hitMap.tabs`, numeric hotkeys `1`–`N`, `Tab`/`←`/`→`, and mouse clicks to index strictly through `getVisibleTabs(state)`!
  - Update Row 1 chips to gate `installed`, `doctor`, `wsl`, `ram`, and platform chips on `effectiveUi`; update Row 2 to render `[t] <Theme>` only when `effectiveUi.showThemeHint`, and render clickable `[,] prefs` (`hitMap.prefsBtn`) + `[?] help`.
  - When `effectiveUi.inspectorMode === 'popup'`: render `Installed` and `Doctor` full-width; render `Discover` and `Ecosystem` as 2-pane `Rail | Wide List` at `W >= 108` (single-pane at `W < 108`); leave `hitMap.inspectorBounds = null`.
  - Render `state.detailPopup` via `renderCenteredOverlay(...)` reusing `buildInspectorPanel(renderState, modalW, modalH)` (with `detailPopup.scroll`), handling `↑`/`↓`/`PgUp`/`PgDn`/wheel scroll, `c` copy, `Enter` -> Action Menu, and `Esc`/`Space`/`I`/`q`/click-outside close.
  - Wire `V` (Shift+V) to toggle `viewMode` (`'simple' <-> 'full'`), persist via `saveConfigSafe({ viewMode })`, clear `sessionUiOverrides.viewMode`, recompute `effectiveUi`, and fall back to `Installed` (`0`) if active tab is now hidden.
  - Wire `Space` / `I` (Shift+I) to open `state.detailPopup = { scroll: 0 }` (when no modal/filter is open and an item is selected).
  - Gate the 120ms spinner interval on `!state.effectiveUi.reducedMotion` and render static `…` / `...` when `reducedMotion` is true.
  - Apply `density === 'compact'` row/sub-bar tightening cleanly in pure `renderFrame`.
  - Wire `state.welcomeModal` startup check (`determineWelcomeMode`) + manual open (`openWelcomeModal('manual')`) + dismiss persistence (`saveConfigSafe({ ...patch, lastSeenVersion: appVersion })`, still closing with warning notice if write fails — Review Focus #3!), and ensure `Reset All` passes `{ ...DEFAULT_CONFIG, lastSeenVersion: appVersion }` to `replaceConfigSafe`.
  - Update existing `wave4` / `tui:` tests in `test/hm.test.js` ONLY where they implicitly assumed 4 tabs or split Inspector by default (pass explicit `viewMode: 'full'` or test both Simple and Full cleanly!).

- [ ] **Step 4: Run full lint and test suite to verify pass**

Run: `npm run lint && npm test`
Expected: PASS (0 failures across all existing + new tests).

- [ ] **Step 5: Commit**

```bash
git add src/tui.js src/tui/palette.js test/hm.test.js
git commit -m "feat(tui): ship Simple View default, centered detail popup, V toggle, and Welcome card"
```

---

### Task 6: CLI Parity (`--simple`/`--full`, `hm config` Subcommands, Completions) & Docs Sync (`bin/hm.js`, `README.md`)

**Files:**
- Modify: `bin/hm.js:85-130, 265-285, 450-510, 610-640, 1760-1925, 2195-2240`
- Modify: `README.md`
- Test: `test/hm.test.js`

**Interfaces:**
- Consumes: `DEFAULT_CONFIG`, `saveConfigSafe`, `replaceConfigSafe` (`src/config.js`), `resolveIconMode` (`src/fonts.js`), `runTui({ viewModeOverride, ... })` (`src/tui.js`).
- Produces:
  - CLI flags: `--simple`, `--full`, `--ascii` (rejecting `--simple --full` together with exit code `2`).
  - `hm config` subcommands: `view <simple|full>`, `density <comfortable|compact>`, `icons <auto|nerd|unicode|ascii>`, `reduced-motion <on|off>`, `whats-new <on|off>`.
  - `hm config reset --yes`: calls `replaceConfigSafe({ ...DEFAULT_CONFIG, lastSeenVersion: getAppVersion() })`.
  - `hm config show` / `hm config --json`: surfaces `viewMode`, `density`, `reducedMotion`, `showWhatsNew`, `lastSeenVersion`, and `ui`.
  - Updated `COMMAND_SPECS`, `--help`, `hm config --help`, and `hm completion <pwsh|bash|zsh>`.

- [ ] **Step 1: Write the failing CLI test in `test/hm.test.js`**

Add test `v25 task6 cli: --simple/--full validation, hm config view/density/icons ascii/reduced-motion/whats-new, reset preserves lastSeenVersion, and completions`:
```js
test('v25 task6 cli: --simple/--full validation, hm config view/density/icons ascii/reduced-motion/whats-new, reset preserves lastSeenVersion, and completions', () => {
  const sb = createIsolatedCliSandbox('hm-v25-cli-');
  try {
    // Conflicting --simple --full exits 2
    const conflict = runCliIsolated(['--simple', '--full'], sb.env);
    assert.equal(conflict.status, 2);

    // hm config view / density / icons ascii / reduced-motion / whats-new
    assert.equal(runCliIsolated(['config', 'view', 'full'], sb.env).status, 0);
    assert.equal(runCliIsolated(['config', 'density', 'compact'], sb.env).status, 0);
    assert.equal(runCliIsolated(['config', 'icons', 'ascii'], sb.env).status, 0);
    assert.equal(runCliIsolated(['config', 'reduced-motion', 'on'], sb.env).status, 0);
    assert.equal(runCliIsolated(['config', 'whats-new', 'off'], sb.env).status, 0);

    // Invalid value exits 2
    assert.equal(runCliIsolated(['config', 'view', 'invalid'], sb.env).status, 2);
    assert.equal(runCliIsolated(['config', 'reduced-motion', 'maybe'], sb.env).status, 2);

    // Verify JSON output reflects all persisted fields
    const shown = runCliIsolated(['config', '--json'], sb.env);
    assert.equal(shown.status, 0);
    const parsed = JSON.parse(shown.stdout);
    assert.equal(parsed.viewMode, 'full');
    assert.equal(parsed.density, 'compact');
    assert.equal(parsed.icons, 'ascii');
    assert.equal(parsed.reducedMotion, true);
    assert.equal(parsed.showWhatsNew, false);

    // hm config reset --yes restores defaults AND stamps lastSeenVersion
    const resetRes = runCliIsolated(['config', 'reset', '--yes', '--json'], sb.env);
    assert.equal(resetRes.status, 0);
    const afterReset = JSON.parse(runCliIsolated(['config', '--json'], sb.env).stdout);
    assert.equal(afterReset.viewMode, 'simple');
    assert.equal(afterReset.density, 'comfortable');
    assert.equal(afterReset.reducedMotion, false);
    assert.equal(afterReset.showWhatsNew, true);
    assert.equal(afterReset.lastSeenVersion, getAppVersion());

    // Shell completion includes new config subactions
    const comp = runCliIsolated(['completion', 'pwsh'], sb.env);
    assert.equal(comp.status, 0);
    assert.ok(comp.stdout.includes('reduced-motion') && comp.stdout.includes('whats-new') && comp.stdout.includes('density'));
  } finally {
    sb.cleanup();
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test --test-name-pattern="v25 task6 cli" test/hm.test.js`
Expected: FAIL (`--simple`/`--full` and new `hm config` subcommands unrecognized).

- [ ] **Step 3: Implement CLI flags, `hm config` subcommands, completions in `bin/hm.js` and document Simple View / Preferences / Welcome card in `README.md`**

- In `bin/hm.js`:
  - Add `--simple`, `--full`, `--ascii` to global flag tables and argument parser; exit `2` if both `--simple` and `--full` are provided; pass `viewModeOverride` into `runTui(...)`.
  - Add `'view'`, `'density'`, `'reduced-motion'`, `'whats-new'` to `COMMAND_SPECS` `config.subactions` and usage string (which automatically updates `hm completion <pwsh|bash|zsh>`!).
  - Implement `cmdConfig()` handlers for `view`, `density`, `icons` (adding `ascii`), `reduced-motion` (`on` => `true`, `off` => `false`), `whats-new` (`on` => `true`, `off` => `false`), and `reset --yes` preserving `lastSeenVersion: getAppVersion()`.
  - Display `viewMode`, `density`, `reducedMotion`, `showWhatsNew`, `lastSeenVersion`, and active `ui` overrides in `hm config` plain-text output.
- In `README.md`: concisely document Simple View default (`V` toggle, `Space`/`I` centered detail popup, `--simple`/`--full`), categorized `[,] prefs` dialog, Welcome / What's New card, and the new `hm config` keys.

- [ ] **Step 4: Run full verification suite**

Run: `npm run lint && npm test && npm pack --dry-run`
Expected: `npm run lint` PASS, all tests PASS (0 failures), `npm pack --dry-run` ships only allowlisted runtime files (`src/tui/welcome.js` included under `src`).

- [ ] **Step 5: Commit**

```bash
git add bin/hm.js README.md test/hm.test.js
git commit -m "feat(cli): add --simple/--full flags, Preferences config subcommands, and docs"
```
