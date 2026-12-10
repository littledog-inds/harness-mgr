# Security Policy

## Supported Versions

Security fixes are applied to the latest `2.x` release on the `main` branch.

| Version | Supported |
| ------- | --------- |
| `2.x` (latest) | Yes       |
| `< 2.4` | No        |

## Reporting a Vulnerability

Please do **not** report security vulnerabilities through public GitHub issues, pull requests, or discussions.

Instead, report vulnerabilities privately through GitHub Security Advisories:

- https://github.com/ookla-ariel-ride/harness-mgr/security/advisories/new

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

## Security Scope

`harness-mgr` (`hm`) is a zero-dependency Node.js CLI and TUI that inspects local AI coding harnesses, desktop apps, and ecosystems. Reports are in scope when they affect any of the following boundaries:

- **CLI / TUI command execution & process safety:** Subprocess execution without shell interpolation (`shell: false` with explicit argument arrays), path handling, safe `.old`/`.broken-*` cleanup ownership boundaries, and `hm update` self-update integrity (read-only `--json` by default, isolated Git environment variables, checkout root verification, and expected release version checks).
- **Remote registry validation (`catalog/registry.json`, `src/registry.js`):** HTTPS-only fetching (including manual redirect validation), 512 KB streaming byte cap, strict allowlisted install-only command grammar (`npm`, `uv`, `cargo`, `winget`, `rustup`, `go`), rejection of arbitrary execution subcommands and local archives/paths, deterministic UI labels derived strictly from `[cmd, ...args]`, ANSI/control-sequence stripping, and per-URL atomic caching.
- **Secret redaction and credential protection:** Preventing exposure of local credential/auth files (such as `auth.json` or `oauth_creds.json`), masking sensitive environment values and command arguments in CLI output and TUI previews (for example OpenCode LSP previews), and running automated secret scanning (`.gitleaks.toml`, `.githooks/pre-commit`, `.github/workflows/secrets.yml`).
- **Release supply-chain integrity:** Immutable GitHub Releases, `SHA256SUMS.txt` checksums, `actions/attest-build-provenance` build attestations, `npm` `--provenance` publishing (via OIDC Trusted Publishing when configured on the release workflow) for `harness-mgr`, and automated PR Dependency Review with a zero-dependency guard (`.github/workflows/dependency-review.yml`).
- **WSL safety:** Ensuring startup and routine scans inspect WSL distros read-only (`wsl.exe --list --verbose`) without waking stopped WSL2 VMs, and validating distro names and arguments before running user-requested WSL operations.
- **Opt-in debug remote control (`src/remote/*`, `hm remote`):** Originally created for automated cross-platform testing and kept available for developers coordinating a fleet of agentic development machines. Strictly disabled by default; requires timing-safe 256-bit bearer token authentication on all local IPC and HTTP(S) routes (zero unauthenticated disclosure), requires TLS (`--remote-tls-cert` / `--remote-tls-key`) on non-loopback LAN binds unless `--remote-allow-insecure-lan` is explicitly passed, blocks browser `Origin` headers, enforces failed-auth rate limits and 64 KiB payload limits, supports `--remote-readonly`, redacts secrets from all exported screen, state, event, and diagnostic payloads, and documents every security boundary inline in JSDoc and [`docs/trust-index.md`](./docs/trust-index.md).
- **Agent integration and sync (`hm mcp-server`, `hm launch`, `hm rules sync`, `hm mcp sync`, `hm dotfiles`):** `hm mcp-server` exposes 12 read-only tools by default and redacts secrets from every result. Opt-in `hm mcp-server --allow-write` enables only `hm_backup_create` and Tier 1 `hm_doctor_fix` (with mandatory pre-mutation backups). `hm mcp sync` refuses to copy plaintext secrets. Rule/MCP sync writes stay inside the project, back up each file first, and do not overwrite hand-edited targets without `--on-drift`. `hm dotfiles link` backs up existing targets before linking (note that re-running `hm dotfiles export` with `--yes` can overwrite existing files in the export directory). Multiplexer launches run with `shell: false` and validated arguments, and pane peeks are redacted.

### Security-Boundary Code Index

For code audits, see the CI-verified [Trust & Security-Boundary Code Index](./docs/trust-index.md), which maps every JSDoc-annotated `@feature` / `@boundary` entrypoint across `bin/` and `src/` to its exact file and line number. Verify index freshness locally with `npm run trust:check`.

### Out of Scope

- Vulnerabilities inside third-party AI coding harnesses, companion desktop applications, MCP servers, agent skills, or language servers installed or discovered through `hm`. Please report those directly to their respective upstream maintainers.
