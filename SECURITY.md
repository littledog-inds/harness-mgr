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

- https://github.com/ookla-ariel-ride/harness-manager/security/advisories/new

Include as much of the following as practical so we can reproduce and assess the issue quickly:

- Installed `hm` version (`hm --version`) and commit SHA if running from source
- Operating system, architecture (e.g., Windows 11 ARM64/x64, WSL2 distro, Linux, macOS), and Node.js version
- Clear reproduction steps or a minimal proof of concept
- Potential impact and any suggested remediation

We aim to acknowledge private reports within a few days and coordinate a fix and disclosure once the report is validated.

## Security Scope

`harness-manager` (`hm`) is a zero-dependency Node.js CLI and TUI that inspects local AI coding harnesses, desktop apps, and ecosystems. Reports are in scope when they affect any of the following boundaries:

- **CLI / TUI command execution & process safety:** Subprocess execution without shell interpolation (`shell: false` with explicit argument arrays), path handling, safe `.old`/`.broken-*` cleanup ownership boundaries, and `hm self-update` integrity (read-only `--json` by default, isolated Git environment variables, checkout root verification, and expected release version checks).
- **Remote registry validation (`catalog/registry.json`, `src/registry.js`):** HTTPS-only fetching (including manual redirect validation), 512 KB streaming byte cap, strict allowlisted install-only command grammar (`npm`, `uv`, `cargo`, `winget`, `rustup`, `go`), rejection of arbitrary execution subcommands and local archives/paths, deterministic UI labels derived strictly from `[cmd, ...args]`, ANSI/control-sequence stripping, and per-URL atomic caching.
- **Secret redaction and credential protection:** Preventing exposure of local credential/auth files (such as `auth.json` or `oauth_creds.json`), masking sensitive environment values and command arguments in CLI output and TUI previews (for example OpenCode LSP previews), and running automated secret scanning (`.gitleaks.toml`, `.githooks/pre-commit`, `.github/workflows/secrets.yml`).
- **Release supply-chain integrity:** Immutable GitHub Releases, `SHA256SUMS.txt` checksums, `actions/attest-build-provenance` build attestations, `npm` Sigstore provenance, and automated PR Dependency Review with a zero-dependency guard (`.github/workflows/dependency-review.yml`).
- **WSL safety:** Ensuring startup and routine scans inspect WSL distros read-only (`wsl.exe --list --verbose`) without waking stopped WSL2 VMs, and validating distro names and arguments before running user-requested WSL operations.

### Out of Scope

- Vulnerabilities inside third-party AI coding harnesses, companion desktop applications, MCP servers, agent skills, or language servers installed or discovered through `hm`. Please report those directly to their respective upstream maintainers.
