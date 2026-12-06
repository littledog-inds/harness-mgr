# Design: Simple View, Categorized Preferences Dialog, and Welcome / What's New Card

- **Status:** Ready for user approval (builder-checked)
- **Date:** 2026-12-06
- **Project:** `harness-manager` (`hm`, Node.js >= 20 ESM, zero runtime dependencies)
- **Target Version:** `v2.5.0`

---

## 1. Intent & Why

Today (`v2.4.0`), `hm` always opens in full power-user density:
- **Row 1** stacks up to 5 top-bar chips (`CLI · app`, `updates`, `10 doctor`, `WSL idle / RAM`, and `AI xG/yG` memory utilization).
- **Row 2** permanently displays `[t] <Theme>` alongside `[?] help`, while `[,]` Settings has no visible button in the header.
- **All 4 tabs** (`Installed`, `Discover`, `Doctor`, `Ecosystem`) are always shown.
- **The right-hand Inspector pane** is always open, permanently reserving ~40% of horizontal space.

Users opening `hm` for everyday tasks — checking installed harnesses, updating outdated CLIs, or browsing Discover — see unnecessary visual noise (RAM telemetry, `10 doctor` badge, WSL chip, permanent theme name, always-open Inspector, and advanced tabs) and have no visible affordance for Settings. Meanwhile, new versions ship major features silently unless a user manually checks `CHANGELOG.md`.

This design introduces:
1. **Simple View as the default experience** — clean top bar, `Installed` + `Discover` tabs by default, wider list without the always-open right Inspector, and a **centered detail popup** on demand (`Space` / `I`).
2. **A categorized Preferences dialog (`[,] prefs`)** — discoverable from Row 2, organized into clear categories with `/` search, modified-from-default indicators (`•`), per-item reset (`Backspace`), individual toggles for tabs and top-bar chrome, plus accessibility & density controls (`Row Density`, `Reduced Motion`, `ASCII-Only` icons/borders).
3. **A re-openable Welcome & What's New Card** — shown automatically once on fresh installs (with quick Simple/Full + Theme + Icons setup), shown automatically once per new version upgrade with highlights parsed directly from bundled `CHANGELOG.md` (offline-first, zero duplicate maintenance), and re-openable anytime from Preferences, Command Palette, or Help.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- Make **Simple View** the clean, low-noise default on fresh installs while keeping every Full View capability 1 keystroke (`V`) or 1 Preferences toggle away.
- Let users individually toggle tab visibility (`Discover`, `Doctor`, `Ecosystem`) and top-bar chrome (`RAM`, `Doctor`, `WSL`, `Theme name`, `Inspector pane`) in Preferences without `V` (Simple ↔ Full) overwriting their explicit overrides.
- Provide a **centered detail popup** (`Space` / `I`) when the split Inspector pane is hidden, reusing existing Inspector content builders with zero duplicated detail logic.
- Promote `[,]` into a discoverable, categorized full-height **Preferences dialog** (clickable `[,] prefs` button on Row 2, `,`, and `:prefs` in Command Palette) with `/` filter, modified dots (`•`), per-setting `Backspace` reset, and live immediate updates.
- Add TUI best-practice ergonomic & accessibility preferences: `Row Density` (`comfortable` / `compact`), `Reduced Motion` (disables animated spinners cleanly), and `ASCII-Only` icons + box borders (`icons: 'ascii'`).
- Provide a **Welcome & What's New Card** that:
  - Runs once on fresh interactive launch (`first-run` mode with quick setup + current version highlights),
  - Runs automatically once per version upgrade (`whats-new` mode with highlights parsed from bundled `CHANGELOG.md`, toggleable via `showWhatsNew` in Preferences), and
  - Can be opened manually anytime (`manual` mode via Command Palette `:welcome` / `:whats-new`, Preferences, or Help).
- Maintain full CLI parity (`hm --simple`, `hm --full`, `hm config view <simple|full>`, `hm config density <comfortable|compact>`, `hm config icons <auto|nerd|unicode|ascii>`, `hm config reduced-motion <on|off>`, `hm config show`, `hm config reset --yes`).

### Non-Goals
- Turning Preferences into a permanent 5th tab in the tab strip (the user explicitly chose a categorized dialog so the tab bar stays uncluttered).
- Rewriting Doctor diagnostics, Ecosystem scanners, or Discover catalog data models.
- Changing existing non-interactive CLI command output formats (`--json`, `hm status`, `hm doctor --report`).
- Fetching remote release notes over the network to render the Welcome / What's New card (must be 100% offline-first from bundled `CHANGELOG.md`).
- Adding external npm dependencies.

### Anti-Goals
- **Keybinding regressions:** Breaking `v` (Release Notes / Preview) or `i` (Install in Discover/Ecosystem). View toggle uses **`V` (Shift+V)** and centered detail popup uses **`Space` / `I` (Shift+I)**.
- **Silent preference clobbering:** Pressing `V` to switch between Full View and Simple View must NOT erase custom Preferences overrides (e.g., turning `Doctor` tab ON inside Simple View).
- **Hidden-tab trap:** Switching to a view where the currently active tab is hidden must cleanly fall back to `Installed` (never an out-of-bounds tab index), and invoking a hidden tab via Command Palette (e.g., `:doctor`) must still work cleanly via a temporary revealed tab.
- **Secret leakage or unsafe writes:** Preferences must preserve masked Registry URL editing, `0600` config writes, strict merge / atomic `replaceConfigSafe` reset, and zero secret excerpts in errors.
- **Welcome / What's New blocking automation:** The card must NEVER auto-open in non-TTY streams, CI (`process.env.CI`), CLI subcommands, or when `HM_NO_WELCOME=1` / `--simple` / `--full` is passed, and `q`/`Ctrl+C` must still exit cleanly with full terminal restoration.
- **Breaking pure `renderFrame()` or small terminals (`<60x18`):** All new dialogs, popups, and Simple View chrome must be 100% pure render functions with zero I/O during draw, grapheme-safe widths (`src/ansi.js`), and `NO_COLOR` compliance.

---

## 3. Constraints (from `AGENTS.md` & `tui-design`)

- **Zero runtime dependencies** (`package.json` `dependencies` stays empty; Node.js >= 20 ESM).
- **Pure `renderFrame(state, cols, rows, hitMap)`:** Zero filesystem/network/process I/O inside rendering; `CHANGELOG.md` What's New bullets and `config.json` effective UI state must be loaded at startup / action time and stored in `state`.
- **RAM-safe WSL2:** Never wake stopped WSL2 distros.
- **Input & focus hygiene:** Text input inside Preferences `/` filter and `edit-url` must consume printable keys cleanly (global `q`, `j`, `V`, `Space` must never fire while typing); closing any modal/popup restores exact prior tab, selection, and scroll position; bracketed paste must not submit destructive actions.
- **Accessibility:** `NO_COLOR` respected before color detection; `Reduced Motion` replaces animated Braille spinners with a static glyph (`…` / `...`) and stops the 120ms animation timer; `icons: 'ascii'` switches both `icons` and `BOX` borders to pure 7-bit ASCII (`+`, `-`, `|`).
- **Verification:** `npm run lint`, `npm test` (fully isolated from host `HOME`/`USERPROFILE`/`PATH`/network), and live `.githooks/pre-commit` (`gitleaks` + Codex adversarial review).

---

## 4. Approaches Considered

| Approach | Summary | Tradeoff | Decision |
| --- | --- | --- | --- |
| **A. Preset + Explicit Override Resolver (`resolveEffectiveUi`) + Categorized `settings.js`** | Store `viewMode: 'simple' \| 'full'` + global ergonomics (`density`, `reducedMotion`, `icons`, `showWhatsNew`, `lastSeenVersion`) + nullable `ui` chrome/tab overrides (`null` = inherit from `viewMode`). Evolve `src/tui/settings.js` in-place into a 2-pane categorized dialog; reuse existing Inspector builders for centered `Space`/`I` detail popup. | Introduces `Auto (Simple/Full)` vs explicit override state in Preferences labels, in exchange for lossless `V` toggling, compact `config.json`, and clean CLI parity. | **Selected** |
| **B. Flat Mutable Booleans (No Inheritance)** | Store plain booleans for all chrome/tabs; `V` overwrites all of them to the Simple or Full preset. | Simpler schema, but peeking at Full View with `V` and toggling back destroys individual Preferences customizations. | Rejected |
| **C. Independent `simple` & `full` Profiles** | Maintain separate full preference maps under `profiles.simple` and `profiles.full`. | Remembers per-mode tweaks, but duplicates keys, blurs global vs. per-mode settings (`Theme`, `Registry URL`, `Reduced Motion`), and complicates `hm config` CLI parity. | Rejected |

---

## 5. Detailed Design

### 5.1 Configuration Schema & Preset Resolver (`src/config.js`)

Extend `DEFAULT_CONFIG` backward-compatibly (existing `config.json` files normalize seamlessly):

```js
export const DEFAULT_CONFIG = {
  // Existing 11 keys (preserved verbatim)
  detectDesktopApps: true,
  icons: 'auto', // 'auto' | 'nerd' | 'unicode' | 'ascii'
  theme: 'copper-slate',
  registryUrl: null,
  discoverLimitPerCategory: 10,
  mouse: true,
  keepLatestOldBackup: true,
  pinnedVersions: {},
  ignoredHarnesses: [],
  updateOverrides: {},
  customHarnesses: [],

  // New View, Preferences, Accessibility & Welcome/What's New keys
  viewMode: 'simple', // 'simple' | 'full'
  density: 'comfortable', // 'comfortable' | 'compact'
  reducedMotion: false, // boolean: disable animated spinners
  showWhatsNew: true, // boolean: auto-show What's New card once after upgrading to a new version
  lastSeenVersion: null, // string | null: last hm version acknowledged in Welcome/What's New card
  ui: {
    showRamChip: null, // null = inherit preset | true | false
    showDoctorChip: null, // null = inherit preset | true | false
    showWslChip: null, // null = inherit preset | true | false
    showThemeHint: null, // null = inherit preset | true | false
    inspectorMode: null, // null = inherit preset | 'split' | 'popup'
    tabs: {
      discover: null, // null = inherit preset | true | false
      doctor: null, // null = inherit preset | true | false
      ecosystem: null, // null = inherit preset | true | false
    },
  },
};
```

#### Normalization & Validation (`src/config.js`)
- `viewMode`: `'simple' | 'full'` (fallback `'simple'`).
- `density`: `'comfortable' | 'compact'` (fallback `'comfortable'`).
- `icons`: `'auto' | 'nerd' | 'unicode' | 'ascii'` (fallback `'auto'`).
- `reducedMotion`: `Boolean(val)` (default `false`).
- `showWhatsNew`: `typeof val === 'boolean' ? val : true`.
- `lastSeenVersion`: valid semver string matching `/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/`, otherwise `null`.
- `ui`: normalized deeply so missing/malformed `ui` or `ui.tabs` safely defaults to `null` per field; boolean override fields accept strictly `true | false | null`, and `inspectorMode` accepts strictly `'split' | 'popup' | null`.

#### Preset Resolution (`resolveEffectiveUi(config, sessionOverrides = {})`)
Export a pure helper `resolveEffectiveUi(config, sessionOverrides)` from `src/config.js`:

| Effective Property | `simple` Preset (`null` fallback) | `full` Preset (`null` fallback) | Override Source |
| --- | --- | --- | --- |
| `viewMode` | `'simple'` | `'full'` | `sessionOverrides.viewMode ?? config.viewMode` |
| `showRamChip` | `false` | `true` | `config.ui.showRamChip` |
| `showDoctorChip` | `false` | `true` | `config.ui.showDoctorChip` |
| `showWslChip` | `false` | `true` | `config.ui.showWslChip` |
| `showThemeHint` | `false` | `true` | `config.ui.showThemeHint` |
| `inspectorMode` | `'popup'` | `'split'` | `config.ui.inspectorMode` |
| `tabs.installed` | `true` (always anchored) | `true` (always anchored) | Always `true` |
| `tabs.discover` | `true` | `true` | `config.ui.tabs.discover` |
| `tabs.doctor` | `false` | `true` | `config.ui.tabs.doctor` |
| `tabs.ecosystem` | `false` | `true` | `config.ui.tabs.ecosystem` |
| `density` | `config.density` | `config.density` | Global (`'comfortable' \| 'compact'`) |
| `reducedMotion` | `Boolean(config.reducedMotion)` | `Boolean(config.reducedMotion)` | Global (`boolean`) |
| `asciiMode` | `config.icons === 'ascii'` | `config.icons === 'ascii'` | Derived from `config.icons` |

- **Persistence of `V` vs. CLI flags (design call):**
  - Launching with `hm --simple` or `hm --full` sets `sessionOverrides.viewMode` for that session **without writing `config.json`**.
  - Pressing **`V` (Shift+V)** inside the TUI (or changing `View Mode` in Preferences) **persists `viewMode` to `config.json`** via `saveConfigSafe({ viewMode: next })` and clears `sessionOverrides.viewMode` — matching existing TUI quick-keys (`n`, `m`, `a`). Because explicit `ui.*` overrides are stored separately, toggling `V` never destroys custom tab or top-bar overrides!
  - When a CLI override (`--simple` / `--full`) is active and has not been overridden inside the TUI yet, Preferences shows e.g. `Simple (CLI flag)` for `View Mode` and does not falsely light the `•` modified dot until saved.

#### Visible Tabs & Hidden-Tab Navigation
- `visibleTabs` is computed in canonical order `['installed', 'discover', 'doctor', 'ecosystem']`, including every tab where `effectiveUi.tabs[id] === true` (plus `state.tempRevealedTab` if active), always guaranteeing at least `['installed']`.
- Tab hotkeys `1`–`N`, `Tab`/`Shift+Tab`, `←`/`→`, and mouse clicks on Row 2 operate strictly on `visibleTabs` (displayed numbered `1..visibleTabs.length`), never addressing hidden tabs!
- If the currently active tab becomes hidden (e.g., turning off `Doctor` in Preferences, or pressing `V` from `Doctor` to `Simple` where `Doctor` is hidden), `state.tab` cleanly falls back to `installed` (`0`) and clears `state.tempRevealedTab`.
- Invoking a hidden tab from Command Palette (`:` -> `Go to Doctor` or `Go to Ecosystem`) sets `state.tempRevealedTab = targetId`, switches to it, and renders a subtle `·` marker on its Row 2 tab label; switching away to another visible tab clears `state.tempRevealedTab` cleanly.

---

### 5.2 Top Chrome, Layout, Density & Accessibility (`src/tui.js`, `src/ansi.js`)

#### Row 1 (Top Chrome)
- Always shows left brand: `<icon> hm v2.x.y` + self-update chip (when available) + activity indicator (animated Braille spinner when `!reducedMotion`, static `…` / `...` when `reducedMotion`).
- Right metric chips follow `effectiveUi`:
  - `updates` chip (`2 updates` in warn color, or quiet `up to date` in ok color): always shown (the single actionable chip in Simple View!).
  - `installed` count chip (`14 CLI · 4 app`): shown when `effectiveUi.viewMode === 'full'` (or when any other secondary top-bar chip is enabled).
  - `doctor` chip (`10 doctor` / `N errors` / `clean`): rendered **only** when `effectiveUi.showDoctorChip === true`.
  - `wsl` chip (`WSL 1 on ...` / `WSL idle`): rendered **only** when `effectiveUi.showWslChip === true` (and `W >= 92`, Windows WSL available).
  - `ram` chip (`AI 1.4G/32G`): rendered **only** when `effectiveUi.showRamChip === true` (and `W >= 106` and `totalAiRamBytes > 0`).
  - Non-Windows platform chip (`macOS` / `Linux`): rendered only when `effectiveUi.viewMode === 'full'` (`W >= 92`).

#### Row 2 (Tab Strip + Right Hints)
- Left side: `visibleTabs` numbered `1..visibleTabs.length` (`1 Installed 18 │ 2 Discover 42` in Simple View default).
- Right side:
  - Optional `[t] <ThemeShort>` rendered **only** when `effectiveUi.showThemeHint === true` and `W >= 104`.
  - Clickable **`[,] prefs`** button (`hitMap.prefsBtn`) rendered whenever `W >= 78`.
  - Clickable **`[?] help`** button (`hitMap.helpBtn`) always rendered.
- Clicking `[,] prefs` opens the Categorized Preferences Dialog; `[t]` continues to open the live Theme Selector directly as a keyboard shortcut.

#### Pane Layout When `inspectorMode === 'popup'` (design call)
- **`Installed` & `Doctor`:** Render at **100% full width** (single-pane list, reclaiming the entire ~40% right Inspector column for cleaner columns and inline descriptions).
- **`Discover` & `Ecosystem`:**
  - On wide terminals (`W >= 108`), **keep the left Categories / Sections rail** and drop ONLY the right-hand Inspector pane — giving a spacious **2-pane (`Rail | Wide List`)** layout that preserves clickable rail controls (`Hide installed`, `Cap`, `MCP matrix`, `Set only`, `Tool pivot`) while giving the item list ~75–80% of screen width.
  - On narrower terminals (`W < 108`), collapse to full-width single-pane list + Row 4 filter pills, exactly as before.

#### Row Density (`comfortable` vs `compact`)
- **`comfortable` (default):** Standard spacing and balanced column gutters using reclaimed width to display clean descriptions/sources.
- **`compact`:** Tighter padding/gutters and compact header/sub-bar chrome so maximum list rows fit on smaller viewports.

#### ASCII-Only & Reduced Motion (`src/ansi.js`)
- Extend `setIconMode(mode)` in `src/ansi.js` to accept `'ascii'` alongside `'auto' | 'nerd' | 'unicode'`.
- When resolved mode is `'ascii'`:
  - `icons` switches to `ICONS_ASCII` (pure 7-bit ASCII glyphs).
  - `BOX` mutates in-place (matching `Object.assign(icons, ...)`) to `BOX_ASCII` (`+`, `-`, `|`, `+`, `+`, `+`, `+`, etc.), restoring `BOX_UNICODE` whenever mode is not `'ascii'`.
  - `renderBox()` and `visibleLength()` remain 100% pure and exact-width.
- When `reducedMotion` is `true`:
  - `renderFrame()` renders a static indicator (`…`, or `...` in ASCII mode) instead of cycling `SPINNER_FRAMES`.
  - `src/tui.js` skips starting the 120ms spinner `setInterval` timer (zero idle wakeups while busy/loading).

#### Contextual Footer
- In **Simple View**, trim the bottom shortcut bar to the 6 everyday actions for the active tab, e.g. on `Installed`:
  `↑↓ Move · Enter Actions · Space Details · u Update · V Full · , Prefs · ? Help`
- In **Full View**, keep the full power-user shortcut footer (including `Space Details` / `V Simple` / `, Prefs`).

---

### 5.3 Centered Detail Popup (`Space` / `I`)

- Pressing **`Space`** or **`I` (Shift+I)** (or choosing `Inspect Details` in `Enter` Action Menu / Command Palette) opens a **centered detail popup** (`state.detailPopup = { scroll: 0 }`) rendered via `renderCenteredOverlay(...)` at `min(84, W - 4)` cols × `min(26, bodyH - 2)` rows.
- Works consistently in both `popup` and `split` modes (in `popup` mode it is the primary way to inspect an item without reflowing the list; in `split` mode it gives an expanded centered view on demand).
- **Zero duplicated detail logic:** Reuses the exact existing Inspector line builders for the active tab's selected item (`Installed` CLI/TUI/App/WSL row, `Discover` item, `Doctor` diagnostic, or `Ecosystem` item) rendered at the popup's `innerW`.
- **Controls:**
  - `↑`/`↓`, `j`/`k`, `PgUp`/`PgDn`, mouse wheel: scroll detail lines (clamped cleanly to `maxScroll`).
  - `c`: copy primary command/path via the existing serialized `copyTextToClipboard()` helper.
  - `Enter`: close popup and open the Actions menu for the same selected item.
  - `Esc` / `Space` / `I` / `q` (closes popup, NOT app!) / clicking outside popup: close popup and restore exact prior selection and scroll position.

---

### 5.4 Categorized Preferences Dialog (`src/tui/settings.js`)

Upgrade `src/tui/settings.js` in-place into a full-height 2-pane **Preferences** dialog (`min(94, W - 4)` × `min(28, bodyH - 1)`; gracefully collapses to single-pane category header when `W < 76`).

#### Categories (Left Rail)
1. **View & Chrome**
   - `View Mode` (`simple` / `full`)
   - `Inspector Pane` (`Auto (Popup/Split)` / `Popup Only` / `Split Pane`)
   - `Row Density` (`comfortable` / `compact`)
   - `Top Bar: RAM Usage` (`Auto (OFF/ON)` / `ON` / `OFF`)
   - `Top Bar: Doctor Count` (`Auto (OFF/ON)` / `ON` / `OFF`)
   - `Top Bar: WSL Status` (`Auto (OFF/ON)` / `ON` / `OFF`)
   - `Top Bar: Theme Name` (`Auto (OFF/ON)` / `ON` / `OFF`)
2. **Tabs**
   - `Installed` (locked `ON (Always)` — non-disableable anchor tab)
   - `Discover` (`Auto (ON)` / `ON` / `OFF`)
   - `Doctor` (`Auto (OFF/ON)` / `ON` / `OFF`)
   - `Ecosystem` (`Auto (OFF/ON)` / `ON` / `OFF`)
3. **Appearance**
   - `Color Theme` (opens existing live-preview `[t]` Theme Selector)
   - `Icon & Border Set` (`auto` / `nerd` / `unicode` / `ascii`)
   - `Reduced Motion` (`OFF` / `ON`)
   - `Mouse Support` (`ON` / `OFF`)
4. **Updates & Harnesses**
   - `Detect Desktop Apps` (`ON` / `OFF`)
   - `Keep Latest .old Backup` (`ON` / `OFF`)
   - `Pinned Versions` (opens existing `pick-pin` sub-modal)
   - `Ignored Harnesses` (opens existing `pick-ignore` sub-modal)
5. **Catalog & Advanced**
   - `Discover Limit / Category` (`5`, `10`, `15`, `20`, `30`, `All (0)`)
   - `Custom Registry URL` (opens existing masked `edit-url` sub-modal — credentials NEVER prefilled or exposed!)
   - `Show What's New on Upgrades` (`ON` / `OFF` — controls `showWhatsNew`)
   - `Open Welcome & What's New` (action row opening the Welcome / What's New card on demand)
   - `Custom Harnesses` (opens/shows `config.json`)
   - `Update Overrides` (opens/shows `config.json`)
   - `Reset All Settings` (opens existing `confirm-reset` sub-modal backed by atomic `replaceConfigSafe`)

#### Controls & Ergonomics Inside Preferences
- **Focus model (`focusPane: 'categories' | 'items'`, starts on `'items'`):**
  - `↑`/`↓` (`j`/`k`): navigate within focused pane.
  - `Tab` (or `[`/`]`): toggle focus between `categories` and `items`.
  - When on `categories`: `→` / `Enter` moves focus into `items`.
  - When on `items`: `←`/`→` cycles enum/tri-state (`Auto` → `ON` → `OFF`), `Enter`/`Space` toggles or opens sub-modal.
- **Inline `/` Filter (`searchMode`):** Pressing `/` focuses a search input at the top right of Preferences (`Search preferences…`) and filters settings **across all categories** using `fuzzyScore` (reused from `src/tui/palette.js`), displaying each matched setting with its category tag. Printable keys only edit the query; `Enter`/`↓` moves into filtered results; `Esc` clears search (second `Esc` closes Preferences).
- **Modified-from-default indicator (`•`):** Any persisted setting differing from `DEFAULT_CONFIG` (including explicit non-`null` `ui.*` overrides) displays an accent `•` marker.
- **Per-setting reset (`Backspace`):** Resets *only the highlighted setting* back to its default (`null` / `Auto` for `ui.*` overrides, default value for globals, `null` for `registryUrl`), saves atomically, and updates live state immediately.
- **Live preview:** Every toggle applies immediately to `state` so the underlying TUI frame updates in real time.
- **Mouse support:** Click any category in the left rail, click any setting row to select/toggle, clamped wheel scrolling per pane and sub-modal.

---

### 5.5 Re-openable Welcome & What's New Card (`src/tui/welcome.js`)

#### Offline What's New Parser (`parseChangelogForVersion(changelogText, targetVersion)`)
- Reads bundled `CHANGELOG.md` (resolved relative to `import.meta.url`, already shipped in `package.json` `"files"`, bounded read up to 256 KB via single-FD `openSync`/`fstatSync`/`readSync` — zero network calls, zero `renderFrame()` I/O!).
- Extracts the section matching `## [<targetVersion>]` (falling back to the latest released `## [x.y.z]` section, or `## [Unreleased]` in dev checkouts if `targetVersion` isn't yet cut).
- Parses concise section highlights (`Added`, `Changed`, `Fixed`, `Security`) into clean, sanitized plain-text bullet items (`sanitizeText(...)`, stripping markdown backticks/bold markers cleanly) capped at a readable scrollable list.
- Loaded once during `startTui()` into `state.whatsNew = { version, date, items }`.

#### Three Clear Modes
1. **`first-run` mode (auto-triggered on fresh install):**
   - Triggered ONLY when interactive TTY + `!process.env.CI` + `!HM_NO_WELCOME` + no `--simple`/`--full` flag + **no `config.json` exists on disk** (`!configExistedBeforeLaunch`).
   - Shows:
     - Welcome header (`Welcome to Harness Manager vX.Y.Z`)
     - 3 live-preview setup controls: `View Mode` (`Simple (Recommended)` / `Full`), `Color Theme` (live preview), `Icon & Border Set` (`Auto` / `Nerd` / `Unicode` / `ASCII`)
     - Compact highlights of what's in this release (scrollable if tall)
     - Actions: **`[ Get Started (Enter) ]`** (saves `{ viewMode, theme, icons, lastSeenVersion: currentVersion }`) and **`[ Skip (Esc) ]`** (saves `{ lastSeenVersion: currentVersion }` keeping Simple defaults).
2. **`whats-new` mode (auto-triggered once per version upgrade):**
   - Triggered ONLY when interactive TTY + `!process.env.CI` + `!HM_NO_WELCOME` + no `--simple`/`--full` flag + `configExistedBeforeLaunch` + `config.showWhatsNew !== false` + (`config.lastSeenVersion === null` OR `compareSemver(currentVersion, config.lastSeenVersion) > 0`).
   - Shows:
     - Header (`What's New in Harness Manager vX.Y.Z`)
     - Scrollable release highlights from bundled `CHANGELOG.md`
     - Subtle footer hint noting you can mute upgrade cards anytime in `[,] Prefs → Show What's New`
     - Actions: **`[ Continue (Enter / Esc) ]`** and **`[ Open Preferences (,) ]`** — both persist `{ lastSeenVersion: currentVersion }` so the card appears strictly once per version!
3. **`manual` mode (re-openable anytime):**
   - Opened anytime via Command Palette (`:` -> `Welcome & What's New`), Preferences (`Catalog & Advanced` -> `Open Welcome & What's New`), or Help (`[?]`).
   - Shows BOTH the What's New highlights for the running version AND the quick setup controls (`View Mode`, `Theme`, `Icons`), saving any changes cleanly on `Enter` / closing without mutating on `Esc`.

#### Safety & Reset Behavior
- `hm config reset --yes` and TUI `Reset All` write `{ ...DEFAULT_CONFIG, lastSeenVersion: currentVersion }` via `replaceConfigSafe` so resetting settings never unexpectedly re-triggers a welcome/upgrade card on next launch.
- If persisting `lastSeenVersion` fails (e.g., read-only filesystem), the card still dismisses cleanly for the session with a non-blocking warning notice (never trapping the user).
- `q` / `Ctrl+C` inside the Welcome / What's New card always exits cleanly with full terminal restoration.

---

### 5.6 CLI Parity & Command Palette (`bin/hm.js`, `src/tui/palette.js`)

- **CLI launch flags (`bin/hm.js`):**
  - `hm --simple`: launch TUI in Simple View for this session (does not write `config.json`; suppresses auto Welcome/What's New card).
  - `hm --full`: launch TUI in Full View for this session (does not write `config.json`; suppresses auto Welcome/What's New card).
  - Passing both `--simple` and `--full` exits with POSIX code `2` and a clear stderr error.
- **CLI config subcommands (`hm config`):**
  - `hm config view <simple|full>`: persist `viewMode`.
  - `hm config density <comfortable|compact>`: persist `density`.
  - `hm config icons <auto|nerd|unicode|ascii>`: add `ascii` to allowlist.
  - `hm config reduced-motion <on|off>`: sole canonical subcommand (`on` => `reducedMotion: true`, `off` => `reducedMotion: false`).
  - `hm config whats-new <on|off>`: persist `showWhatsNew`.
  - `hm config show` / `hm config --json`: display `viewMode`, `density`, `reducedMotion`, `showWhatsNew`, `lastSeenVersion`, and active `ui` overrides alongside existing keys.
  - Update `COMMAND_SPECS`, `--help`, and `hm completion <pwsh|bash|zsh>` accordingly.
- **Command Palette (`src/tui/palette.js`):**
  - Add commands:
    - `Toggle Simple / Full View` (`V`)
    - `Open Preferences` (`,`)
    - `Inspect Selected Item Details` (`Space` / `I`)
    - `Show Welcome & What's New`
    - `Toggle Row Density (Comfortable / Compact)`
    - `Toggle Reduced Motion`
    - `Cycle Icon & Border Set (auto / nerd / unicode / ascii)`
  - Keep `Go to Doctor` and `Go to Ecosystem` available even when hidden (opening via `tempRevealedTab`).

---

## 6. Key Calls Made & Boundaries Left to the Builder

### Calls Settled Here (Check While Reviewing)
1. **Shortcuts:** `V` (Shift+V) toggles Simple ↔ Full (persisting `viewMode` to `config.json` like `n`/`m`/`a`, while keeping explicit `ui.*` overrides intact); `Space` / `I` (Shift+I) opens the centered detail popup; `v` stays Release Notes/Preview and `i` stays Install.
2. **`Discover` & `Ecosystem` wide layout in Simple View:** Keep their left Categories/Sections rail at `W >= 108` and remove ONLY the right-hand Inspector pane (`Rail | Wide List`) so clickable rail controls stay accessible.
3. **Reduced Motion CLI name:** Canonical `hm config reduced-motion <on|off>` (`on` = animations disabled) to avoid polarity ambiguity.
4. **Welcome / What's New trigger:** Unified around `lastSeenVersion` + `showWhatsNew` + offline bundled `CHANGELOG.md` parsing (`Reset All` preserves `lastSeenVersion: currentVersion`).

### Left to the Builder
- Exact box dimensions, padding, and color tokens for the Preferences 2-pane overlay, centered detail popup, and Welcome / What's New card (following `src/ansi.js` tokens, `NO_COLOR`, and `ascii` border safety).
- Exact test grouping inside `test/hm.test.js` (must cover: `resolveEffectiveUi` preset + override + CLI session override + `Backspace` reset to `null`; `V` lossless toggle; hidden-tab navigation & `tempRevealedTab` fallback; `Space`/`I` centered detail popup scroll & Esc focus restoration; categorized Preferences navigation, `/` filter, masked `edit-url`, `wave4 #4` compatibility; `icons: 'ascii'` borders + `reducedMotion` static spinner; `parseChangelogForVersion` + Welcome/What's New `first-run` / `whats-new` / `manual` / CI-suppression / `Reset All` behavior; and `hm --simple`, `hm --full`, `hm config view|density|icons ascii|reduced-motion|whats-new` CLI parity).
