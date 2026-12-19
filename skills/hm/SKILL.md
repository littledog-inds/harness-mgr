---
name: hm
description: Use when checking installed AI coding harnesses or utilities, finding outdated tools, diagnosing broken MCP servers, skills, LSPs, hooks, PATH, or config health, auditing a repo for agentic setup issues, inspecting backups or WSL2 distros, or setting up the hm MCP server in any harness.
---

# Harness Manager (`hm`)

Prefer the `hm` MCP server (`hm_*` tools) over ad-hoc shell probing (`where`, `which`, or reading raw harness config files). If no `hm_*` MCP tools are attached yet, use the setup steps below or fall back to `hm <subcommand> --json`.

## Tool Selection

| Task | MCP tool | CLI fallback |
| --- | --- | --- |
| Installed harnesses, versions, outdated check | `hm_status` (`includeDesktop: false`, `includeEcosystemSummary: false` unless needed, `installedOnly: true`, `fields: ["id","installedVersion","updateStatus"]`) | `hm status --json` |
| Repo-only agentic config audit | `hm_doctor` (`project: true`, `cwd`) | `hm doctor --project --json` |
| Full host health (PATH, configs, auth, skills) | `hm_doctor` (`project: false`, `minSeverity: "warn"`, `limit: 5`) | `hm doctor --json` |
| Targeted MCP, skills, LSP, hooks, rules, configs | `hm_ecosystem` (narrow `section`, `harness`, `limit`) or `hm_skills`, `hm_mcp_list`, `hm_lsp_list`, `hm_hooks` | `hm ecosystem --json` |
| Browse installable tools, MCPs, skills, LSPs | `hm_discover` (`kind`, `category`, `query`, `notInstalledOnly`, `fields`, `limit`) | `hm discover --json` |
| Running AI agents and memory usage | `hm_ps` | `hm ps --json` |
| List or diff local backups | `hm_backups_list`, `hm_backup_diff`, `hm_backup_log` | `hm backup list --json` |
| WSL2 distro status without waking VMs | `hm_wsl_status` | `hm wsl --json` |
| Preview repairs without write access | `hm_doctor_plan` (name `kind` for skill drift) | `hm doctor --fix -n` |
| Explain a finding | `hm_doctor_explain` (`kind`, optional `subrule`) | `hm doctor --json` |
| Audit registrations without starting servers | `hm_mcp_health` | `hm ecosystem --json` |
| Create backup or run safe fixes (`--allow-write` only) | `hm_backup_create`, `hm_doctor_fix` | `hm backup create`, `hm doctor --fix -n` |

## Registering `hm mcp-server` in Any Harness

1. Run `hm backup create --note "pre-register-hm-mcp"` and record the snapshot ID. Check target files with `hm backup show <id>`. Copy any file the snapshot omits before you edit it. Restore a manual checkpoint with `hm backup restore <id>`.
2. Resolve the command: `hm` with `["mcp-server"]` on macOS/Linux/WSL (use absolute path if GUI clients miss `PATH`); on Windows, prefer direct `node.exe` (`where.exe node.exe`) + `["<npm-root-g>/harness-mgr/bin/hm.js", "mcp-server"]` to avoid `.cmd` shim `ENOENT` and never use `cmd /c` in untrusted directories. Add `"--allow-write"` only if the user explicitly requests write tools.
3. Register via the client's native CLI or config (preserving existing keys/comments):
   - **CLI registration:** `claude mcp add --scope user hm -- <cmd> <args...>` (or `claude mcp add-json --scope user hm '<json>'`) · `codex mcp add hm -- <cmd> <args...>` · `agy mcp add hm -- <cmd> <args...>` · `opencode mcp add --global hm -- <cmd> <args...>`
   - **JSON `mcpServers.hm` (`command`, `args`):** Antigravity (`~/.gemini/config/mcp_config.json`), Cursor (`~/.cursor/mcp.json`), Gemini CLI (`~/.gemini/settings.json`), Windsurf, Cline
   - **OpenCode v2:** `mcp.servers.hm` (`type: "local"`, `command: [<cmd>, <args...>]`) in `~/.config/opencode/opencode.jsonc` or `.json` (legacy v1 used `mcp.hm` + `enabled: true`)
   - **VS Code / Copilot:** `servers.hm` (`type: "stdio"`, `command`, `args`) in `.vscode/mcp.json`
4. Verify: run a stdio `initialize` + `tools/list` probe (`exit 0`, empty stderr, 16 read-only tools) and check client status (`claude mcp get hm`, `codex mcp list`, `agy mcp list`, or `/mcp`).

## Response and Cache Gotchas
- Start with `summaryOnly: true` for broad Doctor or ecosystem questions. Use `matchedCount` before you request details.
- Check `truncated`. Narrow by `harness` or `kind` when records exceed the limit.
- Use `brokenOnly` or `missingOnly` for MCPs. Use `duplicatesOnly`, `overridesOnly` or `scope` for skills.

- **Check `isError` first.** Success returns structured JSON; errors return plain text.
- **`hm_status` field names differ by section:** `harnesses[]` uses `installedVersion` and `updateStatus` (`up-to-date`, `outdated`, `managed`); `utilities[]` uses `version` and boolean `outdated`; `desktopApps[]` reports `version` only.
- **Cached upstream versions:** `hm_status` reads cached latest versions (`fromVersionCache: true`) to stay fast and read-only. Run `hm refresh --versions` before reporting live upstream availability.
- **Pending shell restart:** `kind: "path-pending-restart"` means saved `PATH` is already clean; tell the user to open a new terminal or restart the client session.
- **Read-only plugin caches:** Never edit or overwrite files inside a harness's read-only plugin cache; report upstream or override guidance instead.

## Safe Remediation & Guardrails

- Inspect read-only first (`hm_doctor` / `hm_ecosystem`), preview mutations with `hm_doctor_plan` or `hm doctor --fix -n` before you request write access, and back up before manual edits (`hm backup restore <id>` restores manual checkpoints; `hm undo` reverts automatic pre-op snapshots).
- **Never leak secrets:** Never read or dump raw auth files (`auth.json`, `oauth_creds.json`) or secret env values; rely on `hm`'s redacted outputs.
- **RAM-safe WSL2:** Never wake stopped WSL2 distros (`hm wsl --scan`) unless the user explicitly asks.
