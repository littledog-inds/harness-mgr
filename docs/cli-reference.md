# CLI Reference

[README](../README.md) › CLI reference

Every `hm` command runs non-interactively in scripts and pipelines, uses exit codes consistently, and writes human output to `stdout` and diagnostics or prompts to `stderr`. On POSIX systems with the man page installed, run `man hm` for the offline manual generated from the same metadata (`man/hm.1`).

**Audience:** Anyone running `hm` from a shell or a script.

`hm --help` groups commands by workflow (Core, Maintenance, Ecosystem, Config & Tools). A mistyped command or flag exits `2` and suggests the closest match, for example ``Unknown command: staus. Did you mean `hm status`?``.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Success |
| `1` | Runtime error, command failure, target not found, or CI audit findings meeting failure threshold (`hm doctor --ci` / `hm doctor --project --ci` exits `1` on errors or on warnings with `--strict`; plain `hm doctor --json` exits `0` when the scan succeeds) |
| `2` | Invalid arguments, unknown flag, or missing `--yes` in non-interactive / `--no-input` mode |
| `129` | Hung up by `SIGHUP` (terminal closed or `kill -HUP`; macOS, Linux, and WSL) |
| `130` | Interrupted by `SIGINT` (`Ctrl+C`) |
| `143` | Terminated by `SIGTERM` |

The first `SIGINT`, `SIGTERM`, or `SIGHUP` cancels the running command so it can clean up. A second signal exits at once.

### Error codes

A failed command prints `Error: <message>`, an optional `Usage:` block and `Try:` hint, then a `Code:` line. The code is the same stable identifier that `--json` returns in the `"code"` field, so scripts can branch on it and bug reports can cite it.

```console
$ hm status bogus --plain
Error: Unexpected argument "bogus": `hm status` takes no positional arguments.

Usage:
  hm status [--fresh] [--desktop|--no-desktop] [--plain|--json]

Try: Run 'hm status --help' for details.
Code: UNEXPECTED_ARG
```

Usage errors (exit `2`):

| Code | Meaning |
|---|---|
| `UNKNOWN_COMMAND` | The subcommand does not exist (the message suggests the closest match) |
| `UNKNOWN_OPTION` | The flag does not exist or the subcommand does not accept it |
| `UNEXPECTED_ARG` | A positional argument was passed to a command that takes none (`status`, `check`, `clean`, `desktop`, `ps`, `ecosystem`, `mcp-server`, `lsp`, `hooks`, `setup`, `update self`, `bug-report`, `version`), or more than one positional argument to a single-argument command (`completion`, `help`, `data`, `registry`, `changelog`, `repair`, `wsl`, `update <id>`) |
| `UNKNOWN_ARG` | `hm remote` got a subcommand it does not know |
| `MISSING_ARG` | A required argument or subcommand is missing |
| `INVALID_ARG` / `INVALID_ARGUMENT` | An argument has a value the command does not accept |
| `INVALID_OPTION` | A flag has an invalid value, such as `--limit nope` |
| `CONFLICTING_OPTIONS` | Two flags cannot be combined |
| `ROOT_UPDATE_WITH_COMMAND` | Root `--update` or `-U` was combined with a subcommand |
| `ROOT_ONLY_OPTION` | `-V` or `--version` was combined with a subcommand |
| `CONFIRMATION_REQUIRED` | The action needs an interactive confirmation that `--no-input` or a non-TTY stream rules out |
| `INTERACTION_DISABLED` | The command needs an interactive terminal and input is disabled |

Runtime errors (exit `1`):

| Code | Meaning |
|---|---|
| `NOT_FOUND` | The id matches no known item |
| `NOT_INSTALLED` / `HARNESS_NOT_INSTALLED` | The target is known and is not installed on this machine |
| `HARNESS_NOT_DETECTED` | `hm install <id> --harnesses <list>` names an MCP-capable or skill-capable harness that is not detected on this machine |
| `AMBIGUOUS_ID` / `AMBIGUOUS_SKILL` | The id or query matches more than one item |
| `UNSUPPORTED_PLATFORM` | The item is not available for this platform |
| `MISSING_PREREQUISITE` / `PREREQUISITE_INSTALL_FAILED` | A required tool is absent or could not be installed |
| `NO_REPAIR_ACTION` / `NO_DUPLICATES` / `NOTHING_TO_DIFF` | The command had nothing it could act on |
| `LAUNCH_FAILED` | `hm launch` could not start the agent |
| `SELF_UPDATE_CHECK_FAILED` / `REGISTRY_UPDATE_FAILED` | An update check or registry refresh failed |
| `DRIFT_CONFLICT` / `AMBIGUOUS_PULL` / `PULL_FAILED` | `hm rules sync` or `hm mcp sync` stopped on local drift (see `--on-drift`) |
| `PRUNE_FAILED` / `PRUNE_REFUSED` | `hm rules sync --prune` could not delete a pruned target, or refused `--prune` without `--targets <list>` or `--all` |
| `SOURCE_NOT_FOUND` / `SOURCE_READ_ERROR` / `INVALID_SOURCE` | The sync source is missing, unreadable, or invalid |
| `NEEDS_SOURCE` / `SYNC_FAILED` | `hm skills sync` left a skill unsynced: its copies have equal versions and need `--source <scope>`, or the change failed |
| `UNINSTALL_REFUSED` / `MANUAL_UNINSTALL` / `UNINSTALL_FAILED` | `hm uninstall` refused the item (`hm` itself or a kind it does not handle), found no package manager it can run for it, or could not read a config it must change |
| `PRE_BACKUP_FAILED` | The pre-mutation backup failed, so nothing was changed (`hm uninstall --force` continues without it) |
| `UNSAFE_PATH` / `UNSAFE_DEDUPE` | `hm` refused to act on a path or duplicate it could not prove safe |
| `CONFIG_WRITE_FAILED` / `CACHE_WRITE_FAILED` / `BASELINE_SAVE_FAILED` | A config, cache, or sync baseline file could not be written |
| `CORRUPT_STORE` | The backup store has unreadable snapshots |
| `GH_UNAVAILABLE` / `GH_INSTALL_FAILED` / `GH_SUBMIT_FAILED` | `hm bug-report --gh` could not use the GitHub CLI |
| `DISTRO_NOT_FOUND` | `hm wsl stop <distro>` (or deprecated `hm wsl --stop <distro>`) named a distro that does not exist |
| `PAGER_FAILED` | The configured pager failed |

Less common codes appear only in the commands that raise them; the `Code:` line always shows the exact value.

## Global options

| Flag | Description |
|---|---|
| `-h`, `--help` | Show root help or scoped help for a subcommand (`hm <cmd> --help`). Help wins over malformed or conflicting flags and exits `0` |
| `-v`, `--verbose` | Enable verbose diagnostic output on `stderr` (conflicts with `-q`/`--quiet`, exit `2`) |
| `-V`, `--version` | Print installed `hm` version. Root only: with any subcommand except `version` it exits `2` (`ROOT_ONLY_OPTION`) |
| `--json` | Output machine-readable JSON on supported commands (`status`, `check`, `refresh`, `doctor`, `repair`, `dedupe`, `clean`, `install`, `uninstall`, `discover`, `desktop`, `ps`, `ecosystem`, `mcp`, `skills`, `lsp`, `rules`, `hooks`, `sessions`, `usage`, `changelog`, `setup`, `config`, `backup`, `undo`, `shell`, `dotfiles`, `errors`, `bug-report`, `remote`, `data`, `registry`, `update`, `update-node`, `wsl`); suppresses ANSI color and paging on `stdout` |
| `--plain` | Output stable, uncolored, untruncated tab-separated records, one per line, for `awk`, `cut`, and `grep` (`status`, `check`, `discover`, `desktop`, `ps`, `ecosystem`, `mcp`, `skills`, `lsp`, `rules`, `hooks`, `sessions`, `usage`, `shell`); `--plain` with `--json` exits `2` |
| `--format <fmt>` | Unified output format (`text`, `json`, or `plain` on `--plain`-capable commands; `doctor` also supports `github` and `md`; `repro apply --provision` supports `ps1`, `sh`, and `dockerfile`). Conflicting `--format` + `--json`/`--plain` pairs exit `2` (`CONFLICTING_OPTIONS`) |
| `-q`, `--quiet` | Suppress informational `stdout` and progress output; errors still go to `stderr`, and `--json`, `--plain`, and query output are unchanged |
| `--no-input` | Disable all prompts, paging, and TUI launch (bare `hm --no-input` runs `hm status`; sets `GIT_TERMINAL_PROMPT=0` and `GCM_INTERACTIVE=never`) |
| `--ci` | Run in non-interactive CI mode globally (disables prompts, paging, ANSI colors unless `--color` is passed, and OSC progress; deterministic exit codes `0`/`1`/`2`) |
| `--no-color`, `--color` | Disable or force ANSI color output (per-stream TTY aware) |
| `--no-pager` | Bypass automatic TTY paging for long outputs |
| `-d`, `--debug` | Emit timestamped diagnostic logs to `stderr` |
| `--timeout <duration>` | Override network request timeout (for example `10s`, `5000ms`, `2m`) |
| `--offline` | Block all outbound HTTP(S) network requests for this run (or set `HM_OFFLINE=1`) |
| `--trace-net` | Print every redacted outbound HTTP(S) request URL and purpose to `stderr` (or set `HM_DEBUG_NET=1`) |
| `--theme <id>` | Launch TUI with a specific built-in or custom theme for this run |
| `--simple`, `--full` | Launch TUI in Simple View or Full View for this session |
| `--nerd`, `--no-nerd`, `--unicode`, `--ascii` | Force icon set for this run (`--ascii` also uses ASCII table borders) |
| `--mouse`, `--no-mouse` | Enable or disable TUI mouse clicks and scroll wheel for this run |

## Core and status commands

| Command | Aliases | Description |
|---|---|---|
| `hm` | | Launch interactive TUI (falls back to `hm status` when `TERM=dumb`, `--no-input`, or `--json`; opt-in remote control via `--remote-control`, `--remote-http`, `--remote-lan`, or `--remote-listen <host:port>`) |
| `hm status [--fresh] [--desktop\|--no-desktop] [--plain\|--json\|--format <text\|json\|plain>]` | `ls`, `list` | List installed AI coding CLIs, versions, sources, and architecture/app notes (`--json` includes catalog `tier: 1 \| 2` and package-manager classification) |
| `hm check` | | Force an online version check for all detected CLIs |
| `hm refresh [--json]` | | Refresh local scans, online versions, Discover registry, and `hm` self-update cache (former `sync` alias removed in v3.0.0) |
| `hm refresh <id> [--local] [--json]` | | Re-probe one harness or utility, bypassing its caches; `--local` skips its upstream check |
| `hm refresh --local [--json]` | | Rescan the local host only, with no network |
| `hm refresh --versions [--json]` | | Fetch upstream versions and the Discover registry only, with no host scan |
| `hm refresh --all [--wsl] [--json]` | `--fresh` | Bypass every cache; `--wsl` also scans WSL distros and can start stopped ones |
| `hm desktop` | `desktops`, `apps` | List detected companion desktop apps (built-in and registry-defined), versions, architectures, and linked CLIs, and show each editor CLI (`code`, `cursor`, `zed`, `windsurf`, ...) that is not on `PATH` with the command that links it. `hm status` and `hm doctor` list the same missing CLIs |
| `hm ps` | `ram` | Show running AI CLIs, companion desktop apps, live agent panes in `rex`, `tmux`, or `herdr` with agent state (`blocked`, `error`, `done`, `working`, `idle` from Rex and Herdr, ordered `blocked` first; `tmux` is `null`; `--json` adds `agentStatus: { state, kind, app, updatedAt } \| null` and omits `msg`/`title`), and WSL2 memory usage |
| `hm launch <agent> [--cwd <dir>] [--split\|--window\|--new-session] [-n\|--dry-run] [--json]` | | Check an installed CLI, then open it in the active multiplexer or directly (see [Launching agents](#launching-agents)) |
| `hm workspace <list\|up [name]> [--cwd <dir>] [-n\|--dry-run] [-y\|--yes] [--json]` | | Open a pane layout in rex, tmux, or herdr (see [Workspace layouts](#workspace-layouts)) |
| `hm sessions [id]` | | List recent local coding sessions with resume commands |
| `hm usage [id] [--days <N>] [--plain\|--json]` | `hm sessions --usage` | Summarize daily (last 7 days, or `--days <N>` up to 90) and weekly (last 4 weeks) token counts and estimated USD cost per harness and model, read offline from local session logs (Claude Code, Codex, Gemini CLI, OpenCode) |
| `hm changelog <id>` | `notes` | Preview latest release notes for a harness (paged on TTY) |
| `hm help [subcommand]` | | Print root help or scoped subcommand help |
| `hm version` | | Print installed `hm` version |

## Diagnostics and maintenance commands

| Command | Aliases | Description |
|---|---|---|
| `hm doctor` / `hm doctor <id>` / `hm doctor fix [kind] [--batch --group <tier1\|mcp\|skills\|path\|hooks\|lsp\|all>] [--safe-only] [--report-failures] [-n\|--dry-run] [-y\|--yes] [-f\|--force]` / `hm doctor --fix-path [-n\|--dry-run] [-y\|--yes]` / `hm doctor --audit-fixes [--json] [--ci] [--strict]` / `hm doctor export -o <path>` / `hm doctor import <bundle> [--upload] [--merge] [--select] [--dismiss-offline] [-n\|--dry-run] [-y\|--yes]` / `hm doctor --report` / `hm doctor --live [--allow-workspace-mcp]` / `hm doctor --project [--ci] [--cwd <dir>] [--format <text\|json\|github\|md>] [--strict]` / `hm doctor --json` | | Run config, MCP, instruction, `.gitignore`, secret, arch, and duplicate checks tagged by fixability tier (`safe-auto`, `confirm-with-diff`, `manual-guided`); pass `--live` for opt-in MCP server JSON-RPC handshakes, context-token estimates, and read-only Tier-1 auth health probes (workspace-scoped MCP servers require `--allow-workspace-mcp`); `--project` runs a fast, read-only, repo-only audit (never scans `~`, WSL, or network) with `--ci` exit codes (`0`/`1`/`2`), `--cwd`, `--format github` annotations, and `--strict` warning failures; `--audit-fixes` reviews past Doctor fixes logged in `activity.jsonl` (structured `ruleId`, `ruleVersion`, `fixAction`, `targetPath`, `backupId`, `beforeSha256`, `afterSha256`) against current rule versions and the retracted/superseded-fix registry, reporting `ok`, `drifted`, or `superseded` status with 1-step `hm backup restore <backupId>` rollback or re-remediation guidance; `export` and `import` transfer redacted offline diagnostic bundles across machines (`--upload` files deduplicated GitHub issues, `--merge` imports recorded errors); pass `<id>` alone to run that tool's native doctor; `doctor fix` (legacy `--fix` is deprecated) runs Tier 1 safe-auto fixes (`auth-perms`, `mcp-hm-launcher-stale`, `hook-crlf`, `path-hygiene`, `stale-lock`, `artifact`, `path`, `not-in-path`, `lsp-off-path`, `cache-bloat`, `repair`) and removes non-tracked dangling instruction and skill symlinks (an `artifact` fix removes nothing when its backup fails, unless `--force`). The `mcp-hm-launcher-stale` fix restores the read-only launcher. Doctor leaves layered OpenCode registrations for manual review. Doctor gives Tier 3 manual guidance for `skill-overlap` and `skill-size`. Confirmed Tier 2 fixes include `mcp-windows`, `skill-duplicate`, `skill-override`, `state-bloat`, `lsp-broken`, `lsp-unwired`, `toolchain`, `duplicate`, `hm-shadowed`, `path-not-persisted`, `npm-allow-scripts`, `node-eol`, and `node-outdated`, with redacted previews, backups where supported, and immediate post-fix syntax/error verification (`--batch` + `--group <tier1\|mcp\|skills\|path\|hooks\|lsp\|all>` runs grouped fixes under one confirmation and backup; `--report-failures` builds redacted bug-report drafts for failed or unverified fixes; `--safe-only` limits to Tier 1; `--dry-run`/`-n` previews without writing; `--yes`/`-y` confirms Tier 2 non-interactively); `--fix-path` is shorthand for `doctor fix hm-shadowed`; when several `hm` installs shadow each other on `PATH`, the TUI prompts at startup, interactive commands warn on `stderr`, and `hm update` (hm itself) offers the fix (disable with `HM_NO_PATH_CHECK=1`); `--report` prints redacted Markdown; a repository's optional [`hm.json`](./configuration.md#project-manifest-hmjson) adds project requirement checks |
| `hm repair <id\|--all> [--dry-run\|-n] [--yes\|-y] [--json]` | | Repair one broken tool environment (`hm repair hermes`) or all eligible ones (`--all`), then verify. Explicit `<id>` or `--all` is required (former `fix` alias removed in v3.0.0) |
| `hm update [self\|hm] [--check\|--dry-run\|-n\|--apply] [--force\|-f] [-y\|--yes] [--json]` | `hm --update`, `hm -U` | Update `hm` itself: check GitHub Releases or npm and upgrade in place (`--check`, `--dry-run`/`-n`, and `--json` stay read-only unless `--apply` is passed; `--dry-run` prints the planned update command and versions; former `upgrade` alias removed in v3.0.0) |
| `hm update <id\|--all> [--dry-run\|-n\|--check] [--json]` | | Update one CLI or all outdated CLIs using package-manager-first routing (Scoop, Homebrew, WinGet, npm, pnpm, Volta, Bun, or native self-updaters; `--all` skips `pinnedVersions` and `ignoredHarnesses`; explicit `hm update <id>` still updates the named tool; pass `--dry-run`/`-n` or `--check` to preview planned commands, versions, and skipped/up-to-date items without running any updater) |
| `hm update <kind>:<id> [--dry-run\|-n\|--check] [--json]` | | Update one utility (`utility:`), language server (`lsp:`), or desktop app (`app:`) through the package manager that owns it: npm, pnpm, Bun, Volta, Homebrew, Scoop, pipx, or `uv tool` for tools and servers; a Homebrew cask, WinGet, or a user Flatpak for apps. Use `hm update mcp:supabase --check` for a global npm MCP server or `hm update mcp:git --check` for a uv MCP server. The active command must belong to the catalog package. For uv, hm checks the tool receipt, launcher, and installed distribution. The update keeps the npm prefix or uses `uv tool upgrade` and leaves harness settings unchanged. A bare `<id>` matches a harness first. Self-updating apps, Snap packages, and system Flatpaks report the command to run yourself. `--all` also updates outdated utilities and servers, and Homebrew casks that `brew outdated` lists; JSON results carry a `kind` field |
| `hm update-node [--dry-run\|-n\|--check] [--relaunch] [--yes\|-y] [--json]` | | Upgrade the active Node.js runtime through its owning manager. On Windows in-place MSI/WinGet installs where `hm` itself locks `node.exe`, checks for other running `node.exe` lock holders, offers a detached PowerShell handoff (exits `hm`, waits for PID release, runs the allowlisted `winget` upgrade, refreshes `PATH`, and optionally relaunches `hm` with `--relaunch`), or shows copyable migration commands to a side-by-side manager (`fnm`, `Volta`, or `mise`). `--dry-run`, `--check`, and `--json` never spawn a detached process and emit structured handoff metadata in `--json` mode |
| `hm dedupe [id] [-n\|--dry-run] [-y\|--yes] [--force\|-f] [--json]` | | Inspect duplicate installs of a CLI and remove extras safely (stops if the pre-removal backup fails unless you pass `--force`/`-f`) |
| `hm clean [-n\|--dry-run] [--all\|--purge] [-y\|--yes] [-f\|--force] [--json]` | | Remove leftover `.old` backup binaries (keeps 1 newest unless `--purge` or `--all`); removes nothing when the backup before it fails, unless `--force` |
| `hm wsl [stop <distro>\|shutdown] [--scan] [--stop [distro]] [--shutdown] [-n\|--dry-run] [-y\|--yes]` | | Inspect WSL distros without waking stopped instances; `--scan` wakes and probes; `wsl stop <distro>` and `wsl shutdown` free WSL2 RAM (legacy `--stop` flag is deprecated) |
| `hm bug-report [--title <text>] [--description <text>] [--diagnostics\|--no-diagnostics] [--scope focused\|full] [--repro-bundle <path>] [--open\|--gh [-y\|--yes]] [--save\|--output\|-o <path>] [--json]` | `bug` | Preview, save (or write to stdout with `-o -` / `--output -` / `--save -`, or `./-` for a literal file named `-`), or submit a secret-redacted diagnostic bundle with transparent Environment GUID and OS/Node metadata (read-only by default; also available via `hm doctor --bug-report`; former `diagnostics` alias removed in v3.0.0). Pass `--repro-bundle <path>` to validate and reference a `--single-file` redacted `.hm-repro.json` bundle summary (SHA-256, component/config counts, and replay command). Submitting with `--open` (browser) or `--gh` (`gh auth login`) requires a GitHub account; anonymous/relay issue submission is not supported, and `--gh`/`--open` are blocked inside active troubleshooting sessions (exit `2`, `TROUBLESHOOT_SESSION_DIRECT_SUBMIT_BLOCKED`). `--scope full` (default for general reports) lists every installed harness and the Doctor summary; `--scope focused` (default for single-item and single-finding reports) includes only what matches the selected item |
| `hm troubleshoot-report <bug\|fix\|recheck> [--json-stdin] [--session <dir>] [--title <text>] [--description <text>] [--json]` | | CLI fallback for non-MCP troubleshooting agents (`aider`, `pi`, etc.): validates, redacts, and atomically queues a bug draft, field-fix report, or Doctor recheck into the active troubleshooting session's `outbox/` for user review in `hm`'s Preview modal |
| `hm remote <sessions\|spawn\|serve\|proxy-mcp\|serve-mcp\|doctor\|info\|ping\|screen\|screenshot\|resize\|record\|replay\|animate\|soak\|state\|compare\|push\|diagnostics\|bug-report\|key\|keys\|type\|paste\|mouse\|action\|wait\|watch\|quit>` | `ctl` | Bridge [one MCP server over SSH](#mcp-over-ssh) or inspect or drive an opt-in remote-controlled `hm` TUI locally (IPC via `--pid` or `--session-file`/`--session`), headlessly (`hm remote spawn` with `--cols <n>`, `--rows <n>`, `--http`, `--lan`, `--allow-insecure-lan`, `--readonly`, `--foreground`, `--skip-refresh`, `--sandbox`, `--scenario <name>`, or `--remote-http`/`--remote-lan`/`--remote-listen <host:port>`), over zero-daemon stdio (`hm remote serve --stdio [--readonly]` for SSH forced commands, WSL, or Docker with zero open sockets and typed read-only F1 RPCs), or over a private network (`--url https://<host>:<port>` + `HM_REMOTE_TOKEN` or `--token-file <path>`, optional `--ca <path>` custom CA PEM; LAN binds require `--remote-tls-cert`/`--remote-tls-key` unless `--remote-allow-insecure-lan` is explicitly passed, which forces read-only mode, an explicit interface IP, and an 8-hour token; `--remote-ttl <duration>` sets the expiry; `-o`/`--output` aliases `--out`/`--save`, and `-` writes text outputs to stdout or reads stdin on `replay`/`animate`, while `./-` names a literal file). A non-loopback `http://` URL needs `--allow-insecure-http`. `spawn` omits the plaintext bearer token from default stdout/JSON output. Pass `--token-file <path>` to write a `0600` token file (or `--show-token` to print it). Conflicting remote target selectors (`--ssh`, `--url`, `--pid`, `--session`, `--session-file`, `--wsl`) exit `2` (`CONFLICTING_OPTIONS`). All subcommands exit `2` after `hm config remote-control off` or under `HM_NO_REMOTE=1`. `resize <cols> <rows>` (40..300 × 12..120) reflows a live session; `screen` accepts `--ansi`, `--hitmap`, and `--geometry` (audits box borders, overflows, and truncations); `wait` accepts `--idle`, `--tab <tab>`, `--modal <modal>`, and `--text <text>`; `compare` accepts `--wsl`, `--scan`, `--diff`, and `--tui`; `screenshot -o <file.svg\|file.png>` saves a home-path-redacted capture (PNG needs a local Edge/Chrome/Chromium, or `HM_BROWSER_PATH`); `record -o <tape.json>` saves the last 40 redacted inputs; `replay <tape.json> --yes` sends the navigation inputs again to a headless session (other inputs are skipped) and exits `1` on divergence; `animate <tape.json> -o <replay.svg>` turns a tape into a looping animated SVG without a live session (no frame is captured while a text field is open, and capture stops for the session once any text is entered); `soak [--actions <n>] [--thresholds <limits.json>] [-o <report.json\|report.md>]` starts an isolated headless session, sends 500 navigation keys and resizes, reports time-to-first-frame, p50/p95 keystroke-to-paint latency, resize latency, and RSS delta as Markdown (or JSON with `--json`), and exits `1` when a limit is exceeded (see [Soak thresholds](#soak-thresholds)) |
| `hm fleet <add\|list\|remove\|ping> [args...]` | | Manage the local hub-only named fleet host registry (`ssh:<host>`, `wsl:<distro>`, `docker:<container>`, `url:<http(s)://...>`) stored atomically at `0600` under `<configDir>/fleet/hosts.json` without storing raw bearer tokens; `add`, `list`, and `remove` never wake stopped WSL distros (`--token-env <HM_REMOTE_*>` names the local token env var for `url:` targets; an explicit `hm fleet ping <name>` dispatches over hardened `ssh -a -o ForwardAgent=no -o BatchMode=yes`, `wsl.exe` (which may wake the targeted WSL distro), `docker exec -i`, or authenticated HTTP(S), and honors `HM_NO_REMOTE=1` / `remoteControlEnabled: false`) |

### When a command works only in the current shell

`hm doctor` reports `path-not-persisted` when the active directory for `hm` or an installed harness is missing from a complete saved `PATH`. A new terminal will not find that copy. Doctor checks both Machine and User `Path` on Windows or the shell profile on POSIX.

Run `hm doctor --fix path-not-persisted --dry-run` to preview the directories. Run the command without `--dry-run` to review the confirmation prompt. Doctor backs up the POSIX profile before it edits the file. Windows User `Path` changes have no automatic backup or undo. Doctor gives manual guidance for temporary environments and linked profiles.

### Destructive command guards

Destructive commands (`hm dedupe`, `hm uninstall`, `hm clean --purge`/`--all`, `hm wsl --shutdown`/`--stop`, `hm config reset`/`purge`, and `hm backup restore`/`delete`) follow one rule:

- Pass `-n` or `--dry-run` on preview-capable operations (`dedupe`, `uninstall`, `clean`, `backup restore`, and `wsl --shutdown`/`--stop`) to preview changes without mutating anything. (`backup delete` and `backup prune` do not accept `--dry-run`/`-n`.)
- In an interactive TTY, `hm` prompts `[y/N]` on `stderr` (default is No).
- When the backup before the change fails, `dedupe`, `clean`, `config reset`/`purge`, and `log --clear` stop and change nothing. Pass `-f` or `--force` to continue without a backup.
- In non-interactive shells or under `--no-input` (and under `--json` on JSON-capable destructive commands `config`, `backup`, `uninstall`, and `wsl`), `hm` fails fast with exit code `2` unless you pass `-y` or `--yes`. For unattended `dedupe` or `clean`, pass `--no-input --yes`.

`--dry-run` previews and usage errors never migrate legacy `harness-manager` directories, and previews are not recorded in the activity log. `hm update <id> --all`, `hm repair <id> --all`, and `hm wsl --stop --shutdown` exit `2` (`CONFLICTING_OPTIONS`); extra operands exit `2` (`UNEXPECTED_ARG`).

## Ecosystem and package commands

| Command | Aliases | Description |
|---|---|---|
| `hm ecosystem [--json]` | `eco` | Unified summary of MCP servers, skills, hooks/plugins, LSPs, configs/auth, and rules |
| `hm mcp [--grouped] [--plain\|--json]` | | List configured MCP servers or cross-tool sync matrix (`--grouped`) |
| `hm mcp sync [--cwd <dir>] [--source <path>] [--targets <list>] [--on-drift <keep-local\|pull\|overwrite>] [-n\|--dry-run] [-y\|--yes] [--json]` | | Copy MCP server definitions from a canonical file to each CLI's project config (see [Syncing rules and MCP servers](#syncing-rules-and-mcp-servers)) |
| `hm mcp-server install\|verify\|uninstall` | `--harnesses <list>`, `--all-harnesses`, `--json` | [Register, check, or remove the local server](./mcp-server.md#install-and-verify). Use `--dry-run` to preview installation or removal |
| `hm mcp-server [--allow-write] [--allow-network] [--session <dir>]` | | Start a secret-redacted stdio MCP server; read-only unless `--allow-write` is passed, with 4 extra session/return tools when a verified troubleshooting session is active (see [MCP server](#mcp-server)) |
| `hm skills [--diff <name>] [--json]` | | List installed agent skills (version and override status) or diff duplicate copies |
| `hm skills --budget [--cwd <dir>] [--plain\|--json]` | | Show each harness's Always-Loaded context (startup rules, Cursor `alwaysApply: true` rules, `@import`s, and auto-invocable skill descriptions) against its On-Demand context (`SKILL.md` bodies, `references/`, `scripts/`), with the top offenders (see [Skill context budget and lint](#skill-context-budget-and-lint)) |
| `hm skills lint [--ci] [--strict] [--cwd <dir>] [--plain\|--json]` | | Lint the repository's skills and startup rules for progressive disclosure; exits `1` on errors, and on warnings with `--strict` |
| `hm skills split <skill> [--cwd <dir>] [--source <scope>] [-n\|--dry-run] [-y\|--yes] [--json]` | | Split large H2 reference/example sections from a monolithic `SKILL.md` into `references/<slug>.md` behind a pre-mutation backup and atomic `0600` writes, leaving a lean router with read-when conditions |
| `hm skills lazy-load <skill> [--disable-model-invocation\|--paths <list>] [--cwd <dir>] [--source <scope>] [-n\|--dry-run] [-y\|--yes] [--json]` | | Toggle lazy-load frontmatter (`disable-model-invocation: true` or `paths:` scoping) on a Claude Code skill behind a pre-mutation backup |
| `hm skills remove <name>`, `replace <name> <alternative>`, `keep <name>` | `--dry-run`, `--yes`, `--json` | Preview or apply a large-skill action with a local backup. |
| `hm skills sync <name\|--all> [--strategy <link\|copy>] [--source <scope>] [-n\|--dry-run] [-y\|--yes] [--json]` | | Replace drifted copies of a skill with a link to, or a copy of, one canonical copy (see [Resolving skill drift](#resolving-skill-drift)) |
| `hm lsp [--json]` | `lsps` | List installed and configured Language Servers with detected versions |
| `hm rules [--budget\|--effective] [--cwd <dir>] [--plain\|--json]` | | List global and workspace instruction files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursor/rules/*.mdc`, legacy `.cursorrules`, `.github/copilot-instructions.md`, `.windsurfrules`, `.clinerules`, `*.local.md`, `.claude/settings.local.json`, `SOUL.md`), run `--budget` to audit per-harness startup lines/bytes/token budgets and duplicate paragraphs, or run `--effective` to see which file each Tier 1 CLI and GitHub Copilot loads and which files are shadowed |
| `hm rules sync [--cwd <dir>] [--source <path>] [--targets <list>\|--all] [--prune] [--on-drift <keep-local\|pull\|overwrite>] [-n\|--dry-run] [-y\|--yes] [--json]` | | Write a canonical `AGENTS.md` into the instruction file of each installed CLI (see [Syncing rules and MCP servers](#syncing-rules-and-mcp-servers)) |
| `hm rules lazy-load [<file>\|--all] [--globs <list>] [--cwd <dir>] [-n\|--dry-run] [-y\|--yes] [--json]` | | Convert eager Cursor `.cursor/rules/*.mdc` rules (`alwaysApply: true` without `globs`) to `alwaysApply: false` with suggested or user-supplied `globs` behind a pre-mutation backup |
| `hm hooks [--json]` | `plugins` | List hooks, plugins, custom commands, and agent configs for Claude Code, Codex, Cursor, Gemini CLI, Hermes, Antigravity, and OpenCode. Flags broken hooks: missing scripts, commands not on `PATH`, and unset variables |
| `hm statusline [sync\|render] [--preset <minimal\|standard\|full>] [--segments <list>] [--source <path>] [--targets <list>] [--on-drift <keep-local\|overwrite>] [--cwd <dir>] [-n\|--dry-run] [-y\|--yes] [--plain\|--json]` | `statuslines` | List statusline settings across Claude Code, Codex, Gemini CLI, OpenCode, and Hermes, sync one canonical statusline, or render it for Claude Code (see [Syncing statuslines](#syncing-statuslines)) |
| `hm discover [kind] [--category <slug>] [--feed <id>] [--new] [--trending] [--cwd <dir>] [--limit <N\|all>] [--fresh] [--update] [--desktop\|--no-desktop] [--plain\|--json]` | | Browse the Discover catalog (`all`, `essential`, `for-you`, `new`, `cli`, `apps`, `utils`, `mcp`, `skills`, `lsp`) for your active platform or WSL runtime. Use `--feed <id>` to filter by feed. Run `hm discover feeds list` to find feed IDs |
| `hm discover feeds list\|enable\|disable\|add\|remove\|refresh` | `--plain`, `--json` | Manage subscriptions. Use `hm discover feeds add <url>` for a custom HTTPS feed or `hm discover feeds disable <id>` to stop updates. See [plain feed output](#plain-feed-output) |
| `hm data status [--json]` | | Show the knowledge pack version, timestamp, source, ETag, last sync time, SHA-256 digest and section counts. Online status checks the manifest for updates. JSON includes `previousDataVersion` and `dataVersion`. A null `updateAvailable` means the check was unavailable. Each section counts active entries and entries skipped by version or capability. |
| `hm data sync [--force] [--json]` | | Refresh the knowledge pack after six hours. Use `--force` to check sooner. Offline mode uses local data. If the download fails or the pack is incompatible, the command reports the bundled snapshot and exits with code 1. |
| `hm registry <status\|update> [--json]` | | Show the Discover version, source, timestamp and available update, or refresh the registry. Use `--offline` to skip the manifest check. |
| `hm install [<id>\|--from-snapshot <ref>] [-n\|--dry-run] [-y\|--yes] [-f\|--force] [--json] [--desktop\|--no-desktop] [--harnesses <list>\|--all-harnesses\|--no-configure\|--no-link] [--strategy <link\|copy>]` | | Install a platform-compatible CLI, utility, MCP server, skill pack, or LSP from the allowlisted catalog, or reinstall harnesses recorded in a Manifest v2 backup snapshot with `--from-snapshot <ref>` (`-n`/`--dry-run` previews the command without executing; exits `1` with a `"not supported on"` diagnostic on `stderr` for incompatible platforms). After a harness, utility, or LSP install, hm checks that the executable exists, probes its version, and checks `PATH`: an exit-0 install that leaves no executable exits `1`, and an off-`PATH` install prints the bin directory and the `PATH` fix. `--json` adds `verified`, `binaryPath`, `version`, and `onPath`. On Linux and WSL without Homebrew, a core utility (for example `util-gh`, `util-go`, `util-git`, `util-jq`, `util-ripgrep`) installs through the system package manager (`apt-get`, `dnf`, `pacman`, or `apk`) before any `go install` or `cargo install` source build. hm runs it as root or through `sudo -n`; when sudo needs a password, the install fails and hm prints the `sudo` command to run yourself. An item that is already installed is skipped; `-f`/`--force` reinstalls it. A desktop app is checked with a fresh desktop scan after the install. An app with no installer on the platform (the registry lists it in `manualPlatforms`) prints its download page; on a terminal, hm then offers to rescan, and otherwise the next `hm install <id>` rescans and reports it as installed |. For an MCP server, it also registers the server in harness MCP configs (see [Installing MCP servers into harnesses](#installing-mcp-servers-into-harnesses)); `--force` also replaces an existing MCP entry. For an LSP, it also wires the server into OpenCode and Claude Code (see [Wiring language servers into harnesses](#wiring-language-servers-into-harnesses)), also when the server was already installed |
| `hm uninstall <id> [-n\|--dry-run] [-y\|--yes] [-f\|--force] [--json] [--harnesses <list>] [--keep-package]` | `remove` | Uninstall a catalog MCP server, skill pack or skill, utility, LSP, desktop app, or harness after a pre-mutation backup (see [Uninstalling catalog items, desktop apps, and harnesses](#uninstalling-catalog-items-desktop-apps-and-harnesses)) |

### Plain feed output

`hm discover feeds` with `--plain` writes one tab-separated row per result, without a header. An empty result set produces no rows.

| Command | Fields in order |
|---|---|
| `list` | Feed ID, kind, state (`enabled` or `disabled`), cache status, URL or `-` |
| `enable`, `disable`, `remove` | Action, feed ID |
| `add` | `add`, feed ID, item count |
| `refresh` | `refresh`, feed ID, result (`ok` or `error`), item count, cached, offline |

The action matches the subcommand name. For `refresh`, cached and offline are `true` or `false`.
If a refresh fails and uses a cached copy, the row reports `error`, the cached item count, and `true` for cached.
If the download succeeds but the cache write fails, the row reports `error`, the downloaded item count, and `false` for cached.
Check the result field even when the command exits with code `0`. A refresh with only offline failures exits with code `0`.

### Installing missing prerequisites in order

When an item installs with a toolchain that is not on `PATH` (`uv`/`uvx`, `cargo`/`rustup`, `go`, or `git`), `hm install <id>` resolves the whole chain of missing HM Core prerequisites first, deepest first, and asks once:

```text
Install plan (3 steps):
  1. [prereq] Rustup (cargo) (util-rustup)  via brew install rustup
  2. [prereq] uv (util-uv)                  via cargo install uv
  3. [target] Ruff (util-ruff)              via uv tool install ruff
Install all in order? [Y/n]
```

- `Enter`, `y`, or `-y`/`--yes` runs every step in order. Prerequisites that are already installed are not in the plan.
- After each prerequisite, `hm` checks that its executable exists and puts its bin directory on the `PATH` of every later step, so the next step works without a shell restart. When that directory is not yet on your shell's `PATH`, `hm` prints the fix after the install.
- A failed step, or a step that leaves no executable, stops the plan before the next step starts (exit `1`, `PREREQUISITE_INSTALL_FAILED` or `PREREQUISITE_RESTART_REQUIRED`).
- A prerequisite with no automated installer on this platform stops before anything runs (`MISSING_PREREQUISITE`) and names `hm install <prereq-id>`.
- `--json` without `--yes` installs nothing and returns `installPlan`; with `--yes` the result adds `installedPrerequisites` and `pathPendingRestart`. `-n`/`--dry-run` prints the same plan.

### Installing MCP servers into harnesses

`hm install <mcp-id>` installs the server package, then adds the server to the MCP config of each MCP-capable harness you pick:

| Harness | Config file |
|---|---|
| `claude` | `~/.claude.json` |
| `codex` | `~/.codex/config.toml` |
| `gemini` | `~/.gemini/settings.json` |
| `cursor` | `~/.cursor/mcp.json` |
| `opencode` | `~/.config/opencode/opencode.json` |

- On a terminal, `hm` lists the detected harnesses and asks which ones to configure (default: all). With `--yes`, `--json`, `--dry-run`, or no TTY, it configures every detected harness.
- `--harnesses claude,codex` picks harnesses explicitly (it exits `1` with `HARNESS_NOT_DETECTED` for a harness that is not installed). `--all-harnesses` picks every detected harness. `--no-configure` installs the package only. The three flags cannot be combined, and they apply only to MCP, skill, and LSP items (otherwise `hm` exits `2`).
- `hm` takes one pre-mutation backup of the config files it will change, then writes each file atomically with mode `0600`. If the backup fails, `hm` changes no config file (`--force` does not skip this backup) and `--json` reports `mcp.code: "PRE_BACKUP_FAILED"`.
- On native Windows, a harness starts a stdio server without a shell, so it cannot run an npm `.cmd` shim. `hm` configures only servers that have a `.exe` on `PATH` and reports the others as `unsupported` (see [the `.cmd` shim note](./mcp-server.md#windows-cmd-shim)).
- An existing entry with the same name is never replaced silently. On a terminal, `hm` shows the existing and the new command and asks before it replaces the entry. Otherwise the entry is kept and reported as `conflict`; pass `--force` to replace it. A server already configured under another catalog name is reported as `present`.
- `hm` never writes a secret. A required variable such as `GITHUB_PERSONAL_ACCESS_TOKEN` is written as a reference (`${GITHUB_PERSONAL_ACCESS_TOKEN}`, or the harness's own syntax), and `hm` tells you to set it in your environment.
- After the writes, `hm` re-reads the configs. `--json` output has an `mcp` block with `serverName`, `backupId`, `envVars` (name, `required`, and whether it is `set`; never the value), and one `harnesses` entry per target with `status` (`added`, `replaced`, `unchanged`, `present`, `conflict`, `unsupported`, or `error`) and `configured`. `hm mcp --json` and `hm discover mcp --json` (field `configuredHarnesses`) show the server at once.

In the TUI, press `i` on an MCP item in Discover. The confirm dialog lists the detected harnesses as checkboxes: press `1`-`9` to toggle one, `a` to toggle all.

### Installing skills into harnesses

`hm install <skill-id>` runs `skills add`, which puts each skill in the canonical store `~/.agents/skills/<name>`. Then `hm` links each installed skill into the skill directory of each skill-capable harness you pick:

| Harness | Skill directory |
|---|---|
| `claude` | `~/.claude/skills` |
| `codex` | `~/.codex/skills` |
| `antigravity` | `~/.gemini/antigravity/skills` |
| `cursor` | `~/.cursor/skills` |
| `opencode` | `~/.config/opencode/skills` |
| `hermes` | `~/.hermes/skills` (`%LOCALAPPDATA%\hermes\skills` on Windows) |

- Harness selection works as for MCP servers: a prompt on a terminal, every detected harness with `--yes`, `--json`, `--dry-run`, or no TTY, `--harnesses <list>` or `--all-harnesses` to pick, and `--no-configure` (alias `--no-link`) to install the skills only.
- `--strategy link` (the default) adds a directory junction on Windows or a symlink elsewhere, so every harness reads the canonical copy and the versions cannot drift. `--strategy copy` adds a full copy instead.
- A harness entry that already resolves to the canonical copy is reported as `present`. A plain copy that is identical or has a strictly older version is replaced. `hm` takes one pre-mutation backup of every replaced copy first, and replaces nothing if the backup fails.
- A copy with local edits, a newer or unversioned version, or a link to a different directory is never replaced silently. On a terminal, `hm` asks before it replaces it; otherwise it is kept and reported as `conflict`. `--force` replaces it (after the backup).
- After the links, `hm` re-scans. `--json` output has a `skillLinks` block with `strategy`, `backupId`, and one `skills` entry per skill: `canonical` (path, version, lockfile version), `versionDrift`, and one `harnesses` entry per target with `status` (`linked`, `present`, `replaced`, `conflict`, `blocked`, or `error`), `configured`, and `linkType` (`junction`, `symlink`, `copy`, or `shared-root`). `hm skills --json` and `hm discover skills --json` (`configuredHarnesses`) show the same links.

In the TUI, press `i` on a skill item in Discover. The confirm dialog lists the detected skill-capable harnesses as checkboxes, as for MCP items.

### Uninstalling catalog items, desktop apps, and harnesses

`hm uninstall <id>` (alias `hm remove <id>`) reverses `hm install <id>` for catalog MCP servers, skill packs, utilities, LSPs, desktop apps, and harnesses. It also takes the name of an installed skill directory (`hm uninstall brainstorming`) and a desktop id from `hm desktop` (`hm uninstall zed-editor`); an exact catalog id wins over a skill directory, and a skill directory wins over a short catalog alias. It never removes `hm` itself (exit `1`, `UNINSTALL_REFUSED`).

| Kind | What `hm uninstall` removes |
|---|---|
| MCP server | Every entry registered under the catalog server name or its aliases in the user-level harness configs listed above, then the package (see below) |
| Skill pack or skill | `~/.agents/skills/<name>`, every harness skill link (symlink or Windows junction) that points at it, and its `~/.agents/.skill-lock.json` entry. For a pack, the names are the lock entries whose source is the pack's repository plus its listed `skillIds`. Separate copies and links to other places are kept and listed |
| Utility or LSP | The package, through the package manager that owns the active binary: `npm uninstall -g`, `uv tool uninstall`, `cargo uninstall`, `rustup component remove`, `brew uninstall` (the Homebrew that owns the keg, and only the formula the catalog installs, so a binary from a bigger keg such as `llvm` is a manual uninstall), `winget uninstall`, or `scoop uninstall` (user scope). OS packages, `go install` binaries, bundled copies, and unknown owners exit `1` with `MANUAL_UNINSTALL` and the path to remove by hand |
| Desktop app | The app, through the manager that installed it: `brew uninstall --cask` on macOS (only when `brew list --cask` lists the detected bundle), `winget uninstall --scope user` or `--scope machine` on Windows (the scope of the detected copy), and `flatpak uninstall --user` (only when the detected copy is that Flatpak) or `brew uninstall <formula>` on Linux. A dragged-in `.app`, a Snap, a system package, or a manual download exits `1` with `MANUAL_UNINSTALL` and the step to take. A fresh desktop scan checks that the app is gone |
| Harness | The package that owns the harness command: `npm uninstall -g --prefix <prefix>` (only the package and npm prefix that own the active command), `brew uninstall --cask` (Claude Code, Codex), `brew uninstall`, `winget uninstall`, and the other managers listed for utilities. A vendor install script (for example `~/.local/bin/claude`) exits `1` with `MANUAL_UNINSTALL` and the vendor page. Config files stay |

- `-n`/`--dry-run` prints the plan (`--json` adds `mcp.harnesses`, `skills`, and `package` blocks) and changes nothing. An item with nothing to remove exits `1` with `NOT_INSTALLED`.
- Without `--yes`, `hm` shows the plan and asks `[y/N]` on a terminal. Under `--json`, `--no-input`, `--ci`, or without a TTY it exits `2` (`CONFIRMATION_REQUIRED` or `INTERACTION_DISABLED`).
- Before it changes a harness config, a skill directory, a skill link, or a lock file, `hm` takes one pre-mutation backup (`hm backup list`). Before it removes a desktop app or a harness, the backup holds that harness's config (for a desktop app, the config of its linked harness, such as Claude Code for Claude Desktop). If the backup fails, nothing changes and `hm` exits `1` with `PRE_BACKUP_FAILED`; `--force` continues without the backup. Config and lock files are written atomically with mode `0600`. A skill tree that changes between the backup and the removal is kept.
- `--harnesses <list>` removes an MCP server from the listed harnesses only. `--keep-package` removes the config entries and keeps the package. When other harnesses still register the server, or a harness config cannot be updated, the package is kept automatically. Both flags apply only to MCP items (otherwise `hm` exits `2`).
- A harness config that cannot be rewritten (JSONC comments, a Codex inline table) is reported as `error` and keeps its package installed. Package managers run with `shell: false`, resolved outside the current checkout.

In the TUI, press `X` on an MCP server, skill, utility, LSP, desktop app, or harness in the Installed, Discover, or Ecosystem tab. The confirmation dialog opens with Cancel selected and lists every change; for an MCP server registered in several harnesses (or with a package), checkboxes pick what to remove. The package is removed only when every harness is checked.

### Wiring language servers into harnesses

`hm install <lsp-id>` installs the language server, then adds it to each LSP-capable harness you pick (the same `--harnesses`, `--all-harnesses`, `--no-configure`, `--yes`, and `--force` rules as for MCP servers):

| Harness | What `hm` writes |
|---|---|
| `opencode` | `lsp.<name>` in `~/.config/opencode/opencode.json` (or an existing `opencode.jsonc` without comments) |
| `claude` | `lspServers.<name>` in a local plugin, `~/.claude/hm-lsp/plugins/hm-lsp/.claude-plugin/plugin.json`, listed by the local marketplace `~/.claude/hm-lsp` and enabled as `hm-lsp@hm-local` in `~/.claude/settings.json`. Claude Code loads it when its next session starts |

- The command is the bare server name when the binary is on `PATH`, else its absolute path (for example `~/go/bin/gopls`). The server name matches OpenCode's built-in id where one exists (`typescript`, `gopls`, `rust`, ...), so the entry replaces the built-in server instead of adding a second one.
- The server command and arguments come from code that ships with `hm`, never from the remote catalog.
- `hm` backs up every existing file it will change, then writes each file atomically with mode `0600`. A different existing entry is kept as `conflict` unless you confirm the replacement or pass `--force`. A config with `"lsp": false` is reported as `unsupported`.
- On native Windows, an npm `.cmd` shim is reported as `unsupported`, because harnesses start language servers without a shell.
- `--json` output has an `lsp` block with `serverName`, `command`, `backupId`, and one `harnesses` entry per target with `status` and `configured`.

Use `hm doctor fix <kind> --dry-run` to preview one repair. Doctor can fix strict JSON trailing commas, unignored project files, identical hook entries in one file, and missing hook timeouts. It can also add a missing Claude import, generate a required instruction file from a sibling, or copy a required MCP server from the canonical project config. A supported architecture reinstall or missing project harness needs confirmation. Package managers control installed binaries. Doctor backs up eligible settings before the install. Open a new terminal when Doctor reports a pending PATH restart.

When these repairs replace an existing file, Doctor keeps the displaced file until it checks the backup. This needs hard links and atomic replacement on the same filesystem. Doctor uses system Python 3 on macOS and Linux, or system PowerShell on Windows. If the system lacks this support, apply the preview manually.

`hm doctor` reports an installed catalog LSP that a detected harness does not use as `lsp-unwired`; its Tier 2 fix writes the same entries after a backup. Use this from the TUI Doctor tab after a TUI install. `hm doctor` also runs each trusted catalog LSP binary with its version flag (5 seconds in total), so a binary that exits with an error, such as a `rustup` proxy whose component is not installed, is reported as `lsp-broken`. The `lsp-broken` fix points a configured command at the binary when it exists elsewhere, installs a missing prerequisite (`go`, `uv`, Node.js, or `rustup`) before the catalog installer, explains how to fix a server that is not in the catalog, and scans again to show whether the server works. LSP detection reads the global OpenCode `opencode.json` and `opencode.jsonc`, the file in `OPENCODE_CONFIG`, and project `opencode.json[c]` files.

### Node.js runtime checks

`hm doctor`, `hm status`, and the TUI Doctor tab show the Node.js that runs `hm`: its version, the tool that installed it, and its EOL and Active LTS status. `hm` reads the Active LTS version from `https://nodejs.org/dist/index.json` and caches a successful lookup for 24 hours in `node-lts.json` in the cache directory (`HM_CACHE_DIR`). `hm check` and `hm status --fresh` refresh it; a failed lookup is retried on the next run. `--offline` uses only the cache, and `--timeout` limits the request. The Utilities row for Node.js uses the cache only.

- `node-eol` (warning): the Node.js line is past its end-of-life date, reaches it within 180 days, or is older than Node.js 26.0.0, which `hm` v3.0.0 requires.
- `node-outdated` (info): a newer Active LTS release is available.

The fix runs only the upgrade command of the tool that installed Node.js, after confirmation, and only when that package tracks the LTS line: `winget upgrade --id OpenJS.NodeJS.LTS -e`, `scoop update nodejs-lts`, `brew upgrade node@<LTS major>`, `volta install node@lts`, `fnm install --lts` then `fnm default lts-latest`, or `mise use -g node@lts`. It never installs a second Node.js manager. A Current-line package (Homebrew `node`, Scoop `nodejs`, WinGet `OpenJS.NodeJS`) gets the exact commands that switch it to the LTS package. So do nvm, nvm-windows, asdf, Chocolatey, snap, distro packages, and the official installer. nvm, nvm-windows, fnm, mise, and asdf keep global npm packages per Node.js version, so Doctor also lists the `npm install -g` command that reinstalls `harness-mgr` and your npm-installed harnesses under the new version.

### Launching agents

`hm launch <agent>` takes a catalog ID such as `claude`, `codex`, or `gemini`. It checks that the binary resolves on `PATH`, then starts the CLI:

- Inside `rex`, `tmux`, or `herdr`, or when a `rex` or `herdr` server is running, the agent opens in that multiplexer. Pass `--split` for a split pane, `--window` for a new window or tab, or `--new-session` for a new session. Pass at most one of the three.
- In Windows Terminal with no multiplexer, `hm` uses `wt` as a fallback.
- Otherwise the agent starts directly in the current terminal.

`--cwd <dir>` sets the working directory. `-n`/`--dry-run` prints the launch plan without starting anything, and `--json` reports the result. `--json` cannot start an interactive CLI directly, so it needs an active multiplexer or `--dry-run`.

```bash
hm launch claude
hm launch claude --cwd ./my-repo --split
hm launch gemini --new-session --dry-run --json
```

### Syncing rules and MCP servers

`hm rules sync` reads a canonical instruction file (`AGENTS.md` by default, or `--source <path>`) and writes it to these targets in the project:

| Target ID | File | Form |
|---|---|---|
| `claude` | `CLAUDE.md` | `@AGENTS.md` import |
| `gemini` | `GEMINI.md` | Managed copy |
| `codex`, `opencode` | `AGENTS.md` | Managed copy (only when `--source` is another file) |
| `copilot` | `.github/copilot-instructions.md` | Managed copy |
| `cursor` | `.cursor/rules/agents.mdc` | `.mdc` with `alwaysApply: true` |

By default `hm rules sync` writes only the targets whose CLI is installed: `hm` checks the CLI on `PATH` (Antigravity counts for `gemini`) and its home config (`~/.claude`, `~/.gemini/settings.json` or `~/.gemini/antigravity`, `$CODEX_HOME` or `~/.codex`, `~/.config/opencode`, `~/.copilot`, `~/.cursor`). It lists the skipped targets, and when no CLI is installed it writes nothing and prints a warning. `--all` writes every target, and `--targets <list>` writes the listed ones whether installed or not.

A target that an earlier sync wrote but this run does not select (you dropped it from `--targets`, or uninstalled its CLI) is listed as `not-selected` with a warning. `--prune` removes it: `hm` backs up an unmodified copy, deletes it, and drops its baseline. Because the installed-harness check can miss a CLI, `--prune` needs `--targets <list>` (the harnesses to keep) or `--all`. For a copy that is already gone, it only drops the baseline. It refuses to delete a copy you edited unless you pass `--on-drift overwrite` (back up and delete) or `--on-drift keep-local` (keep the file and stop managing it). It never deletes the canonical source, a symlink, or a link to the source. Just before the delete, `hm` checks the file's hash and identity again, so an edit that an editor or another sync saves meanwhile stops the prune. These checks do not stop a process that replaces the file in the last instant before the delete, and the backup then holds the checked copy, not the replacement. `hm doctor` reports managed rule files that you edited, deleted, or that fell behind the source.

`hm mcp sync` reads MCP server definitions from `hm.mcp.json` or `.mcp.json` (or `--source <path>`) and writes them to `.mcp.json` (`claude`), `.gemini/settings.json` (`gemini`), `opencode.jsonc` or `opencode.json` (`opencode`), `.cursor/mcp.json` (`cursor`), and `.codex/config.toml` (`codex`), translating between JSON and TOML and between each CLI's environment-variable reference syntax. It refuses to copy a server definition that holds a plaintext secret. Use an `${ENV_VAR}` reference instead.

When both files exist, `opencode.jsonc` takes precedence for each server name. Inventory lists both files. Live probes skip names that `opencode.jsonc` overrides, even when it disables them. For writes, `hm` uses `opencode.jsonc` if present and `opencode.json` otherwise. Sync checks the project root. Inventory, live probes, and installs check `$XDG_CONFIG_HOME/opencode` or `~/.config/opencode`. Sync and install preserve JSONC comments and stop if they cannot safely edit the file.

Both commands share these rules:

- `--targets <list>` limits the sync to a comma-separated list of target IDs.
- `-n`/`--dry-run` shows a redacted diff and writes nothing.
- `hm` backs up each file before it changes it and records a SHA-256 baseline in `<configDir>/sync-baselines.json`.
- When a managed target no longer matches its baseline, you edited it by hand. In a terminal `hm` shows the diff and asks what to do. In scripts, or with `--yes`, the sync stops unless you pass `--on-drift keep-local` (leave the target alone), `--on-drift pull` (merge the target's edits back into the source), or `--on-drift overwrite` (replace the target).

```bash
hm rules sync --dry-run
hm rules sync --targets claude,gemini,cursor
hm rules sync --targets claude,codex --prune --dry-run
hm mcp sync --targets gemini,codex,cursor --on-drift keep-local
```

### Syncing statuslines

`hm statusline` lists the statusline settings of each detected CLI. Claude Code shows the `statusLine` and `subagentStatusLine` commands, global and workspace. The other CLIs show one setting each:

| Target ID | File | Setting |
|---|---|---|
| `claude` | `~/.claude/settings.json` | `statusLine` command |
| `codex` | `~/.codex/config.toml` (or `$CODEX_HOME`) | `[tui] status_line` items |
| `gemini` | `~/.gemini/settings.json` | `ui.footer.items` |
| `opencode` | `~/.config/opencode/cli.json` | `mini.footer` (`show` or `hide`) |
| `hermes` | `~/.hermes/config.yaml` | `display.status_bar.fields` |

`hm doctor` reports a `statusline-broken` finding when a Claude Code statusline command names a script that is missing or not executable, a command that is not on `PATH`, or when a Codex `status_line_provider` names an MCP server that is not configured. `hm backup create` captures the local scripts that statusline commands reference (category `statusline`), inside the allowed backup roots and with the usual secret exclusions.

`hm statusline sync` writes one canonical statusline into each detected CLI. The canonical definition is an ordered list of segments: `model`, `context`, `git-branch`, `cwd`, `tokens`, and `cost`. It comes from `--segments <list>`, then `--preset <minimal|standard|full>`, then a `--source <path>` JSON file, then the saved `<configDir>/statusline.json`, then the `standard` preset (`model,context,git-branch,cwd`). A sync saves the definition it used to `statusline.json` (mode `0600`).

- Claude Code gets `hm statusline render --segments <list>` as its command, which prints the line from the JSON that Claude Code sends on stdin. Set `"command"` in `statusline.json` to keep your own command instead.
- A CLI with no native item for a segment skips that segment and the sync reports it. OpenCode's footer is not configurable per segment, so `hm` only turns it on or off.
- `--targets <list>` limits the sync. `-n`/`--dry-run` shows a redacted diff and writes nothing.
- A statusline that `hm` did not write, or one you edited after the last sync, is drift. The sync stops before it changes anything unless you pass `--on-drift keep-local` (skip those CLIs) or `--on-drift overwrite`.
- Other changes need `--yes` or one `[y/N]` answer in a terminal. Without either, a non-interactive run exits `2` (`CONFIRMATION_REQUIRED`).
- `hm` takes a pre-mutation backup snapshot before the first write, then rewrites only the statusline key, atomically, with mode `0600`. It refuses a target that is a symlink and a JSON file with comments.

```bash
hm statusline
hm statusline sync --dry-run
hm statusline sync --preset full --targets claude,codex,gemini --yes
echo '{"model":{"display_name":"Opus"}}' | hm statusline render --segments model,cwd
```

### Large skills

Doctor flags a `SKILL.md` with more than 500 body lines. The Skills view shows total lines, bytes, and estimated tokens (one per four bytes). It also shows the install source. Overlap suggestions use local names and descriptions. Catalog suggestions use measured skills in the same category from the bundled registry.

1. Run `hm skills` to find the skill and its suggested alternatives.
2. Preview with `hm skills replace refactor safe-refactor --dry-run --json`. Use the alternative ID shown by `hm skills`.
3. Run the command with `--yes` to apply it. The TUI offers the same preview and confirmation in the Skills and Doctor action menus.

Replacement takes a backup and links the alternative into the affected harnesses. A catalog replacement downloads files from a pinned revision and checks each file before installation. `hm skills remove <name>` removes the managed directory and its harness links. If only links point to an external checkout, the checkout stays in place. `hm skills keep <name>` suppresses the size warning for that installation.

### Resolving skill drift

A skill whose copies in `~/.agents/skills`, `~/.claude/skills`, Antigravity, or Hermes differ shows as `override` in `hm skills` and as a `skill-override` finding in `hm doctor`. `hm skills sync <name>` resolves one skill. `hm skills sync --all` resolves every drifted skill.

- **Winner.** `hm` ranks the copies in this order: lock provenance (an entry in a `skills.sh` lock file) first, then the higher semver, then the newer `SKILL.md` modification time. `--source <scope>` picks the winner instead. The scope is `agents`, `claude`, `antigravity`, or `hermes`, or a skill directory path. With `--all`, `--source` applies to every skill. A skill with no copy in that scope fails, and its JSON record has the code `SOURCE_NOT_FOUND`.
- **Strategy.** `--strategy link` (the default) replaces each stale copy with a symlink to the canonical copy. On Windows it uses a directory junction. `--strategy copy` overwrites each stale copy with the canonical files, companion files included. Copied files are owner-only (`0600`, or `0700` when executable).
- **Equal versions.** When a copy that would be replaced has an equal, unknown, or newer version than the winner, `hm` does not pick a winner silently. In a terminal it shows the diff and asks for each skill, also with `--yes`. In scripts, with `--json`, or under `--no-input`, the skill gets the status `needs-source` and the command exits `1` (`NEEDS_SOURCE`). `--yes` alone never overwrites such a copy. Re-run with `--source <scope>`.
- **Confirmation.** Other changes need `--yes` or one `[y/N]` answer in a terminal. Without either, a non-interactive run exits `2` (`CONFIRMATION_REQUIRED`).
- **Backup.** `hm` takes one pre-mutation backup snapshot for the whole run and prints `Backup snapshot: <id>`. Restore it with `hm backup restore <id>`. The snapshot only lists binary files and `.git` or `node_modules` content, so a stale copy that holds such files is left alone (status `failed`) unless the winner has the same bytes.
- **Pins.** `--all` skips the skills in `pinnedSkillOverrides` (status `pinned`). The TUI **Keep separate** action (`K` in the Resolve Skill Drift modal) adds a pin, and `hm config pinned-skill-overrides` lists, removes, or clears them. A sync by name ignores the pin.
- `-n`/`--dry-run` prints each plan with a redacted diff and changes nothing. `--json` reports `{ schemaVersion, ok, dryRun, strategy, backupId, skills: [{ name, status, canonical, targets, copies, reason?, error?, hint?, diffText? }] }`. The status is one of `planned`, `applied`, `noop`, `pinned`, `skipped`, `needs-source`, `partial`, or `failed`.
- The command exits `0` when every requested skill is synced, already matches, or is pinned. It exits `1` when a skill is `failed`, `partial`, or `needs-source` (`SYNC_FAILED` or `NEEDS_SOURCE`).

```bash
hm skills sync --all --dry-run
hm skills sync superpowers --yes
hm skills sync superpowers --source claude --strategy copy --yes
```

### Skill context budget and lint

Harnesses load skills in three tiers. Tier 1 is the frontmatter `name` and `description`, which a harness loads at startup for every auto-invocable skill. Tier 2 is the `SKILL.md` body, which loads when the skill runs. Tier 3 is the files under `references/` and `scripts/`, which load only when the body asks for them.

- `hm skills --budget` adds Tier 1 to each harness's startup rules (the `hm rules --budget` chain) and reports the sum as Always-Loaded. Skills with `disable-model-invocation: true` are left out, and skills scoped with `paths:` count as On-Demand. Token counts are estimates (bytes / 4). `--json` reports `{ schemaVersion, thresholds, totals, harnesses[], skills[] }`. Each harness has `alwaysLoaded`, `onDemand`, and `topOffenders`, and each skill has `tier1`, `tier2`, `tier3`, and `danglingReferences`.
- `hm skills lint` reads only the repository: the skills under `.claude/skills`, `.agents/skills`, `.codex/skills`, `.gemini/skills`, `.opencode/skills`, and `.cursor/skills`, and the repository's startup rules. It never reads the home directory. `hm doctor --project` runs the same checks, and `hm doctor` runs them on every skill it finds.

| Finding | Severity | Trigger |
|---|---|---|
| `skill-budget` | error / warn | A description over the agentskills.io maximum of 1,024 characters (error) or over `maxDescriptionChars` (warn). Total Tier 1 tokens for one harness over `maxDiscoveryTokens`. A body over `maxBodyLines` lines with no `references/` files. |
| `skill-eager-load` | warn | A Cursor rule with `alwaysApply: true` and no `globs`. A startup `@import` that pulls in a `SKILL.md` or a skill's `references/` or `scripts/` file. |
| `skill-broken-reference` | error | A `references/` or `scripts/` link in a `SKILL.md` body (outside code fences) that names a missing file or leaves the skill directory. Prose mentions attributed to an external repository (for example, ``from `owner/repo` ``), illustrative/placeholder examples, and lines marked with `<!-- hm-external -->` are skipped. |

Set the limits in the [`hm.json`](./configuration.md#project-manifest-hmjson) `skills` field. `hm skills lint` exits `0` when it finds no errors, `1` on errors, and `1` on warnings too with `--strict`. A usage error exits `2`.

```sh
hm skills --budget
hm skills lint --ci --strict
hm skills split my-skill --dry-run
hm skills lazy-load my-skill --disable-model-invocation --dry-run
hm skills lazy-load my-skill --paths "src/**" --dry-run
hm rules lazy-load --all --dry-run
hm doctor --project --ci --format github
```

### MCP server

`hm mcp-server` speaks JSON-RPC 2.0 over stdio with no runtime dependencies. It supports [MCP v2 discovery and four earlier protocol versions](./mcp-server.md#protocol-errors-and-limits). Its 16 default tools are read-only and redact secrets from their results: `hm_status`, `hm_doctor`, `hm_ecosystem`, `hm_discover`, `hm_ps`, `hm_backups_list`, `hm_skills`, `hm_mcp_list`, `hm_lsp_list`, `hm_hooks`, `hm_backup_diff`, `hm_backup_log`, `hm_wsl_status`, `hm_doctor_plan`, `hm_doctor_explain`, and `hm_mcp_health`. Messages are capped at 1 MiB.

`hm mcp-server --allow-write` adds two write tools: `hm_backup_create`, and `hm_doctor_fix`, which applies Tier 1 `safe-auto` Doctor fixes, or relinks identical or strictly older skill copies with `kind: "skill-override"`. Each fix backs up the files it changes first and does not run when that backup fails. Without the flag, a call to either tool returns JSON-RPC error `-32010`.

`hm mcp-server --allow-network` adds `hm_doctor_live`. Add `--allow-write` to also enable `hm_refresh_versions`. Offline mode blocks both calls. [Prompts and resources](./mcp-server.md#prompts-and-resources) work without either flag.

When launched inside a verified `[a]` troubleshooting sandbox (via `--session <dir>`, `HM_TROUBLESHOOT_SESSION_DIR`, or `cwd` discovery), `hm mcp-server` registers four additional session/return tools: `hm_session_context`, `hm_doctor_recheck`, `hm_session_draft_bug`, and `hm_session_report_fix`, and routes omitted `cwd` parameters away from the scratch sandbox (`null` for host triggers, or verified `originCwd` for workspace-scoped triggers). `--allow-write` remains strictly argv-only.

The [MCP server guide](./mcp-server.md) has configuration snippets for Claude Code, Codex, OpenCode, and Cursor, the tool reference, and the security model.

Register it in any MCP client that takes a command, for example in `.mcp.json`:

```json
{
  "mcpServers": {
    "hm": { "command": "hm", "args": ["mcp-server"] }
  }
}
```


## Workspace layouts

`hm workspace up [name]` opens a set of panes in a new window (tab in herdr) of the `rex`, `tmux`, or `herdr` session you are in. `hm` creates the panes and then exits; it does not supervise what runs in them.

```bash
hm workspace list            # built-in and repo layouts
hm workspace up --dry-run    # preview every multiplexer command
hm workspace up pair         # Claude Code left, Codex right, hm below
```

Built-in layouts are `pair` and `solo` (Claude Code left, a shell right). A repository can define its own in `.hm-workspace.json`, looked up from the working directory to the repository root:

```json
{
  "version": 1,
  "default": "dev",
  "layouts": {
    "dev": {
      "description": "Claude left, tests right, hm below",
      "panes": [
        { "position": "main", "harness": "claude" },
        { "position": "right", "command": "test-watch" },
        { "position": "bottom", "command": "hm" }
      ]
    }
  }
}
```

- `position` is `main` (required), `right`, or `bottom`, each used at most once.
- Each pane has exactly one of `harness` (a catalog ID, as in `hm launch`) or `command`.
- `command` is `hm` (the dashboard), `shell` (your `$SHELL`, `cmd.exe` on Windows), or `test-watch` (`node --test --watch`, which runs the repository's test code).
- Any other key or value is rejected. A layout cannot set a command line, arguments, environment variables, or a directory.
- A repository layout starts its panes in the directory that holds `.hm-workspace.json`. A built-in layout starts them in the working directory (or `--cwd`).
- On Windows, herdr accepts only paths without spaces or shell characters, so a layout that runs Node from `C:\Program Files` (including `pair`) is refused before any pane opens. Use rex there.
- A repository layout hides a built-in layout with the same name. With no name, `hm` uses `default`, then the only repository layout. A repository with several layouts and no `default` needs a name. With no repository layouts, `hm` uses `pair`.

Repository layouts need confirmation: `hm` lists each command and asks `[y/N]`. Without a prompt (`--json`, `--no-input`, or no TTY), pass `-y`/`--yes`. Every harness must be installed before any pane opens. If a split fails, `hm` reports it and leaves the open panes in place.

## Configuration, backups, and shell completions

| Command | Aliases | Description |
|---|---|---|
| `hm setup [--scope hm\|harnesses\|all] [--new] [--all] [--apply-recommended [--yes\|-y] [--force\|-f]] [--reset] [-n\|--dry-run] [--json]` | `advisor` | Review and apply recommended `harness-mgr` and detected AI harness settings interactively (`--scope` filters `hm`, `harnesses`, or `all`; `--new` shows unreviewed recommendations from new releases or newly installed harnesses; `--all` includes previously decided settings; `--apply-recommended` applies without prompting, requiring `--yes` for external harness config edits with pre-mutation backup that fails closed unless `--force` is passed; `--reset` clears saved advisor decisions) |
| `hm config` | | Show active config path, settings, and detected Nerd Fonts |
| `hm config keybindings [reset\|<scope.action> <key\|default>]` | | List, change or reset [TUI shortcuts](tui-guide.md#keyboard-and-mouse-shortcuts). Example: `hm config keybindings doctor.askAgent z` |
| `hm config <key> <value>` | | Update a setting (`view`, `density`, `theme`, `no-color`, `color`, `osc-progress`, `desktop`, `icons`, `mouse`, `hover`, `reduced-motion`, `whats-new`, `bug-report`, `troubleshoot-allow-write`, `auto-backup`, `remote-control`, `activity-log`, `error-journal`, `telemetry`, `auto-sync-skills`, `auto-sbom`, `env-id`, `share-env-id`, `system-info`, `keep-backup`, `discover-limit`, `timeout`, `registry`, `knowledge`, `ask-agent`, `keybindings`, `ui.inspectorMode`, `ui.showRamChip`, `ui.showDoctorChip`, `ui.showWslChip`, `ui.showThemeHint`, `ui.tabs.<discover\|doctor\|ecosystem>`) |
| `hm config pin <id> <version\|off>` | | Pin a harness version (or unpin with `off`) for `hm update --all` |
| `hm config ignore <id> <on\|off>` | | Exclude or re-include a harness in `hm update --all` |
| `hm config reset [-y\|--yes]` | | Reset `config.json` to defaults (sets `lastSeenVersion` to the current `hm` version after a pre-reset backup; if the backup fails the reset stops unless you pass `--force`) |
| `hm config purge [-y\|--yes]` | | Remove `hm` config and cache files cleanly after a pre-purge backup; if the backup is incomplete the purge stops unless you pass `--force` |
| `hm shell [--show <name\|path>] [--diff [name\|path]] [--plain\|--json]` | `shells` | List detected shell startup profiles with `PATH` additions, AI environment variable names (values masked), and drift against the latest backup snapshot; `--show <name\|path>` prints a secret-redacted profile and `--diff [name\|path]` compares one or all profiles against the latest backup |
| `hm backup <create\|list\|show\|log\|diff\|restore\|rollback\|pin\|unpin\|export\|import\|delete\|prune\|verify\|auto\|remote\|push\|pull>` | `backups` | Manage local content-addressable snapshots and encrypted offsite backup remotes (`--json`; `show`, `diff`, `restore`, `pin`, `unpin`, `delete`, and `export` accept snapshot refs: full ID, unique prefix, `latest`, `HEAD`, `HEAD~N`, `-N`, `before:<local-time>`, or `last-pre-restore`; `list` displays local-time labels, `[pre-restore]`, and `[pinned]` badges; `log [path]` shows a `git log --stat`-style timeline or per-file history with `--harness`, `--trigger`, `--limit`; `show <ref> --changed` lists only entries changed relative to the previous snapshot; `diff <refA> [<refB>\|--live] [path]` supports snapshot-to-snapshot diffs, `--stat`, post-snapshot added files, and exits `1` when differences exist; `restore` accepts `--exact` to remove extra files added after the snapshot inside captured directory groups after pre-restore capture, `--rebase` to remap Manifest v2 logical paths to the current machine (plus `--allow-redacted` for redacted plaintext Git snapshots), `-n`/`--dry-run` distinguishing `unchanged` vs `overwrite`, and `-y`/`--yes`; `--include-manual` on `prune`; `verify` checks manifests and blob hashes and exits `1` on a problem, `--repair` moves unreadable manifests into `backups/quarantine/`; `--redact` on `export` masks secrets and home paths; `import <dir>` adds an unredacted export to the store as a new snapshot without touching live files; offsite remotes support `remote`/`push`/`pull` with `--passphrase-file <path>`, `--key-file <path>`, `--recovery-key-file <path>`, `--rclone-path <path>`, `--plaintext`, `--shared-lock`, `--gc`, `--grace-days <N>`, `--machine <id>`, and `--snapshot <ref>`) |
| `hm undo [ref] [--harness <id>] [--action <type>] [--path <path>] [--cwd <dir>] [-n\|--dry-run] [-y\|--yes] [--json]` | | Alias for `hm backup rollback`: locate the latest pre-op snapshot matching optional filters, preview changed files, take a `pre-restore` safety snapshot, and restore (safely detaching `hm`-managed symlinks so `hm dotfiles link` and `hm skills sync` can be undone) |
| `hm dotfiles <status\|export\|link\|unlink\|protect> [--source\|--repo <dir>] [--json]` | `dots` | Inspect, export, link, unlink, or protect portable secret-safe agent dotfiles across OS and WSL (`--wsl [--scan]` on `status`/`link`; `--fail-on-secrets` on `status` exits 1 when the source tree holds plaintext secrets; `-n`/`--dry-run` and `-y`/`--yes` on `export`/`link`/`unlink`/`protect`; `link` backs up existing targets and refuses to replace a live config whose secrets the redacted copy would drop; `protect [--hook]` writes a `.gitignore` block and an optional git pre-commit hook) |
| `hm errors [list\|upload [<id>...]\|import <bundle> [<id>...]\|dismiss <id>...\|clear] [--all] [--refresh] [--upload] [--merge] [--dry-run\|-n] [--select] [--dismiss-offline] [--yes\|-y] [--json]` | `error` | List the secret-redacted errors `hm` recorded (grouped by fingerprint, with occurrence count, linked `#NNN`, and live GitHub issue status: `open`, `in progress`, `closed`, `fixed in vX.Y.Z`; cached for 15 minutes and shown offline from the cache, `--refresh` forces a fetch). `upload` files every new error as an issue in one `gh` batch after a redacted preview and confirmation (`--yes`), links an open issue another machine already filed for the same fingerprint, and never files an error twice; `--dismiss-offline` drops network errors instead. `import <bundle>` inspects, merges (`--merge`), or files (`--upload`) unfiled errors from an offline diagnostic bundle. `dismiss` hides an error; `clear` deletes `errors.jsonl` (`errorJournalEnabled` / `hm config error-journal <on\|off>` controls recording) |
| `hm log [clear] [--limit <N\|all>] [--action <type>] [--json] [--clear [-y\|--yes] [-f\|--force]]` | `activity` | Show the persistent secret-redacted activity log of past mutations (newest first, 20 by default; pass `--limit all` to show every entry instead of `--limit 0`, removed in v3.0.0), filter by action type, or delete it with `hm log clear` (legacy `--clear` flag is deprecated) after a backup (`--force` deletes it when the backup fails; `activityLogEnabled` / `hm config activity-log <on\|off>` controls recording) |
| `hm sbom [-o\|--output\|--out <file>] [--cached] [--diff [<prev-sbom-or-snapshot>]] [--no-desktop] [--no-mcp] [--no-skills] [--online] [--json]` | | Emit a redacted CycloneDX 1.6 JSON SBOM covering harnesses, utilities, desktop apps, MCP servers, and skills (with slot-qualified `bom-ref` and `hm:active` for shadowed installs; offline by default; `-o <file> --json` returns `{ ok, path, format, componentCount, sha256 }`; `-o -` writes to stdout; `--diff` compares against `sbom.prev.cdx.json`, a file, a repro bundle, or a backup snapshot) |
| `hm repro <capture\|inspect\|apply> [args...]` | | Capture (`hm repro capture [--out <path>] [--single-file] [--no-configs] [--no-doctor] [--failed-only] [--online] [--note <text>] [--json]`), validate (`hm repro inspect <bundle-path> [--json]`), replay in an isolated sandbox (`hm repro apply <bundle-path> --sandbox [--dir <path>] [--simulate-host] [--exec -- <hm-args...>] [--shell] [--keep] [--json]`; `--shell` redirects env/PATH only without OS filesystem/network isolation), or provision disposable VMs/WSL/containers (`hm repro apply <bundle-path> --provision [--emit-script <file>] [--format ps1\|sh\|dockerfile] [--apply --i-understand-this-modifies-host] [--dry-run] [--include-configs] [--force] [--json]`; defaults to safe dry-run/script emission with strict per-ecosystem PURL allowlist validation across `winget`, `npm`, `brew`, `pypi`/`uv`, `cargo`, and `scoop`, commented manual steps for `pkg:generic` and commercial desktop apps, pre-backup + no-clobber default for `--include-configs`, same-OS guard on `--apply` (`--format dockerfile` emits portable Linux container Dockerfiles instead of mutating the host), and a post-provision SBOM fidelity diff) |
| `hm telemetry [status\|preview\|off] [--json]` | | Inspect opt-in local feature usage metrics status, print the exact schema-validated JSON payload (`preview`), or turn telemetry off (`off`). Defaults to `false` and never sends network requests |
| `hm completion <pwsh\|bash\|zsh\|fish>` | | Print opt-in shell completion script for PowerShell (`powershell` is an alias for `pwsh`), Bash, Zsh, or Fish |

### Installing shell completions

PowerShell (add to `$PROFILE`):

```powershell
hm completion pwsh | Out-String | Invoke-Expression
```

Bash (add to `~/.bashrc`):

```bash
eval "$(hm completion bash)"
```

Zsh (add to `~/.zshrc`, after `compinit`):

```zsh
autoload -Uz compinit && compinit
eval "$(hm completion zsh)"
```
Fish (add to `~/.config/fish/config.fish`, or save the output as `~/.config/fish/completions/hm.fish`):

```sh
hm completion fish | source
```

## Support tiers

Catalog harnesses are grouped into two explicit tiers (exposed as `tier: 1` or `tier: 2` on every harness object in `hm status --json`):

- **Tier 1 (deep support):** `claude` (Claude Code), `codex` (OpenAI Codex CLI), `cursor` (Cursor CLI), `opencode` (OpenCode), and `gemini` (Gemini CLI). These receive config syntax checks (JSON, JSONC, and lightweight TOML), MCP discovery, instruction and rules hygiene, auth presence checks, and automated contract tests.
- **Tier 2 (best-effort detection):** All remaining built-in catalog CLIs (`agy`, `hermes`, `pi`, `copilot`, `aider`, `goose`, `grok`, `amp`, `cline`, `crush`, `kilocode`, `droid`, `herdr`) plus user-defined `customHarnesses` by default. These receive binary, version, `PATH`, and architecture discovery and native doctor handoff where supported.

## Streams, tables, paging, and networking

Tables in `status`, `doctor`, `discover`, `ecosystem`, `mcp`, `skills`, `lsp`, `rules`, `hooks`, and `desktop` adapt column widths to `COLUMNS` or the current TTY width without breaking Unicode grapheme clusters.

Long-running commands (`status`, `doctor`, `discover`, `refresh`, `ecosystem`) draw a progress spinner on `stderr` only when `stderr` is a TTY. The spinner turns off automatically under `--json`, `--no-color`, `TERM=dumb`, or piped streams.

Long text views (`changelog`, `skills --diff`, `doctor --report`, `discover`) pipe through `$PAGER` (`less -FIRX` by default on POSIX) when `stdout` is an interactive TTY. Set `PAGER=""`, pass `--no-pager`, or pass `--no-input` to print directly.

Color policy evaluates `stdout` and `stderr` independently. Passing `--json` disables ANSI on `stdout` even when `FORCE_COLOR=1` is set, and off-TTY streams or `TERM=dumb` automatically fall back to plain ASCII icons.

Network requests honor `--timeout` > `HM_TIMEOUT` > `config.networkTimeout` > per-operation default, and standard `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY` environment variables, including HTTPS `CONNECT` tunnels.

### Push one artifact to fleet hosts

Run `hm remote push skill:example --to studio,wsl --dry-run` to check the diff on each target.
Use aliases from `hm fleet list`. Each SSH, WSL or Docker target needs an `hm` version with push support.
URL sessions cannot receive artifacts. Start a stopped WSL distribution before you push.

| Selector | What changes on each target |
| --- | --- |
| `skill:example` | Files under `~/.agents/skills/example`. Extra files stay in place. |
| `rule:CLAUDE.md` | `~/.claude/CLAUDE.md`. Use `rule:AGENTS.md` for the Codex home or `rule:GEMINI.md` for Gemini. |
| `theme` | The active hm theme and its custom `themes/<id>.json` file, if applicable. Other settings stay in place. |
| `statusline` | The canonical hm `statusline.json`. Run `hm statusline sync` on the target to update harnesses. |
| `mcp:example` | One server in `~/.claude.json`. The target adapts npm command shims and reports which environment variables are set. |

Remove `--dry-run` to apply the changes. Each target checks for local edits and backs up existing files before it writes.
The first push records a baseline for matching files and treats a different local copy as a conflict. Use `--on-drift keep-local` to skip that target or `--on-drift overwrite` to replace the copy.
A failed backup stops the write. Each file changes atomically. A later failure can leave earlier files or hosts updated.
Use `--json` for per-host results. During apply, the preview also goes to stderr.

The sender checks for plaintext secrets before it sends a redacted Gold Setup v2 bundle.
MCP environment values and headers become variable references. Set the missing variables on the target.
The transfer accepts regular UTF-8 files only, up to 64 files per skill and 240 KiB per encoded bundle.
It refuses links and protected paths. For MCP pushes, the source Claude file can be up to 16 MiB.
The target Claude file must fit the 2 MiB backup limit before and after the change (`BACKUP_SIZE_LIMIT`).
If a theme push reports `LEGACY_CONFIG`, start hm on the target once to migrate its old settings.

Only allow trusted senders to start `hm remote serve --stdio --receive-push`. This dedicated session accepts one preview and one matching apply.
Add `--readonly` to allow preview only. Ordinary `hm remote serve --stdio` sessions stay read-only.

### Remote capability model

A writable remote session can navigate and inspect: tabs, filters, sorting, search, dialogs, scrolling, Simple/Full View and row density (applied to the session, not saved), refresh, and quit. It cannot change the host. Keys, mouse clicks, `type`, `paste`, `action`, and tape replay all pass the same check, made when the action runs.

| Session | Navigate and inspect | Change the host |
| --- | --- | --- |
| `--remote-readonly` | Read only (`screen`, `state`, `info`) | No |
| Default | Yes | No (`MUTATION_FORBIDDEN`) |
| `--remote-allow-mutations` | Rejected | No |

Remote TUI input cannot perform these actions: writing `config.json` (including `registryUrl`); install, reinstall, update, update all, uninstall, dedupe, and self-update; Doctor fixes; creating, pinning, or restoring backups; deleting files; launching agents, terminals, or desktop apps; opening URLs or files; and creating a GitHub issue with `gh`.

A refused action shows a `MUTATION_FORBIDDEN` notice, and the RPC result includes `blocked: { code, operation, error }`. The local keyboard is not restricted. A dialog that remote input opened or typed into stays restricted, so close and reopen it before you confirm it locally.

On Windows, `hm` refuses a remote session directory or session file when it, or any directory above it, is owned by a user other than you, LocalSystem, Administrators, or TrustedInstaller. Before a local client sends the token down a named pipe, it checks that the pipe's server is the session's own process and runs as you, so a pipe that another user created gets nothing. These checks run `icacls.exe` and Windows PowerShell 5.1 from the system root that the kernel reports (not from `%SystemRoot%`). If PowerShell cannot run, for example under Constrained Language Mode, or a directory above the cache is owned by another account (some redirected or roaming profiles), local remote control fails closed. Set `HM_CACHE_DIR` to a directory under your own profile, or connect with `--url`.

### Remote Doctor over SSH

1. Run `hm remote --ssh <host> doctor --fix` with a trusted SSH destination. Both machines need this feature and writable activity logs.
2. Check the findings and the diff for each fix ID. The preview shows the harness and change counts. Paths and file contents stay on the remote machine.
3. Enter exact IDs such as `F1 F3` within 60 seconds. Press Enter without IDs to cancel. A noninteractive terminal only shows the preview.

Doctor can normalize hook line endings and remove verified stale locks under the remote home directory. Other findings need local review on that machine.
Each selected fix needs a separate pre-mutation backup. If a fix fails, Doctor stops. Earlier successful fixes remain in place.

SSH starts `hm remote serve --stdio --fix` for one session. Ordinary `hm remote serve --stdio` stays read-only.
The server accepts each approved ID and SHA-256 plan hash once. A changed plan or expired approval needs a new preview.
Both machines record grants and execution in `activity.jsonl`. Use `hm log --action remote` on each machine.
The `HM_NO_REMOTE=1` lock on either machine blocks this command.

## MCP over SSH

Use `hm remote proxy-mcp <server> --from <host>` as the agent's MCP stdio command.
Install hm on both machines. Use an SSH alias with a known host key and noninteractive authentication.
The proxy opens no listening port. It does not forward the SSH agent.

1. On the source machine, create `fleet/mcp.json` under the hm config directory.
   Use a private directory and file (POSIX modes `0700` and `0600`, or a private Windows ACL).
   List only trusted stdio programs. Use an executable name on PATH and fixed arguments.
   On Windows, use a native executable. Keep credentials out of the policy and arguments.

   ```json
   {"servers":{"tools":{"command":"example-mcp","args":["--stdio"]}}}
   ```

2. On the client, register the source with `hm fleet add lab=ssh:lab`. Replace the second `lab` with your SSH alias.
   Windows, macOS, Linux and WSL clients use OpenSSH. A WSL fleet entry cannot replace an SSH entry.
3. On the client, create a private `fleet/mcp.json` under its hm config directory.
   Allow the exact fleet name and server name.

   ```json
   {"hosts":{"lab":["tools"]}}
   ```

4. Configure the agent to run `hm remote proxy-mcp tools --from lab`.
   SSH runs `hm remote serve-mcp tools` under the source account. That command starts the listed program.

Only grant access to trusted agents. The proxy passes MCP messages intact, including tool arguments and results.
It does not restrict individual tools. The program receives basic environment settings, not the caller's token variables.
The source program must obtain any credentials locally.

Each line must contain one UTF-8 JSON-RPC 2.0 MCP message of at most 1 MiB before LF.
Invalid frames, incomplete lines at EOF and oversized messages stop the session.
The proxy writes JSON audit events to stderr with only the time, action and outcome.
It discards child stderr. Check the fleet entry and both allowlists if you see `denied`.
Restart the session after a policy change. Use `hm config remote-control off` to block further messages.

## Sandbox scenarios
`hm remote spawn --sandbox` starts a session on a temporary home, config, cache, and working directory. It shows fixture inventory, makes no network requests, and refuses installs, updates, and other host commands. The temporary directory is removed when the session exits. Stop a `--foreground` session with Ctrl+C. A force-killed session (`kill -9`, or `Stop-Process` on Windows) leaves its `hm-sandbox-*` directory in the system temp folder. On Windows, `Stop-Process` is the only way to stop a detached `--readonly` session. A sandbox always creates its own remote token and ignores `HM_REMOTE_TOKEN`.

Add `--scenario <name>` to reproduce a hostile environment:

| Scenario | What it simulates |
| --- | --- |
| `bundled-utils` | `fd` bundled with Pi and `uv` bundled with Hermes, with updates withheld |
| `shadowed-path` | `/usr/local/bin/bat` ahead of `~/.cargo/bin`, and tools whose installers (`cargo`, `brew`, `winget`) are missing |
| `offline` | Every network request fails |
| `slow-net` | Every network request stalls until it times out |
| `http-429` | Every network request is rate limited |
| `corrupt-cache` | Wrong-typed `config.json` values, malformed `inventory-cache.json` and `activity.jsonl`, plus symlink traps |
| `dense-200` | 200 installed utilities |

```bash
hm remote spawn --sandbox --scenario offline   # prints the PID
hm remote --pid <pid> screen
hm remote --pid <pid> quit
```

## Soak thresholds

`hm remote soak` (or `npm run test:soak:remote` in a source checkout) fails when a measurement is above its limit. Pass `--thresholds <file>` with any of these keys; keys you leave out keep the default.

```json
{ "ttffMs": 5000, "keyP50Ms": 150, "keyP95Ms": 500, "resizeP95Ms": 500, "rssDeltaMb": 250 }
```
