# TUI Guide

[README](../README.md) › TUI guide

Run `hm` with no arguments to open the interactive terminal UI. Startup renders cached versions on the first frame while background probes refresh online versions and ecosystem metadata.

**Audience:** Anyone using the interactive terminal UI.

## Screenshots

![Harness Manager TUI: Installed view](./images/screenshot-installed.png)

![Harness Manager TUI: Simple View Detail Popup](./images/screenshot-simple-popup.png)

![Harness Manager TUI: 3-Pane Discover view](./images/screenshot-discover.png)

![Harness Manager TUI: Doctor view](./images/screenshot-doctor.png)

![Harness Manager TUI: Ecosystem view](./images/screenshot-ecosystem.png)

![Harness Manager TUI: Live Theme Selector](./images/screenshot-themes.png)

## Simple View vs Full View

`hm` starts in Simple View by default: two tabs (`Installed` and `Discover`), a quiet header, a `U update all (N)` footer hint on `Installed` when updates are available, and a centered Detail Popup (`I`, or `Space` outside Doctor). The header shows only alerts you can act on: `N updates`, a clickable Doctor finding badge (press `3` or click it to open `Doctor`), and `REMOTE` while remote control is on. When nothing needs attention it shows one subtle `✓ healthy` mark.

The footer shows at most five hints on every tab: `Enter actions`, one verb for the selected row (such as `u update`, `U update all (N)`, `i install`, `f fix`, or the active batch verb), `/ filter`, `: commands`, and `q quit`. Every other key still works. `?` Help and the `:` Command Palette list them, and each palette entry shows its key.

The idle footer explains the selected row. An error or notice takes priority. On narrow screens, the footer can omit the filter and command hints. Both keys still work.

A `manual update` badge (`by hand` on narrow screens) means a newer version exists and `hm` has no update command. An `app-managed` CLI updates with its desktop app. The `installed` badge shows that an item is present. The `current` badge means its version matches the latest known version.

Press `V` anytime to switch to Full View, which adds `Doctor`, `Ecosystem`, clickable top-bar telemetry chips (self-update, installed count, available updates, Doctor count, WSL status, AI RAM usage, theme name), and a right-hand split Inspector pane. To keep Simple View but see the telemetry chips, turn on a `Header:` chip in Preferences (`P`). Pass `--simple` or `--full` for a single session, or persist your default with `hm config view <simple|full>`.

In Full View, `Discover` and `Ecosystem` show the category list, item list and Inspector side by side from 128 columns. At 110 columns, the filters move above the item list. `Discover` hides `NEW` badges when more than a quarter of the results are new.

On a narrow terminal (down to 60x18) the tab strip drops icons, then counts, then shortens labels to `Inst`, `Disc`, `Doc`, and `Eco`. If the tabs still do not fit, the strip scrolls so the active tab stays on screen. At every size, a toast sits on the bottom border row and covers no content.

## Tabs

1. `Installed` (`1`): Detected AI coding CLIs, companion desktop apps, and (on Windows) a `WSL` filter pill that reads stopped distros without waking `vmmemWSL`. Supports batch selection (`b` / `*` / `B`), in-app updates, deduplication, and native doctor runs.
2. `Discover` (`2`): Browser for the offline-first 157-entry catalog across CLIs, Apps, Utilities, MCP servers, Skill packs, and LSPs, organized with sub-category accordions (`c`/`C`), filtered to your active platform/WSL environment with `NEW`, `Trending`, `Works with`, and `Pairs with` labels.
3. `Doctor` (`3`): Diagnostics across configs, MCP quoting, instruction files, `.gitignore` leaks, shadowed `hm` installs, auth overrides, duplicate installs, architecture mismatches, cache bloat, and plaintext secrets, tagged by fixability tier (`[auto]`, `[diff]`, `[manual]`) with one-key repairs (`f`/`F`) and redacted report copy (`c`). A `[manual]` finding has no automatic fix: `v` opens a redacted preview of the file with numbered remediation steps. Pressing `a` (Ask Agent) on any finding launches the chosen coding agent inside an isolated temporary scratch workspace (`AGENTS.md`/`CLAUDE.md`, full redacted `context.md`/`context.json` including sibling findings, and a two-way `hm_troubleshoot` MCP bridge or `hm troubleshoot-report` CLI fallback). Returned bug drafts and verified field-fix reports open in `hm`'s redacted Preview modal (`Bug Report Preview` or `Field Fix / Rule Improvement`) so you always review before anything is shared.
4. `Ecosystem` (`4`): Inspects MCP servers (including grouped sync matrix `G`), installed agent skills (version drift and diff viewer `v`), hooks/plugins, statuslines (Claude Code, Codex, Gemini CLI, OpenCode, Hermes), LSPs, configs/auth, global/workspace rules, and Shell Profiles (`~/.zshrc`, `~/.bashrc`, PowerShell profiles, and similar startup files, shown as `PROFILE`, `SHELL`, `PATH / AI ENV`, and `BACKUP` columns; AI variable values are never shown).

## Modals and overlays

- Command Palette (`:` or `Ctrl+P`) searches and invokes any tab, action, or hidden view from the keyboard, including **Capture Redacted Repro Bundle** (prompts with redaction/safety guarantees and writes a single-file `.hm-repro.json` bundle asynchronously with `0600` permissions without blocking rendering).
- Preferences (`P` or `,`) groups settings into `View & Chrome`, `Tabs`, `Appearance` (`Color Theme`, `No-Color Mode`, `Icon Set`, `Reduced Motion`, `Mouse Support`, `Taskbar Progress`), `Updates & Harnesses`, `Catalog & Advanced` (including `Network Timeout`), and `Shortcuts`, shows active CLI/env session-override badges, and applies changes live.
- Settings Advisor (`W`) walks through versioned recommended settings for `hm` and detected AI harnesses (`hm setup`), showing secret-redacted diff previews and creating a restorable backup before applying external harness config edits (or showing `advise-only` instructions when a format cannot be safely patched).
- Detail Popup (`I`, or `Space` outside Doctor) shows full details for the selected row (`c` copies redacted details), and Action Palette (`Enter` or double-click) shows up to three item actions plus `More options ▸`. Press `m` or `→` to open the submenu (or select the `More options ▸` row and press `Enter`); it groups secondary item actions under `Item` (destructive ones such as `Uninstall` last) and tab-wide actions (Backups, Report issue, Doctor report) under `Tab`. `Esc` or `←` returns to the main list.
- Streaming Output Modal displays live output for updates, installs, and repairs without clearing lines on spinner resets, finishes with an outcome banner (including version deltas), shows an outcome toast, and records the outcome in Activity & Notices (`N`) (`x` or `Ctrl+C` cancels the process tree; `G` toggles `[FOLLOW]`/`[PAUSED]`; `c` copies up to 600 redacted lines; `a` launches an installed coding agent in an isolated troubleshooting scratch workspace with up to 400 redacted output lines and a live `hm` MCP return bridge, in a side-by-side split when `hm` runs inside `rex`, `tmux`, or `herdr`).
- Theme Selector (`t`) previews 17 built-in dark, light, and ANSI-16 themes plus custom JSON themes tagged `[custom]`.
- Live Processes & Memory (`M`) lists running AI CLIs, companion desktop apps, macOS `.app` Helper RAM, and WSL2 memory usage. When `rex`, `tmux`, or `herdr` is active it also lists the live agent panes ordered by urgency (`blocked`, `error`, `done`, `working`, `idle`, then panes with no status) with a `N waiting` count when any pane is blocked: `Tab` or `[` / `]` selects a pane, `b` jumps to the first blocked pane, `f` jumps to the selected pane, and `p` peeks at its redacted output.
- Activity & Notices (`N`) shows the scrollable session log (`c` copies, `X` or `Delete` clears session notices), followed by saved history from the persistent activity log (`hm log`; `hm log --clear` deletes it).
- Backups & Restore opens from the Command Palette (`:`) or Action Menus (`Enter` > `More options ▸`). Snapshots display local-time labels and distinct `[manual]`, `[auto]`, `[pre-op]`, `[pre-restore]`, and `[pinned]` badges. Press `n` for a quick checkpoint, `N` to enter a custom checkpoint note, `p` to pin or unpin, `d` (or `Delete`) to delete, `P` to prune old snapshots, `e` to export (`Tab` toggles redacted vs plaintext), and `Enter` to browse files (`v` redacted diff, `r` restore file, `R` restore all).
- Bug Report opens from the Command Palette (`:`), Action Menus (`Enter` > `More options ▸`), `!` / `Ctrl+B`, or `[B]` inside Notices (`N`), Text/Diff previews, Detail Popup, Log Modal, and Help (`?`). The Bug Report preview shows a transparent, opt-outable Environment GUID and OS/Node summary, supports inline `e` description editing, cycles scoped diagnostics (`focused` / `full` / `off`) with `d`, toggles a redacted `--single-file` repro bundle summary (capturing asynchronously or attaching the latest captured `.hm-repro.json` bundle) with `r`, and submits via browser (`o`) or `gh` (`g`). Press `Tab` in the Bug Report preview to switch to **Recorded Errors**: every secret-redacted error `hm` recorded, grouped by fingerprint, with its occurrence count, assigned `#NNN`, and last known GitHub status (`open`, `in progress`, `closed`, `fixed in vX.Y.Z`). Press `U` twice to file all new errors as GitHub issues in one batch, `r` to refresh issue status, `x` to dismiss the selected error, `PgUp` / `PgDn` to move a page, and `Tab` to return. The Command Palette (`:`) entry `Recorded Errors` opens this tab directly. The footer shows a `! N new errors` badge while recorded errors wait to be uploaded.
- About (`?` then `a`, Command Palette `view:about`, or Preferences `P`) shows `harness-mgr` version, update status, MIT license, runtime details, and `~`-redacted install, config, cache, and backup paths, with `[c]` copy, `[u]` update check, `[o]` homepage, and `[w]` What's New. Wide terminals (68+ columns) show the littledog industries portrait beside the details; it stacks above them from 64 columns and becomes a one-line wordmark below that. The portrait animates only while About is open, stays still with Reduced Motion, and uses an ASCII drawing with `--ascii` or `NO_COLOR`. The Repo, Docs, Issues, and Org links open with a mouse click, through the terminal's own OSC 8 hyperlinks, or with `Tab`/`Shift+Tab` and `Enter`; only `https://` links open.
- The What's New card (first run, after an upgrade, or `[w]` in About) has three tabs: `Overview` (short digest), `This Release` (every user-facing note for this version), and `Full Changelog` (every bundled release, offline, with releases newer than the last one you saw marked). `Tab` or `1`-`3` switches tabs (`←` / `→` too on the upgrade card; during setup they change values), `[` / `]` jumps between releases, `↑` / `↓` scrolls (during setup they move through the setup rows first), and `o` or `g` opens the changelog on GitHub.
- When launched with `--remote-control`, `--remote-http`, `--remote-lan`, or `--remote-listen`, the top header displays a `REMOTE` / `REMOTE RO` / `REMOTE LAN` badge and Command Palette adds `Remote Control Connection Info`.

## Keyboard and mouse shortcuts

The tables show the defaults. Changes in **Preferences > Shortcuts** take effect immediately and persist across sessions.

1. Press `P` or `,` to open Preferences. Press `[` from the first category to reach Shortcuts.
2. Press `/` to search by scope, action or key. Press `Enter` to leave search.
3. Select a row and press `Enter`. Press the new key or `Esc` to cancel. A dot marks each change.
4. To restore one default, press `r` or `Backspace`. If another action uses that default, move it first.
5. To restore every default, select **Reset all shortcuts** and press `Enter`. Press `y` to confirm or `Esc` to cancel.

Use a printable ASCII character or `Ctrl` plus a letter. Case matters. Tab numbers 1 to 9, navigation keys, `F6`, `Ctrl+C` and `Ctrl+Z` stay fixed.
Lowercase `y` confirms actions, `Space` can approve a prompt, and `x` cancels a running command.
You can move a default `Space` or `x` shortcut to another key. You cannot assign these keys to other actions.
The editor also blocks keys that save or submit changes in the dialog they open.
Terminals treat `Ctrl+H`, `Ctrl+I`, `Ctrl+J` and `Ctrl+M` as Backspace, Tab or Enter. These keys also stay fixed.
A global shortcut must be free on every tab where it applies. Separate tabs can share a key. Modal controls stay fixed.

### Global navigation

| Input | Action |
|---|---|
| `←` / `→`, `1`..`4`, `Tab` | Switch tabs (`Installed`, `Discover`, `Doctor`, `Ecosystem`) |
| `↑` / `↓`, `j` / `k`, `PgUp` / `PgDn`, `Home` / `End` | Move row selection or scroll active modal |
| `[` / `]` | Scroll the split Inspector pane up or down |
| `g` / `s` / `/` | Cycle category filter pills (on Doctor, `g` opens the fix group menu) / cycle sort order / live text search |
| `Enter` | Open contextual Action Palette |
| `Space` / `I` | Open centered Detail Popup (use `I` on Doctor, `c` copies redacted details) |
| `:` / `Ctrl+P` / `Ctrl+K` | Open global Command Palette |
| `P` / `,` | Open Preferences modal |
| `W` | Open Settings Advisor (`hm setup`; opens newly introduced recommendations when an upgrade notice is active) |
| `V` | Toggle Simple View and Full View |
| `v` | Preview changelog (`Installed`/`Discover`) or `SKILL.md` / redacted config (`Ecosystem`/`Doctor`) |
| `b` / `*` / `B` | Toggle row checkbox (`b`/`*`) or batch-toggle visible outdated items (`Installed`) / first 10 visible installable items (`Discover`) (`B`) |
| `r` | Refresh only the selected item, bypassing its caches (the local host when nothing is selected) |
| `R` | Full refresh: local host, online versions, and Discover registry, bypassing caches (stopped WSL distros stay stopped) |
| `t` | Open live-preview Theme Selector |
| `M` | Open Live Processes & Memory modal |
| `N` | Open Activity & Notices log |
| `Ctrl+U` / `R` | Run `hm update` / restart `hm` after an update completes |
| `!` / `Ctrl+B` | Open secret-redacted Bug Report & Full Diagnostics preview for the active tab/item (`Tab` switches to the Recorded Errors tab) |
| `F6` | Cycle through [cell details](configuration.md#mouse-hover) without changing the selected row |
| `n` / `m` | Cycle icon mode (`auto`/`nerd`/`unicode`/`ascii`) / toggle mouse support |
| `Esc` | Clear multi-select, clear active filter/search, or close top modal |
| `?` / `q` | Toggle shortcut help / quit |
| `Ctrl+Z` | Suspend `hm` to the shell on macOS, Linux, and WSL (restores the terminal first; `fg` resumes and repaints). No effect on Windows or while remote control is active |
| `Mouse` | Click top-bar chips, tabs, pills, or rows; double-click for Action Palette; wheel to scroll (`Shift`+drag copies terminal text) |

### Tab-specific shortcuts

| Tab | Key | Action |
|---|---|---|
| `Installed` | `u` / `U` | Update (or repair) selected item or batch selection / update visible outdated items |
| `Installed` | `x` / `p` / `d` | Open Dedupe Picker / add off-`PATH` dir to User `PATH` / run native doctor |
| `Installed` | `l` / `o` / `a` | Launch selected desktop app / open homepage / toggle companion desktop app detection |
| `Installed` / `Discover` / `Ecosystem` | `X` | Uninstall the selected MCP server, skill, utility, LSP, desktop app, or harness (`hm uninstall`): a confirmation dialog with Cancel selected lists every config entry, skill link, and package command; MCP servers with several harnesses or a package get checkboxes; a backup is taken first |
| `Installed` (`WSL` pill) | `w` / `S` | Wake and scan WSL distro / stop running distro or shut down WSL2 |
| `Discover` | `i` / `o` / `f` / `F` / `c` / `C` / `H` / `L` | Install selected or batched vetted items / open homepage / cycle feed filter (`f`) / toggle feed subscriptions (`F`) / cycle sub-category (`c` forward, `C` backward) / hide installed / cycle category cap (`10` -> `20` -> `All`). An item with missing toolchain prerequisites opens one numbered install plan; `Enter` installs every step in order. The Inspector `Requires:` row shows each prerequisite as installed or missing |
| `Doctor` | `f` / `o` | Fix the selected finding or batch / open the file or native doctor |
| `Doctor` | `F` | Review all fixable findings across filters. With both tiers, choose Safe-auto only or All fixable. Tier 2 opens a grouped diff review with Cancel selected. After approval, Doctor backs up eligible files together before edits. Other fixes keep their own safeguards. Manual-guided findings need individual review. Use `f` on a local npm repair to review its postinstall command separately. |
| `Doctor` | `a` | Ask Agent about the selected finding at any tier, even with a batch selected |
| `Doctor` | `S` (Shift+S) or `Ctrl+A` | Select all visible fixable findings, or clear them if all are selected |
| `Doctor` | `Space` / `g` | Toggle selection on one fixable finding / pick fix group (`Tier 1 Safe`, `MCP`, `Skills`, `PATH`, `Hooks`, `LSP`) |
| `Doctor` | `v` | Preview the redacted file and remediation steps for a `[manual]` finding |
| `Doctor` | `d` / `D` / `O` / `C` | Remove selected duplicate / all duplicates / clean `.old` backups / purge all including `.broken-*` |
| `Doctor` | `i` / `x` / `p` | Jump to Discover install (missing MCP, LSP, or toolchain) / open Dedupe Picker or shadowed `hm` fix / add off-`PATH` dir to `PATH` |
| `Doctor` | `B` / `c` / `E` / `K` / `A` | Run batch native doctors / copy redacted Markdown report / export work-safe offline bundle / prune bloated cache / audit past Doctor fixes |
| `Ecosystem` | `G` / `H` / `b` | Toggle grouped MCP sync matrix / hide unconfigured entries / cycle harness pivot |
| `Ecosystem` (Shell Profiles) | `d` / `h` / `u` | Diff the selected profile against its latest backup / open its Time Machine history / request a restore if a backup exists. `r` always refreshes |
| `Ecosystem` | `o` / `p` / `i` / `f` | Open config or skill directory / add off-`PATH` LSP dir to `PATH` / jump to Discover install / resolve skill drift. To remove an eligible skill copy, press `Enter`, select the removal action under More options and check the confirmation prompt |
| Resolve Skill Drift | `l` / `c` / `d` / `k` / `Esc` | Link the stale copy to the canonical skill (POSIX symlink or Windows directory junction) / copy the canonical files over it / view the diff / keep the copies separate (pins the override in `pinnedSkillOverrides`) / cancel. Opens with `f` on a `skill-override` finding in Doctor or a customized skill in Ecosystem |
| Output modal | `x` / `Ctrl+C` / `G` / `c` / `a` | Cancel command / toggle log follow / copy redacted output / hand off to AI agent |
| Processes modal (`M`) | `Tab` / `[` / `]` / `b` / `f` / `p` | Select next or previous live agent pane / jump to first blocked pane / jump to selected pane / peek at its redacted output |
| Backups modal (`:` > Backups) | `n` / `N` / `p` / `d` / `P` / `e` | Quick checkpoint / checkpoint with custom note / pin or unpin / delete snapshot / prune old snapshots / export snapshot (`Tab` toggles redacted vs plaintext) |

## Visual UX review

To capture every screen across themes, icon modes, and `NO_COLOR` as images, see [ux-review.md](./ux-review.md).
