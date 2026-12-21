# Security Policy

## Supported Versions

We apply security fixes to the latest `3.x` release on `main`. Starting with `v3.0.0`, use Node.js 26 or newer.

| Version | Supported |
| ------- | --------- |
| `3.x` (latest) | Yes       |
| `< 3.0` | No        |

## Reporting a Vulnerability

Please do **not** report security vulnerabilities through public GitHub issues, pull requests, or discussions.

Instead, report vulnerabilities privately through GitHub Security Advisories:

- https://github.com/littledog-inds/harness-mgr/security/advisories/new

Include as much of the following as practical so we can reproduce and assess the issue quickly:

- Installed `hm` version (`hm --version`) and commit SHA if running from source
- Operating system, architecture (e.g., Windows 11 ARM64/x64, WSL2 distro, Linux, macOS), and Node.js version
- Clear reproduction steps or a minimal proof of concept
- Potential impact and any suggested remediation

We aim to acknowledge private reports within a few days and coordinate a fix and disclosure once the report is validated.

## How We Handle Vulnerabilities

This also applies to issues found by maintainers, automated reviews, or AI agents.

1. Record the issue in a private draft security advisory, not a public issue, PR, or discussion.
2. Before each release, check for advisories in the triage or draft state. Resolve or explicitly defer each one before tagging.
3. Develop the fix in the advisory's temporary private fork, or keep it local until just before the release. Because a public fix can reveal the flaw even without exploit details, keep the fix out of public branches, commits, and PRs until just before the release, and keep exploit details private until the fixed release is available.
4. Publish the advisory once the fixed release is available, with affected versions, the fixed version, and any workaround.

## Code Signing Policy

**SignPath enrollment is in progress** ([#1414](https://github.com/littledog-inds/harness-mgr/issues/1414)). Windows releases remain unsigned until we enable signing in [`.github/workflows/release.yml`](./.github/workflows/release.yml).

Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/)

**Review and approval.** The maintainer reviews and merges changes to the protected `main` branch. GitHub requires CI checks, CodeQL, and the Merge Queue. The maintainer approves each release signing request. We enforce multi-factor authentication (MFA) on both GitHub and SignPath for all team members.

**Scope and build process.** Only the Windows `hm.exe` launchers for `x64` and `arm64` qualify for signing. For tagged releases (`refs/tags/v*`), the release workflow builds both launchers from public source on GitHub-hosted runners. We never sign local builds or re-sign third-party binaries. The private signing keys stay in SignPath's hardware security module (HSM).

## Security Scope

`harness-mgr` (`hm`) is a zero-dependency Node.js CLI and TUI that inspects local AI coding harnesses, desktop apps, and ecosystems. Reports are in scope when they affect any of the following boundaries:

- **CLI / TUI command execution & process safety:** Subprocess execution without shell interpolation (`shell: false` with explicit argument arrays), path handling, safe `.old`/`.broken-*` cleanup ownership boundaries, and `hm update` self-update integrity (read-only `--json` by default, isolated Git environment variables, checkout root verification, and expected release version checks).
- **MCP permissions (since v2.18.0):** `hm_doctor_live` needs `--allow-network` and can send configured credentials to enabled global MCP servers. `hm_refresh_versions` needs both `--allow-network` and `--allow-write`. For [Tier 2 config edits](./docs/mcp-server.md#tier-2-config-edits), the server needs `--allow-write` and a separate approval for each edit.
- **Windows utility scans (since v2.17.2):** Before it checks the Worktrunk version, `hm` skips the Windows Terminal alias `wt.exe` and links that resolve to it.
- **Discover feeds (since v2.17.1):** `hm` checks HTTPS redirects and limits feed downloads to 256 KiB each. A feed can suggest a tool, but it cannot supply an install command. Only catalog entries can provide one.
- **Remote registry validation (`catalog/registry.json`, `src/registry.js`):** HTTPS-only fetching (including manual redirect validation), 512 KB streaming byte cap, strict allowlisted install-only command grammar (`npm`, `uv`, `cargo`, `winget`, `rustup`, `go`), rejection of arbitrary execution subcommands and local archives/paths, deterministic UI labels derived strictly from `[cmd, ...args]`, ANSI/control-sequence stripping, and per-URL atomic caching.
- **Secret redaction and credential protection:** Preventing exposure of local credential/auth files (such as `auth.json` or `oauth_creds.json`), masking sensitive environment values and command arguments in CLI output and TUI previews (for example OpenCode LSP previews), and running automated secret scanning (`.gitleaks.toml`, `.githooks/pre-commit`, `.github/workflows/secrets.yml`).
- **Release supply-chain integrity:** Immutable GitHub Releases, `SHA256SUMS.txt` checksums, `actions/attest-build-provenance` build attestations, `npm` `--provenance` publishing (via OIDC Trusted Publishing when configured on the release workflow) for `harness-mgr`, and automated PR Dependency Review with a zero-dependency guard (`.github/workflows/dependency-review.yml`).
  - **Release tag creation & immutability:** The organization-level `Org: Restrict release tag creation` ruleset restricts `refs/tags/v*` tag creation to Organization Admin and maintainer release identities. This sits on top of immutable GitHub Releases and zero-bypass tag rulesets that block deleting, updating, and force-pushing release tags.
  - **Companion repository rulesets & automation tokens:** Companion repositories protect `main` with pull-request rulesets. `littledog-inds/.github` requires `actionlint`, `zizmor`, and script tests; `littledog-inds/homebrew-tap` requires `Formula validation` (`ruby -c`, `brew audit --strict`, `brew install`, `brew test`), `actionlint`, and `zizmor`. `release.yml` updates `littledog-inds/homebrew-tap` through `bump/harness-mgr-v<version>` pull requests with auto-merge (with a warned direct-push fallback only while `HOMEBREW_TAP_TOKEN` is upgraded to `Pull requests: Read and write`). Once an org-scoped GitHub App is configured, replace long-lived cross-repo PATs with short-lived, scoped GitHub App installation tokens via `actions/create-github-app-token` (see [`docs/ci.md`](./docs/ci.md)).
- **WSL safety:** Startup and routine scans inspect WSL distros read-only (`wsl.exe --list --verbose`) without waking stopped WSL2 VMs, and validate distro names and arguments before running user-requested WSL operations.
- **Opt-in debug remote control (`src/remote/*`, `hm remote`):** Built for automated cross-platform testing and developers coordinating a fleet of agentic development machines. Disabled by default. It requires timing-safe 256-bit bearer token authentication on every local IPC and HTTP(S) route (zero unauthenticated disclosure), requires TLS (`--remote-tls-cert` / `--remote-tls-key`) on non-loopback LAN binds unless you pass `--remote-allow-insecure-lan`, blocks browser `Origin` and `Sec-Fetch-*` headers and unexpected `Host` names, and enforces failed-auth rate limits, TLS 1.2+, connection/subscriber/wait caps, and 64 KiB payload limits. It supports `--remote-readonly`, refuses host-changing actions from remote TUI input (`MUTATION_FORBIDDEN`) (see [the capability model](./docs/cli-reference.md#remote-capability-model)), logs server start and stop in `activity.jsonl`, redacts secrets from all exported screen, state, event, and diagnostic payloads, and documents every security boundary inline in JSDoc and [`docs/trust-index.md`](./docs/trust-index.md).
  - **SSH Doctor:** The CLI rejects `--remote-allow-mutations`. Use `hm remote --ssh <host> doctor --fix` to approve individual Tier 1 fixes. SSH authenticates the session. Both machines audit each grant and execution in `activity.jsonl`. The remote machine checks the single-use plan hash and takes a backup before each change.
  - **Hard disable:** `hm config remote-control off` (or Preferences, `P`) makes every `hm remote` subcommand, `--remote-*` flag, and `HM_REMOTE_CONTROL=1` exit `2`, and closes a running server. `HM_NO_REMOTE=1` does the same and overrides config and flags. An unreadable `config.json` also disables it. A remote session cannot switch it back on through Preferences.
  - **Token hygiene:** `HM_REMOTE_*` variables are removed from the environment of the TUI, agents, installers, and nested `hm` runs. `hm remote spawn` does not print the token unless you pass `--show-token`. The client refuses to send a token to a non-loopback `http://` URL without `--allow-insecure-http`.
  - **Insecure LAN:** `--remote-allow-insecure-lan` forces read-only mode, needs an explicit interface IP, accepts only private, link-local, and loopback source addresses, and expires the token after 8 hours (`--remote-ttl` changes this). A custom `HM_REMOTE_TOKEN` on any LAN bind needs at least 32 random characters.
  - **Rate limits:** a generated token is accepted even while failed attempts are rate-limited, so nobody can lock you out. A custom `HM_REMOTE_TOKEN` is not exempt: after too many failures it is refused until the window resets.
  - **Replay and headless sessions:** `hm remote replay` needs `--yes`, runs only against headless sessions, and sends only navigation input. A headless session exits after 2 idle hours or 24 hours total.
- **Agent integration and sync (`hm mcp-server`, `hm launch`, `hm rules sync`, `hm mcp sync`, `hm dotfiles`):** `hm mcp-server` exposes 16 read-only tools by default and redacts secrets from every result. `hm mcp-server --allow-write` enables `hm_backup_create` and `hm_doctor_fix`. Doctor backs up files before Tier 1 fixes, approved Tier 2 edits and `skill-override` relinks of identical or strictly older skill copies. `hm mcp sync` refuses to copy plaintext secrets. Rule/MCP sync writes stay inside the project, back up each file first, and do not overwrite hand-edited targets without `--on-drift`. `hm dotfiles link` backs up existing targets before linking (note that re-running `hm dotfiles export` with `--yes` can overwrite existing files in the export directory). Multiplexer launches run with `shell: false` and validated arguments, and pane peeks are redacted.

### Security-Boundary Code Index

For code audits, see the CI-verified [Trust & Security-Boundary Code Index](./docs/trust-index.md), which maps every JSDoc-annotated `@feature` / `@boundary` entrypoint across `bin/` and `src/` to its source file and symbol. Verify index freshness locally with `npm run trust:check`.

### Out of Scope

- Vulnerabilities inside third-party AI coding harnesses, companion desktop applications, MCP servers, agent skills, or language servers installed or discovered through `hm`. Please report those directly to their respective upstream maintainers.
