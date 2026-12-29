# Harness Manager (`hm`)

[![CI](https://github.com/littledog-inds/harness-mgr/actions/workflows/ci.yml/badge.svg)](https://github.com/littledog-inds/harness-mgr/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/harness-mgr)](https://www.npmjs.com/package/harness-mgr)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

Use `hm` to find, check, fix, and update AI coding tools from your terminal. It manages Claude Code, OpenAI Codex, Cursor, OpenCode, Gemini CLI, and 13 more, along with their MCP servers, skills, hooks, rules, and LSPs.

![Harness Manager TUI: Installed view](./docs/images/screenshot-installed.png)

More screenshots are in the [TUI guide](./docs/tui-guide.md#screenshots).

## Install

**Upgrading from v2?** Install Node.js 26 or newer first. Use `hm update` to update Harness Manager and `hm -V` to check the version. See the [v3.0.0 breaking changes](./CHANGELOG.md#v300-breaking-changes).

```bash
npm install -g harness-mgr
# or
brew install littledog-inds/tap/harness-mgr
```

`hm` runs on Windows, macOS, WSL, and Linux. `v3.0.0` requires Node.js `>= 26.0.0`. Starting with `v2.17.1`, `hm` v2 requires Node.js `>= 22.0.0`. Only `v2.16.2` and earlier support Node.js 20.

Install `harness-mgr`, not `harness-manager`, which is an unrelated npm package. For the Windows and Unix installers, portable ZIPs, source installs, upgrades, and uninstalling, see [Install](./docs/install.md).

For a [WinGet installation](./packaging/winget/README.md), refresh the local catalog before you upgrade after a release. The new version must reach the WinGet catalog first.

```powershell
winget source update
winget upgrade --id LittleDogInds.HarnessManager --exact
```

**Windows code signing.** The `hm.exe` launchers remain unsigned while [SignPath enrollment is in progress](https://github.com/littledog-inds/harness-mgr/issues/1414). See the [Code Signing Policy](./SECURITY.md#code-signing-policy).

Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/)

## Quick start

```bash
hm                  # open the TUI
hm status           # list installed CLIs, versions, and available updates
hm discover for-you # find tools that match your project and installed CLIs
hm doctor fix       # find problems and fix the safe ones
hm update           # update hm itself (hm update --all updates every outdated CLI)
hm skills sync --all  # sync drifted skill copies to one canonical copy
```

Run `hm help <command>` or `man hm` for offline help.

## How it works

`hm` checks known install paths, `PATH`, and package managers. It reads each CLI's config to build an inventory. Doctor, the TUI, the [MCP server](./docs/mcp-server.md), and the [Node.js API](./docs/api.md) use the same inventory. In scripts, use `--json` or `--plain`.

Use `--offline` to block network lookups or `--trace-net` to see the requests `hm` makes. External programs can make their own connections. See [Privacy](./PRIVACY.md) for details. The optional usage counters stay on your machine. Remote control is off by default. [SECURITY.md](./SECURITY.md) covers its threat model.

## What it does

- Run `hm data status` or `hm registry status` to check versions and available updates. Use `hm data sync` for knowledge or `hm registry update` for Discover.
- Discover reads [registry.json](https://raw.githubusercontent.com/littledog-inds/harness-mgr-data/main/registry.json) and subscribed feeds from `littledog-inds/harness-mgr-data`. With `--offline`, Discover uses the local cache or the bundled catalog.
- Press `P` and open [Shortcuts](./docs/tui-guide.md#keyboard-and-mouse-shortcuts) to change or reset a key. Help and the footer show the new key immediately.
- Browse the 157-entry Discover catalog. Run `hm discover feeds list` to see subscriptions. Discover labels unvetted suggestions and disables installation for those rows.
- [Connect an agent](./docs/mcp-server.md#install-and-verify) to the local MCP server. It can explain Doctor findings and preview repairs without write access.
- Detects 18 coding CLIs and 24 companion desktop apps, flags duplicates, off-`PATH` binaries, and `x64` binaries on `arm64` hosts, and removes extra copies with `hm dedupe`.
- `hm doctor` checks JSON, TOML, and YAML configs, Windows MCP quoting, shadowed instruction files (`CLAUDE.md` vs `AGENTS.md`), Node.js LTS/EOL status, plaintext secrets (values never printed), and cache bloat. `hm doctor --live` probes MCP servers and auth; `hm doctor --project --ci` gates pull requests.
- `hm update` routes each CLI, utility, language server, and desktop app through the package manager that installed it (in WSL too). Pass `--dry-run` to preview updates; harness updates back up configs first.
- `hm rules sync` shares one `AGENTS.md` (with `--prune`), `hm mcp sync` copies MCP servers between CLIs without copying secrets, `hm skills sync` fixes skill drift, `hm skills --budget` checks per-harness skill context budgets, `hm statusline sync` aligns harness statuslines, and `hm shell` inspects redacted shell profiles. An [`hm.json`](./docs/configuration.md#project-manifest-hmjson) manifest declares what a repository expects.
- Eligible files modified by fixes are backed up first (see [Configuration](./docs/configuration.md#local-backups-and-security-model) for exclusions): roll back with `hm undo`, browse snapshots in the TUI Time Machine, or sync encrypted offsite backups. Run `hm setup` for guided settings advice, `hm sbom` for CycloneDX inventories, and `hm repro capture` for redacted repro bundles.
- `hm launch claude` health-checks a CLI and opens it in a `rex`, `tmux`, or `herdr` pane; `hm workspace up` opens a whole layout.

Claude Code, Codex, Cursor, OpenCode, and Gemini CLI get deep (Tier 1) checks; the others get detection and updates. See [Support tiers](./docs/cli-reference.md#support-tiers).

## Documentation

| Guide | What is in it |
| --- | --- |
| [Install](./docs/install.md) | Every install method, migrating to npm, updating, and uninstalling |
| [CLI reference](./docs/cli-reference.md) | Commands, global flags, exit codes, sync, launch, and workspaces |
| [TUI guide](./docs/tui-guide.md) | Views, tabs, modals, shortcuts, and screenshots |
| [TUI style guide](./docs/tui-style-guide.md) | Layout, status labels, accessibility, and checks for new screens |
| [Configuration](./docs/configuration.md) | `config.json`, `hm.json`, environment variables, themes, and backups |
| [MCP server](./docs/mcp-server.md) | Client setup and the `hm mcp-server` tool reference |
| [API and JSON contracts](./docs/api.md) | ESM imports and versioned `--json` schemas |
| [Architecture](./docs/architecture.md) | Module map, layer boundaries, and the v2.17.x refactor |
| [Interactive interface QA](./docs/continuous-ui-qa.md) | Replay a TUI failure and read the coverage ledger |
| [CI and releases](./docs/ci.md) | CI matrix, required checks, Fuzz Monkey QA (inspired by Netflix's [Chaos Monkey](https://netflix.github.io/chaosmonkey/)), and the release pipeline |
| [Visual UX review](./docs/ux-review.md) | Capturing TUI screens as images for review |
| [Trust index](./docs/trust-index.md) | Generated map of security-boundary code |
| [Security](./SECURITY.md) | Reporting vulnerabilities and the security model |
| [Privacy](./PRIVACY.md) | Network hosts, local files, and `--offline` |
| [Changelog](./CHANGELOG.md) | Release history |
| [Roadmap](./ROADMAP.md) | Planned work |

## Contributing and license

See [CONTRIBUTING.md](./CONTRIBUTING.md) for setup, tests, docs checks (`npm run docs:check` / `npm run docs:generate`), and the pull request process.
Released under the [MIT License](./LICENSE).

*Last reviewed: 2026-12-20*
