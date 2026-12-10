# MCP server

`hm mcp-server` lets an MCP client (Claude Code, Codex, OpenCode, Cursor, or any client that starts a command) read what `hm` knows about your machine: installed harnesses, Doctor findings, MCP servers, skills, LSPs, hooks, running processes, backups, and WSL distros.

It speaks JSON-RPC 2.0 over stdio (MCP protocol versions `2025-03-26` and `2024-11-05`), has no runtime dependencies, and opens no network port. Every tool is read-only unless you start the server with `--allow-write`.

## Client configuration

Each client starts the same command: `hm mcp-server`. Use the absolute path from `command -v hm` (`where hm` on Windows) if the client does not inherit your shell `PATH`.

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

Add the server to `opencode.json` in the project, or to `~/.config/opencode/opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "hm": { "type": "local", "command": ["hm", "mcp-server"], "enabled": true }
  }
}
```

### Cursor

Add the server to `.cursor/mcp.json` in the project, or to `~/.cursor/mcp.json` for every project:

```json
{
  "mcpServers": {
    "hm": { "command": "hm", "args": ["mcp-server"] }
  }
}
```

### Write mode

To expose the two write tools, add `--allow-write` to the arguments, for example `"args": ["mcp-server", "--allow-write"]` or `claude mcp add hm -- hm mcp-server --allow-write`. No config key or environment variable turns write mode on; only the flag does.

## Tool reference

### Read-only tools

Always available. Each result is JSON, in both `content[0].text` and `structuredContent`.

| Tool | Arguments | Returns |
|---|---|---|
| `hm_status` | `includeDesktop`, `includeUtilities`, `includeEcosystemSummary` | Installed harnesses with cached latest versions, leftover artifacts, desktop apps, utilities, and ecosystem counts |
| `hm_doctor` | `project`, `cwd`, `includeDesktop` | Host Doctor findings with their fix tier, or a repo-only project audit when `project` is `true` |
| `hm_ecosystem` | `section`, `cwd` | MCP servers and groups, skills, LSPs, configs, rules, and hooks in one call |
| `hm_discover` | `kind`, `category`, `onlyNew`, `trending`, `limit` | The bundled or cached Discover catalog |
| `hm_ps` | none | Running harnesses, desktop apps, and WSL2 VM memory |
| `hm_backups_list` | `limit` | Backup snapshots and store size |
| `hm_skills` | `query`, `limit`, `cwd` | Installed skills with scopes, versions, and duplicate or override state |
| `hm_mcp_list` | `grouped`, `limit`, `cwd` | MCP servers per harness, or cross-harness sync groups when `grouped` is `true` |
| `hm_lsp_list` | `limit`, `cwd` | Detected language servers with their PATH and config state |
| `hm_hooks` | `limit`, `cwd` | Hooks and plugins; a command keeps only its executable name |
| `hm_backup_diff` | `id` (required), `path`, `maxLines` | A redacted unified diff between one snapshot and the live files |
| `hm_wsl_status` | none | WSL distros, their state, and the last cached harness scan per distro |

The list tools return `totalCount`, `returnedCount`, and `truncated`. `limit` defaults to 100 and cannot exceed 500. `hm_backup_diff` returns at most 400 diff lines by default (`maxLines`, up to 2000) across at most 100 changed files, and counts identical files without listing them.

`hm_wsl_status` reports `available: false` on macOS and Linux. On Windows it runs `wsl.exe --list --verbose` from the Windows system directory, which does not start a stopped distro, and reads harness data from the `hm` WSL cache only.

### Write tools (`--allow-write`)

Registered and listed only when the server runs with `--allow-write`. Without the flag, a call returns JSON-RPC error `-32010` and nothing runs.

| Tool | Arguments | Effect |
|---|---|---|
| `hm_backup_create` | `note` | Creates a backup snapshot, like `hm backup create`. Normal retention may prune the oldest snapshots. |
| `hm_doctor_fix` | `dryRun`, `kind`, `cwd` | Applies Tier 1 `safe-auto` Doctor fixes after a mandatory backup snapshot |

`hm_doctor_fix` works in this order:

1. It runs the same diagnostics as `hm_doctor` and plans fixes with the Tier 1 filter (`hm doctor --fix --safe-only`).
2. It keeps only these kinds: `auth-perms`, `hook-crlf`, `path-hygiene`, `stale-lock`, `artifact`, `path`, `not-in-path`, `lsp-off-path`, `cache-bloat`. It reports everything else as skipped, including every Tier 2 and Tier 3 finding.
3. It creates a backup snapshot. If the snapshot fails, the call fails and no fix runs.
4. It applies the fixes one at a time and returns `backupId`, `applied`, `skipped`, and `failed`.

With `dryRun: true` the tool stops after step 2: it returns the plan, changes nothing, and takes no backup. When no fix is eligible it also takes no backup.

`repair` is Tier 1 in the CLI but reinstalls a harness through a package manager, so the MCP server skips it. Run `hm doctor --fix` in a terminal for that.

Write tools run one at a time. Restore a snapshot with `hm backup restore <id>`; the server has no restore tool.

## Security model

- **Local stdio only.** The server reads requests from stdin and writes protocol frames to stdout. Diagnostics go to stderr. It listens on no socket.
- **Read-only by default.** Scans use cached harness versions, a read-only config and registry, and write no cache files. No harness, LSP, utility, or desktop binary is executed to find its version. `hm_backup_diff` takes no store lock and does not migrate a legacy backup store.
- **Write mode is explicit.** Only `--allow-write` on the command line registers `hm_backup_create` and `hm_doctor_fix`. Each write tool sets `readOnlyHint: false` so a client can ask for approval.
- **Secrets are redacted.** Every result and error passes through the same redaction as `hm --json`: API keys, tokens, and credential fields become `[REDACTED]`, `env` and `headers` maps keep only their key names, remote MCP and hook URLs keep only their origin, and your home directory becomes `~`. Auth files are never backed up, so they never appear in a diff.
- **Local paths only.** A `cwd` argument must be an existing local directory. Remote, UNC, and `\\wsl.localhost` paths are refused.
- **Bounded.** Messages are capped at 1 MiB, at most 4 tool calls run at once, a JSON-RPC batch holds at most 100 entries, and list and diff results are capped as described above.
- **Strict input.** Each tool validates its arguments against a closed JSON Schema; an unknown argument is rejected.

A client that can call a write tool can change files in your home directory. Leave `--allow-write` off unless you want an agent to create backups and apply Tier 1 fixes.

## Troubleshooting

- **The client shows no tools.** Run `hm mcp-server --debug` from a terminal, paste `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`, and press Enter. The server prints one JSON line with the tool list. If the command is not found, use the absolute path to `hm` in the client config.
- **A write tool returns error `-32010`.** The server runs without `--allow-write`. Add the flag to the client config, then restart the client.
- **`hm_doctor_fix` reports "Pre-mutation backup failed".** No fix ran. Check the backup store with `hm backup list`, then call the tool again.
