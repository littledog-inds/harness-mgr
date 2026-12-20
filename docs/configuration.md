# Configuration

[README](../README.md) › Configuration

Where `hm` keeps its files, every `config.json` key and environment variable, custom themes, the `hm.json` project manifest, and how local backups work.

**Audience:** Users who want to change defaults, pin versions, add themes, or understand backups.

## State and cache locations

`hm` stores settings and caches per user (migrating legacy `harness-manager` directories automatically on first run):

- **Windows:** `%LOCALAPPDATA%\harness-mgr\`
- **Linux, macOS, and WSL:** `${XDG_CONFIG_HOME:-~/.config}/harness-mgr/` and `${XDG_CACHE_HOME:-~/.cache}/harness-mgr/`

Files inside these directories:

- `config.json`: persistent user preferences (written atomically with `0600` permissions on POSIX)
- `activity.jsonl`: bounded, secret-redacted log of past CLI and TUI mutations, including `backupId` when a pre-mutation or backup snapshot was created (`hm log`; mode `0600`)
- `inventory-cache.json`: non-sensitive first-frame TUI inventory cache (mode `0600`; skipped with `hm --fresh`)
- `backups/`: local content-addressable backup store (`blobs/<sha256>.gz`, `snapshots/<id>.json`, and `quarantine/` for manifests that `hm backup verify --repair` moved aside)
- `themes/*.json`: user-defined custom color themes
- `version-cache.json`: installed binary version cache (keyed by path, size, and mtime), online version cache (10-minute TTL), and GitHub star cache (6-hour TTL)
- `node-deprecation.stamp` is an empty file. Its modification time limits the Node.js warning to once per 24 hours across routine commands and TUI sessions. `hm doctor` and read-only commands bypass the limit. If the cache fails, `hm` still prints the warning.
- `wsl-cache.json`: last-known WSL harness and LSP inventory per distro for offline viewing
- `usage-stats.json`: optional local-only command and TUI tab counters written only when `telemetry` is explicitly opted in (`0600` permissions; never sent over the network)

### Concurrent edits

When a command changes an existing file based on an earlier read, `hm` checks the original bytes before replacement.
If the bytes changed, read the file again before you retry. Guarded `hm` writers in the same directory share a lock during this check and replacement.
The writer reserves `.hm-write-directory.lock` and its recovery files. Choose a different name for saved output.

An editor or package manager can save the file between the final check and the rename. In that interval, the last rename wins.
This also applies when `hm` rolls back an npm policy change in `package.json`. Finish external edits before you run a command against the same file.

For a planned creation, `hm` publishes the complete file only if the name is still available.
Guarded writes need hard links or a native move that refuses to overwrite an existing name.
When the volume supports neither operation, as on macOS exFAT, `hm` stops with `ENOTSUP` and preserves the destination.

Some filesystems expose short names such as `FILE.TXT` as aliases. If `hm` cannot identify the staging volume, it preserves a file that appears during creation.
On Linux without `/proc`, a separate staging volume needs an absolute path to the running Node executable for that check.

## `config.json` keys

Inspect active values with `hm config` and update them via `hm config <key> <value>` or the TUI Preferences modal (`P` or `,`):

| Key | Default | Description |
|---|---|---|
| `viewMode` | `"simple"` | Default TUI preset (`"simple"` or `"full"`) |
| `density` | `"comfortable"` | Table row density (`"comfortable"` or `"compact"`) |
| `keybindings` | `{}` | TUI shortcuts that differ from the defaults. Run `hm config keybindings` to see overrides. Use `hm config keybindings doctor.askAgent z` to assign `z`, `hm config keybindings doctor.askAgent default` to reset one, or `hm config keybindings reset` to reset all. See [Shortcuts](tui-guide.md#keyboard-and-mouse-shortcuts). |
| `askAgent` | `null` | Agent that Doctor **Ask Agent** `[a]` hands off to without the picker: `claude`, `codex`, `opencode`, `agy`, `hermes`, `gemini`, `aider`, or `pi`. `null` shows the picker. If the agent is not installed, the picker opens with a notice. Set it with `hm config ask-agent <id\|prompt>`, in Settings, or with the picker's "Set chosen agent as default" toggle. |
| `troubleshootAllowWrite` | `true` | Pass `--allow-write` to one-shot `hm mcp-server` instances launched by TUI `[a]` troubleshooting sessions (`hm config troubleshoot-allow-write <on\|off>`). Always forced `false` in read-only remote-control mode; global `hm mcp-server` remains strictly argv-gated. |
| `theme` | `"copper-slate"` | Active built-in or custom theme ID |
| `noColor` | `false` | Persist no-color mode (`hm config no-color <on\|off>` or `hm config color <auto\|off>`; overridden by `--color`/`FORCE_COLOR`) |
| `icons` | `"auto"` | Icon pack (`"auto"`, `"nerd"`, `"unicode"`, or `"ascii"`) |
| `hover` | `"off"` | Show cell details in the footer (`hm config hover <off\|auto\|on>`) |
| `mouse` | `true` | Enable TUI mouse clicks and scroll wheel |
| `reducedMotion` | `false` | Disable animated spinners |
| `oscProgress` | `true` | Emit OSC 9;4 taskbar progress sequences (`hm config osc-progress <on\|off>`; overridden by `HM_OSC_PROGRESS`) |
| `networkTimeout` | `null` | Optional persistent default network timeout in milliseconds (`1000` to `120000`, or `null` for per-operation default; set via `hm config timeout <ms\|duration\|auto\|off>`; overridden by `--timeout` and `HM_TIMEOUT`) |
| `offlineMode` | `false` | Block all outbound HTTP(S) network requests (`hm config offline <on\|off>`; overridden by `--offline` and `HM_OFFLINE`) |
| `useGithubToken` | `true` | Attach ambient `GITHUB_TOKEN`/`GH_TOKEN` strictly to `https://api.github.com` for higher rate limits (`hm config github-token <on\|off>`; overridden by `HM_NO_GITHUB_AUTH=1`) |
| `detectDesktopApps` | `true` | Include companion desktop apps in scans |
| `showWhatsNew` | `true` | Show What's New card after upgrading `hm` |
| `bugReportEnabled` | `true` | Enable the in-app Bug Report modal (`hm config bug-report <on\|off>`) |
| `autoBackupEnabled` | `true` | Take change-detected periodic snapshots in the TUI and CLI (`hm config auto-backup <on\|off>`). Restore is always manual |
| `autoBackupIntervalHours` | `24` | Minimum hours between automatic snapshots, 1 to 8760 (`hm config auto-backup <hours>` or TUI Preferences) |
| `backup` | `{ retention: { preOp: 20, daily: 14, weekly: 8, manual: 30 }, maxStoreBytes: 52428800, includeShellProfiles: true }` | Unified backup policy: per-scope retention tiers (`hm config backup-retention <preOp\|daily\|weekly\|manual> <count>`), store size cap from 1 MiB to 10 GiB (`hm config backup-cap <size\|default>`), and shell startup profile backup opt-out (`hm config backup-shell-profiles <on\|off>`) |
| `remoteControlEnabled` | `true` | Hard switch for remote control (`hm config remote-control <on\|off>`). `false` makes every `hm remote` subcommand and `--remote-*` flag exit 2 and closes a running remote server. `HM_NO_REMOTE=1` does the same and overrides this key. |
| `errorJournalEnabled` | `true` | Record secret-redacted errors (fingerprint, count, linked GitHub issue) to `<configDir>/errors.jsonl` for `hm errors` and the TUI `!` > `Tab` Recorded Errors tab (`hm config error-journal <on\|off>`; nothing leaves the machine until you run `hm errors upload`) |
| `telemetry` | `false` | Strictly opt-in local anonymous feature usage counters (`hm config telemetry <on\|off>`, `hm telemetry status\|preview\|off`; zero network transmission; automatically disabled when `DO_NOT_TRACK=1`, `HM_NO_TELEMETRY=1`, `CI`, `--no-input`, or `--json` is active) |
| `activityLogEnabled` | `true` | Persist the secret-redacted activity log to `<configDir>/activity.jsonl` for `hm log` and the TUI Activity & Notices popup (`hm config activity-log <on\|off>`; `false` disables all disk writes) |
| `autoSyncSkills` | `false` | After hm installs or refreshes a skill, relink harness copies that hold a strictly older, unlinked version through the `hm skills sync` resolver, behind a pre-mutation backup (`hm config auto-sync-skills <on\|off>`). Equal-version, unversioned and newer copies are never overwritten; hm prints a `hm skills sync <skill>` hint instead. Skills in `pinnedSkillOverrides` are skipped |
| `autoSbom` | `true` | Automatically maintain a redacted local CycloneDX 1.6 SBOM (`<configDir>/sbom.cdx.json`, rotating prior versions to `sbom.prev.cdx.json`) on completed full host scans only when the normalized inventory hash changes (`hm config auto-sbom <on\|off>`). Skipped automatically on `--dry-run`, `--check`, `HM_NO_CACHE`, `HM_DISABLE_HOST_DISCOVERY`, `HM_SANDBOX_ROOT`, and `HM_REPRO_OVERLAY` |
| `environmentId` | `null` | Random UUIDv4 uniquely identifying this `hm` environment (never hardware-derived; view/regenerate/clear with `hm config env-id <show\|regenerate\|clear>`) |
| `shareEnvironmentId` | `true` | Include `environmentId` in transparent redacted diagnostics, bug reports, and remote control info (`hm config share-env-id <on\|off>`) |
| `shareSystemInfo` | `true` | Include transparent OS family/release, Node/V8 version, CPU/RAM counts, and terminal info in redacted diagnostics & bug reports (`hm config system-info <on\|off>`) |
| `keepLatestOldBackup` | `true` | Keep 1 newest `.old` binary during `hm clean` |
| `discoverLimitPerCategory` | `10` | Items shown per category in Discover (`number`; `0` means unlimited in `config.json`, set via `hm config discover-limit all`) |
| `discoverCategoryBreakdown` | `true` | Show normalized sub-category accordion/pills and group dividers across Discover types (`hm config discover-categories <on\|off>`) |
| `discover` | `{ feeds: { ... } }` | Discovery feed subscriptions (`essential`, `for-you`, `github-breakouts` enabled by default; opt-in `hackernews`, `npm-brew-movers`, `mcp-skills-registries`, `lobsters`, `trusted-orgs`; plus `custom` HTTPS JSON feeds; manage via `hm discover feeds` or `hm config discover`) |
| `knowledgeUrl` | `null` | Set the HTTPS knowledge pack URL with `hm config knowledge <https-url>` or Preferences. Use `hm config knowledge default` to reset it. |
| `registryUrl` | `null` | Optional HTTPS override for the remote Discover registry |
| `pinnedVersions` | `{}` | Map of `<id>: "<version>"` skipped during `hm update --all` |
| `ignoredHarnesses` | `[]` | Array of harness IDs excluded from update prompts |
| `pinnedSkillOverrides` | `{}` | Skills kept as separate copies on purpose, keyed by lowercased skill name. Doctor hides the `skill-override` finding for a pinned skill until the canonical copy's major version rises above the pinned major. The TUI Doctor's Resolve Skill Drift modal creates pins with `[k]` (Keep separate). List or remove pins with `hm config pinned-skill-overrides [clear\|remove <skill>]` (alias `skill-pins`). See [Pinned skill overrides](#pinned-skill-overrides) |
| `updateOverrides` | `{}` | Custom update command overrides per harness |
| `customHarnesses` | `[]` | User-defined custom harness entries |
| `lastSeenVersion` | `null` | Last `hm` version seen by the Welcome / What's New card |
| `advisorDecisions` | `{}` | Map of Settings Advisor (`hm setup`) recommendation IDs to `{ decision, decidedAt, version }` (`accepted`, `kept`, or `dismissed`) |
| `advisorLastReviewedVersion` | `null` | Last `hm` version at which the Settings Advisor review completed (`hm setup --new` surfaces recommendations introduced after this version) |
| `advisorNoticeDismissedVersion` | `null` | Last `hm` version for which the TUI new-release Settings Advisor footer notice was dismissed |
| `advisorNoticeDismissedHarnesses` | `[]` | Sorted list of detected AI harness IDs whose TUI Settings Advisor notice was dismissed without marking those harnesses reviewed (their pending items remain available in `hm setup --new`) |
| `advisorSeenHarnesses` | `[]` | Sorted list of detected AI harness IDs already seen during a Settings Advisor review (newly installed harnesses surface fresh recommendations in `hm setup --new` and the TUI notice) |
| `ui` | `{ ... }` | Granular header chip, inspector mode, and tab visibility overrides (`hm config ui.inspectorMode <auto\|split\|popup>`, `hm config ui.<chip> <auto\|on\|off>`, `hm config ui.tabs.<tab> <auto\|on\|off>`) |

### Mouse hover

Run `hm config hover auto` or select **Preferences > Appearance > Mouse hover**.
Move the pointer over a status, clipped cell, header chip, filter, sort control, or Doctor fix tier.
The footer shows one line of detail. Notices take priority. The highlight clears after five seconds of inactivity.

- `off` keeps clicks and scrolling unchanged.
- `auto` skips SSH sessions (`SSH_TTY` or `SSH_CONNECTION`) and reduced motion.
- `on` also allows hover over SSH and with reduced motion.

All modes disable pointer details when mouse support is off, either stream lacks a TTY, `TERM=dumb`, or remote control is active.
Press `F6` to cycle through the same details locally, even with the mouse off. Press another key to leave cell focus.

### Pinned skill overrides

Each entry records which scopes to keep separate and the canonical copy's version at pin time:

```json
{
  "pinnedSkillOverrides": {
    "pdf": {
      "scopes": ["claude"],
      "canonicalVersion": "1.4.0",
      "pinnedAt": "2026-12-11T09:30:00.000Z"
    }
  }
}
```

- `scopes`: scope IDs to keep separate, such as `claude`, `antigravity`, or `hermes` (lowercase letters, digits, and `-`; at most 16). An empty array covers every non-canonical copy.
- `canonicalVersion`: the canonical copy's version when you pinned it, or `null` if it had none. When the canonical major version rises above this major, Doctor shows the finding again.
- `pinnedAt`: optional ISO 8601 timestamp.

`hm` drops malformed entries when it loads `config.json` and keeps at most 500 pins. Run `hm config pinned-skill-overrides` to list pins, `hm config pinned-skill-overrides remove pdf` to remove one, or `hm config pinned-skill-overrides clear` to remove all.

## Environment variables and precedence

| Variable | Effect |
|---|---|
| `NO_COLOR`, `HM_NO_COLOR` | Disable ANSI colors and terminal hyperlinks when non-empty |
| `FORCE_COLOR` | Force ANSI colors when non-zero (overridden by `--json` on `stdout`, `--no-color`, `NO_COLOR`, `HM_NO_COLOR`, or `TERM=dumb`) |
| `TERM=dumb` | Disable ANSI colors, switch icons to ASCII, and fall back from TUI to `hm status` |
| `DEBUG` | Standard debug selector (`1`, `*`, `hm`, `hm:*`, `harness-mgr`, with `-hm` negation) |
| `HM_DEBUG=1` | Emit timestamped diagnostic logs to `stderr` |
| `HM_TIMEOUT=<duration>` | Default network request timeout (for example `10s`, `5000ms`, `2m`; overrides `config.networkTimeout`, overridden by `--timeout`) |
| `HM_KNOWLEDGE_URL=<https-url>` | Override `knowledgeUrl` for the CLI and TUI. The default is `https://raw.githubusercontent.com/littledog-inds/harness-mgr-data/main/knowledge.json`. |
| `HM_OFFLINE=1` | Block all outbound HTTP(S) network requests (`0`/`false` forces online over `config.offlineMode`; overridden by `--offline`) |
| `HM_DEBUG_NET=1` | Print every redacted outbound HTTP(S) request URL and purpose to `stderr` (same as `--trace-net`) |
| `HM_NO_GITHUB_AUTH=1` | Prevent ambient `GITHUB_TOKEN`/`GH_TOKEN` from being attached to `api.github.com` requests (overrides `config.useGithubToken`) |
| `DO_NOT_TRACK=1`, `HM_NO_TELEMETRY=1` | Disable opt-in local feature usage metrics (`usage-stats.json`) even when `config.telemetry` is `true` |
| `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` | Corporate HTTP(S) proxy and exact IP or hostname-suffix bypass rules |
| `PAGER` | Override TTY pager for long outputs (`less -FIRX` on POSIX by default; set `PAGER=""` to disable) |
| `COLUMNS` | Override terminal column width used by responsive CLI tables |
| `HM_THEME=<id>` | Override active theme for one run (overridden by `--theme`) |
| `HM_ICONS=<mode>` | Override icon mode (`auto`, `nerd`, `unicode`, `ascii`) for one run |
| `HM_CONFIG_DIR=<path>` | Override config directory (`config.json` and `themes/`) |
| `HM_CACHE_DIR=<path>` | Override cache directory (version, registry, WSL, self-update caches, and remote session files). `hm config purge` cleans it only when the directory is named `harness-mgr` (or legacy `harness-manager`, in any letter case) and is not a symlink |
| `HM_BACKUP_DIR=<path>` | Override local CAS backup store directory |
| `HM_BACKUP_PASSPHRASE=<secret>` | Passphrase used to derive the encryption key for `scrypt`-encrypted offsite backup remotes (overridden by `--passphrase-file`) |
| `HM_NO_AUTO_BACKUP=1` | Skip the non-blocking CLI periodic auto-backup cooldown check for one run |
| `HM_DOTFILES_DIR=<path>` | Default source directory for `hm dotfiles` when `<dir>` is omitted |
| `HM_NO_REMOTE=1` | Hard kill-switch disabling all `hm remote` subcommands and `--remote-*` flags (overrides `config.remoteControlEnabled` and `HM_REMOTE_CONTROL`) |
| `HM_REMOTE_CONTROL=1` | Enable local IPC remote control when launching the TUI (same as `--remote-control`; blocked by `HM_NO_REMOTE=1` or `config.remoteControlEnabled: false`) |
| `HM_REMOTE_TOKEN=<token>` | Bearer token for `hm remote` HTTP/LAN clients and headless servers (overridden by `--token-file`; ignored in `--sandbox`; scrubbed from child processes) |
| `HM_REMOTE_URL=<url>` | Default HTTP(S) target URL for `hm remote` client commands (overridden by explicit `--url`, `--pid`, or `--session`) |
| `HM_BROWSER_PATH=<path>` | Override local Edge, Chrome, or Chromium discovery for PNG screenshots (`hm remote screenshot` and `npm run ux:gallery`) |
| `HM_OSC_PROGRESS=0\|1` | Disable or enable OSC 9;4 taskbar progress sequences |
| `HM_NO_WELCOME=1` | Suppress the first-run / upgrade Welcome card |
| `HM_NO_PATH_CHECK=1` | Skip the `PATH` shadow check: the TUI prompt, the `stderr` warning, and the post-`hm update` prompt. The TUI prompt and warning are also skipped in CI and non-TTY runs, and can be silenced per install set from the prompt (stored in `<configDir>/path-check.json`) |
| `HM_NO_DEPRECATION=1` | Suppress the Node.js < 24 warning on `stderr`, including on `hm doctor`. Version queries (`--version`, `-v`, `-V`, `version`), `completion`, `mcp-server`, `--json`, `--plain`, `-q`/`--quiet` and `--format json\|github` also suppress it. |
| `HM_DISABLE_HOST_DISCOVERY=1` | Skip all host harness discovery (PATH, known install dirs, global npm roots) and the installed-utility scan; for sandboxed test runs. With `HM_SANDBOX_ROOT` also set, the utility scan still searches the directories inside that root and runs nothing |
| `HM_SANDBOX_ROOT=<path>` | Confine sandboxed sessions and tests to a temporary root directory; skips host registry, LSP, Node runtime, and PATH probes outside that root |
| `HM_SANDBOX_PROBES=1` | With `HM_SANDBOX_ROOT` set, run the real command, global npm package, and language-server probes, and the POSIX PATH fixes in `hm doctor`, but only on paths whose real location (after links) is inside that root. Without it, a sandbox session takes installed state from its fixtures and refuses fixes that reach the host. The Windows PATH fix edits the registry, so it stays refused |
| `HM_NO_CACHE=1` | Disable automatic local cache/auto-SBOM persistence (`sbom.cdx.json`) and bypass the 24-hour Node.js warning limit for this run |
| `HM_REPRO_OVERLAY=<path>` | Internal read-only JSON overlay path set by `hm repro apply --sandbox --simulate-host` to replay captured cross-OS harness, utility, and desktop app inventory without touching the host (also skips auto-SBOM writes) |

Color precedence (evaluated independently for `stdout` and `stderr`):

1. `--json` (forces `stdout` color off)
2. `--no-color`
3. `NO_COLOR` or `HM_NO_COLOR`
4. `TERM=dumb`
5. `--color` or `FORCE_COLOR` (non-zero)
6. Saved `config.json` `noColor: true`
7. Stream TTY state (`isTTY`)

## Custom themes

Drop custom JSON files into `<configDir>/themes/*.json`:

- Windows: `%LOCALAPPDATA%\harness-mgr\themes\*.json`
- Linux, macOS, and WSL: `${XDG_CONFIG_HOME:-~/.config}/harness-mgr/themes/*.json`

Each slot in `palette` accepts a `#RRGGBB` hex string or an `[r, g, b]` integer tuple (`0` to `255`). Valid slots are `accent`, `accent2`, `ok`, `warn`, `err`, `info`, `text`, `subtle`, `muted`, `border`, `borderFocus`, `selBg`, `tabBg`, and `chipBg`.

Validation rules:

- `name` (1 to 60 visible characters) and `palette` (object) are required.
- `id` is optional (`^[a-z0-9][a-z0-9-]{0,39}$`, derived from the filename if omitted) and cannot collide with built-in theme IDs.
- Missing or invalid `palette` slots fall back to `copper-slate` with a non-fatal warning.
- Symlinks, malformed JSON, files larger than 64 KiB, and duplicate IDs are skipped (up to 64 custom themes loaded).

Starter template (`my-custom-theme.json`):

```json
{
  "id": "my-custom-theme",
  "name": "My Custom Theme",
  "mode": "dark",
  "description": "Custom Harness Manager color theme",
  "palette": {
    "accent": "#e5a93c",
    "accent2": "#7ca7d9",
    "ok": "#7ec699",
    "warn": "#e5a93c",
    "err": "#e06c75",
    "info": "#89b4fa",
    "text": "#dee2ea",
    "subtle": "#9aa2b1",
    "muted": "#68707e",
    "border": "#464c58",
    "borderFocus": "#ba924e",
    "selBg": "#282d38",
    "tabBg": "#2e323e",
    "chipBg": "#22262e"
  }
}
```

Inspect loaded themes and validation warnings with `hm config theme list`, then apply with `hm config theme my-custom-theme` or press `t` in the TUI.

## Project manifest (`hm.json`)

A repository can commit an optional `hm.json` that declares what a contributor's machine and the repository itself should have. `hm` looks for it in the working directory and then in each parent directory up to the git root (outside a git repository it checks only the working directory). The file is read-only input: `hm` never runs anything from it, rejects files larger than 128 KiB, and treats an unknown field as an error.

```json
{
  "schemaVersion": 1,
  "name": "my-repo",
  "harnesses": ["claude", { "id": "codex", "minVersion": "0.10.0", "optional": true }],
  "mcp": ["github", { "name": "context7", "scope": "project", "harness": ["claude", "codex"] }],
  "instructions": ["AGENTS.md"],
  "rules": { "maxChars": 8000, "maxLines": 200, "maxTokens": 2000, "requireCanonical": true },
  "skills": { "maxDescriptionChars": 300, "maxDiscoveryTokens": 2000, "maxBodyLines": false }
}
```

| Field | Value | What `hm doctor` checks |
|---|---|---|
| `schemaVersion` | `1` (optional) | |
| `name`, `description` | Strings (optional) | |
| `harnesses` (alias `clis`) | Catalog IDs, `{ id, minVersion, optional }` objects, or a map such as `{ "gemini": { "minVersion": "0.5.0" } }` | Each CLI is installed and meets `minVersion` |
| `mcp` (alias `requiredMcps`) | Server names or `{ name, scope, harness, optional }` objects, where `scope` is `any`, `project`, `user`, or `global` | Each MCP server is configured in that scope for the named CLIs |
| `instructions` (alias `canonicalInstructions`) | Repository-relative paths | Each instruction file exists and is readable |
| `rules` | `maxChars`, `maxLines`, `maxTokens`, `requireCanonical` | Instruction files stay under the limits; `requireCanonical` requires `AGENTS.md` when `instructions` is empty |
| `skills` | `maxDescriptionChars` (default `1024`), `maxDiscoveryTokens` (default `4000`), `maxBodyLines` (default `300`), `requireCursorGlobs` (default `true`), `allowStartupSkillImports` (default `false`). Set a numeric limit to `false` to turn its check off | The [skill progressive-disclosure checks](./cli-reference.md#skill-context-budget-and-lint) in `hm skills lint`, `hm doctor --project`, and `hm doctor` |

A missing required CLI, MCP server, or instruction file is an error, and an entry marked `optional` is a warning. Size limits, an outdated CLI, and a version `hm` cannot read are warnings. An invalid `hm.json` is an error that lists each problem.

`hm doctor` runs every check. `hm doctor --project` never scans the host, so it checks the repository's own files and MCP configs and reports the installed-CLI and user-scope MCP checks as skipped. `hm doctor --json` includes the result under `projectManifest`.

### Effective instruction precedence

Several instruction files can apply to one CLI, and some replace others. `hm rules --effective` resolves the order for each Tier 1 CLI (`claude`, `codex`, `cursor`, `opencode`, `gemini`) and for GitHub Copilot (`copilot`), and marks each file as `winning`, `additive`, `conditional`, or `shadowed`, with the file that shadows it. For example, OpenCode reads `AGENTS.md` and ignores a `CLAUDE.md` in the same directory, and Cursor ignores a legacy `.cursorrules` once `.cursor/rules/*.mdc` exists there. Add `--cwd <dir>` to inspect another workspace, and `--json` or `--plain` for scripts.

## Local backups and security model

`hm backup` stores gzip-compressed content-addressable blobs and JSON manifests under `<configDir>/backups/` (`0600` permissions on POSIX, protected by an exclusive store lock). Automatic safety snapshots run before `hm config reset`, `hm config purge`, restore operations, Tier 2 `hm doctor --fix` config/skill edits, backup-eligible `state-bloat` files (`<= 2 MiB` and not excluded binary/`.log`/temp/backup extensions; excluded files are recorded in a prune manifest with path, size, and mtime only, and Codex turn-diff refs are recorded by ref name and commit OID only), and TUI duplicate-skill or stale-lock removal. They also run before `hm config` writes (and TUI preference changes; one snapshot per open Preferences window), the `saveConfig()` API, `hm install <id> --force` over an installed harness, `hm dotfiles export` when it overwrites files in the export folder, and `hm log --clear`. `hm dotfiles export` replaces only the files that its backup captured: if a file in the export folder changes or appears while the backup runs, the export stops. A failed backup before `hm dotfiles export` warns, and the export continues. `hm log --clear` stops if the log changes while it is backed up, and a symlinked or hard-linked log is removed as a directory entry without reading what it points at. The Windows User PATH cleanup (`hm doctor --fix`, `path-hygiene`) writes the old value to a `<configDir>/path-hygiene-<time>-<id>.json` record, snapshots it, and removes the live copy, so `hm backup list` shows it and `hm backup restore` brings the record back.

A config write or Preferences change backs up synchronously. When another backup holds the store lock, it waits up to 1.5 seconds instead of skipping the backup. A Preferences window whose backup failed tries again on the next change.

While the TUI runs, and via `hm backup auto` or the non-blocking CLI cooldown check, `hm` takes a snapshot when watched files changed and the last automatic one is older than `autoBackupIntervalHours` (honoring `autoBackupEnabled`). Restore is never automatic.

`hm` also takes a snapshot before `hm update` (including the self-update), `hm repair <id|--all>`, `hm clean` and `hm dedupe`, and before the matching TUI actions. A batch (`hm update --all`, `hm repair --all`, TUI Update All or Update Selected, or a bulk dedupe) takes one snapshot for the whole batch, and `hm doctor --fix` takes one for all its repairs and one for all its duplicate removals, so a batch does not push older snapshots out of retention. A self-update (`hm update`) and an update with no command to run take no snapshot when nothing would change. Updates of utilities, language servers, and desktop apps change no harness config, so they take no snapshot.

The same applies to these TUI and Doctor actions:

- Architecture fix, and reinstalling a harness over an existing copy: that harness's configs, instructions and hooks. This covers the harnesses whose config locations `hm` knows (Claude Code, Codex, OpenCode, Gemini CLI, Antigravity, Hermes, Pi, Cursor and Grok).
- Adding a directory to PATH on macOS and Linux: the shell profile that `hm` appends to (`~/.zshrc`, `~/.bashrc` or the fish `conf.d` file), unless the profile already names that directory. `hm doctor --fix` takes one snapshot for all its PATH fixes.
- Approving npm install scripts: the prefix's `package.json` and `package-lock.json`.

These take no snapshot, because backups cannot hold what they change: a WSL update (files inside the distribution), a fresh Discover install (binaries and packages), and adding a directory to PATH on Windows (the registry).

If a backup fails before `hm config reset`, `hm config purge`, `hm dedupe`, `hm clean` or `hm log --clear`, or before `hm doctor --fix` deletes a leftover artifact, the command stops; pass `--force` to continue. A Doctor stale-lockfile fix always stops. In the TUI, repeat a reset, dedupe, skill removal, artifact cleanup or stale-lockfile removal to continue without a backup (the Doctor duplicate fix needs `hm dedupe <id> --force`). Over MCP, a fix whose backup fails never runs. Other changes warn and continue.

`hm dedupe` removes nothing if the install you keep changes during the backup, or if the removal would delete part of it. On Windows, a global npm removal without a prefix asks `npm prefix -g` where it would delete, so a custom global prefix is checked too; if npm cannot answer, nothing is removed.

Cancelling `hm clean` or `hm doctor --fix` (Ctrl+C) still reports what was removed, what failed and the space freed, then exits with code 130. In the TUI, artifact cleanup runs in a progress window that blocks other keys; press Esc (or `x`) to cancel it.

Retention keeps the newest 20 pre-change snapshots per profile scope, plus 14 daily and 8 weekly automatic ones and up to 30 manual ones, within a 50 MiB store cap by default, all configurable via `hm config backup-retention` and `hm config backup-cap`. Manual and pinned snapshots are never pruned automatically; `hm backup prune --include-manual` also trims old manual ones. Snapshots from the MCP `hm_backup_create` tool (trigger `auto:mcp-backup`) count as pre-change snapshots. Pin or unpin a snapshot with `hm backup pin <ref>` / `hm backup unpin <ref>` or `p` in the TUI Backups window. Roll back the latest pre-op snapshot with `hm undo` (alias for `hm backup rollback`), including safe replacement of `hm`-managed symlinks from `hm dotfiles link` and `hm skills sync`.

One unreadable snapshot manifest stops `hm backup prune` and blob cleanup, because they cannot tell which blobs it still needs. `hm backup verify` reads every manifest, checks the SHA-256 of every blob that a manifest names, and exits with code 1 when it finds a problem. `hm backup verify --repair` moves each malformed manifest into `backups/quarantine/` so prune and cleanup run again. A manifest that fails only with a read error (for example, wrong permissions) stays in place, because moving it would let cleanup delete the blobs it needs. It never deletes a blob: it lists each snapshot that needs a missing or corrupt blob, so you can remove it with `hm backup delete <id>`.

Known auth and credential files (`.env`, API key files, OAuth token stores, SSH and PEM keys) are excluded from backups. Accepted config files (such as MCP configs that may contain embedded API keys) keep their original bytes inside `0600`-protected backup blobs, so treat exported snapshots as sensitive: `hm backup export` writes owner-only plaintext and warns, and `hm backup export <id> <dir> --redact` writes a copy with secrets and home paths masked (a redacted export cannot be imported back). Doctor reports, copied logs, Ask Agent bundles, diffs, and bug reports redact tokens, bearer headers, and API keys before writing or copying. Backup and Doctor diffs also mask every value under `env`, `environment`, `headers`, and `http_headers` in JSON, TOML, and YAML configs, so a credential without a recognizable prefix stays hidden.

External commands execute with `shell: false` wherever possible, atomic temp-file-and-rename writes protect config and cache files, and remote Discover installs accept only an allowlist of package-manager commands.
