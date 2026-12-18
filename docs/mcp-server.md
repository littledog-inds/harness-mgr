# MCP server

[README](../README.md) › MCP server

## Install and verify

Register the local server in all detected clients. Check each registration with a live handshake.

```sh
hm install mcp-hm --all-harnesses
hm mcp-server verify --all-harnesses
```

The built-in `mcp-hm` provider works offline. It supports Claude Code, Codex, Antigravity, OpenCode, Cursor, Gemini CLI, Windsurf and Cline CLI.
Use `--harnesses claude,codex,agy,opencode` to select clients. The other IDs are `cursor`, `gemini`, `windsurf` and `cline`.

1. Preview changes with `hm mcp-server install --all-harnesses --dry-run --json`. This command uses the same installer as `hm install mcp-hm`.
2. Install without `--dry-run`. The server defaults to read-only. Add `--allow-write` only to give the selected clients access to write tools.
3. Restart the clients to load the new registration.

The installer backs up existing files before it changes them. It keeps conflicting entries unless you pass `--force`.
To remove the registration, run `hm uninstall mcp-hm --all-harnesses` or `hm mcp-server uninstall --all-harnesses`.
Confirm removal at the prompt. For scripts or JSON output, pass `--yes` to confirm removal.
Both commands support `--dry-run` and `--json`. They leave the hm package in place.

`hm mcp-server verify` checks registered clients. Add `--all-harnesses` to include detected clients without a registration.
The table shows config status, process launch, protocol version, tool count and mode. Use `--json` for scripts.
The check starts only the registered Node and `hm.js` pair from this installation, with a timeout and no shell.
It requests the tool list without calling tools or changing files. A different launcher appears as `untrusted`.
Review that entry before you replace it.

The installer uses absolute paths so GUI clients need no shell setup or Windows `.cmd` shim.
It refuses temporary paths, including `fnm_multishells`. A Node upgrade can remove a version-specific nvm or Volta path.
Preview repairs with `hm doctor --fix mcp-hm-launcher-stale --dry-run`. Remove `--dry-run` to back up and repair stale entries in read-only mode.

## How it works

`hm mcp-server` lets an MCP client (any client that can start a command) read what `hm` knows about your machine: installed harnesses, Doctor findings, MCP servers, skills, LSPs, hooks, running processes, backups, and WSL distros.

**Audience:** Anyone connecting an MCP client (Claude Code, Codex, Cursor, and others) to `hm`.

It speaks JSON-RPC 2.0 over stdio ([protocol details](#protocol-errors-and-limits)), has no runtime dependencies, and opens no network port. Outside a troubleshooting session, every tool is read-only unless you start the server with `--allow-write`.

> [!TIP]
> To add a catalog MCP server (for example `mcp-context7`) to these clients, run `hm install <mcp-id>`. It writes the same user-level config files this page describes and never stores secret values; see [Installing MCP servers into harnesses](./cli-reference.md#installing-mcp-servers-into-harnesses).

## Client configuration

Each client starts the same command: `hm mcp-server`. Use the absolute path from `command -v hm` (`where hm` on Windows) if the client does not inherit your shell `PATH`. On Windows, see [the `.cmd` shim note](#windows-cmd-shim) if the server does not start.

### Claude Code

```sh
claude mcp add hm -- hm mcp-server
```

Or commit a project-scoped `.mcp.json`:

```json
{
  "mcpServers": {
    "hm": { "command": "hm", "args": ["mcp-server"] }
  }
}
```

### Codex

```sh
codex mcp add hm -- hm mcp-server
```

Or add the server to `~/.codex/config.toml`:

```toml
[mcp_servers.hm]
command = "hm"
args = ["mcp-server"]
```

### OpenCode

Register `hm` for all projects with OpenCode v2 (checked on 2.6.1).

```sh
opencode mcp add --global hm -- hm mcp-server
```

For a manual edit, add `mcp.servers.hm` to `~/.config/opencode/opencode.jsonc` or the project config.

```json
{
  "mcp": {
    "servers": {
      "hm": { "type": "local", "command": ["hm", "mcp-server"], "disabled": false }
    }
  }
}
```

Legacy OpenCode v1 uses `mcp.hm` with `"enabled": true`. Keep the layout of your existing file.
If both `opencode.json` and `opencode.jsonc` exist, hm warns and edits only `opencode.jsonc`.
If a removal can expose a server from `opencode.json`, hm stops. Resolve the overlapping entries before you retry.
With no existing file, hm creates `opencode.json` in the v1 layout.

### Cursor

Add the server to `.cursor/mcp.json` in the project, or to `~/.cursor/mcp.json` for every project:

```json
{
  "mcpServers": {
    "hm": { "command": "hm", "args": ["mcp-server"] }
  }
}
```

### Gemini CLI

Add the server to `~/.gemini/settings.json`, or to `.gemini/settings.json` in the project:

```json
{
  "mcpServers": {
    "hm": { "command": "hm", "args": ["mcp-server"] }
  }
}
```

### VS Code / GitHub Copilot

Add the server to `.vscode/mcp.json`. This file uses a `servers` key, not `mcpServers`:

```json
{
  "servers": {
    "hm": { "type": "stdio", "command": "hm", "args": ["mcp-server"] }
  }
}
```

VS Code documents this format as editor-managed. Copilot's portable format is a workspace-root `.mcp.json`, like the Claude Code example above with `"type": "stdio"` added.

### Windsurf

In Cascade's MCP menu, select **Open MCP config file**, then add the server. The editor's own MCP discovery reads `~/.codeium/windsurf/mcp_config.json`; Cascade's managed file can be `~/.config/devin/mcp_config.json` (`%AppData%\devin\mcp_config.json` on Windows).

```json
{
  "mcpServers": {
    "hm": { "command": "hm", "args": ["mcp-server"] }
  }
}
```

### Cline

In the Cline panel, select **MCP Servers > Configure > Configure MCP Servers**. The Cline CLI reads `~/.cline/data/settings/cline_mcp_settings.json`.

```json
{
  "mcpServers": {
    "hm": { "command": "hm", "args": ["mcp-server"] }
  }
}
```

### Antigravity (`agy`)

Register the server with Antigravity and check the list.

```sh
agy mcp add hm hm mcp-server
agy mcp list
```

For a manual edit, use `~/.gemini/config/mcp_config.json` or `.agents/mcp_config.json` in the workspace.
In a session, `/mcp` shows the server.
`hm install` with `--harnesses agy` writes the current global file. Gemini CLI uses `~/.gemini/settings.json` separately.
hm also scans and backs up the legacy file at `~/.gemini/antigravity/mcp_config.json`.

```json
{
  "mcpServers": {
    "hm": { "command": "hm", "args": ["mcp-server"] }
  }
}
```

### Windows `.cmd` shim

npm installs `hm` on Windows as `hm.cmd`. Some clients cannot start a `.cmd` file directly and report `spawn hm ENOENT` or a similar error. Run the script with Node, using absolute paths. To find them, open Command Prompt or PowerShell in your home directory (not in a project) and run `where.exe node.exe` and `npm root -g`. Pick the `node.exe` from your Node installation; `npm root -g` prints the directory that contains `harness-mgr`.

```json
{
  "mcpServers": {
    "hm": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\Users\\you\\AppData\\Roaming\\npm\\node_modules\\harness-mgr\\bin\\hm.js", "mcp-server"]
    }
  }
}
```

`cmd /c hm mcp-server` (`"command": "cmd", "args": ["/c", "hm", "mcp-server"]`) also starts the shim, but **use it only if the client always starts in a directory you trust**. `cmd` and the npm shim can run an `hm.cmd` or `node.exe` found in the current directory, so an untrusted project could run its own code. An absolute path to `hm.cmd` does not prevent this.

Adapt `command` and `args` to the client's format (TOML for Codex, one `command` array for OpenCode).

### Write mode

To expose the two write tools, add `--allow-write` to the arguments, for example `"args": ["mcp-server", "--allow-write"]` or `claude mcp add hm -- hm mcp-server --allow-write`. No config key or environment variable turns write mode on; only the flag does.

### Companion skill

Install the harness-agnostic `hm` companion skill (`skills/hm/SKILL.md`) so any agentskills.io-compatible client routes environment, Doctor, MCP, skill, and backup questions to `hm_*` tools (or `hm --json` CLI fallback) and avoids cache and schema pitfalls:

```sh
hm install skill-hm
```

Or install directly with the `skills` CLI:

```sh
npx skills add littledog-inds/harness-mgr --skill hm -g -y
```

### Multi-harness setup walkthrough

To wire `hm mcp-server` into every installed harness safely (including Windows hosts where `.cmd` shims fail under direct spawn):

1. **Take a safety backup first** and record the returned snapshot ID so you can inspect or restore it explicitly with `hm backup restore <id>` (note that `hm undo` targets automatic pre-op snapshots, not manual checkpoints):

```sh
hm backup create --note "pre-register-hm-mcp"
```

Run `hm backup show <id>` to check each target config file. If the snapshot omits a file, copy it before you edit it by hand.

2. **Resolve the command for your platform:**
   - **macOS / Linux / WSL:** use `hm` (`["mcp-server"]`), or the absolute path from `command -v hm` if a GUI client does not inherit your shell `PATH`.
   - **Windows:** find `node.exe` (`where.exe node.exe`) and `hm.js` (`<npm root -g>\harness-mgr\bin\hm.js`) and invoke `node.exe` directly with `["<path-to-hm.js>", "mcp-server"]`. Avoid `cmd /c` in untrusted project directories.
3. **Register in each client:**
   - **Claude Code (all projects):** `claude mcp add --scope user hm -- <command> <args...>` (or `claude mcp add-json --scope user hm '<json>'`).
   - **Codex (global):** `codex mcp add hm -- <command> <args...>` (writes `[mcp_servers.hm]` to `~/.codex/config.toml`; use single-quoted literal TOML strings on Windows).
   - **Antigravity (`agy`):** `agy mcp add hm -- <command> <args...>` (or add `mcpServers.hm` to `~/.gemini/config/mcp_config.json`).
   - **OpenCode v2:** `opencode mcp add --global hm -- <command> <args...>` (writes `mcp.servers.hm` with `"type": "local"` and `"command": [...]` to `~/.config/opencode/opencode.jsonc` or `opencode.json`; legacy OpenCode v1 used `mcp.hm` with `"enabled": true`).
4. **Verify the server and registrations:**
   - Check client status with `claude mcp get hm`, `codex mcp list`, `agy mcp list` (or `/mcp` in Antigravity), and `opencode mcp list`.
   - Verify stdio JSON-RPC framing directly (must exit `0` with empty stderr and return `initialize` + `tools/list` with 16 read-only tools):

```sh
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"verify","version":"1.0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | hm mcp-server
```

## Prompts and resources

All five protocol versions advertise prompts and resources. Neither needs write or network access.
The server sends prompt text and resource data only on request.

### Prompts

Use `prompts/list` for names and descriptions. Call `prompts/get` with a name and no arguments.
The result contains a user message. Fetching a prompt runs no tools.
The prompts share safety instructions with [the hm skill](../skills/hm/SKILL.md).

| Name | Workflow |
| --- | --- |
| `hm-triage` | Run Doctor, explain findings with rule guidance and propose a fix plan for approval. |
| `hm-mcp-sync` | Compare registrations, find drift and plan a dry run before any sync. |
| `hm-checkpoint` | Ask before backup, record the snapshot ID and compare that snapshot with live files after the change. |

```json
{"jsonrpc":"2.0","id":1,"method":"prompts/get","params":{"name":"hm-triage"}}
```

### Resources

Use `resources/list` for fixed URIs and `resources/templates/list` for the Doctor template.
Call `resources/read` with the exact URI. Parse `contents[0].text` as JSON.

| URI | Contents |
| --- | --- |
| `hm://status/summary` | Built-in harnesses with installed versions in the local cache. Unknown or nonnumeric versions appear as `null`. An empty cache gives an empty list. |
| `hm://doctor/rules/{ruleId}` | Static guidance for an exact Doctor kind or subrule, such as `mcp-broken` or `config-syntax:json`. |
| `hm://mcp/registrations` | Up to 50 groups with names, harness coverage, transport and status. Check `truncated`. The matrix omits commands, endpoints and config paths. |
| `hm://backups/latest` | Latest snapshot ID, date, pin state, entry count and bytes. No notes or paths. An empty store gives `latest: null`. An incomplete scan returns a generic read error. |

```json
{"jsonrpc":"2.0","id":2,"method":"resources/read","params":{"uri":"hm://doctor/rules/mcp-broken"}}
```

### Network access

Start `hm mcp-server --allow-network` only if you trust the configured endpoints.
Add `--allow-write` for version refresh. Neither flag implies the other.
The server checks offline mode on every call. `--offline` blocks both tools even when the server lists them.
The same policy applies to `HM_OFFLINE` and the saved offline setting, in that order. Both tools refuse calls if the server cannot read or parse an existing config.

#### `hm_doctor_live`

Requires `--allow-network`. Takes no arguments.
The tool checks local Tier 1 auth health and probes up to eight enabled global HTTP(S) MCP servers.
Probes can send configured credentials to those servers. The tool skips workspace registrations and runs no stdio commands or auth CLIs.
Each probe has a 3-second timeout. The call has a 15-second deadline.
It returns summary counts and a `truncated` flag. Set `params._meta.progressToken` to a string or integer for `notifications/progress`.
The server reports discovery, probe start and completion. It does not advertise the Tasks extension.

#### `hm_refresh_versions`

Requires both `--allow-network` and `--allow-write`. Takes no arguments.
It checks upstream versions for the built-in catalog and updates `version-cache.json` through the atomic cache writer.
The server runs refreshes one at a time. It returns `total`, `refreshed` and `failed` counts. A failed cache write returns a tool error.
Both network tools set `openWorldHint: true`.

## Tool reference

For v2, handle [confirmation requests](#tier-2-config-edits) before you read a completed result. Check `isError` on completed calls. A successful result is JSON, in both `content[0].text` and `structuredContent`; a failed one is plain text in `content[0].text` only. String length limits count UTF-16 code units, so one emoji can count as 2. The samples below are trimmed: real results carry more fields.

The `limit`-based list tools (`hm_skills`, `hm_mcp_list`, `hm_lsp_list`, `hm_hooks`) return `totalCount`, `returnedCount`, and `truncated`.

For a compact version check, call `hm_status` with `{"installedOnly":true,"fields":["id","updateStatus"]}`.
For a broad audit, start with `summaryOnly: true`, then narrow the next call.

Status, Doctor, ecosystem, skills, MCP list and Discover add these counts.

- `totalCount` counts the scanned collection before the new filters. Existing section, catalog and skill query filters define the collection.
- `matchedCount` counts matches before limits.
- `returnedCount` counts records in the response. A summary returns zero records.
- `truncated` means the response omits matches, including when you request a summary.

These diagnostics and the three new read-only tools share a 256 KiB budget per response.
The server counts both JSON copies after redaction. It keeps whole records in order and sets `byteLimitReached` if it drops data.
Run `node scripts/mcp-payload-sizes.mjs` to check the fixture budgets.

### Read-only tools

Always available.

#### `hm_status`

Installed harnesses with cached latest versions, leftover artifacts, desktop apps, utilities, and ecosystem counts.

| Parameter | Type | Default | Allowed values and notes |
| --- | --- | --- | --- |
| `includeDesktop` | boolean | `false` | Detect companion AI desktop apps |
| `includeUtilities` | boolean | `true` | Include installed AI CLI utilities |
| `includeEcosystemSummary` | boolean | `true` | Include MCP, skill, LSP, hook, and rule counts |
| `installedOnly` | boolean | `false` | Keep installed harnesses |
| `outdatedOnly` | boolean | `false` | Keep harnesses with cached `updateStatus` of `outdated` |
| `harness` | string | all | Scan one harness ID |
| `fields` | string array | all | Select one or more allowed scalar fields from each harness. See `tools/list` for the list |

A harness filter or projection skips artifacts, utilities and the ecosystem scan. Set either include flag to `true` to request that scan.
`cache.cacheOnly` indicates offline versions. `oldestCheckedAt` gives the oldest known installed-version check among matches in Unix milliseconds, or `null`.
`unknownCount` counts matches without a timestamp. These times do not measure upstream freshness.

Prompt: *"Which coding agents are installed, and which are outdated?"*

```json
{
  "harnesses": [{ "id": "claude", "name": "Claude Code", "vendor": "Anthropic", "installed": false, "inPath": false, "activePath": null }],
  "artifacts": [],
  "desktopApps": [],
  "utilities": [{ "id": "util-tokenade", "name": "Tokenade", "installed": true, "version": "2.0.8", "outdated": false }],
  "ecosystemSummary": { "mcps": 1, "skills": 1, "lsps": 1, "hooks": 0, "rules": 0 }
}
```

#### `hm_doctor`

Host Doctor findings with their fix tier, or a repo-only project audit.

| Parameter | Type | Default | Allowed values and notes |
| --- | --- | --- | --- |
| `project` | boolean | `false` | Audit only the repository; skips home directories and WSL |
| `cwd` | string (1-1024 chars) | server's workspace | Existing local directory |
| `includeDesktop` | boolean | `false` | Add desktop app checks to host diagnostics |
| `harness` | string | all | Match a harness ID |
| `summaryOnly` | boolean | `false` | Omit detail records |
| `limit` | integer 1-500 | byte budget | Maximum detail records across the selected result |
| `minSeverity` | string | all | Minimum level, in order of `info`, `warn`, `error` |
| `kind` | string | all | Exact diagnostic kind |
| `fixTier` | string | all | `safe-auto`, `confirm-with-diff`, `manual-guided` |

The Doctor summary covers the full scan. Use `matchedCount` for the filtered count.

Prompt: *"Run a project audit on this repo and list the errors."*

```json
{
  "mode": "project",
  "ok": true,
  "cwd": "~/src/my-app",
  "gitRoot": "~/src/my-app",
  "summary": { "total": 0, "errors": 0, "warnings": 0, "info": 0, "filesChecked": 0, "byKind": {} },
  "items": []
}
```

With `project` omitted or `false`, the result has `"mode": "host"`, and each entry in `items` carries `kind`, `severity`, `fixTier`, `title`, `detail`, and `path`.

#### `hm_doctor_plan`

Preview repairs before you request write access. The tool shares the `hm_doctor_fix` dry run and never applies changes or takes backups.
Check `planned`, `skipped`, `failed` and the redacted `diffText` where available. Name `skill-override` explicitly to preview skill drift.

| Parameter | Type | Default | Allowed values and notes |
| --- | --- | --- | --- |
| `cwd` | string | server workspace | Existing local directory |
| `kind` | string | Tier 1 | `auth-perms`, `hook-crlf`, `path-hygiene`, `stale-lock`, `artifact`, `path`, `not-in-path`, `lsp-off-path`, `cache-bloat`, `skill-override` |

#### `hm_doctor_explain`

Look up canonical guidance, severity, fix tier, remediation and verification steps without a host scan.
Severity can vary by finding. The actual Doctor finding takes precedence over the general tier.

| Parameter | Type | Default | Allowed values and notes |
| --- | --- | --- | --- |
| `kind` | string | required | Doctor rule such as `config-syntax` |
| `subrule` | string | none | Rule suffix such as `jsonc` or full ID such as `config-syntax:jsonc` |

#### `hm_mcp_health`

No arguments. Check local MCP registrations without starting servers. The audit reads bounded JSON, JSONC, TOML and Hermes YAML configs.
It reports command resolution, disabled entries, duplicates within a harness, missing registrations across detected configs and stale Node or `hm.js` paths.
It omits commands, arguments, endpoints and environment values. UNC paths remain unprobed.

#### `hm_ecosystem`

MCP servers and groups, skills, LSPs, configs, rules, and hooks in one call.

| Parameter | Type | Default | Allowed values and notes |
| --- | --- | --- | --- |
| `section` | string | `"all"` | `all`, `mcp`, `skills`, `lsp`, `configs`, `rules`, `hooks` |
| `cwd` | string (1-1024 chars) | server's workspace | Existing local directory |
| `harness` | string | all | Match a harness ID |
| `summaryOnly` | boolean | `false` | Omit detail records |
| `limit` | integer 1-500 | byte budget | Maximum detail records across the selected result |

The summary counts all sections for the selected harness before the limit. Groups count as records.

Prompt: *"Show only the MCP section of my agent ecosystem. Which servers are broken?"*

```json
{
  "section": "mcp",
  "summary": { "mcpServers": 1, "mcpGroups": 1, "skills": 1, "lsps": 1, "configs": 10, "rules": 0, "hooks": 0 },
  "mcpServers": [{ "name": "docs", "harnessId": "claude", "transport": "stdio", "command": "npx", "broken": true }],
  "mcpGroups": [{ "canonicalName": "docs", "harnesses": ["claude"], "missingHarnesses": ["codex"], "status": "broken" }]
}
```

#### `hm_discover`

The bundled or cached Discover catalog.

| Parameter | Type | Default | Allowed values and notes |
| --- | --- | --- | --- |
| `kind` | string | `"all"` | `all`, `new`, `cli`, `apps`, `utils`, `mcp`, `skills`, `lsp` |
| `category` | string | none | `all`, `workflow`, `writing`, `frontend`, `backend`, `cloud`, `security`, `testing`, `ai`. Skill categories; needs `kind` `all` or `skills` |
| `onlyNew` | boolean | `false` | Only recently added or trending entries that are not archived |
| `trending` | boolean | `false` | Sort by star momentum |
| `limit` | integer 0-500 | `20` | Maximum items per category; `0` means no limit. Core utilities do not count toward it, so a result can exceed it |
| `query` | string | none | Case-insensitive substring of ID, name, vendor or description |
| `notInstalledOnly` | boolean | `false` | Exclude installed entries |
| `fields` | string array | all | Select allowed scalar fields such as `id`, `name` and `discoverKind` before return |

An item omits fields that are `null` or an empty string (`platforms` and `worksWith` stay). When `defaultInstall` is present, `install`, `installWin`, and `installMac` are omitted.

Prompt: *"Find a testing skill I don't have yet."*

```json
{
  "filter": "skill", "category": "testing", "totalCount": 3, "returnedCount": 1,
  "items": [{ "id": "skill-playwright-cli", "name": "Playwright CLI Skills", "vendor": "Microsoft", "alreadyInstalled": false, "stars": 15695 }]
}
```

#### `hm_ps`

Running harnesses, desktop apps, and WSL2 VM memory.

No parameters.

Prompt: *"What are my AI tools using in RAM right now?"*

```json
{
  "available": true,
  "wslVm": { "running": false, "pidCount": 0, "ramBytes": 0 },
  "totalAiRamBytes": 4032856064,
  "activeProcesses": [{ "name": "ChatGPT Desktop", "pidCount": 213, "ramBytes": 4032856064 }]
}
```

#### `hm_backups_list`

Backup snapshots and store size.

| Parameter | Type | Default | Allowed values and notes |
| --- | --- | --- | --- |
| `limit` | integer 1-500 | all snapshots | |

Prompt: *"List my five most recent config backups."*

```json
{
  "ok": true, "storeDir": "~/.config/harness-mgr/backups", "totalSnapshots": 1, "returnedSnapshots": 1,
  "totalBlobBytes": 334,
  "snapshots": [{ "id": "20261210T071056Z-d9f8b571", "trigger": "manual", "note": "before editing settings", "entryCount": 4 }]
}
```

#### `hm_skills`

Installed skills with scopes, versions, and duplicate or override state.

| Parameter | Type | Default | Allowed values and notes |
| --- | --- | --- | --- |
| `query` | string (1-200 chars) | none | Case-insensitive substring of the skill id or name |
| `limit` | integer 1-500 | `100` | |
| `cwd` | string (1-1024 chars) | server's workspace | Existing local directory |
| `duplicatesOnly` | boolean | `false` | Keep identical duplicates |
| `overridesOnly` | boolean | `false` | Keep divergent copies |
| `scope` | string | all | Match an exact skill scope |

Prompt: *"Do I have any duplicate skills?"*

```json
{
  "query": null, "totalCount": 1, "returnedCount": 1, "truncated": false,
  "skills": [{ "id": "release-notes", "description": "Draft release notes", "path": "~/.claude/skills/release-notes/SKILL.md", "duplicateStatus": "unique", "isOverride": false }]
}
```

#### `hm_mcp_list`

MCP servers per harness, or cross-harness sync groups.

| Parameter | Type | Default | Allowed values and notes |
| --- | --- | --- | --- |
| `grouped` | boolean | `false` | Return sync groups (`mcpGroups`) instead of per-harness entries |
| `limit` | integer 1-500 | `100` | |
| `cwd` | string (1-1024 chars) | server's workspace | Existing local directory |
| `name` | string | all | Case-insensitive substring of the server or group name |
| `harness` | string | all | Match a harness ID |
| `brokenOnly` | boolean | `false` | Keep broken registrations or groups with broken entries |
| `missingOnly` | boolean | `false` | Keep servers or groups absent from at least one detected harness. With `harness`, show what that harness lacks |

Prompt: *"Which MCP servers does Claude Code have that Codex is missing?"*

```json
{
  "grouped": false, "totalCount": 1, "returnedCount": 1, "truncated": false,
  "mcpServers": [{ "name": "docs", "harnessId": "claude", "configPath": "~/.claude.json", "transport": "stdio", "command": "npx", "commandMissing": true, "broken": true }]
}
```

#### `hm_lsp_list`

Detected language servers with their PATH and config state.

| Parameter | Type | Default | Allowed values and notes |
| --- | --- | --- | --- |
| `limit` | integer 1-500 | `100` | |
| `cwd` | string (1-1024 chars) | server's workspace | Existing local directory |

Prompt: *"Is a C++ language server available?"*

```json
{
  "totalCount": 1, "returnedCount": 1, "truncated": false,
  "lsps": [{ "id": "lsp-clangd", "name": "clangd", "language": "C / C++", "inPath": true, "path": "/usr/bin/clangd", "status": "ok" }]
}
```

#### `hm_hooks`

Hooks and plugins. A command keeps only its executable name; a URL keeps only its origin.

| Parameter | Type | Default | Allowed values and notes |
| --- | --- | --- | --- |
| `limit` | integer 1-500 | `100` | |
| `cwd` | string (1-1024 chars) | server's workspace | Existing local directory |

Prompt: *"What runs before my agent executes a shell command?"*

```json
{
  "totalCount": 1, "returnedCount": 1, "truncated": false,
  "hooks": [{ "event": "PreToolUse", "matcher": "Bash", "type": "command", "command": "guard", "harnessId": "claude", "path": "~/.claude/settings.json" }]
}
```

#### `hm_backup_diff`

A redacted unified diff between one snapshot and either live files (`against: "live"`, default) or another snapshot (`against: "<id>"` or `"prev"`).

| Parameter | Type | Default | Allowed values and notes |
| --- | --- | --- | --- |
| `id` | string (1-128 chars) | **required** | Snapshot id from `hm_backups_list` |
| `against` | string (1-128 chars) | `"live"` | `"live"`, `"prev"` (previous snapshot), or another snapshot id/ref |
| `path` | string (1-1024 chars) | all files | File path, unique path suffix, or `$PROFILE` inside the snapshot |
| `maxLines` | integer 1-2000 | `400` | Diff lines across all files |

At most 100 changed files are returned. Identical files are counted, not listed.

Prompt: *"What changed in my Claude settings since the last backup?"*

```json
{
  "ok": true, "mode": "snapshot-to-live", "against": "live",
  "snapshotId": "20261210T071056Z-d9f8b571", "totalFiles": 4, "identicalFiles": 3, "changedFiles": 1, "truncated": false,
  "files": [{
    "path": "~/.claude/settings.json", "status": "modified",
    "lines": ["@@ -1,1 +1,1 @@", "-{\"model\":\"opus\"}", "+{\"model\":\"sonnet\"}"]
  }]
}
```

#### `hm_backup_log`

A `git log --stat`-style backup timeline with per-snapshot change counts, or distinct revision history for a specific file path (including shell startup profiles like `~/.zshrc` or `$PROFILE`).

| Parameter | Type | Default | Allowed values and notes |
| --- | --- | --- | --- |
| `path` | string (1-1024 chars) | all snapshots | File path, unique suffix, or `$PROFILE` for per-file revision history |
| `harness` | string (1-64 chars) | all | Harness filter (`claude`, `codex`, `gemini`, `opencode`, `cursor`, `hermes`, `shell`) |
| `trigger` | string (1-64 chars) | all | Trigger filter (`manual`, `auto`, `pre-op`, `pre-restore`, or exact trigger) |
| `limit` | integer 1-500 | `50` | Maximum entries or revisions to return |

Prompt: *"Show the revision history of my `.zshrc` across backups."*

```json
{
  "ok": true, "mode": "path", "path": "~/.zshrc", "totalRevisions": 2, "returnedCount": 2, "truncated": false,
  "revisions": [{
    "snapshotId": "20261210T071056Z-d9f8b571", "trigger": "manual", "status": "modified", "category": "shell-profile"
  }]
}
```

#### `hm_wsl_status`

WSL distros, their state, and the last cached harness scan per distro.

No parameters.

On Windows it runs `wsl.exe --list --verbose` from the Windows system directory, which does not start a stopped distro, and reads harness data from the `hm` WSL cache only.

Prompt: *"Which WSL distros have coding agents installed?"*

```json
{ "available": false, "platform": "darwin", "reason": "WSL exists only on Windows hosts.", "distros": [] }
```

### Write tools (`--allow-write`)

Registered and listed only when the server runs with `--allow-write`. Without the flag, a call returns JSON-RPC error `-32010` and nothing runs.

#### `hm_backup_create`

Creates a backup snapshot, like `hm backup create`. The tool sets `destructiveHint: true` because retention can remove older snapshots. The snapshot has the trigger `auto:mcp-backup`, so normal retention prunes it like other automatic snapshots. A `manual` snapshot from `hm backup create` is kept until you prune it.

| Parameter | Type | Default | Allowed values and notes |
| --- | --- | --- | --- |
| `note` | string (1-200 chars) | `Created by hm mcp-server` | One-line note stored with the snapshot |

Prompt: *"Back up my agent configs before we edit them."*

```json
{ "ok": true, "id": "20261210T071056Z-d9f8b571", "trigger": "manual", "note": "before editing settings", "entryCount": 4, "skippedCount": 0 }
```

#### `hm_doctor_fix`

Applies Tier 1 `safe-auto` Doctor fixes. Each fix that changes a file backs up exactly that file first and does not run when its backup fails. With `kind: "skill-override"` it resolves skill version drift instead (see [Skill drift over MCP](#skill-drift-over-mcp)).

| Parameter | Type | Default | Allowed values and notes |
| --- | --- | --- | --- |
| `dryRun` | boolean | `false` | Return the plan; change nothing and take no backup |
| `kind` | string | all eligible Tier 1 kinds | `auth-perms`, `hook-crlf`, `path-hygiene`, `stale-lock`, `artifact`, `path`, `not-in-path`, `lsp-off-path`, `cache-bloat`, `skill-override`, `mcp-windows`, `lsp-unwired`, `project-mcp-missing` (name each Tier 2 kind explicitly) |
| `cwd` | string (1-1024 chars) | server's workspace | Existing local directory |

Prompt: *"Show me which Doctor issues you can fix safely, then wait for my OK."*

Result of `{ "dryRun": true }`:

```json
{
  "mode": "dry-run", "ok": true, "backupId": null,
  "planned": [{ "kind": "auth-perms", "status": "planned", "summary": "chmod 0600 ~/.codex/auth.json (currently 644)", "targetPath": "~/.codex/auth.json" }],
  "applied": [], "failed": [],
  "summary": { "planned": 1, "applied": 0, "skipped": 0, "failed": 0 }
}
```

Completed writes return `"mode": "apply"` and the fixes in `applied`. Each applied record carries the `backupId` of its own snapshot. The top-level `backupId` repeats the first of these; it is `null` when no applied fix took a backup (for example `auth-perms`, which changes only file modes).

#### Tier 2 config edits

Start the server with `--allow-write`. Name one of these kinds in `hm_doctor_fix`.

- `mcp-windows` fixes a Windows runner or a TOML path in one MCP config.
- `lsp-unwired` adds a catalog language server to one existing harness config.
- `project-mcp-missing` copies one required MCP entry from the canonical project config.

Diff previews show only the relevant settings. Windows runner previews mask existing arguments.
Project sync previews show the executable and a simple leading script name when available.
They hide other arguments and show at most the origin of a remote endpoint. Check the canonical config before you approve.
Each call covers the first eligible edit. Run the tool again for another edit.
Manual fixes, package installs and multi-file edits stay outside this flow.

1. Preview with `{"kind":"mcp-windows","dryRun":true}`. Check `targetPath` and the redacted unified diff in `diffText`.
2. For approval, call again without `dryRun`. Declare `{"elicitation":{"form":{}}}` in the v2 client capabilities.
3. For `resultType: "input_required"`, show the user the form in `inputRequests.confirm`. Its message includes the diff and `planId`.
4. Retry with the same tool arguments and a fresh request ID. Echo `params.requestState` and put the user's answer in `params.inputResponses`.

For example, send this `inputResponses` value **only if the user accepts the change**.

```json
{"confirm":{"action":"accept","content":{"confirm":true}}}
```

The client must ask the user. The server trusts the client to report the answer.
An `approved` argument cannot authorize a change. A decline or cancellation consumes the request without an edit.

The SHA-256 `planId` covers the edit, source and target identities, and content hashes.
The server signs `requestState` with HMAC-SHA-256 and binds it to the plan and arguments.
The request expires after two minutes. Use it once on the same server.
The server checks the target again before it takes the writer lock and after the mandatory backup.
If the file changes or the backup fails, start with a new preview.
After an edit, check `verified` for the file hash and Doctor result. Use `backupId` to restore the file if needed.

Legacy clients and v2 clients without form support receive the preview and a CLI `command` only.
Run that command in the same workspace, for example `hm doctor --fix mcp-windows`.
The same limit applies to incomplete diffs. Previews show up to 80 diff lines and 8,192 UTF-16 code units.

#### Doctor fix order

For Tier 1 and skill drift, `hm_doctor_fix` works in this order.

1. It runs the same diagnostics as `hm_doctor` and plans fixes with the Tier 1 filter (`hm doctor --fix --safe-only`).
2. It keeps only these kinds: `auth-perms`, `hook-crlf`, `path-hygiene`, `stale-lock`, `artifact`, `path`, `not-in-path`, `lsp-off-path`, `cache-bloat`. It reports everything else as skipped, including every Tier 2 and Tier 3 finding. `kind: "skill-override"` replaces this step with the skill drift plan.
3. It applies the fixes one at a time. Each fixer snapshots the files it changes; when that snapshot fails, the fix is reported in `failed` and changes nothing.
4. It returns `backupId`, `applied`, `skipped`, and `failed`.

With `dryRun: true` the tool stops after step 2: it returns the plan, changes nothing, and takes no backup.

`repair` is Tier 1 in the CLI but reinstalls a harness through a package manager, so the MCP server skips it. Run `hm doctor --fix` in a terminal for that.

#### Skill drift over MCP
The separate skill drift fix runs only with `{ "kind": "skill-override" }`. It plans the same resolution as `hm skills sync <skill>` with the `link` strategy:

- It relinks a stale copy only when every copy it would replace is identical to, or a strictly older semver than, the canonical copy.
- It reports a copy with an equal, unknown, or newer version as `skipped`, because that copy may hold local edits. Review it with `hm skills sync <skill> --dry-run` in a terminal.
- Skills listed in `pinnedSkillOverrides` never appear, because Doctor drops them.

Each `skill-override` record adds `skillName`, `canonical` and `targets` (scope id and version only, no paths) and `diffText`, a unified diff with the home directory shown as `~`, capped at 4,000 characters. On apply, the skill resolver backs up the replaced copies first; the record's `backupId` names that backup.

Write tools run one at a time. Restore a snapshot with `hm backup restore <id>`; the server has no restore tool.

### Troubleshooting session tools

A verified, active troubleshooting session adds four tools. The server can find the session from the launch directory, the session environment or `--session <dir>`.
An invalid explicit session stops startup. Session tools check the session again at call time.

The session outbox holds local events for the hm TUI. These events need no `--allow-write` flag.
They do not enable backups or fixes. Neither report tool submits to GitHub.

#### `hm_session_context`

Read the redacted context, trigger, scope, session ID, expiry and write mode. This tool takes no arguments.

#### `hm_doctor_recheck`

Check whether a Doctor finding remains. The tool reports an unverified result if the necessary detector did not run.
By default, each check can queue a TUI refresh, so the tool is neither read-only nor idempotent.

| Parameter | Type | Default or purpose |
| --- | --- | --- |
| `kind` | string | Primary Doctor rule or kind |
| `harness` | string | Primary harness, if any |
| `cwd` | string | Local workspace. Omit for host scope or the verified origin workspace |
| `notifyTui` | boolean | `true`. Set to `false` to skip the refresh event |

#### `hm_session_draft_bug`

Queue a redacted bug draft for review in the TUI preview.

| Parameter | Type | Default or purpose |
| --- | --- | --- |
| `title` | string | Required, 3-160 characters |
| `summary` | string | Required, 3-4000 characters |
| `reproSteps` | string array | Up to 20 steps of 400 characters each |
| `rootCause` | string | Suspected cause |
| `expectedBehavior` | string | Expected result |
| `actualBehavior` | string | Observed result |
| `ruleId` | string | Primary rule, if any |
| `harness` | string | Primary harness, if any |

#### `hm_session_report_fix`

Queue a fix report and an optional rule suggestion for review. The check can report resolved, still detected or unverified.

| Parameter | Type | Default or purpose |
| --- | --- | --- |
| `summary` | string | Required, 3-2000 characters |
| `rootCause` | string | Cause of the finding |
| `stepsTaken` | string array | Up to 20 steps of 400 characters each |
| `ruleImprovement` | string | Suggested change to the Doctor rule |
| `ruleId` | string | Primary rule, if any |
| `harness` | string | Primary harness, if any |
| `recheck` | boolean | `true`. Set to `false` to skip the check |
| `cwd` | string | Local workspace for the check |

## Protocol, errors, and limits

All versions support `tools/list` and `tools/call` over local stdio.

| Protocol | Start | Batch | `outputSchema` | Invalid tool arguments |
| --- | --- | --- | --- | --- |
| `2024-11-05` | `initialize` | Yes | No | `-32602` |
| `2025-03-26` | `initialize` | Yes | No | `-32602` |
| `2025-06-18` | `initialize` | No | Yes | `-32602` |
| `2025-11-25` | `initialize` | No | Yes | `isError: true` |
| `2026-07-28` (v2) | Per request | No | Yes | `isError: true` |

Legacy clients send `initialize`, then `notifications/initialized`. The server echoes a supported legacy version and otherwise offers `2025-11-25`, even if the client asks for v2.
Only legacy clients can use `ping`.

V2 clients can call tools directly. Include the protocol version and client capabilities in `params._meta` on each request.
For example, send this line to list supported versions and capabilities.

```json
{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}
```

Completed v2 results include `resultType: "complete"` and server identity in `_meta["io.modelcontextprotocol/serverInfo"]`.
Discovery, tool lists, prompt lists, resource lists, resource templates and resource reads use `cacheScope: "private"` and `ttlMs: 60000`. Active troubleshooting sessions set `ttlMs: 0`.
Use a unique string or number for each outstanding request. Send `notifications/cancelled` with `params.requestId` to cancel it.
The server sends no response for a cancelled v2 tool call.

For both protocol eras, set `params._meta.progressToken` to a string or number for `hm_wsl_status` or a full-host `hm_doctor` call.
The server sends `notifications/progress` with that token, increasing `progress`, a `total` of 2 and a stage `message`.
Project audits and calls without a token skip these notifications. A full output queue can also drop progress updates.

Where the matrix shows schema support, `tools/list` describes the redacted `structuredContent` for five tools.
These are `hm_status`, `hm_doctor`, `hm_mcp_list`, `hm_skills` and `hm_backups_list`.

For stdio servers, `hm doctor --live` tries `server/discover` first. If a legacy server rejects or ignores discovery, the probe uses `initialize`.
If the server closes before it answers initialization, the probe can retry once on a fresh pipe within the original timeout.
The probe checks each page of `tools/list` within the original timeout.

| Code | Meaning |
| --- | --- |
| `-32700` | Parse error: the message is not valid JSON |
| `-32600` | Invalid request, null or duplicate outstanding ID, or unsupported, empty or oversized batch |
| `-32601` | Unknown method |
| `-32602` | Invalid request parameters or unknown tool. For argument errors, see the protocol matrix |
| `-32603` | Internal server error |
| `-32000` | Server busy: 4 tool calls already run. Retry after one completes |
| `-32002` | Unknown resource URI or Doctor rule |
| `-32010` | Read-only refusal: a write tool was called without `--allow-write` |
| `-32021` | Missing required client capabilities |
| `-32022` | Unsupported per-request protocol version. Error data lists `requested` and `supported` |
| `-32800` | A batch entry was cancelled before it started |

A tool that starts and then fails (for example, a `cwd` that does not exist) returns a normal result with `isError: true` and the message in `content[0].text`.

| Limit | Value |
| --- | --- |
| Incoming message (frame) size | 1 MiB. Responses have no byte cap |
| Buffered input while dispatch pauses | The server stops if the backlog exceeds 2 MiB or 8192 queued chunks |
| Concurrent tool calls and resource reads | 4 combined |
| JSON-RPC batch | 100 entries |
| Request ID | At most 64 KiB after JSON encoding for a string ID |
| List `limit` | 500 maximum. Defaults differ per tool; `hm_backups_list` returns all snapshots, and `hm_ecosystem` defaults to the diagnostic byte limit |
| `hm_backup_diff` | 400 lines by default, 2000 maximum, 100 changed files |

## Security model

- **Local stdio only.** The server reads requests from stdin and writes protocol frames to stdout. Diagnostics go to stderr. It listens on no socket.
- **Read-only by default.** Scans use cached harness versions, a read-only config and registry, and write no cache files. No harness, LSP, utility, or desktop binary is executed to find its version. `hm_backup_diff` takes no store lock and does not migrate a legacy backup store.
- **Offline by default.** Only `--allow-network` registers live checks. Version refresh also needs `--allow-write`.
- **Write mode is explicit.** Only `--allow-write` on the command line registers `hm_backup_create` and `hm_doctor_fix`. Each write tool sets `readOnlyHint: false` so a client can ask for approval.
- **Secrets are redacted.** Every result and error passes through the same redaction as `hm --json`: API keys, tokens, and credential fields become `[REDACTED]`, `env` and `headers` maps keep only their key names, remote MCP and hook URLs keep only their origin, and your home directory becomes `~`. Auth files are never backed up, so they never appear in a diff.
- **Local paths only.** A `cwd` argument must be an existing local directory. Remote, UNC, and `\\wsl.localhost` paths are refused.
- **Bounded.** Incoming frame size, concurrency, batch size, and some results (records or diff lines) are [capped](#protocol-errors-and-limits).
- **Strict input.** Each tool validates its arguments against a closed JSON Schema; the protocol matrix shows how each version reports invalid arguments.

A client that can call a write tool can change files in your home directory. Leave `--allow-write` off unless you want an agent to create backups, apply Tier 1 fixes, relink drifted skill copies or request approval for config edits.

## Troubleshooting

- **The client shows no tools.** Run `hm mcp-server --debug` from a terminal, paste `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`, and press Enter. The server prints one JSON line with the tool list. If the command is not found, use the absolute path to `hm` in the client config.
- **A write tool returns error `-32010`.** The server runs without `--allow-write`. Add the flag to the client config, then restart the client.
- **`hm_doctor_fix` reports "Pre-mutation backup failed".** No fix ran. Check the backup store with `hm backup list`, then call the tool again.
