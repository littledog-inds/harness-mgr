# CI and release pipeline

[README](../README.md) › CI and releases

How pull requests, `main`, and release tags are checked, and how to reproduce those checks locally. The workflow files in [`.github/workflows/`](../.github/workflows/) are the source of truth.

**Audience:** Contributors and maintainers who need to know why a check failed or how a release ships.

## Pipeline overview

```mermaid
flowchart TD
  PR["Pull request"] --> CH["Classify changed files"]
  PR --> SA["Static analysis<br/>Oxlint + Typecheck + docs/man/trust"]
  CH --> SL["Security lint<br/>actionlint + zizmor + gitleaks"]
  CH -->|code/config| U["ubuntu / Node 26<br/>coverage + Cobertura"]
  CH -->|code/config PR| M["macOS / Node 26<br/>coverage"]
  SA -->|installer, packaging or hostile PR| H["macOS hostile env + installer E2E"]
  H --> G
  MQ["Merge group"] --> CH
  MQ --> SA
  CH -->|code/config| W["Windows / Node 26<br/>shards 1/4 to 4/4"]
  CH --> G{"CI Gate"}
  SA --> G
  SL --> G
  U -->|same-repo PR / main| COV["Upload code coverage<br/>to Code Quality, not gated"]
  U --> G
  M --> G
  W --> G

  MAIN["Push to main"] --> FAST["Fast Node 26 matrix<br/>ubuntu (with coverage upload), Windows (4 shards)<br/>+ static-analysis + security-lint<br/>+ Fuzz Monkey lifecycle + ux-invariants<br/>+ macOS hostile env + prepublish-e2e (+ CodeQL)"]
  FAST --> G2{"CI Gate<br/>Node 26"}

  NIGHT["Nightly QA / manual"] --> NC["Node 26 x 3 OSes<br/>4 Windows shards"]
  NIGHT --> FE["Full E2E<br/>ubuntu, macOS, Windows"]
  NIGHT --> QA["Hostile env + QA scripts<br/>+ Windows coverage + 5x flake"]

  TAG["Tag vX.Y.Z"] --> ADV["Security advisory sign-off"]
  ADV --> ARM["Ubuntu 26.04 ARM64 release gate"]
  ARM --> REL
  ADV --> EXE["Build Windows hm.exe<br/>x64 + arm64"]
  ADV --> E2E["Live E2E (3 OSes) and<br/>three installer runners + macOS hostile env"]
  ADV --> VALID["Release checks, lint, typecheck, coverage"]
  E2E --> REL
  VALID --> REL
  EXE --> REL["Check tag, pack tarball + Windows zips,<br/>SLSA build provenance, GitHub Release,<br/>npm Trusted Publishing"]
  REL --> VER["Install and upgrade verify<br/>ubuntu, macOS, Windows"]
  VER --> WG["WinGet PR"]
  VER --> HB["Homebrew tap PR"]
  HB --> HBV["brew install verify<br/>macOS"]
```

CI uses Node 26 Active LTS. Ubuntu and macOS run `npm run test:coverage`. Ubuntu also generates Cobertura XML. Windows splits the tests across four shards without V8 coverage. The [macOS job matrix](#macos-job-matrix) shows which events use macOS runners.

Nightly QA and releases use [Node.js 26](#nodejs-support) across all three operating systems. Nightly QA runs the live suites in `full-e2e`. Releases run them in `live-e2e` before publication.

A new commit on a pull request cancels the previous CI run for that pull request. Pushes to `main` coalesce bursts under concurrency group `ci-main` (`cancel-in-progress: true`). Merge groups and manual runs never cancel in-progress runs.

## ARM64 Linux and WSL

CI runs the release gate on `ubuntu-24.04-arm`. The Ubuntu 26.04 container starts without Linuxbrew, Go, or GitHub CLI. The gate checks the upstream Node archive against a pinned SHA-256. It runs both `hm status --json` and `hm doctor --json` with that Node binary from `~/.local/share/node-v*-linux-arm64/bin`.

The gate runs `hm install util-gh --yes --json`, checks the apt-get command and package owner, and runs `gh --version`. A second status scan checks that sandbox mode hides the installed copy of `gh`. The release job needs this gate to pass.

### Local WSL release candidate

1. Start a **fresh, disposable ARM64 Ubuntu 26.04 WSL distribution**. Use a checkout of the candidate on its Linux filesystem. The gate installs Ubuntu packages in this distribution, including `gh`. Each run needs a fresh guest.
2. From the checkout inside WSL, run:

   ```sh
   sudo /bin/bash scripts/arm64-release-gate.sh --wsl
   ```

3. Check for `ARM64 release gate passed.` WSL mode checks that discovery drops Windows drive paths and keeps native paths. It also checks that sandbox mode blocks the guest's native package manager. The script uses a private temporary home and removes it on exit.

## Workflows

| Workflow | Trigger | Purpose | Local equivalent |
| --- | --- | --- | --- |
| [`ci.yml`](../.github/workflows/ci.yml) | Pull request (`opened`, `synchronize`, `reopened`), merge group, push to `main`, manual | Changed-files classification, macOS path checks, Draft-CI yield for merge groups and release PRs, static analysis (Oxlint, Typecheck, unified `npm run docs:check`), always-reporting `security-lint` (`actionlint`, `zizmor`, trusted-base `gitleaks`), Node 26 Active LTS test matrix, `ux-invariants` PR budget ratchet, coverage upload to GitHub Code Quality (PRs and `main`), WinGet manifest validation, `CI Gate`, shadow-mode failure triage (see [CI failure triage](#ci-failure-triage-shadow-mode)) | `npm run lint`, `npm run typecheck`, `npm run docs:check`, `npm run test:coverage`, `npm run ux:check` |
| [`hostile-env.yml`](../.github/workflows/hostile-env.yml) | CI, release checks and nightly QA | Runs macOS separately from Ubuntu and the Windows shards. See the [macOS job matrix](#macos-job-matrix). | `npm run test:hostile` |
| [`secrets.yml`](../.github/workflows/secrets.yml) | `pull_request_target` (opened, synchronize, reopened, base change), push to `main` | Calls `littledog-inds/.github`'s SHA-pinned `secrets-reusable.yml` (`v1.2.2`) for Gitleaks commit, raw-blob, and UTF-16 blob scanning using the default branch's policy. Never runs PR code | `npm run lint` (runs Gitleaks when installed) |
| [`verify-secrets.yml`](../.github/workflows/verify-secrets.yml) | Manual | Checks Homebrew and QA token access to their target repositories. Checks the WinGet token with `GET /user` when set. The `scope` input picks the `release` or `qa-ledger` environment | Run on GitHub with `gh workflow run verify-secrets.yml --ref main -f scope=qa-ledger` |
| [`dependency-review.yml`](../.github/workflows/dependency-review.yml) | Pull request, merge group | Calls `littledog-inds/.github`'s SHA-pinned `dependency-review-reusable.yml` (`forbid_runtime_deps: true`) to fail on moderate or higher advisories (on PRs) and any runtime/peer/optional/bundled dependency, then reports the required `Dependency Review & Zero-Dep Guard` check | `npm run lint` checks `package.json`; the advisory review runs only on GitHub pull requests |
| [`arm64-linux.yml`](../.github/workflows/arm64-linux.yml) | Daily 05:37 UTC, pull requests that touch the gate or Node classifier, manual, release | Runs the candidate in a bare Ubuntu 26.04 ARM64 container before publication | See [ARM64 Linux and WSL](#arm64-linux-and-wsl) |
| [`distro-pkg-matrix.yml`](../.github/workflows/distro-pkg-matrix.yml) | Pull requests that touch its listed paths, Daily 05:23 UTC, manual | Checks that `hm` attributes tools to apt, dnf, yum, zypper, pacman, and apk in real distro containers, and runs a nightly bare-distro smoke matrix (zero brew, zero go) across Ubuntu, Debian/Mint, Fedora, AlmaLinux (yum), Arch, Alpine, and openSUSE Leap | `node scripts/verify-distro-pkg-manager.mjs --expect <manager>` and `node scripts/verify-bare-distro-smoke.mjs --expect <manager>` inside the distro |
| [`e2e-upgrades.yml`](../.github/workflows/e2e-upgrades.yml) | Manual | Pre-release real upgrades of harnesses and utilities on ubuntu, macOS, and Windows | `node scripts/e2e-upgrade-smoke.mjs --dry-run` |
| [`upstream-harness-acceptance.yml`](../.github/workflows/upstream-harness-acceptance.yml) | Nightly 04:41 UTC, pull requests that touch `src/sync/**`, `src/mcp-install.js`, `src/doctor-fixers.js`, `src/doctor/fixers/**`, `src/doctor/toml.js`, `src/mcp-catalog-config.js`, or the job's own scripts, manual | Installs the real `claude`, `codex`, `gemini`, and `opencode` CLIs into a sandbox HOME and fails when one rejects or drops an MCP config that `hm` wrote (see [Upstream harness acceptance](#upstream-harness-acceptance)) | `npm run test:e2e:upstream` |
| [`discover-live-install.yml`](../.github/workflows/discover-live-install.yml) | Weekly Sun 06:19 UTC, manual (`category`, `only`, `dry_run`, `file_issues`) | Exercises every Discovery catalog item applicable to ubuntu, macOS, and Windows inside isolated per-item sandboxes (sharded by category), validates non-headless GUI/manual/system-PM items, uploads JSON + Markdown reports, and tracks failures as deduplicated GitHub bug or improvement issues | `npm run qa:discover-live -- --dry-run` |
| [`discover-live-upgrade.yml`](../.github/workflows/discover-live-upgrade.yml) | Weekly Tue 07:37 UTC, manual (`category`, `only`, `dry_run`, `file_issues`) | Checks [Discovery upgrades](#discovery-upgrade-qa) in six shards each on Ubuntu, macOS, and Windows. Uploads JSON and Markdown reports. Tracks bugs and missing features across operating systems. | `npm run qa:discover-live-upgrade -- --category all --dry-run` |
| [`prepublish-e2e.yml`](../.github/workflows/prepublish-e2e.yml) | CI, release gates, nightly 05:37 UTC | Tests the packed installer on Ubuntu, macOS, and Windows | `npm run test:prepublish` |
| [`release.yml`](../.github/workflows/release.yml) | Tag `v*.*.*`, manual run on a tag, manual dry run on `main` | Checks the release candidate (3-OS `live-e2e`, `hostile-env-macos`, `prepublish-e2e`, `validate` with `docs:check`, Windows launchers) and publishes on tags (see [Release pipeline](#release-pipeline)) | `npm run docs:check` and `npm run release:check -- --check-alerts` |
| [`verify-distribution.yml`](../.github/workflows/verify-distribution.yml) | Weekly Mon 06:43 UTC, manual (`version`, `mode`) | Installs `harness-mgr` with npm, Homebrew, the Windows portable zip, and WinGet on real runners, then checks `hm --version` and `hm doctor --json` (see [Distribution install checks](#distribution-install-checks)) | `pwsh scripts/verify-npm-install.ps1 -Package <tarball> -ExpectedVersion <version>` |
| [`nightly-qa.yml`](../.github/workflows/nightly-qa.yml) | Daily 05:17 UTC, manual | Runs the published npm upgrade and rollback check, all ten hostile environment jobs, Node 26 tests (`node-compat` and `node-compat-windows`), 3-OS `full-e2e`, the UX gallery and UX QA metrics review, fleet contact sheet, remote soak, Windows coverage with module floors, and a 5-run flake detector | `npm run ux:gallery`, `npm run qa:ux:review`, `npm run qa:fleet`, `npm run test:soak:remote`, `npm run test:coverage`, `npm run test:flake` |
| [`weekly-mutation.yml`](../.github/workflows/weekly-mutation.yml) | Weekly Sun 06:23 UTC, manual | Runs targeted mutation testing on `fs-safe.js`, `file-lock.js`, TOML/JSONC parsers, and `src/backup/` restore modules plus cross-OS adversarial security, scale/FD-leak, and accessibility matrix suites | `npm run test:mutation` |
| [`refresh-registry.yml`](../.github/workflows/refresh-registry.yml) | Manual only on `main`. Scheduled refreshes run in `harness-mgr-data` | After the first release pin, this workflow checks the pinned data without changes or a PR. Earlier checkouts retain the manual catalog and feed refresh. | `node scripts/discover-radar.mjs --refresh-stars --discover-candidates --refresh-feeds` (writes to `catalog/` and `feeds/`) |
| [`milestone-rebalance.yml`](../.github/workflows/milestone-rebalance.yml) | Daily 09:17 UTC, manual, or an authorized `/apply-milestones` issue comment | Calls `littledog-inds/.github`'s SHA-pinned `milestone-rebalance-reusable.yml` (`v1.2.2`), reading `.github/milestone-budget.json` and checking live issue state before applying a digest-approved proposal | `node --test test/unit/milestone-rebalance.test.js` |
| [`pr-milestone-sync.yml`](../.github/workflows/pr-milestone-sync.yml) | `pull_request_target` (opened, edited, reopened) | Calls `littledog-inds/.github`'s SHA-pinned `pr-milestone-sync-reusable.yml` (`v1.2.2`) to copy milestone and category labels (`type:*`, `area:*`, `priority:*`, `accessibility`) from linked same-repo `Closes #N` / `Fixes #N` / `Resolves #N` issues onto PRs; never overwrites manual milestone/type/priority, never copies lifecycle labels, and never checks out PR code | `node --test test/unit/ci-docs-sync.test.js` |
| [`pr-ac-gate.yml`](../.github/workflows/pr-ac-gate.yml) | Pull request (opened, edited, reopened, synchronize, labeled, unlabeled), `workflow_run` completion for `CI` | The shared `pr-ac-gate-reusable.yml` (`c48b7b5`) checks linked issue triage immediately on each PR, marks CI-dependent failures `PENDING`, and refreshes the `<!-- hm-ac-gate -->` comment after CI. TypeSafe Jev evaluates acceptance criteria in advisory mode (`enforce_ac: false`). Without `TYPESAFE_API_KEY` or a usable answer, criteria stay `UNVERIFIED`. CI and test criteria stay `UNVERIFIED` for manual review. Only `reconcile-pending-ci` reads checks and statuses. It revisits `PENDING` verdicts with `scripts/pr-ac-gate-pending.mjs` and uses the same pinned evaluator for supplemental evidence. For failed line-count or baseline criteria, the evaluator can retry with up to 2 KiB of extra evidence within its 64 KiB diff limit. This includes line counts for up to 40 changed files and PR section labels and table row counts | `node scripts/ac-preflight-jev.mjs --issue <N>` |
| [`pr-ac-checkoff.yml`](../.github/workflows/pr-ac-checkoff.yml) | `pull_request_target` (closed, merged same-repo PRs only) | The shared `pr-ac-checkoff-reusable.yml` (`c48b7b5`) checks off verified `PASS` criteria on closed linked issues. It checks the `github-actions[bot]` gate run and can ask TypeSafe Jev again after merge. It leaves CI and test criteria for manual review and never checks out PR code | None |
| [`pr-operational-labels.yml`](../.github/workflows/pr-operational-labels.yml) | PR state changes (`opened`, `synchronize`, `reopened`, `ready_for_review`, `converted_to_draft`), `workflow_run` completion for `CI`, `CodeQL`, and `Dependency Review` (omitting `CodeQL - Code Quality` and `auto_merge_*`), pushes to `main`, every six hours, manual | Calls `littledog-inds/.github`'s SHA-pinned `pr-operational-labels-reusable.yml` (`v1.2.2`) with per-PR/SHA/push/sweep concurrency to sync `status: blocked` and `pr: needs-rebase` on open PRs against `main` | `node --test test/unit/pr-operational-labels.test.js` |
| [`upstream-drift.yml`](../.github/workflows/upstream-drift.yml) | Daily 04:43 UTC, manual (`main` only) | Checks every catalog `latestSource`, npm package, GitHub repo, and skill selector against live upstream APIs and keeps one deduplicated tracking issue (`continue-on-error`, never gates a PR). Rate limits and outages count as inconclusive, not drift | `npm run qa:upstream-drift` (set `GITHUB_TOKEN` to avoid the unauthenticated GitHub rate limit; add `--issue` only in CI) |
| [`security-alerts-monitor.yml`](../.github/workflows/security-alerts-monitor.yml) | Mondays 06:37 UTC, manual (`main` only) | Calls `littledog-inds/.github`'s SHA-pinned `security-alerts-monitor-reusable.yml` (`v1.2.2`) to keep one tracking issue while security alerts are open (see [Security alerts monitor](#security-alerts-monitor)) | None. Run it on GitHub with `gh workflow run security-alerts-monitor.yml --ref main`; a local run would create issues under your own account, which later runs ignore |
| [`triage.yml`](../.github/workflows/triage.yml) | Issue events, daily 06:17 UTC, manual | Shared `littledog-inds/.github` issue triage caller (`v1.2.2`) | None |
| [`issue-hygiene.yml`](../.github/workflows/issue-hygiene.yml) | Issue and issue comment events | Shared `littledog-inds/.github` issue hygiene and spam defense caller (`v1.2.2`), plus advisory BM25 + Jev duplicate issue linking on opened issues (never auto-closes) | `node scripts/issue-duplicate-link.mjs --repo littledog-inds/harness-mgr --issue <N> --dry-run` |
| [`ai-triage.yml`](../.github/workflows/ai-triage.yml) | Issue opened or `/triage` comment from an owner, member, or trusted maintainer; every 3 hours (:11) sweep for bot-filed/maintainer `triage: needed` issues; manual run with optional `issue_number`. | The shared `ai-triage-reusable.yml` (`c48b7b5`) uses TypeSafe Jev for single issues and sweeps. Without `TYPESAFE_API_KEY` or a confident answer, it reports the reason, leaves the issue unchanged, and exits successfully. Priority floors still apply to bugs and Fuzz Monkey issues. | `node --test test/unit/ci-triage-release.test.js` |
| [`scorecard.yml`](../.github/workflows/scorecard.yml) | Push to `main`, Mondays 05:29 UTC | Calls `littledog-inds/.github`'s SHA-pinned `scorecard-reusable.yml` (`v1.2.2`) for OpenSSF Scorecard supply-chain audit uploaded to Code Scanning | None |
| [`zizmor.yml`](../.github/workflows/zizmor.yml) | Pull requests and pushes to `main` that touch `.github/workflows/**` | Calls `littledog-inds/.github`'s SHA-pinned `zizmor-reusable.yml` (`v1.2.2`) for workflow security analysis, SARIF upload, and failure gating (`ci.yml`'s `security-lint` enforces the required merge gate) | `uvx zizmor@1.33.1 .` |
| [`actionlint.yml`](../.github/workflows/actionlint.yml) | Pull requests and pushes to `main` that touch `.github/workflows/**` or `.github/actionlint.yaml` | Calls `littledog-inds/.github`'s SHA-pinned `actionlint-reusable.yml` (`v1.2.2`) for standalone workflow YAML, expression, and `run:` script (`shellcheck`) checks (`ci.yml`'s `security-lint` enforces the required merge gate) | `actionlint` (1.7.12, with `shellcheck` on `PATH`) |
| [`fuzz-monkey-nightly.yml`](../.github/workflows/fuzz-monkey-nightly.yml) | Daily 07:23 UTC, manual | 200 seeds of the Fuzz Monkey lifecycle runner on ubuntu, macOS, and Windows; uploads ledger records + replay tapes and optionally publishes to `littledog-inds/hm-qa` (see [Fuzz Monkey lifecycle QA](#fuzz-monkey-lifecycle-qa)) | `npm run test:fuzz-monkey:lifecycle -- --seed-range 0:199` |
| [`fuzz-monkey-downlevel.yml`](../.github/workflows/fuzz-monkey-downlevel.yml) | Hourly (:17), manual | Fresh random Fuzz Monkey downlevel rounds on ubuntu, macOS, Windows, and a Debian container without Homebrew; uploads replay tapes + ledger records, files deduplicated bug issues, and optionally publishes to `littledog-inds/hm-qa` (see [Fuzz Monkey downlevel QA](#fuzz-monkey-downlevel-qa)) | `npm run test:fuzz-monkey:downlevel -- --rounds 6 --steps 14` |
| [`link-check.yml`](../.github/workflows/link-check.yml) | Mondays 06:47 UTC, manual | Calls `littledog-inds/.github`'s SHA-pinned `link-check-reusable.yml` (`v1.2.2`) for `README.md`, `docs/**/*.md`, and `catalog/registry.json`, plus the repo-local `upstream-skill-selectors` job (see [Link check](#link-check)) | `lychee --config .lychee.toml README.md 'docs/**/*.md' catalog/registry.json` and `HM_LIVE_UPSTREAM=1 node --test test/ecosystem/skill-context7-selector.test.js` |

Run **Verify release and QA secrets** in Actions to check the configured credentials. Set the `scope` input to pick one environment. `release` checks `HOMEBREW_TAP_TOKEN` and `WINGET_GITHUB_TOKEN`. `qa-ledger` checks `QA_HISTORY_TOKEN`. `HOMEBREW_TAP_TOKEN` and `QA_HISTORY_TOKEN` are required. For each token, it checks the push permission that GitHub reports. It checks that the release credential helper returns the configured token, that Git advertises the push service, and that `git ls-remote` succeeds. These read-only checks leave branch protection and rules for individual ref updates untested. An unset WinGet token skips only the WinGet check.

CodeQL has no workflow file. It runs through GitHub's code scanning default setup, with the `extended` query suite and the `remote` threat model, and reports the `Analyze (...)` and `CodeQL` checks.

CI checks all generated docs and parity contracts on every build via `npm run docs:check`. The trust index groups annotated symbols by domain and file. Moving a declaration within its file leaves the index unchanged. After API, boundary, or CLI metadata changes, run `npm run docs:generate` (or individual `npm run api:generate`, `npm run trust:generate`, and `npm run man:generate`) and commit each changed document with its source.

The manual lists commands alphabetically. Each command lists its flags. The option sections define each flag once per distinct meaning, and `ENVIRONMENT_SPECS` and `EXIT_STATUS_SPECS` stay in sync with `docs/configuration.md` and `docs/cli-reference.md`.

Before you push, run:

```sh
npm run lint
npm run typecheck
npm run docs:check
npm run release:check
npm run test:coverage
npm run test:e2e:mcp
npm run test:e2e:lifecycle
```

Nightly QA (`full-e2e` in `nightly-qa.yml`) and the release pipeline (`live-e2e` in `release.yml`, before publish) run `npm run test:e2e:mcp` across Ubuntu, macOS, and Windows: it drives the real `hm mcp-server` over stdio in a sandbox HOME, read-only and with `--allow-write`. It fails when a tool, `inputSchema` property, enum value, boolean branch, or integer bound from the live `tools/list` has no successful call, unless `COVERAGE_SKIPS` in `scripts/e2e-mcp-smoke.mjs` gives a reason. It also sends invalid arguments and unsafe paths to check the error codes.

On pull requests, `test-windows` (Node 26, 4 shards) runs `npm run test:e2e:lifecycle` on shard 2. Shard 1 checks the WinGet manifests. Merge groups skip the lifecycle step. Nightly QA (`full-e2e`) and the release `live-e2e` gate run the suite on Ubuntu, macOS, and Windows.

The suite (`scripts/e2e-lifecycle-smoke.mjs`) runs `hm install`, then `hm uninstall`, for the catalog entries `mcp-context7`, `skill-find-skills`, and `util-ccusage` in a throwaway sandbox (`HM_SANDBOX_ROOT` with `HM_SANDBOX_PROBES=1`, its own `HOME`, hm config, backup, npm prefix, and npm cache). A loopback npm registry serves fixture packages under those names, so the run is offline. The suite checks:

- MCP server: the package is in the sandbox prefix, the Claude, Codex, and Gemini configs register the server (mode `0600`, seeded entries kept), and `hm mcp --json` and `hm discover mcp --json` report it. The suite starts the exact command and args from each config and needs a JSON-RPC `initialize` and `tools/list` reply. After `hm uninstall`, the entries and the package are gone, and `hm backup restore` of the pre-uninstall backup brings the configs back byte for byte. On Windows, `hm` must report each harness `unsupported` (npm `.cmd` shim) and leave the configs unchanged; the suite starts the installed server with Node instead.
- Skill: the canonical `~/.agents/skills` copy, its `.skill-lock.json` entry, a symlink (a junction on Windows) in each Claude, Codex, and Antigravity skill root, and the version and lock provenance in `hm skills --json`. After `hm uninstall`, no copy, link, lock entry, or dangling link is left.
- Utility: `hm install` verifies the executable and its version, the executable runs with `--version`, and `hm discover utils --json` reports it installed, then removed.
- Every run: a backup was listed, npm fetched only the fixture packages, no host harness config, skill, or npm file changed, and no output names the real home directory, user name, hostname, or the planted secret.

`npm run test:e2e:lifecycle -- --live-network --sandbox` installs the real upstream packages instead (npm registry and GitHub), still inside the sandbox. Without `--sandbox` or `--live-mutate`, `--live-network` exits `2`. Use it on a test host before a release.

PRs with `hostile_env_relevant=true` run `npm run test:hostile` on Ubuntu and Windows. They add four Windows long-path shards when `hostile_long_path_relevant=true`. Merge groups with `hostile_env_relevant=true` also run the Ubuntu job. Manual CI and nightly QA run all ten jobs. The [macOS job matrix](#macos-job-matrix) controls the separate macOS check.

Each environment runs the `hm` runtime test tiers (`unit` and `integration`, skipping `scripts`-only tooling tests), the CLI matrix, and the MCP E2E with a `HOME` that has spaces, non-ASCII characters, and shell metacharacters, `LANG=tr_TR.UTF-8`, and `TZ=Pacific/Chatham`.

Each Windows job runs up to two unit test files at once. Both Windows path modes use four unit shards (`--unit-shard=1/4` through `--unit-shard=4/4`). Only shard 1 runs the CLI matrix and MCP E2E for each mode. To run the second standard Windows shard locally, use `npm run test:hostile -- --unit-shard=2/4`. Omit `--unit-shard` to run all suites.

The long-path leg turns on `LongPathsEnabled` and puts `APPDATA` and `LOCALAPPDATA` past the 260-character `MAX_PATH` limit. The home and `TEMP` stay short, as on a real Windows profile.

## Changed-files fast-path

On pushes to `main`, `changes` and `static-analysis` use `ubuntu-latest` and fetch only the pushed commit. Neither job needs a parent commit on a push. Both jobs must pass for `CI Gate` to pass.

On other events, both jobs use `ubuntu-slim`. The `changes` job fetches the full history (`fetch-depth: 0`). The `static-analysis` job uses `fetch-depth: 2` so the PR installer check can compare `HEAD^1` with `HEAD`.

`ci.yml` never uses top-level `paths:` filters, so `CI Gate` always runs and reports on every `pull_request` and `merge_group`. The `changes` job runs `scripts/ci-changes.mjs` to classify the diff (`git diff --no-renames --name-only -z`) into five boolean outputs:

- `docs_only`: true only on `pull_request` or `merge_group` when the diff is non-empty and every changed file is root-level `*.md`, a Markdown/text/image file under `docs/**`, or a man page under `man/**` (for example `man/hm.1`).
- `code_or_scripts`: true for any non-doc file or whenever the classifier fails closed.
- `hostile_env_relevant`: true for runtime, test, catalog, packaging, installer, launcher, hostile-env, workflow, or unrecognized files (`package.json`, `bin/**`, `src/**`, `test/**`, `catalog/**`, `packaging/**`, `.github/workflows/**`, installer/launcher/hostile scripts under `scripts/**`, and any unlisted file). False only for `docs_only` diffs and explicitly allowlisted static configs, `.d.ts` type declarations, and non-runtime lint/doc-generation scripts.
- `hostile_long_path_relevant`: true when `hostile_env_relevant=true` and the diff touches path, filesystem, backup, symlink, Windows-path, WinGet packaging, or hostile-env files (`src/fs-safe.js`, `src/backup*.js`, `src/*win*.js`, `src/*path*.js`, `scripts/hostile-env-run.mjs`, `scripts/lib/hostile-env.mjs`, `packaging/winget/**`, `.github/workflows/ci.yml`, `.github/workflows/hostile-env.yml`, and matching tests) or fails closed. Controls whether PRs include the four Windows long-path shards (`include_long_path`).
- `workflows`: true when any file under `.github/workflows/**` or `.github/actionlint.yaml` changed.

Fail-closed guarantees:

- Pushes to `main` and manual CI runs always set `docs_only=false`, `hostile_env_relevant=true` and `hostile_long_path_relevant=true`. Pushes skip `test-macos` and the Ubuntu and Windows hostile jobs. Manual CI runs all checks.
- On `merge_group`, if `base_sha` is missing, unavailable locally, or not an ancestor of `HEAD`, `changes` fails closed (`docs_only=false`, `code_or_scripts=true`, `hostile_env_relevant=true`, `hostile_long_path_relevant=true`).
- Empty diffs, malformed paths and unknown files select the runtime and Windows long-path checks where the event permits them. The macOS hostile and installer jobs use a separate Git path check.
- On `docs_only=true` pull requests and merge groups, `static-analysis` still runs Oxlint, Typecheck, and the unified `npm run docs:check` gate (`api:check`, `trust:check`, `man:check`, screenshot freshness, config/narrative/CLI/man/doctor-fixer parity, and all doc contract test suites including env vars, freshness, and TUI keybindings), and `security-lint` still runs its trusted-base Gitleaks scan (skipping only its internal `actionlint` and `zizmor` steps when `workflows=false` and `fail_closed=false`), while `test`, `test-macos`, `test-windows`, `fuzz-monkey-lifecycle`, `ux-invariants`, `hostile-env`, and `coverage-upload` are skipped.
- `CI Gate` rejects invalid or inconsistent classifier outputs and rejects any fast-path skip outside `pull_request` and `merge_group`.

## macOS job matrix

Concurrent PRs share five hosted `macos-latest` runners. An ordinary code PR uses one runner for early feedback. Merge groups skip all three macOS jobs to avoid delays when runners are busy. Pushes to `main` run both heavy suites.

| Event | `macos-latest / Node 26` | Hostile env (macos) | Pre-publish installer E2E (macos-latest) |
| --- | --- | --- | --- |
| Docs-only PR | Skip | Skip | Skip |
| Other code or config PR, draft or ready | Run | Skip | Skip |
| Installer, packaging or hostile script PR, draft or ready | Run | Run | Run |
| `merge_group` | Skip | Skip | Skip |
| Push to `main` | Skip | Run | Run |
| Manual CI | Run | Run | Run |
| Release tag or release dry run | Separate release checks | Run | Run |

On PRs, `static-analysis` compares the merge commit with its first parent. It sets `heavy_macos=true` if either side of a rename or any other change matches these paths:

- `packaging/**`, `bin/**`, `package.json`, `package-lock.json`, `.npmignore` or `.npmrc`.
- Paths under `scripts/` that contain `install`, `pack`, `hostile`, `prepublish`, `brew`, `winget` or `distribution`, plus `scripts/build-*`.
- The tarball fetcher, release notes extractor, CLI matrix, MCP smoke test, MCP coverage helper, JavaScript tokenizer and test tier or concurrency helpers listed in `ci.yml`.
- The `ci.yml`, `hostile-env.yml`, `prepublish-e2e.yml` and `release.yml` workflows.

Git errors fail static analysis. `CI Gate` checks `hostile-env-macos` and `prepublish-e2e` separately. The gate accepts skips for merge groups and for PRs with an explicit `heavy_macos=false`. A missing or invalid PR output fails the gate.

### Installer checks

The Ubuntu and Windows installer jobs (`prepublish-other`) keep their broader PR path check. They run on PRs that change `scripts/**`, `packaging/**`, `bin/**`, `package.json`, `ci.yml`, `prepublish-e2e.yml` or `release.yml`. They also run on pushes to `main` and manual CI runs. Release checks and the nightly schedule run all three platforms.

`npm run test:prepublish` packs the release candidate and checks each way users install it, in a hostile home: `npm install` of the tarball, `install.sh --git` (POSIX), `install.ps1 -Git` (Windows), the Homebrew formula (`brew install`, `test`, `audit`, when `brew` is present), and the Windows `hm.exe` launcher. The installers clone this checkout through a git `insteadOf` rewrite, so the check needs no network and no published tag. The npm wrapper, the `install.sh` wrapper, and `hm.exe` must forward metacharacter arguments such as `$(echo pwned)` and `&echo pwned` unchanged. The `install.ps1` check runs the installed `bin/hm.js`; it does not run the `hm.cmd` shim. Run one check with `npm run test:prepublish -- --check npm-pack`.

## Draft PR gating and release auto-yield

Draft pull requests and Ready pull requests run the same checks on `[opened, synchronize, reopened]`. Each Draft update now uses the same runner capacity as a Ready update. The changed-files classifier still limits jobs for docs-only changes.

Marking a PR Ready (`ready_for_review`) does not restart CI or cancel an active run. A failed or cancelled run still blocks the PR. Rerun it or push a new commit. For Drafts that passed under the old, reduced matrix, push a new commit with the updated workflow before promotion.

The main ruleset requires `CI Gate`, `Dependency Review & Zero-Dep Guard`, and native CodeQL scanning. Merge Queue requests fresh CI and Dependency Review checks on the merge commit via `merge_group: checks_requested`. The separate `pr-ac-gate` job runs on PR events. Its workflow refreshes the PR comment after CI completes. It is not a required queue check.

If `pr-ac-gate` reports `lifecycle=FAIL`, read **Lifecycle checks** in the PR comment. For each linked issue that fails triage:

1. Check the issue's [type, priority, and effort labels](../CONTRIBUTING.md#labels-and-release-notes).
2. Assign an open milestone if the repository has one.
3. Check that `triage: needed` is gone before you update the PR. An issue label change alone does not trigger the PR gate.

**Priority over queued drafts.** These workflows run `yield-draft-ci` on `ubuntu-slim` in parallel with other jobs.

- `ci.yml` runs it for each `merge_group` and for non-draft PRs from `release/*` or `chore/release-*` branches in the same repository.
- `e2e-upgrades.yml` runs it on each manual dispatch, including dry runs.
- `release.yml` runs it for release tags and manual release checks.

Only the yield job gets `actions: write`. CI and manual upgrades use a sparse checkout of [the helper](../scripts/ci-yield-draft-runs.mjs) from `refs/heads/main`. The release workflow uses the event SHA.

The helper targets `queued`, `waiting` or `pending` runs of `ci.yml` that belong only to open, non-release Draft PRs. It checks the run status and each associated PR again before cancellation. API errors produce warnings. The job runs outside `CI Gate`.

## CI failure triage (shadow mode)
When a `ci.yml` run fails, the `failure-triage` job (**CI failure triage (shadow)**) runs [`scripts/ci-failure-triage.mjs`](../scripts/ci-failure-triage.mjs) and gives each failed job one category: `known_flake`, `pre_existing_main`, `infra_runner`, `pr_regression`, `lint_typecheck_ratchet`, or `unclassified`. The job runs after `CI Gate` and the coverage upload, so it also sees the failures of the hostile environment legs that `ci.yml` calls. `hostile-env.yml` has no trigger of its own (`workflow_call` only), so it has no separate triage job.

The job is shadow mode only:

- Its token has `actions: read` and `contents: read` (to sparse-checkout the triage scripts strictly from `refs/heads/main`), and no other permission. It never reruns a job, comments, labels, or changes the CI result. It has `continue-on-error: true`, and it is not part of `CI Gate`.
- It writes a table to the job summary and uploads `triage.json` (artifact `ci-failure-triage`, kept 30 days) with `episode_id`, rule verdict, Jev verdict, `latency_ms`, and token usage (`jev_input_tokens`, `jev_output_tokens`, `jev_est_usd`) for BEFORE/AFTER scoring.
- The script exits `0` on every runtime failure. Only bad arguments exit `2`.

The script classifies each failed job in this order (`Rules++` first, Jev only on misses):

1. **Failed step name (`Rules++` step rules).** A failed lint, typecheck, size-ratchet, trust index, API declaration, man page, actionlint, or zizmor step is `lint_typecheck_ratchet`. A failed `Set up job`, checkout, Node.js setup, or `Enable Windows long paths` step is `infra_runner`. These jobs need no log download.
2. **Normalized log signatures (`Rules++` signature table).** The script downloads the job log with `gh api` (`execFile`, `shell: false`), removes the BOM, CRLF, timestamps, and ANSI escapes, and drops passing-test lines. It keeps the node test runner's `failing tests` section, or each TAP `not ok` block, or the log tail, and puts earlier error lines in front. It redacts tokens, home directories, user names, and host names with `scripts/lib/bug-filer.mjs`, and caps the excerpt at 72,000 characters (about 24k tokens). `LOG_RULES` in [`scripts/lib/ci-triage-core.mjs`](../scripts/lib/ci-triage-core.mjs) then matches runner failures (shutdown, job timeout, full disk, npm network errors, action downloads), known Windows/Hostile env teardown and spawn flakes (Windows `EBUSY`/`EPERM` cleanup, `powershell`/`npm pack` `ETIMEDOUT`, truncated V8 coverage), and lint or typecheck reports. Rules never match a test title, so a passing or failing test named after `EBUSY` does not count as the flake, and ambiguous hangs (`SIGKILL`) or product-code `rename` errors fall through to Jev so real regressions are never labeled flakes. Each known-flake row names its tracking issue.
3. **Jev (`jev-1.14.0`).** Only a job that `Rules++` does not classify goes to TypeSafe's `jev-1.14.0` (`POST https://api.typesafe.ai/v1/systemone`, plain `fetch`, 20 second timeout). The state has the job name, failed steps, event, whether the run is on `main`, whether the same job failed in the latest finished `main` run, and the redacted excerpt. Jev answers a Choice over the five categories and a Noul, `caused_by_pr`. The job takes Jev's category only when its probability is above `0.7`. Otherwise the job stays `unclassified`, and `triage.json` keeps the answer, latency, and token usage for evaluation.

Jev fails open. A missing `TYPESAFE_API_KEY` (for example, on a fork pull request), a timeout, a network error, a non-200 status, or a response that does not match the schema leaves the job `unclassified` with the reason in `triage.json`. The script never prints the key.

Run it locally against a finished run with read access to Actions:

```sh
GH_TOKEN="$(gh auth token)" node scripts/ci-failure-triage.mjs --repo littledog-inds/harness-mgr --run-id <run-id> --out triage.json
```
Without `--summary` and `$GITHUB_STEP_SUMMARY`, the summary goes to stdout.

### Stage-0 baseline, `Rules++` comparison, and keep/kill bar

Stage-0 empirical BEFORE baseline (captured `2026-12-13T16:45Z` across `1,000` `ci.yml` runs over 4.8 days):

- **Run volume:** `526` pass, `237` fail (~344 failed runs/week), `233` cancelled, `4` other/in-progress, `47` reruns (`run_attempt > 1`). Failed runs by event: `pull_request` (`111`), `push: main` (`84`), `merge_group` (`37`), other (`5`).
- **Naive step/job-name rules (`60` sampled failed runs, `296` root failed jobs):** already classify `62.2%` (`184/296`), leaving a `112/296` residual (~642 residual failed jobs/week), dominated by `Hostile env` (`87/112` = 78% of all residuals), `windows-latest / Node 22` shards (`14`), and `Full E2E (windows-latest)` (`11`).
- **Historical human triage minutes:** `unknown` (never fabricate from push-to-push timestamps).

Evaluation protocol:

1. **Ground-truth audit (`κ >= 0.8`):** derive labels from (a) the same normalized signature failing on `main` within 24h (`pre_existing_main`) and (b) the same job outcome on the next commit (`pr_regression` vs `known_flake` / `infra_runner`), tracking cancelled runs to avoid survivorship bias and blind-auditing `50` rows to Cohen's `κ >= 0.8`.
2. **`Rules++` comparison:** invest equivalent engineering effort (~3h of normalized signature rules for top `Hostile env` and Windows failure patterns), tuned on weeks 1 to 2 and evaluated blind on held-out weeks 3 to 4 (temporal split holding out whole defect families).
3. **Baseline and randomized trial:** measure active triage cost (human minutes after seeing the rule result + agent triage tokens) during a 2-week rules-only baseline, then run a 1:1 randomized trial (4 to 6 weeks, ~100 independent PR episodes per arm; retries stay in the same arm via `episode_id`) comparing Arm A (`Rules++` summary) against Arm B (`Rules++` + `jev-1.14.0` residual summary, identical layout).

| Metric | BEFORE | Keep bar (ALL required) | Kill bar (ANY kills Jev) |
| --- | --- | --- | --- |
| Rules-only coverage (`Rules++`) | `62.2%` (naive step rules) | `<85%` (leaves real residual) | `>=85%` (keep `Rules++`, drop Jev) |
| Jev residual coverage (`p > 0.7`) | `0%` | `>=40%` of `Rules++` misses | `<40%` or `Rules++` within 5 pts of `Rules++` + Jev coverage |
| Jev precision lower bound (`95% CI`) | N/A | `>=90%` (`>=50` cases, `0` regressions called flake) | `<90%` lower bound or any regression mislabeled flake |
| Active triage cost (human min + agent tokens) | measured in 2-wk rules-only baseline | `>=25%` drop net of API + upkeep cost (`95% CI > 0`) | `<25%` or CI includes `0` |
| API reliability | N/A | `<=5%` timeout/error rate | `>5%` timeout/error rate |

Never adopt an action that reruns jobs automatically: a blind rerun hides real race bugs. Track Jev spend and latency from `totals.jev_input_tokens`, `totals.jev_output_tokens`, `totals.jev_est_usd`, and `totals.jev_latency_ms` (sum of per-job Jev call latencies across concurrent workers; `totals.latency_ms` is run wall time) in `triage.json` (pilot estimate: ~$0.13 per 100 failed runs at `$0.042` per million input tokens).

## Published npm upgrade and rollback

Nightly QA runs this check on Linux, macOS, and Windows. Before a release, select the candidate branch under **Actions > Nightly QA > Run workflow**. The job installs `harness-mgr@latest` in a temporary npm prefix. It passes the package's `bin/hm.js` to Node on all three platforms. Linux repeats the check with `WSL_DISTRO_NAME` set to exercise WSL detection.

The published release writes state in a temporary home. HEAD reads it, runs `status`, `doctor`, and a rules sync preview, and restores the published backup. The test then reverses the roles in the same home. It checks the config, drift baseline, skill lockfile, dotfiles state, inventory cache, and version cache. Each restore must recover the original config bytes after the test changes the file. [Original matrix #655](https://github.com/littledog-inds/harness-mgr/issues/655) · [Live CI #726](https://github.com/littledog-inds/harness-mgr/issues/726)

To reproduce, set `HM_UPGRADE_MATRIX_PREV_BIN` to the absolute path of the installed release's `bin/hm.js`. Run `node --test test/integration/upgrade-rollback-matrix.test.js`. Without the variable, the suite runs the local fixture tests and skips the live test.

## Discovery upgrade QA


The scheduled run checks harnesses, utilities, MCP servers, language servers, and skill packs.
The local default is `--category harnesses`. Use `--category all` to include all five categories.

Preview a shard offline with `npm run qa:discover-live-upgrade -- --dry-run --category harnesses --only codex,aider --shard 1/2`.

Use a disposable host for live runs. Third-party installers execute code. Each item gets a separate home, package prefix, cache, and working directory.

```sh
npm run qa:discover-live-upgrade -- --only codex,aider --max-age-releases 2 --out ./upgrade-results
```

The runner selects the oldest of up to two prior stable releases in this example. The default is one.
It checks the installed version, Discovery visibility, and the update plan before and after `hm update <id>`.
It also checks each launcher in the sandbox for stale versions.

For npm utilities, the runner checks the installed package name and version first.
If the catalog explicitly lists no command and the package declares no binaries, the runner reports `unpinnable` with reason `package-only-utility`.
Without a command, `hm status` cannot detect the utility for an upgrade.

For MCPs and LSPs, the runner checks the sandbox configuration and package launchers.
The sandbox blocks LSP version probes. For uv language servers, the runner caches the version from `uv pip show` against the launcher signature.
For skill packs, the runner checks public tags with `git ls-remote` if the GitHub tags API returns HTTP 429, a rate-limit 403, or a 5xx error.
The Git check uses the time left in the 30-second lookup limit. If both checks fail, the report includes the HTTP status.
If neither release contains a `SKILL.md` file, the runner reports `unpinnable` with reason `no-skill-manifests`.
If either release contains a `SKILL.md` file, both releases must contain every catalog skill.
The runner compares the catalog skills in both skill directories with the files at each release tag.
If the tags have identical `SKILL.md` files, the runner reports `unpinnable`.

The current CLI has no named MCP or skill update targets.
When `hm update <id> --check` reports `NOT_INSTALLED` for a detected MCP, the runner also checks `hm install <id> --force`.
For skills, it reinstalls from the target tag with the skills CLI. This excludes later edits on the default branch.
A successful reinstall still counts as `failed-outdated-detect`. The issue job tracks this gap as a feature request.

The runner prints JSON. With `--out`, it writes `report.json` and `summary.md` in that directory.
The `coverage` field distinguishes `upgraded`, `failed-downlevel-install`, `failed-outdated-detect`, `failed-upgrade`, `stale-after-upgrade`, and `unpinnable` on live runs.
An `unpinnable` result names the reason for the skip. A registry or lifecycle failure returns exit code 1.

## Fuzz Monkey lifecycle QA

Inspired by Netflix's [Chaos Monkey](https://netflix.github.io/chaosmonkey/), `npm run test:fuzz-monkey:lifecycle` (`scripts/fuzz-monkey-lifecycle-qa.mjs`) runs a seeded random walk of `hm install`, `hm mcp sync`, verify, fault injection, `hm doctor`, `hm doctor --fix`, `hm update`, `hm skills sync`, `hm uninstall`, `hm backup create`, and `hm backup restore` in a throwaway sandbox. It never changes the host and never uses the network.

One seed fixes the whole plan:

- **Environment**: one row of a pairwise covering array over `NO_COLOR`, `TERM=dumb`, `LANG=C`, spaces or Unicode in the sandbox path, a custom npm prefix, a custom `CODEX_HOME`, custom XDG dirs, `HM_OFFLINE=1`, slow package managers, and the targeted harnesses. 20 consecutive seeds cover every pair of values.
- **Items**: a stratified sample of harnesses, MCP servers, skills, LSPs, utilities, and desktop apps. Consecutive seeds step through each catalog list, so 32 consecutive seeds cover every catalog entry.
- **Walk**: the actions and their faults, drawn from separate random streams (`scripts/lib/rng.mjs`), so a new dimension never changes an existing seed's plan.

The runner writes the plan to `plan.json` with its hash before the first step. The same seed always gives the same hash. `npm`, `npx`, `uv`, `pipx`, `cargo`, `go`, `brew`, `winget`, `rustup`, `curl`, and `bash -c` are shims on the sandbox `PATH`. They install working fixture programs: a `--version` CLI, a stdio JSON-RPC MCP server, or an LSP server that answers `initialize`. A seeded fault changes an install: exit 0 without installing, install off `PATH`, exit 1, a partial write, or a slow install. Items whose install would need a real `brew` or `winget` run only as a dry run (`--dry-run`).

After every step, the runner checks:

- Every `hm` exit code is 0, 1, or 2, every `--json` output parses, and no output has a stack trace.
- The host manifest is unchanged: content hash and mtime of the real `~/.claude`, `~/.codex`, `~/.gemini`, and `~/.agents` files, and the real npm global prefix.
- No output names the real home directory, user name, or hostname, or the planted canary token.
- The step matched the model. An install that should work is verified and on `PATH`. A faulted or offline install is not reported as a success. An uninstall removes the command. `hm discover` and the MCP `hm_discover` tool agree with each other and with `PATH`. Installed MCP servers and LSP servers answer their handshakes. Two `hm doctor --json` runs agree. After `hm doctor --fix`, no Tier 1 or 2 finding is left, and a second fix applies nothing. `hm backup restore` brings back the harness configs byte for byte.

`FAULT_ORACLE` (`scripts/lib/fuzz-monkey-oracle.mjs`) injects config damage: truncated JSON, a trailing comma, a BOM, CRLF line endings, an invalid TOML backslash escape, a read-only config, a deleted or off-`PATH` binary, a dangling skill link, a duplicate hook, and a stale backup-store lock. A failing walk is shrunk with delta debugging to the shortest walk that still fails, and written as `tape.json`. Replay it with `--replay <tape.json>`. `KNOWN_GAPS` lists hm gaps that have a tracking issue; the runner reports them as `gap` lines and does not fail on them.

The `fuzz-monkey-lifecycle` job in `ci.yml` runs seeds 1, 2, and 3 on every pull request, merge group, and push to `main`, and `CI Gate` needs it to pass. It also runs one seed equal to the PR number (the run number outside pull requests) that reports without blocking. [`fuzz-monkey-nightly.yml`](../.github/workflows/fuzz-monkey-nightly.yml) runs a new window of 200 seeds every night on ubuntu, macOS, and Windows.

```sh
npm run test:fuzz-monkey:lifecycle -- --seed 7 --steps 20
npm run test:fuzz-monkey:lifecycle -- --seed-range 0:49 --out /tmp/fuzz-monkey
npm run test:fuzz-monkey:lifecycle -- --replay /tmp/fuzz-monkey/seed-7/tape.json
npm run test:fuzz-monkey:lifecycle -- --seed 7 --plan-only --json
```

## Fuzz Monkey downlevel QA

`npm run test:fuzz-monkey:downlevel` (`scripts/fuzz-monkey-downlevel-qa.mjs`) builds on the Fuzz Monkey lifecycle sandbox and shims. Each round takes a fresh seed and builds a new sandbox from scratch:

- **Downlevel seed**: 2 to 6 harnesses (mostly `claude`, `codex`, `opencode`, `hermes`, `gemini`, `cursor`, and `pi`) plus up to 2 utilities, MCP servers, and LSPs, each installed at a random version below the target (`9.8.7`) through the same install command hm would run. hm's version cache says the target is the latest version. Up to 2 skills get 2 or 3 copies at different versions across `~/.agents`, `~/.claude`, `~/.codex`, and `~/.gemini/antigravity`. User rules, a hook, a user skill, and a `keep-me` MCP server in each harness config are planted too.
- **Package-manager profile**: `apt-only` (Linux, no `brew`), `linuxbrew`, `brew` (macOS), `winget-only` and `winget-dev` (Windows), `npm-only`, or `polyglot`. Package managers outside the profile disappear after seeding. When the host still has one in a directory the sandbox `PATH` needs (Node's own directory, `/usr/bin`, `System32`), a stub that exits 127 takes its place, so the round models a present but broken manager and never runs the host copy. hm turns off `apt`, `dnf`, `pacman`, `apk`, and Homebrew (on `PATH` or not) in a sandbox, so a missing manager must lead to a fallback or an honest failure. The `brew` and `linuxbrew` profiles therefore do not exercise real Homebrew installs; they differ from `apt-only` only in which other managers exist.
- **Walk**: batch updates (`hm update --all`), one-at-a-time updates (`hm update <id>` for each seeded harness in a shuffled order), or both, mixed with `hm status`, `hm discover`, `hm doctor`, `hm doctor --fix`, `hm skills sync --all`, `hm install`, `hm install --force` (the update path for utilities, MCP servers, and LSPs), `hm uninstall`, `hm backup create`, and undo (`hm backup restore` of the latest snapshot; hm has no `undo` command).

After every step the runner checks the Fuzz Monkey lifecycle invariants (exit codes, valid JSON, no stack traces, no leaks, host unchanged), plus:

- An update hm reports as successful moved the harness from its seeded version to the target, not a no-op, a wrong version, or a lost install. The harness stays on `PATH` with no new shadowed copy. `hm update --all` skips no outdated harness. A reported failure did not secretly succeed.
- A reinstalled or installed command is on `PATH` once and answers `--version` with the target.
- User files are byte-identical, and the `keep-me` MCP server is still in the Claude, Codex, and Gemini configs.
- An update of a harness whose configs exist (Claude, Codex, Gemini), and an install that changed a harness config, recorded a #259 pre-mutation snapshot.
- After `hm skills sync --all`, every copy of a drifted skill matches the highest version.

Only items the round seeded or installed itself are uninstalled or force-reinstalled for real; any other item gets a `--dry-run`. If `hm status` sees an installed harness outside the sandbox, the update step is not run and the round fails with `host-harness-visible`. When no planned harness can be seeded on a platform, the round seeds the first seedable of `codex`, `gemini`, and `pi` instead.

At the end of every round, pass or fail, the runner stops every child process and deletes the sandbox. A leftover sandbox fails the round. A failing walk is shrunk into `tape.json`, and the round writes `failures.json` with redacted details. `--rounds infinite` runs rounds until Ctrl+C; the first Ctrl+C finishes and tears down the current round, and a second one deletes the sandbox and exits.

`--file-bugs` files GitHub issues for the failures. A failure's fingerprint hashes the invariant id, item kind, command, normalized error text, and platform; its family key is the same hash without the platform. For each family, the filer looks for an open issue that carries the family marker. If none exists, it files a `type: bug`, `triage: needed` issue assigned to the owner, with the OS, seed, replay command, shrunk steps, and redacted diagnostics, at most 3 new issues per run (`--max-issues`). If one exists, it comments only when this platform's fingerprint is not on the issue yet. Bodies go to `gh` on stdin. Tokens, home and sandbox paths, the user name, and the hostname are redacted. `--dry-run-bugs` prints the payloads and posts nothing.

[`fuzz-monkey-downlevel.yml`](../.github/workflows/fuzz-monkey-downlevel.yml) runs 6 rounds per leg every hour (:17) on ubuntu, macOS, Windows, and a `node:26-bookworm-slim` container with the `apt-only` profile. Each leg uploads its tapes, failure records, and redacted `ledger.jsonl` records. The `file-bugs` job files deduplicated issues from all legs at once (`issues: write` scoped strictly to that job), and `publish-ledger` (bound to `environment: qa-ledger`) appends sanitized ledger batches and replay tapes into private `littledog-inds/hm-qa` and regenerates its static dashboard when `QA_HISTORY_TOKEN` is set (no-op when absent). For dedicated local workstations (such as a Mac Studio), [`runners/fuzz-monkey-continuous.sh`](../runners/fuzz-monkey-continuous.sh) runs continuous `--rounds infinite` or periodic publishing batches.

Inspect a local clone of `hm-qa` or any fetched ledger directory with `npm run qa:history`:

```sh
npm run test:fuzz-monkey:downlevel -- --seed 7 --steps 20
npm run test:fuzz-monkey:downlevel -- --rounds infinite --out /tmp/downlevel
npm run test:fuzz-monkey:downlevel -- --rounds 20 --profile npm-only --file-bugs --dry-run-bugs
npm run test:fuzz-monkey:downlevel -- --replay /tmp/downlevel/seed-7/tape.json
npm run test:fuzz-monkey:downlevel -- --file-bugs-from ./artifacts --dry-run-bugs
npm run qa:history -- --dir ../hm-qa --heatmap --errors
npm run qa:history -- --dir ../hm-qa --os linux --failed --since 7d --expand
```

### Fuzz Monkey replay-tape deduplication (standalone advisory POC)

[`scripts/fuzz-monkey-dedupe.mjs`](../scripts/fuzz-monkey-dedupe.mjs) (with pure helpers in [`scripts/lib/fuzz-monkey-dedupe-core.mjs`](../scripts/lib/fuzz-monkey-dedupe-core.mjs)) is a standalone, zero-dependency advisory tool for cross-OS Fuzz Monkey and legacy chaos failure tapes (`#843`). It is **not** wired into CI workflows yet.

1. **Exact grouping first (`--baseline`).** Reads replay tapes without following symlinks and groups them by exact `(violationId, failingAction, normalizedError)`. Reports baseline opportunity counts (total tapes, exact groups, collapsed tapes, residual cross-group pairs) before calling any model.
2. **Jev `Noul` on residual pairs only.** For remaining exact-group pairs (capped by `--max-pairs`), sends redacted OS, violation details, and shrunk action sequences via plain Node `fetch` to pinned `jev-1.14.0` (`POST https://api.typesafe.ai/v1/systemone`, 5s timeout, strict finite `[0, 1]` check) with a single `Noul` question (`investigate_together`: whether one worker should investigate both failures together). Complete-linkage clustering prevents transitive merges of unrelated defects.
3. **Fail-open, non-destructive.** Missing `TYPESAFE_API_KEY`, timeouts, network errors, non-200 responses, or invalid payloads leave tapes separate, never drop any replay tape, and exit `0` (only CLI usage errors exit `2`). Reports write atomically with mode `0600`.
4. **Local blind evaluation & adoption gate (`--eval`).** Before any CI wiring, evaluate locally against blind-labeled tape pairs. Adopt Jev suggestions only if duplicate suggestions hit `>=95%` precision with `0` distinct defects wrongly merged (hard stop) and cut post-exact triage work by `>=25%` over exact grouping alone.

Baseline snapshot across retained scheduled artifacts (captured 2026-12-15 across `fuzz-monkey-nightly.yml` run `49458639825` on `darwin`/`linux`/`win32` plus `downlevel-chaos-win32` run `49117680094`): 75 failing tapes collapse to 22 exact groups (53 collapsed, 70.67% exact reduction; 7 cross-OS exact groups; 231 residual group pairs, including 13 per-item `lsp-*` `install-failed` groups and 3 cross-OS path-truncated `uninstall-failed` groups). Stage-0 status remains deferred pending 30 days of scheduled runs and blind-holdout verification against the adoption gate.

```sh
node scripts/fuzz-monkey-dedupe.mjs --baseline --input ./downloaded-artifacts --out dedupe-baseline.json
TYPESAFE_API_KEY=... node scripts/fuzz-monkey-dedupe.mjs --input ./downloaded-artifacts --out dedupe-advisory.json
node scripts/fuzz-monkey-dedupe.mjs --eval test/fixtures/fuzz-monkey-dedupe-843/blind-eval-labels.json --json
```

`npm run lint` and `npm run typecheck` skip Oxlint or `tsc` checks when those tools are not installed. CI requires them; set `HM_REQUIRE_OXLINT=1` and `HM_REQUIRE_TSC=1` to do the same locally.

`npm run lint` also runs `actionlint` and `zizmor --offline` on `.github/workflows/` when both are on `PATH` outside the repository, so workflow findings show up before you push. It prints `SKIP` for a missing tool. Set `HM_REQUIRE_WORKFLOW_LINT=1` (or pass `--require-workflow-lint`) to fail instead, or `SKIP_WORKFLOW_LINT=1` (`--skip-workflow-lint`) to turn the step off. In CI, `security-lint` inside `CI Gate` always enforces `actionlint`, `zizmor`, and trusted-base `gitleaks` on every pull request and merge group.

The `codeql` lint step scans `bin/`, `src/`, `scripts/`, and `test/` for four CodeQL JavaScript alerts that kept failing pull requests. It uses no dependencies and follows the CodeQL query logic:

- `file-system-race` (`js/file-system-race`): an `exists`, `access`, `stat`, `lstat`, or `open` check, then `readFile`, `writeFile`, `appendFile`, or `open` on the same path in code the check dominates. A read after an exists check is allowed, as in CodeQL. An exists check that guards an `unlink` or `rm` of the same path is also reported.
- `incomplete-escaping` (`js/incomplete-sanitization`): a global replace that inserts backslash escapes but does not escape backslashes, or a non-global replace of a metacharacter, a URL escape, or `..`.
- `unanchored-alternation` (`js/regex/missing-regexp-anchor`): `^` on only the first alternative or `$` on only the last, as in `/^a|b/`.
- `nested-quantifier` (`js/polynomial-redos`, `js/redos`): a repeated group whose body is one repeated term plus optional terms, as in `/(a+)+/` or `/(\w+\s?)*/`.

To keep a deliberate hit, add `// hm-lint-ignore[<rule-id>] <reason>` at the end of the line, or on a comment-only line directly above it. The reason is required.

## Upstream harness acceptance

[`upstream-harness-acceptance.yml`](../.github/workflows/upstream-harness-acceptance.yml) runs `npm run test:e2e:upstream -- --install` (`scripts/upstream-harness-acceptance.mjs`) on ubuntu, macOS, and Windows. The script installs the latest `@anthropic-ai/claude-code`, `@openai/codex`, `@google/gemini-cli`, and `opencode-ai` into a throwaway sandbox (its own `HOME`, `CODEX_HOME`, XDG dirs, npm prefix, and an allowlisted environment with no credentials). npm runs with `--ignore-scripts`; the script then runs only the `node <file>` postinstall of Claude Code and OpenCode, which places their native binaries. It starts every harness without a shell: a Node bin runs under the current Node, a native bin runs directly.

In the sandbox, `hm` writes the configs:

1. `hm doctor --fix mcp-windows --yes` escapes the unescaped Windows backslashes in a seeded `~/.codex/config.toml`.
2. `hm install mcp-context7 --harnesses claude,codex,gemini,opencode --yes` adds a server to each user config (a loopback registry serves the fixture package, as in `test:e2e:lifecycle`). On Windows, `hm` must report each harness `unsupported` (npm `.cmd` shim).
3. `hm mcp sync --targets claude,codex,gemini,opencode --yes` writes a stdio server with `${VAR}` env references and an HTTP server with a bearer header reference to each project config.

Then each real harness lists its MCP servers. These commands work without a login; the report records it per command:

| Harness | Command | Scope |
| --- | --- | --- |
| Claude Code | `claude mcp list` | `~/.claude.json` and the project `.mcp.json` |
| Codex CLI | `codex mcp list --json` | `CODEX_HOME=~/.codex`, then `CODEX_HOME=<project>/.codex`, because Codex loads a project `.codex/config.toml` only for trusted projects |
| Gemini CLI | `gemini mcp list` | `~/.gemini/settings.json` and the project `.gemini/settings.json` |
| OpenCode | `opencode mcp list` | `~/.config/opencode/opencode.json` and the project `opencode.json` |

The run fails when a list command exits non-zero, prints a config error (Claude `[Error]` or `Skipped — invalid`, Gemini `Invalid configuration in`, OpenCode `Configuration is invalid`), asks for a login, times out, leaves out a server, or shows a server without its command, URL, or env reference (Codex JSON must keep `env_vars` and `bearer_token_env_var`). Before `hm` writes anything, each harness must list the seeded server, and Codex must reject the seeded invalid TOML, which proves the gate fails on a rejected config. The run also fails when a config holds the planted secret, a host harness config changes, or `hm` output names the real home directory, user name, or hostname.

The run has a 20-minute budget (the job timeout is 25 minutes); a step that hangs fails its check. The host check compares only the MCP section of each host harness config, because a running harness rewrites its other keys. The job writes a Markdown table to the run summary and uploads the JSON report (`upstream-acceptance-<os>`). To run it locally, use `npm run test:e2e:upstream` (installs the harnesses, needs the network), `npm run test:e2e:upstream -- --harness-prefix <npm-prefix>` (harness packages already installed under that prefix), or `npm run test:e2e:upstream -- --from-path` (harness executables on `PATH`; configs still stay in the sandbox). `--only codex,gemini` limits the harnesses.

## Code coverage upload
The single `test` job (`ubuntu-latest / Node 26`) runs `npm run test:coverage -- --cobertura coverage/cobertura.xml` on same-repo pull requests, pushes to `main`, and manual runs (eliminating a duplicate full Ubuntu test run). `scripts/check-coverage.mjs` converts Node's LCOV output to Cobertura XML with no dependencies and writes `coverage/cobertura.xml` before checking coverage thresholds. The `coverage-upload` job downloads the `cobertura-coverage` artifact and sends it to GitHub Code Quality with [`actions/upload-code-coverage`](https://github.com/actions/upload-code-coverage), pinned to a commit SHA, with `language: JavaScript` and `label: code-coverage/node-test`.

- Only `coverage-upload` has `code-quality: write`, and it runs no repository code.
- `test` runs once on the default checkout (the PR merge commit on pull requests, or `github.sha` on `main`), enforcing both unit tests and coverage thresholds while producing the Cobertura report.
- Fork pull requests, merge groups, and `test-macos` skip Cobertura generation and upload.
- Publishing is best-effort: `coverage-upload` is not part of `CI Gate`, so it never blocks a merge. A threshold failure still saves and publishes the report.
- `coverage/` is git-ignored.
- Prerequisite: [GitHub Code Quality must be enabled](https://docs.github.com/en/code-security/how-tos/maintain-quality-code/enable-code-quality) in **Settings > Code quality** (under **Security**). It is a [paid product](https://docs.github.com/en/billing/concepts/product-billing/github-code-quality), billed per active committer, plus Actions minutes and AI credits. Until it is enabled, the upload gets HTTP 403 `Code quality is not enabled for this repository`.
- A green `coverage-upload` job does not prove that the upload worked, because of `fail-on-error: false`. Check the job's annotations. `gh api repos/littledog-inds/harness-mgr/code-quality/setup --jq .state` prints `not-configured` while the feature is off.

## Workflow security and lint
- Pin every action to a full commit SHA with the version in a comment, for example `uses: actions/checkout@<40-hex SHA> # v7.0.1`. `test/security/ci-supply-chain.test.js` enforces this. Renovate updates both parts (see [Dependency updates](#dependency-updates)).
- Every `actions/checkout` step sets `persist-credentials: false`.
- Fix a zizmor finding when you can. To accept one, add `# zizmor: ignore[rule] reason` on the line zizmor reports. For a finding inside a `run: |` script, put the comment on the `run: |` line.
- actionlint ignores live in `.github/actionlint.yaml`. They cover only permission scopes that actionlint does not know yet.
- Scorecard results stay in the repository's **Security** tab (`publish_results: false`), so there is no public score or badge.
- `ci.yml` runs `security-lint` (`actionlint`, `zizmor`, and trusted-base `gitleaks`) as an always-reporting job required by `CI Gate` on every pull request, merge group, and push to `main`. Workflow path filters live inside the `actionlint` and `zizmor` steps so `security-lint` never skips on unrelated PRs, while `gitleaks` always evaluates commits and raw/UTF-16 blobs against the trusted base commit's `.gitleaks.toml`, `.gitleaksignore`, and `.gitattributes`. `secrets.yml` (`pull_request_target`) stays active for fork-PR defense-in-depth, and `zizmor.yml` continues uploading SARIF to Code Scanning.

## Dependency updates
[Mend Renovate](https://github.com/apps/renovate), installed on the `littledog-inds` organization, opens all version update pull requests. [`renovate.json`](../renovate.json) extends the shared preset in [`littledog-inds/.github`](https://github.com/littledog-inds/.github/blob/main/default.json), which sets the Monday schedule, pull request limits, grouping, SHA pinning, and the container image tags in `distro-pkg-matrix.yml`.

This repository adds these rules:

| Update | Handling |
| --- | --- |
| Minor or patch release of `actions/checkout` or `actions/setup-node` | Proposed 7 days after release; auto-merges |
| Any other action release, including every major | Proposed 7 days after release; review and merge by hand |
| New commit without a new version, including `littledog-inds/.github` reusable workflows | Separate pull request; review by hand |
| zizmor version | No 7-day wait, because `ghcr.io` gives no release dates; review and merge by hand |
| Node.js major | Opened only after you tick it in the Dependency Dashboard issue |
| Container image tag | Review and merge by hand |

Only the actions that the required checks run can auto-merge. The others run on releases, schedules, issue events, or non-required checks, so a green pull request does not test them.

Auto-merge uses GitHub's own auto-merge, so each pull request passes the required checks and goes through the merge queue under the `Protect main` ruleset. Renovate rebases a pull request only when it conflicts.

Dependabot no longer opens version updates. Dependabot security alerts and security update pull requests stay on in the repository settings, and `vulnerabilityAlerts` is off in `renovate.json` so that each fix gets one pull request. Merge those by hand. GitHub does not create alerts for SHA-pinned actions, so an action security fix normally arrives as a weekly Renovate update. Dependency Review still runs on every pull request.

Renovate does not track these, so update them by hand: the Node.js lists in the `ci.yml` matrix, the `archlinux:latest` rolling image (`debian:bookworm-slim` receives digest updates via `renovate.json`), and the Gitleaks, actionlint, WingetCreate, Oxlint, TypeScript, and Codex CLI versions pinned in workflow `env:` values and `run:` scripts.

After you change `renovate.json`, check it with `npx --yes --package renovate renovate-config-validator --strict`. This needs a Node.js version that the current Renovate release supports.

## Link check

`link-check.yml` runs [lychee](https://github.com/lycheeverse/lychee) to find dead links and removed repositories, and runs `HM_LIVE_UPSTREAM=1 node --test test/ecosystem/skill-context7-selector.test.js` in the `upstream-skill-selectors` job to guard `skill-context7`'s upstream selector in `upstash/context7` against renames. It does not run on pull requests, so another site's outage never blocks a merge. It does not report a repository that is archived but still online, or one that moved and redirects.

- A broken link fails the run. The run's job summary lists each one.
- Fix or remove the link. For a false positive, add a regex to `exclude` in [`.lychee.toml`](../.lychee.toml) with a comment that gives the reason.
- `.lychee.toml` also sets timeouts and retries, and accepts `429` so that rate limiting does not fail the run.
- Run it before a release: `gh workflow run link-check.yml --ref main`.

## Documentation, JSDoc, and screenshot freshness gates

Contract tests and release checks keep user-facing docs, JSDoc references, and TUI screenshots in sync with the code:

- **Environment variables (`test/unit/docs-env-vars.test.js`):** Every user-facing `HM_*` environment variable in `bin/` and `src/` (excluding a reason-documented internal IPC allowlist) must appear in the `## Environment variables and precedence` table of [`docs/configuration.md`](./configuration.md), and every documented `HM_*` variable must still exist in code.
- **TUI keybindings (`test/tui/docs-tui-keybindings.test.js`):** TUI keypress handlers (`src/tui/keypress/*.js`), `SKILL_DRIFT_OPTIONS`, and the `?` Help overlay (`buildHelpOverlay()`) must match [`docs/tui-guide.md`](./tui-guide.md).
- **JSDoc and API doc links (`npm run api:check`, `scripts/lib/jsdoc-links.mjs`):** Validates `{@link ...}`, `@see ...`, and `import('...').Type` symbol and file references across `src/api.js`, `src/json-contracts.js`, `src/types.js`, and `types/*.d.ts`, plus all relative links, heading anchors, and URLs in [`docs/api.md`](./api.md).
- **Frozen cross-release contract baselines (`npm run contracts:check`, included in `npm run api:check`, `scripts/check-contracts.mjs`):** Compares live CLI `--json` schemas, `hm mcp-server` tool input/output schemas, and `src/api.js` / `src/json-contracts.js` ESM exports against committed previous-minor/major snapshots under `scripts/contracts/v*.json`. Fails CI on backwards-incompatible removals, renames, or type/bound breaks within a major version while allowing additive changes. Run `npm run contracts:freeze` when cutting a release to record a new snapshot.
- **Deterministic TUI screenshot freshness (`npm run release:check`, `scripts/capture-screenshot.mjs`):** `node scripts/capture-screenshot.mjs` renders all `docs/images/screenshot-*.png` assets and writes an OS/font-independent sidecar (`docs/images/.screenshots-meta.json`) recording `{ version, ansiSha256 }` for the deterministic ANSI frames. Both `npm run release:check` and `npm test` fail if any screenshot is missing or corrupt, if an untracked `screenshot-*.png` exists, if the sidecar version differs from `package.json`, or if the rendered ANSI hashes diverge.
- **Narrative-doc version and dynamic-count tripwires (`npm run release:check`, `scripts/lib/narrative-freshness.mjs`):** Flags stale previous-version strings outside `CHANGELOG.md`, verifies current-version pins in `docs/install.md`, `packaging/winget/README.md`, and `ROADMAP.md`, and checks reported dynamic counts (catalog entries, harnesses, companion desktop apps, built-in themes, workflows, and CLI commands) against live repository data.

## Security alerts monitor
`security-alerts-monitor.yml` calls `littledog-inds/.github`'s SHA-pinned `security-alerts-monitor-reusable.yml` (`v1.2.2`, running `scripts/security-alerts-monitor.mjs` from `littledog-inds/.github` at `236fc311fa15b9266bb4808128b590b7fdc03923`), which counts open code scanning alerts on `main`, open Dependabot alerts (medium severity or higher), and all open secret scanning alerts (querying both default provider patterns and explicit generic/non-provider `secret_type` patterns, deduplicated by alert number).

- If any count is above 0, it creates or updates one issue marked `<!-- security-alerts-monitor -->`, labeled `type: chore`, `priority: P1`, and `area: cli`, assigned to the repository owner, and tries to pin it. Only an issue created by `github-actions[bot]` counts.
- When every count is 0, it closes that issue with a comment.
- The issue lists counts and Security tab links only, because the repository is public.
- `GITHUB_TOKEN` cannot read secret scanning alerts, so without an extra token that source shows as "not checked". To include it:
  1. In **Settings > Environments**, open `security-monitor` and limit its deployment branches to `main`.
  2. Create a fine-grained token with read access to **Secret scanning alerts**. Save it as `SECURITY_ALERTS_TOKEN` in that environment. Do not save it at repository level, where the workflows of every branch can read it.
- A source that returns 403 or 404 is skipped. If it had open alerts at the last successful check, the issue stays open. Rate limits, other errors, and a run that can read no source fail the workflow without changing issues.

## Environment-scoped secrets

Publishing and scheduled automation credentials live in GitHub Environments, not in repository-level secrets. A repository-level secret is readable by the workflows of every branch. An environment secret is readable only by a job that names the environment and passes the deployment rule.

| Environment | Deployment rule | Secrets | Bound jobs |
|---|---|---|---|
| `release` | Selected tags: `v*` | `HOMEBREW_TAP_TOKEN`, `WINGET_GITHUB_TOKEN`, `NPM_TOKEN` (if used) | `release`, `homebrew-bump`, and `winget-publish` in `release.yml`, and the `release` scope of `verify-secrets.yml` |
| `qa-ledger` | Selected branches: `main` | `QA_HISTORY_TOKEN` | `publish-ledger` in `fuzz-monkey-downlevel.yml` and `fuzz-monkey-nightly.yml` (pushing to `littledog-inds/hm-qa`), and the `qa-ledger` scope of `verify-secrets.yml` |
| `refresh-registry` | Selected branches: `main` | `OPENAI_API_KEY`, `REFRESH_PR_TOKEN` | `refresh-registry` in `refresh-registry.yml` |

A QA ledger push job must set `environment: qa-ledger`. A job that uses `QA_HISTORY_TOKEN` without it gets an empty value.

A manual `release.yml` run from a branch cannot enter `release`, because the deployment rule allows only `v*` tags.

### Set up

1. In **Settings > Environments**, create `release`. Under **Deployment branches and tags**, select **Selected branches and tags** and add the tag rule `v*`.
2. Create `qa-ledger`. Add the branch rule `main`.
3. Save each secret in its environment. Type the value at the prompt, so it stays out of shell history:
   - `gh secret set HOMEBREW_TAP_TOKEN --env release --repo littledog-inds/harness-mgr`
   - `gh secret set WINGET_GITHUB_TOKEN --env release --repo littledog-inds/harness-mgr`
   - `gh secret set QA_HISTORY_TOKEN --env qa-ledger --repo littledog-inds/harness-mgr`
4. Check the `release` secrets with a tag ref: `gh workflow run verify-secrets.yml --ref <tag> -f scope=release`.
5. Check the QA secret: `gh workflow run verify-secrets.yml --ref main -f scope=qa-ledger`.
6. Delete the repository-level copies: `gh secret delete <NAME> --repo littledog-inds/harness-mgr`. An environment secret hides a repository secret of the same name, so a repository copy can hide a missing environment secret. Rerun both checks after the delete. An environment that lacks its secret then fails with `Required secret is missing.`

### npm Trusted Publishing

`NPM_TRUSTED_PUBLISHER=true` selects tokenless npm publishing. On npmjs.com, open the package settings, then **Trusted Publisher**. Enter the repository, the workflow file `release.yml`, and the environment name `release`. The `release` job sets `environment: release`, so the OIDC claim carries that name. An empty environment field on npmjs.com accepts any environment, but set it so that only the protected environment can publish.

## Branch protection

The `Protect main` ruleset requires a pull request, routes merges through GitHub Merge Queue (`HEADGREEN`, squash merge, up to 5 entries per batch), blocks force pushes and deletion, and enforces native `code_scanning` (CodeQL) and `code_quality` rules alongside these required status checks:

| Required check | Source |
| --- | --- |
| `CI Gate` | `ci.yml` (`pull_request` and `merge_group`) |
| `Dependency Review & Zero-Dep Guard` | `dependency-review.yml` (`pull_request` and `merge_group`) |

Branch protection requires `CI Gate`. The gate checks job results on every CI run.

| Jobs | When the gate accepts a skipped result |
| --- | --- |
| `changes`, `static-analysis`, `security-lint` | Never |
| `test` (ubuntu / Node 26), `fuzz-monkey-lifecycle`, `ux-invariants` | Pull requests and merge groups when `changes` reports `docs_only=true` |
| `test-windows` (Windows / Node 26, 4 shards) | Pull requests and merge groups when `changes` reports `docs_only=true` |
| `test-macos` (macOS / Node 26) | Merge groups, pushes to `main`, or pull requests when `changes` reports `docs_only=true` |
| `hostile-env` (Ubuntu and Windows) | Pushes to `main`, or pull requests and merge groups when `changes` reports `docs_only=true` or `hostile_env_relevant=false` |
| `hostile-env-macos`, `prepublish-e2e` (macOS) | Merge groups and PRs with `heavy_macos=false` |
| `prepublish-other` (Ubuntu and Windows) | Merge groups and PRs with `installer_changed=false` |

A failure, cancellation, or missing result fails the gate. Add each new required job to the gate's `needs` list and result checks. The coverage publishing job `coverage-upload` and the `yield-draft-ci` job run outside the gate.

`refresh-registry.yml` verifies that `main` enforces the `Protect main` ruleset guards (squash `merge_queue`, native `CodeQL` `code_scanning`, `CI Gate`, and `Dependency Review & Zero-Dep Guard` via `scripts/verify-main-ruleset.mjs`) before enabling server-side squash auto-merge.

### Tag protection

The organization-level `Org: Restrict release tag creation` ruleset restricts creation of `refs/tags/v*` tags across `littledog-inds`. Only Organization Admin and maintainer release identities can bypass it. This sits on top of immutable GitHub Releases and zero-bypass tag rulesets that block deleting, updating, or force-pushing release tags.

### Companion repository rulesets

Companion repositories in `littledog-inds` protect `main` with pull-request rulesets:

- **`littledog-inds/.github`:** requires pull requests to `main` passing `actionlint`, `zizmor`, and repository script tests before merge.
- **`littledog-inds/homebrew-tap`:** requires pull requests to `main` passing `Formula validation` (`ruby -c`, `brew audit --strict`, `brew install`, `brew test`), `actionlint`, and `zizmor` before merge.

`release.yml` opens `bump/harness-mgr-v<version>` pull requests against `littledog-inds/homebrew-tap` and enables `--auto --squash --delete-branch` so formula validation runs before merge. Cross-repo automation tokens such as `HOMEBREW_TAP_TOKEN` need both `Contents: Read and write` and `Pull requests: Read and write`. Once an org-scoped GitHub App is configured, replace long-lived PATs with short-lived, scoped installation tokens from `actions/create-github-app-token`.

## Node.js support

`v3.0.0` requires Node.js `>= 26.0.0`. Starting with `v2.17.1`, `hm` v2 requires Node.js `>= 22.0.0`. Only `v2.16.2` and earlier support Node.js 20.

Nightly QA runs these tests on Node.js 26.

- `node-compat` runs `npm run test:coverage` on Ubuntu and macOS.
- `node-compat-windows` runs four parallel Windows shards without V8 coverage. Each shard runs up to two test files at once. To run the first shard locally, use `node --test --test-shard=1/4 --test-concurrency=2`.

The separate nightly `windows-coverage` job runs the full suite on Node.js 26 and enforces per-module coverage thresholds.

| Workflow | Trigger | OS matrix | Node.js versions | Suites |
| --- | --- | --- | --- | --- |
| `ci.yml` | Pull request, merge group, push to `main`, manual | ubuntu, macOS (see [matrix](#macos-job-matrix)), Windows (4 shards; PR, merge group, `main`, manual) | 26 (Active LTS) | `static-analysis`, `security-lint`, unit + coverage / Windows shards, `fuzz-monkey-lifecycle`, `ux-invariants`, `hostile-env`, `hostile-env-macos`, `prepublish-e2e`, `prepublish-other` |
| `nightly-qa.yml` | Daily 05:17 UTC, manual | ubuntu, macOS, Windows | 26 (`node-compat`, `node-compat-windows`, `upgrade-rollback`, `full-e2e`, `hostile-env`, `qa-scripts`, `windows-coverage`, `flake-detector`) | Ubuntu and macOS coverage, 4 Windows shards, 3-OS `full-e2e`, hostile env, UX/fleet/soak QA, Windows module floors, 5x flake detector |
| `release.yml` | Tag `v*.*.*`, manual dry run on `main` | ubuntu, macOS, Windows | 26 (`live-e2e`, `hostile-env-macos`, `prepublish-e2e`, `validate`, `build-windows-launchers`, `release`) | Ubuntu coverage, 3-OS `live-e2e`, 3-OS `prepublish-e2e`, release checks, npm Trusted Publishing (npm >= 11.5.1) |

On older Node.js versions, `hm` exits with code 1 before it reads configuration or writes to the cache.

## Release pipeline

### Before you tag

1. Run `npm run release:check -- --check-advisories --check-alerts` for the candidate version on `main`.
2. Record the reviewed version in `RELEASE_ACK_ADVISORIES_VERSION` and `RELEASE_VERIFIED_ALERTS_VERSION`. See the [security alerts gate](#release-security-alerts-gate) for alert acknowledgments.
3. Run `gh workflow run release.yml --ref main -f dry_run=true`.
4. Open that run in Actions. Wait for advisory sign-off, the ARM64 Linux gate, release checks, the Windows launcher build, macOS hostile tests, 3-OS live E2E, and all three installer jobs to pass.
5. Run `gh workflow run e2e-upgrades.yml --ref main -f dry_run=false` for live upgrades on Ubuntu, macOS, and Windows.
6. Tag only after both workflows pass on the same commit. If the candidate changes, repeat both checks on the new commit.

### Tag workflow

1. **Advisory sign-off and Draft-CI yield.** `advisory-gate` checks the candidate version against the repository variable `RELEASE_ACK_ADVISORIES_VERSION` (dry runs read `package.json`; tag runs read the tag). In parallel, `yield-draft-ci` cancels queued Draft-PR runs of `ci.yml` so release macOS legs do not wait behind Draft PRs.
2. **Pre-publish checks.** After sign-off, `release` waits for the ARM64 Linux gate, Windows launcher checks, macOS hostile tests, three-OS live and installer E2E suites, and `validate`.
3. **Release.** On a tag, the release job checks the tag against the commit and `package.json`, packs and smoke-tests the artifacts, attests provenance, creates the GitHub Release, publishes to npm, and closes the matching milestone if it has no open issues.
4. **Post-release verify.** `post-release-verify` checks fresh installs and upgrades from the previous tag on Ubuntu, macOS, and Windows. In parallel, `winget-verify` checks the Windows portable ZIP and renders the WinGet manifests. It runs `winget validate`, `winget install --manifest`, and `winget uninstall`. Only `release` and `winget-verify` gate `winget-publish`. Homebrew still waits for both verification jobs.
5. **WinGet and Homebrew.** For non-prerelease tags, submits the WinGet manifest PR and updates `littledog-inds/homebrew-tap` via `homebrew-bump`, which pushes `Formula/harness-mgr.rb` to `bump/harness-mgr-v<version>`, opens (or updates) a pull request via `gh pr create`, and requests auto-merge (`--auto --squash --delete-branch`). During token migration, if `gh pr create` fails (for example, when `HOMEBREW_TAP_TOKEN` lacks `Pull requests: Read and write`), `homebrew-bump` logs a warning and falls back to pushing the tap's default branch directly. Each job is skipped when its token (`WINGET_GITHUB_TOKEN`, `HOMEBREW_TAP_TOKEN`) is not set.
6. **Homebrew verify.** After `homebrew-bump`, `homebrew-verify` on macOS runs `brew install --formula` for a formula generated from the released tarball, then for `littledog-inds/tap/harness-mgr`, with `brew test`, `hm --version`, `hm doctor --json`, and `brew uninstall`. The live tap step only warns when the tap still has an older version (for example, when `HOMEBREW_TAP_TOKEN` is not set or while the bump PR awaits merge checks).

### Release notes and PR label sync

[`.github/release.yml`](../.github/release.yml) groups merged pull requests in GitHub Release notes by label (`type: feature`, `type: bug`, `type: perf`, `accessibility`, `type: docs`, and `type: tooling` / `type: chore`) and excludes `ignore-for-release`, `outcome: duplicate`, `outcome: negative result`, `outcome: wontfix`, `dependabot[bot]`, and `renovate[bot]`.

To keep merged PRs out of the fallback `Other Changes` bucket, `pr-milestone-sync.yml` copies the milestone and category labels (`type:*`, `area:*`, `priority:*`, `accessibility`) from linked same-repo `Closes #N` / `Fixes #N` / `Resolves #N` issues onto same-repo PRs. It never overwrites a manually set milestone, `type:*`, or `priority:*` label, never copies issue lifecycle labels (`triage: needed`, `status:*`, `outcome:*`, `effort:*`, `owner request`), and never checks out PR code.

## Distribution install checks

[`verify-distribution.yml`](../.github/workflows/verify-distribution.yml) installs `harness-mgr` the way users do and fails when a channel does not install, run, or uninstall cleanly. It runs weekly (Mondays 06:43 UTC) and on demand:

```sh
gh workflow run verify-distribution.yml -f version=latest -f mode=both
```

`version` is `latest` or a published `X.Y.Z`. `mode` is `published` (the registry, the tap, and the GitHub Release assets), `packed` (`npm pack` of the checked-out commit), or `both`. The jobs are:

- **npm** on ubuntu, macOS, and Windows: `npm install -g harness-mgr@<version>` and `npm install -g <packed tarball>`, each into a throwaway `--prefix`, npm cache, and `HOME`. Each runs `hm --version` (it must match the published or `package.json` version), `hm list --json`, and `hm doctor --json`, then `npm uninstall -g` and checks that the shim is gone (`scripts/verify-npm-install.ps1`).
- **Homebrew** on macOS: `brew tap littledog-inds/tap` and `brew install littledog-inds/tap/harness-mgr`. For `packed`, `scripts/generate-homebrew-formula.mjs --local-tarball` writes a formula with a `file://` URL to the packed tarball; the job checks it with `ruby -c` and installs it from a local tap with `brew install --formula`. Both run `brew test`, `hm --version`, `hm doctor --json`, and `brew uninstall` (`scripts/verify-brew-install.sh`).
- **Windows** (published only): downloads `harness-mgr-v<version>-win-x64.zip` and `SHA256SUMS.txt` from the GitHub Release, checks the SHA-256, and runs `hm.exe --version` and `hm.exe doctor --json`. It renders the WinGet manifests with `scripts/update-winget-manifests.mjs`, then runs `winget validate`, `winget settings --enable LocalManifestFiles`, `winget install --manifest`, the `hm` checks, and `winget uninstall --id LittleDogInds.HarnessManager` (`scripts/verify-winget-install.ps1`). When `winget show --id LittleDogInds.HarnessManager --exact` finds the package in the live catalog, it also runs `winget install --id`; until then it prints a notice and passes.

`scripts/verify-distribution.mjs` holds the checks the jobs share (version input, `hm --version` output, the JSON reports, `SHA256SUMS.txt`, `brew info --json=v2`, and `npm pack --json`). The installs need the real package managers, so there is no full local run; the npm check runs anywhere with PowerShell 7 (`pwsh`).

### Release security-alerts gate

`npm run release:check -- --check-alerts` queries three GitHub Security REST endpoints before a release can ship:

- **Code Scanning** (`refs/heads/main`): `medium`, `high`, and `critical` open alerts fail the gate unless acknowledged for the exact release version.
- **Dependabot**: `moderate` (`medium`), `high`, and `critical` open alerts fail the gate unless acknowledged for the exact release version.
- **Secret Scanning**: any open alert (`> 0`) is a hard failure and cannot be bypassed.

Low-only Code Scanning or Dependabot alerts emit a warning without blocking the release.

To acknowledge reviewed `medium+` Code Scanning or Dependabot alerts for one specific release version, pass `--allow-alerts-for-version <version>` (or set `RELEASE_ACK_ALERTS_VERSION=<version>` in your local shell) during local preflight, and set the repository variable `RELEASE_ACK_ALERTS_VERSION` (`gh variable set RELEASE_ACK_ALERTS_VERSION --body "<version>"`) for CI. Setting the repository variable does not populate your local shell, and the local CLI flag does not apply in CI, so set both when acknowledging the same alert locally and in CI.

GitHub Actions' `GITHUB_TOKEN` with `security-events: read` can read Code Scanning alerts, but receives HTTP 403 (`Resource not accessible by integration`) for Dependabot and Secret Scanning alerts. `release.yml` therefore enforces Code Scanning directly in CI and accepts the CI `GITHUB_TOKEN` 403 warning for Dependabot and Secret Scanning only after you run `npm run release:check -- --check-alerts` locally with `gh` authentication and set the matching version in `RELEASE_VERIFIED_ALERTS_VERSION` (`gh variable set RELEASE_VERIFIED_ALERTS_VERSION --body "<version>"`).

npm publishing is skipped unless the `NPM_TRUSTED_PUBLISHER` variable is `true` or the `NPM_TOKEN` secret is set.

## Doctor rule-quality checks and review cadence

`test/doctor/doctor-rule-quality.test.js` runs in the standard CI test matrix on Ubuntu, macOS, and Windows and enforces three quality gates on every Doctor rule:

1. **Cross-OS `fixTier` vs `planDoctorFixes` consistency (`win32`, `darwin`, `linux`):** Every rule that advertises `safe-auto` on a platform must plan into Tier 1 on that platform; platform-skipped rules (`path-hygiene` on POSIX, `auth-perms` on Windows) must classify as `manual-guided` on the unsupported platform.
2. **Tier 1 `safe-auto` safety invariants:** Tier 1 fixers must never delete git-tracked files or symlinks, never prune unbacked live log directories or retention-managed state directories without confirmation, never auto-purge retained `.old` rollback binaries or `.broken-*` directories, and never invoke external package installers or uninstallers without confirmation.
3. **True-positive / false-positive fixtures and `verifiedAt` freshness:** Cross-OS fixtures cover both true-positive detection and false-positive non-triggering, and `evaluateDoctorRuleFreshness()` (`src/doctor/rule-quality.js`) checks every rule and sub-rule entry in `src/doctor-guidance.js`.

**Recurring review cadence (180 days):** Every Doctor rule and sub-rule carries a `verifiedAt` ISO date (`YYYY-MM-DD`). Both the nightly upstream drift monitor (`npm run qa:upstream-drift`, which flags stale rules as `doctor-rule-stale` findings) and the pre-release gate (`npm run release:check`) check `verifiedAt` against the 180-day review window. When upstream harness behavior changes or a rule ages past 180 days, re-audit the rule against current vendor docs and real harness configs, bump `DOCTOR_RULE_VERSIONS` (`src/doctor/fix-ledger.js`), add an entry to `SUPERSEDED_DOCTOR_FIXES` (`src/doctor/fix-audit.js`) if a previous automated fix should be retracted or rolled back via `hm doctor --audit-fixes`, and refresh `verifiedAt`.

## Test tiers, timing profiler, and duration budget

`scripts/lib/test-tiers.mjs` and `scripts/run-test-tier.mjs` classify 100% of `test/**/*.test.{js,mjs}` files deterministically into three disjoint execution tiers (zero orphaned test files).

These counts reflect the #1139 consolidation on top of `ca37f534`. Run `node scripts/run-test-tier.mjs all --list --json` for current counts.

| Script | Tier | Scope | File count |
| --- | --- | --- | --- |
| `npm run test:unit` | `unit` | Fast in-process `src/` and `bin/` unit tests (original local profile of 97 files: `9.37s` wall-clock / `78.36s` summed file time) | 69 |
| `npm run test:integration` | `integration` | Subprocess CLI, PTY/TUI, remote, worker, and installer tests | 208 |
| `npm run test:scripts` | `scripts` | `scripts/` and `.github/workflows/` tooling, doc, and release tests | 42 |
| `npm test` | all | Runs `node ./scripts/run-tests.mjs` (`node --test`, honoring `HM_TEST_CONCURRENCY`) across the full suite | 319 |

`scripts/hostile-env-run.mjs` launches `node --test` directly on the `runtime` tier (`unit` + `integration` = 277 files) instead of running `scripts`-only tooling tests redundantly on every OS leg. The runtime tier skips 42 tooling files. Tests that import `src/` or `bin/` stay in the runtime tier even when they import more tooling helpers than runtime modules. The original profile estimated a reduction of roughly one-fifth to one-third of per-leg elapsed test time across Ubuntu, macOS, Windows, and Windows long-path (measured `351.00s` summed file time / `124.21s` wall-clock across all script-classified files before mixed-runtime promotions) while keeping all `hm` runtime, CLI, TUI, filesystem, launcher, lifecycle, and installer tests running on every platform.

To profile suite timings or enforce per-file duration ceilings against `scripts/lib/test-duration-budget.json`:

```sh
npm run test:profile -- --json --top 20
npm run test:budget
```

## Troubleshooting

### Node reports an empty or truncated V8 coverage file
A child process can stop before it finishes its coverage file. `scripts/check-coverage.mjs` retries once for these warnings:

- On any platform, Node 26 reports an unterminated JSON string in a named V8 coverage file ([#1270](https://github.com/littledog-inds/harness-mgr/issues/1270)).
- On any platform, Node 26 reports `Expected property name or '}'` after a write stops at an opening brace in a named V8 coverage file ([#651](https://github.com/littledog-inds/harness-mgr/issues/651)).
- On Linux and Windows, Node reports an empty coverage file.
- On Windows, Node reports `Unexpected end of JSON input` ([#431](https://github.com/littledog-inds/harness-mgr/issues/431)).

The test summary must show at least one test, zero failures, and zero cancellations. The retry must pass all tests and coverage checks.

### The PTY SIGWINCH smoke test fails

The POSIX test in `test/integration/smoke.test.js` resizes a real pseudo-terminal and waits 3 seconds for the TUI to redraw, so a loaded runner can miss the window. Reproduce with `npm run test:smoke`. If it passes locally, rerun the failed job. If it fails again, treat it as a resize bug.

### CodeQL fails

Open the alert from the PR's **Checks** tab or the repository's **Security** tab. Fix the finding, or dismiss it there with a reason. There is no local npm script for CodeQL.

### Gitleaks fails

- Remove the secret from every commit in the branch, not only the latest one, because the scan covers the whole commit range. Rotate any real credential.
- The scan reads `.gitleaks.toml` and `.gitleaksignore` from the base branch, so an allowlist change takes effect only after it is merged.

### npm publish or install fails around a release

- A publish authentication error with Trusted Publishing: check that the trusted publisher on npmjs.com names this repository and `release.yml`, and that `NPM_TRUSTED_PUBLISHER` is `true`.
- `npm view harness-mgr version` still shows the old version right after a publish: the registry can take a few minutes to propagate. The GitHub Release tarball is available meanwhile.
- Rerunning the release job is safe. It skips assets and npm versions that already match, and fails if they differ.
