# TUI Guide

Run `hm` with no arguments to open the interactive terminal UI. Startup renders cached versions on the first frame while background probes refresh online versions and ecosystem metadata.

## Simple View vs Full View

`hm` starts in Simple View by default: two tabs (`Installed` and `Discover`), a compact header, and a centered Detail Popup (`Space` or `I`).

Press `V` anytime to switch to Full View, which adds `Doctor`, `Ecosystem`, clickable top-bar telemetry chips (self-update, available updates, Doctor count, WSL status, AI RAM usage), and a right-hand split Inspector pane. Pass `--simple` or `--full` for a single session, or persist your default with `hm config view <simple|full>`.

## Tabs

1. `Installed` (`1`): Detected AI coding CLIs, companion desktop apps, and (on Windows) a `WSL` filter pill that reads stopped distros without waking `vmmemWSL`. Supports batch selection (`b` / `*` / `B`), in-app updates, deduplication, and native doctor runs.
2. `Discover` (`2`): 3-pane browser for the offline-first 113-entry catalog across CLIs, Apps, Utilities, MCP servers, Skill packs, and LSPs, with `NEW`, `Trending`, and `Works with` labels.
3. `Doctor` (`3`): Diagnostics across configs, MCP quoting, instruction files, auth overrides, duplicate installs, architecture mismatches, cache bloat, and plaintext secrets, with one-key repairs, redacted report copy (`R`), and AI-agent handoff (`a` from a text preview or completed output modal).
4. `Ecosystem` (`4`): Inspects MCP servers (including grouped sync matrix `G`), installed agent skills (version drift and diff viewer `v`), hooks/plugins, LSPs, configs/auth, and global/workspace rules.

## Modals and overlays

- Command Palette (`:` or `Ctrl+P`) searches and invokes any tab, action, or hidden view from the keyboard.
- Preferences (`P` or `,`) groups settings into `View & Chrome`, `Tabs`, `Appearance` (`Color Theme`, `No-Color Mode`, `Icon Set`, `Reduced Motion`, `Mouse Support`, `Taskbar Progress`), `Updates & Harnesses`, and `Catalog & Advanced`.
- Detail Popup (`Space` or `I`) shows full details for the selected row (`c` copies redacted details), and Action Palette (`Enter` or double-click) lists contextual actions.
- Streaming Output Modal displays live output for updates, installs, and repairs (`x` or `Ctrl+C` cancels the process tree; `G` toggles `[FOLLOW]`/`[PAUSED]`; `c` copies up to 600 redacted lines; `a` hands a redacted troubleshooting bundle to an installed coding agent).
- Theme Selector (`t`) previews 17 built-in dark, light, and ANSI-16 themes plus custom JSON themes tagged `[custom]`.
- Live Processes & Memory (`M`) lists running AI CLIs, companion desktop apps, macOS `.app` Helper RAM, and WSL2 memory usage; Activity & Notices (`N`) shows the scrollable session log (`c` clears history).
- Backups and Bug Report open from the Command Palette (`:`) to manage local config snapshots or preview a redacted GitHub bug report before opening your browser.

## Keyboard and mouse shortcuts

### Global navigation

| Input | Action |
|---|---|
| `←` / `→`, `1`..`4`, `Tab` | Switch tabs (`Installed`, `Discover`, `Doctor`, `Ecosystem`) |
| `↑` / `↓`, `j` / `k`, `PgUp` / `PgDn`, `Home` / `End` | Move row selection or scroll active modal |
| `[` / `]` | Scroll the split Inspector pane up or down |
| `g` / `s` / `/` | Cycle category filter pills / cycle sort order / live text search |
| `Enter` | Open contextual Action Palette |
| `Space` / `I` | Open centered Detail Popup (`c` copies redacted details) |
| `:` / `Ctrl+P` | Open global Command Palette |
| `P` / `,` | Open Preferences modal |
| `V` | Toggle Simple View and Full View |
| `v` | Preview changelog (`Installed`/`Discover`) or `SKILL.md` / redacted config (`Ecosystem`/`Doctor`) |
| `b` / `*` / `B` | Toggle row checkbox (`b`/`*`) or batch-toggle visible outdated items (`Installed`) / first 10 visible installable items (`Discover`) (`B`) |
| `r` | Force refresh local scan, online versions, and Discover registry |
| `t` | Open live-preview Theme Selector |
| `M` | Open Live Processes & Memory modal |
| `N` | Open Activity & Notices log |
| `Ctrl+U` / `R` | Run `hm` self-update / restart `hm` after an update completes |
| `n` / `m` | Cycle icon mode (`auto`/`nerd`/`unicode`/`ascii`) / toggle mouse support |
| `Esc` | Clear multi-select, clear active filter/search, or close top modal |
| `?` / `q` | Toggle shortcut help / quit |
| `Mouse` | Click top-bar chips, tabs, pills, or rows; double-click for Action Palette; wheel to scroll (`Shift`+drag copies terminal text) |

### Tab-specific shortcuts

| Tab | Key | Action |
|---|---|---|
| `Installed` | `u` / `U` | Update (or repair) selected item or batch selection / update visible outdated items |
| `Installed` | `x` / `p` / `d` | Open Dedupe Picker / add off-`PATH` dir to User `PATH` / run native doctor |
| `Installed` | `l` / `a` | Launch selected desktop app / toggle companion desktop app detection |
| `Installed` (`WSL` pill) | `w` / `S` | Wake and scan WSL distro / stop running distro or shut down WSL2 |
| `Discover` | `i` / `o` / `H` / `L` | Install selected or batched items / open homepage / hide installed / cycle category cap (`10` -> `20` -> `All`) |
| `Doctor` | `f` / `F` / `o` | Fix selected issue / repair all fixable issues / open file or native doctor |
| `Doctor` | `d` / `D` / `c` / `C` | Remove selected duplicate / all duplicates / clean `.old` backups / purge all including `.broken-*` |
| `Doctor` | `B` / `R` / `K` | Run batch native doctors / copy redacted Markdown report / prune bloated cache |
| `Ecosystem` | `G` / `H` / `b` | Toggle grouped MCP sync matrix / hide unconfigured entries / cycle harness pivot |
| `Ecosystem` | `o` / `p` / `i` / `d` | Open config or skill directory / add off-`PATH` LSP dir to `PATH` / jump to Discover install / remove duplicate skill |
| Output modal | `x` / `Ctrl+C` / `G` / `c` / `a` | Cancel command / toggle log follow / copy redacted output / hand off to AI agent |
