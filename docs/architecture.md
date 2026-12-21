# Architecture & Technical-Debt Audit (v2.17.x)

[Back to README](../README.md)

The post-v2.16.0 audit set module boundaries, cycle checks, duplication targets, and limits on file size and empty catch blocks. The team planned these changes before the v2.17.x features (#1098).

## Codebase Snapshot (v2.16.0 Baseline, `787bae43`)

- **Production footprint (`bin/` + `src/`)**: 534 JS/MJS files totaling 296,986 LOC, zero runtime npm dependencies (`dependencies: {}`), ESM everywhere, and 100% `src/` JSDoc typechecking via `jsconfig.typecheck.json`.
- **Test footprint (`test/`)**: 385 flat `*.test.js` files (tracked for domain subdirectory reorganization in #264).
- **Static ESM circular dependencies**: 0 static cycles across `bin/` and `src/`. Three dynamic `import()` back-edges close multi-file strongly connected components at runtime.
- **Size ratchet (`.size-ratchet.json`)**: 55 files (>1,000 LOC) and 151 functions (>200 LOC), 206 baselined entries total (43 stale file entries and 87 stale function entries, including 2 files and 11 functions already under cap).
- **Empty-catch ratchet (`scripts/empty-catch-baseline.json`)**: 70 non-audited files accounting for 383 unexplained empty `catch` blocks (#718).

## Knowledge pack ownership

[`littledog-inds/harness-mgr-data`](https://github.com/littledog-inds/harness-mgr-data) owns `knowledge.json`. It supplies harness install, upgrade and broken-version overrides, desktop paths and MSIX identities, Doctor advisories, auth and provider variables, limits, deprecated config keys, deprecations and runtime requirements. Never copy these updates into engine code or hand-edit `catalog/knowledge.json`.

`harness-mgr` owns the engine, schema, capability gates and offline fallback. [Snapshot sync](../CONTRIBUTING.md#refresh-the-offline-fallback) compares SHA-256 hashes from the raw file and GitHub Contents API over HTTPS. Both endpoints serve the same repository. This checks consistency, not publisher identity. The script checks the schema and version before it atomically replaces the fallback with the published bytes.

The desktop overlay adds package names and replaces the Windows family filter only when the pack supplies `appxFamilyName`. The Windows probe uses that family to distinguish publishers.

## Module Layers & Dependency Graph

```mermaid
flowchart TD
  BIN["bin/hm.js"] --> CLI["src/cli/ (commands, shared, output)"]
  BIN --> TUI["src/tui.js + src/tui/ (views, actions, keypress)"]
  API["src/api.js + src/mcp-server.js + src/remote/"] --> DOMAIN
  CLI --> DOMAIN["Domain Services: doctor/, ecosystem/, sync/, probes/, backup, dotfiles, scanner, updater, utilities"]
  TUI --> DOMAIN
  DOMAIN --> CORE["Core Primitives: platform, fs-safe, ansi, redaction, text, net, config, hash, path-remediation"]
```

### Highest Fan-In & Fan-Out Hubs

- **Top fan-in (shared foundations)**: `src/platform.js` (195 importers), `src/fs-safe.js` (147), `src/ansi.js` (132), `src/ecosystem/shared.js` (96), `src/updater.js` (60), `src/cli/shared.js` (56), `src/redaction.js` (52), `src/config.js` (49), `src/net.js` (47).
- **Top fan-out (orchestrators)**: `src/cli/packages.js` (38 imports), `src/doctor/fixers/index.js` (35), `src/cli/doctor.js` (34), `src/cli/status.js` (31), `src/doctor/diagnostics.js` (31), `src/tui/session.js` (30), `src/tui/default-services.js` (28).
- **Worker & dynamic entrypoints**: `src/api.js`, `src/config-backup.js`, `src/backup-restore-io.js`, `src/ecosystem-worker.js`, `src/doctor/rule-quality.js`, and CLI command loaders (`src/cli/command-loaders.js`) are loaded dynamically or by external tools rather than static top-level imports.

## Cycles & Cross-Layer Coupling Audit

### Dynamic Cycle Back-Edges

While static ESM `import`/`export` graphs are acyclic (0 static cycles), three lazy `import()` calls create 67-file runtime SCCs through `src/utilities.js`, `src/updater.js`, and `src/doctor-fixers.js`:

1. `src/node-runtime.js` dynamically imports `src/utilities.js` (while `utilities.js` statically imports `node-runtime.js`).
2. `src/updater.js` dynamically imports `src/node-utility.js` (while `node-utility.js` statically imports `updater.js`).
3. `src/winget-owner.js` dynamically imports `src/utilities.js` (while `utilities.js` statically imports `winget-owner.js`).

Target resolution (Wave 2): extract shared OS package lookup, Node utility update runner, and winget owner helpers into leaf modules during `#875` (`utilities.js`) and `#877` (`updater.js`).

### Cross-Layer Imports (17 Audited Edges)

| Edge | Kind | Status & Disposition |
| --- | --- | --- |
| `src/install-plan.js` -> `src/cli/install-verify.js` | `core -> cli` | **Fixed in #1098**: extracted `formatPathRemediation` to `src/path-remediation.js`. |
| `src/cli/remote-compare.js` -> `src/tui.js`, `src/tui/compare-modal.js` | `cli -> tui` | Intentional lazy `--tui` handoff. |
| `src/tui/actions/mux.js` -> `src/cli/launch.js` | `tui -> cli` | Intentional lazy launch loader; keep or extract `launch` core into `src/mux/`. |
| `src/tui/skill-size.js` -> `src/cli/skill-size.js` | `tui -> cli` | Follow-up: move `describeSkillAction` to `src/skill-size.js`. |
| `src/diagnostics.js` -> `src/tui/state.js` | `core -> tui` | Follow-up: invert via injected UI selector or shared tab constants. |
| `src/node-runtime.js` -> `src/cli/node-deprecation.js` | `core -> cli` | **Fixed in #1397**. Both modules use the runtime check in `src/app-version.js`. |
| `src/project-audit.js` -> `src/cli/layout.js` | `core -> cli` | Follow-up in `#873`: move wrapping/divider helpers to `src/text.js`. |
| `src/repro/sandbox.js` -> `src/cli/shared.js` | `core -> cli` | Follow-up after `#871`: extract CLI command spec registry from `cli/shared.js`. |
| `src/doctor/cli-fix-report.js` -> `cli/bug-report`, `cli/layout`, `cli/shared` | `doctor -> cli` | Follow-up: move CLI-only doctor wrappers to `src/cli/`. |
| `src/doctor/cli-fix-verify.js` -> `cli/layout`, `cli/shared` | `doctor -> cli` | Follow-up: move CLI-only doctor wrappers to `src/cli/`. |
| `src/doctor/fix-audit.js` -> `cli/shared`, `cli/layout`, `cli/plain` | `doctor -> cli` | Follow-up: split pure audit data from CLI rendering. |

## Duplication & Shared-Primitive Audit

- **Tracked in #357 (PR #1042)**: sync/async walker unification (`sessions.js`, `backup.js`, `project-audit.js`), rules-budget item builder consolidation, CLI Doctor Tier 1/Tier 2 fix bucketing, TUI `refreshAll` config-reload deduplication, `isPlainObject`, `formatBytes`, and path normalization.
- **Consolidated in #1098**:
  - `src/path-remediation.js`: shared `formatPathRemediation` (also breaking `install-plan.js -> cli/install-verify.js`).
  - `src/hash.js`: shared `sha256Hex` used by `src/repro/inspect.js` and `src/shell-profiles/scan.js` (avoiding merge conflicts with open PRs touching `repro/capture.js`, `dotfiles.js`, and `sync/drift-store.js`).
  - `src/win-system-exe.js`: shared `getEnvCaseInsensitive` reused by `src/rex-sandbox.js`.
  - `src/backup-time.js`: exported `pad2` reused by `src/cli/log.js`.
- **Remaining follow-ups (post-Wave 1/2)**: consolidate `escapeRegExp` into `src/redaction.js` and `usageError` into `src/cli/shared.js` once `#1042` and `#908` land.

## Oversized Modules & Ordered Merge-First Execution Plan

### Status of Tracked Oversized Modules (#866-#878)

- **Already complete**: `#868` (`src/live-probes.js` modularized into `src/probes/`).
- **Modularized in #1098 (zero-conflict untracked monoliths)**:
  - `src/tui/ecosystem.js` (2,607 LOC) -> `src/tui/ecosystem/{meta,rows,badges,master,inspector,actions}.js` + thin barrel.
  - `src/ecosystem/rules.js` (1,799 LOC) -> `src/ecosystem/rules/{frontmatter,scan,budget}.js` + thin barrel.
  - `src/tui/doctor.js` (1,342 LOC) -> `src/tui/doctor.js` + `src/tui/doctor-shared.js` + `src/tui/doctor-inspector.js`.
- **Remaining 12 modules in #866-#878 (draft PRs ready/mergeable)**: `#866` (`dotfiles.js`, PR #1158), `#867` (`backup.js`, PR #1159), `#869` (`mcp-sync.js`, PR #994), `#870` (`self-update.js`, PR #905), `#871` (`cli/shared.js`, PR #908), `#872` (`scanner.js`, PR #907), `#873` (`project-audit.js`, PR #991), `#874` (`cli/doctor.js`, PR #993), `#875` (`utilities.js`, PR #992), `#876` (`tui/settings.js`, PR #998), `#877` (`updater.js`, PR #996), `#878` (`desktop.js`, PR #995).
- **Additional `>1,300`-LOC monoliths queued for Wave 3**: `src/mcp-server.js` (2,867), `src/net.js` (2,522), `src/cli/ecosystem.js` (2,517), `src/cli/packages.js` (2,090), `src/cli/config.js` (2,060), `src/registry.js` (2,002), `src/versions.js` (1,929), `src/api.js` (1,915), `src/tui/handoff.js` (1,857), `src/cli/status.js` (1,841), `src/project-manifest.js` (1,812), `src/tui/modals.js` (1,810), `src/tui/action-menu.js` (1,581), `src/sync/rules-sync.js` (1,460), `src/doctor-tier3.js` (1,417), `src/ecosystem/shared.js` (1,413), `src/rules-effective.js` (1,318).

### Merge-First Sequence for `v2.17.x`

1. **Wave 0 (#1098, merge first)**: Architecture audit, cross-layer boundary guard, zero-conflict modular splits (`tui/ecosystem`, `ecosystem/rules`, `tui/doctor`), shared primitives, and initial `.size-ratchet.json` + empty-catch baseline burn-down.
2. **Wave 1 (cross-cutting cleanups)**: `#357` (PR #1042) deduplication, followed by `#718` (PR #1048) empty-catch burn-down and WSL aside reporting.
3. **Wave 2 (monolith splits #866-#878)**: `#871` (`cli/shared.js`, PR #908) first due to 56-importer fan-in; then independent splits (`#866`/`#1158`, `#867`/`#1159`, `#869`/`#994`, `#870`/`#905`); then (`#872`/`#907`, `#875`/`#992`, `#877`/`#996`, `#878`/`#995`); then (`#873`/`#991`, `#874`/`#993`, `#876`/`#998`).
4. **Wave 3 (test suite & remaining monoliths)**: `#264` (organize 385 flat `test/*.test.js` files into domain subdirectories) and follow-up splits (`mcp-server.js`, `net.js`, `cli/config.js`, `cli/ecosystem.js`, `tui/action-menu.js`).
5. **Wave 4 (`v2.17.x` features)**: Discover feeds (`#709`-#712) and remaining milestone feature PRs rebased cleanly onto the modularized base.

## Quality Ratchets & Export Hygiene

- **Empty-catch burn-down in #1098**: 24 non-audited files cleaned (47 catches audited with `isMissingPathError` / explicit rationale comments), lowering `scripts/empty-catch-baseline.json` from 70 files / 383 catches to 46 files / 336 catches.
- **Size ratchet in #1098**: `.size-ratchet.json` strictly lowered via `npm run lint:size:update` from 206 entries (55 files, 151 functions) to 183 entries (50 files, 133 functions), removing `src/tui/ecosystem.js`, `src/ecosystem/rules.js`, `src/tui/doctor.js`, `src/ecosystem/skills.js`, `src/skill-drift.js`, and all stale/under-cap entries.
- **Export hygiene audit**: across 3,706 top-level `export` declarations in `src/` (excluding `api.js` and `json-contracts.js`), 492 are referenced only by tests and 212 have no external references outside their defining file. Unexporting internal-only symbols is deferred until after Wave 2 splits settle to avoid premature churn.
