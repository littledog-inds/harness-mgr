# ADR 0001: Node 24 LTS Baseline and Zero-Dependency Parser Strategy for v3.0.0

- **Status:** Accepted (Phase 1 implemented; Node 24 cutover staged for `v3.0.0` release branch)
- **Date:** 2026-12-17
- **Issue:** [#300](https://github.com/littledog-inds/harness-mgr/issues/300)
- **Related:** [#431](https://github.com/littledog-inds/harness-mgr/issues/431) (Windows Node 20 V8 coverage flake), [#502](https://github.com/littledog-inds/harness-mgr/issues/502) (Node `< 24` deprecation notice & Node 26 CI), [#649](https://github.com/littledog-inds/harness-mgr/issues/649) (`tomllib` differential oracle), [#777](https://github.com/littledog-inds/harness-mgr/issues/777) (CI Node matrix split)

## Context

Two architectural pressures converged ahead of `v3.0.0`:

1. **Fragmented hand-rolled parsers.** Strict zero-dependency constraints led to duplicated TOML, YAML, JSONC, and Markdown frontmatter scanners across `src/` (28 modules spanning advisor patchers, Doctor syntax/fixers, ecosystem discovery, live probes, MCP sync, project audit, effective-rules resolution, statusline sync, and troubleshooting). At the same time, custom repo tooling in `scripts/` grew to 95 files / 63,025 LOC alongside 534 tracked `src/` files (297,368 LOC) and a 2.91 MiB gzipped (`npm pack`: 3,056,177 B packed / 12,331,631 B unpacked) distribution tarball.
2. **Node.js LTS lifecycle.** Node.js 20 ("Iron") reached EOL on 2026-04-30 and Node.js 22 ("Jod") reaches EOL on 2027-04-30. `v2.x` continues declaring `"engines": { "node": ">=20.0.0" }` per semver (with the advance deprecation notice shipped in `v2.12.0` via `#502`), while `v3.0.0` is the semver-major opportunity to move the floor directly to Node.js 24 LTS ("Krypton", supported through April 2028) and align CI on Node 24 Maintenance LTS + Node 26 Active LTS.

This ADR evaluates two decisions:

1. **Parser architecture:** retaining a single unified internal `src/parsers/*` layer vs adopting build-time bundled, pinned `devDependencies` (such as `smol-toml` and `yaml`) while keeping `package.json#dependencies: {}`.
2. **Node 24 LTS baseline migration plan:** concrete `engines.node`, CI matrix, workaround retirement, and built-in adoption checklist for `v3.0.0`.

---

## Decision 1: Unified Internal `src/parsers/*` vs Build-Time Bundled Libraries

### Step A Completed: Consolidation into `src/parsers/*`

All fragmented TOML, YAML, JSONC, and frontmatter primitives across 28 `src/` files have been unified behind four zero-dependency leaf modules (plus barrel `src/parsers/index.js` and backwards-compatible re-export shims at `src/jsonc.js` and `src/toml-scan.js`):

| Module | Responsibilities | Size (LOC) | Raw Bytes | Gzipped (level 9) |
| --- | --- | ---: | ---: | ---: |
| `src/parsers/jsonc.js` | `stripJsoncComments`, `jsoncHasComments`, `parseJsoncSafe`, `parseJsonOrJsoncSafe`, `parseJsoncWithSpans`, `jsoncAstToPlain`, `parseUniqueJsoncWithSpans` | 384 | 10,676 B | 3,044 B |
| `src/parsers/toml.js` | `advanceTomlMultilineState`, `findUnquotedChar`, `stripTomlLineComment`, `stripTomlTrailingComment`, `stripTomlLineCommentSafe`, `decodeTomlBasicString`, `decodeTomlBasicStringLiteral`, `readTomlQuotedKey`, `parseTomlStringToken`, `parseTomlKeySegments`, `parseTomlHeaderLine`, `splitTomlAssignment`, `parseTomlStringValue`, `parseTomlStringArray`, `decodeTomlStringArray`, `decodeTomlMultilineString`, `decodeTomlMultilineStringAt`, `parseTomlInlineStringTable`, `formatTomlString`, `formatTomlKey`, `formatTomlScalar`, `parseSimpleTomlScalar` | 870 | 26,220 B | 6,159 B |
| `src/parsers/yaml.js` | `stripYamlScalar`, `stripYamlComment`, `unquoteYamlScalar`, `yamlQuote`, `scanYamlQuotedUntilClose`, `findYamlMappingColon`, `splitYamlMappingLine`, `parseYamlFlowMapping`, `splitYamlFlowKeyValue`, `parseYamlFlowArray`, `parseYamlFlowStringArray`, `foldYamlLines`, `readYamlBlockScalar`, `findYamlBlockEnd`, `findTopLevelYamlKeySpan` | 580 | 16,248 B | 3,898 B |
| `src/parsers/frontmatter.js` | `splitFrontmatter`, `extractFrontmatterRaw`, `parseMdcFrontmatter`, `hasPathScopedClaudeFrontmatter`, `parseCopilotApplyTo` | 337 | 10,257 B | 2,838 B |
| `src/parsers/index.js` | Barrel re-export | 7 | 215 B | 153 B |
| **Total `src/parsers/*`** | **Unified zero-dep leaf layer (28 consumers consolidated, 2,201 duplicated lines removed)** | **2,178** | **63,616 B (62.1 KiB)** | **16,092 B (15.7 KiB)** |

### Option Comparison

| Criterion | Option A: Unified Internal `src/parsers/*` (Chosen for v3.0.0) | Option B: Build-Time Bundled Pinned Libraries (`smol-toml` + `yaml` + bundler in `devDependencies`) |
| --- | --- | --- |
| **Runtime `dependencies`** | `{}` (zero install-time npm dependencies) | `{}` (zero install-time npm dependencies; parsers bundled into `src/` at build time) |
| **Build-time `devDependencies`** | None (`0` packages, no `node_modules` required to test or pack) | Requires pinned bundler (`esbuild` / `rollup`) + `smol-toml` + `yaml` (+ optional `jsonc-parser`), lockfile, and Renovate/supply-chain tracking |
| **Code Size & Tarball Delta** | **62.1 KiB raw / 15.7 KiB gzipped** (~0 KiB net delta after removing 2,201 duplicated lines across 28 files; 0.5% of the 2.91 MiB tarball) | **~160–180 KiB minified / ~47–52 KiB gzipped** (~350–450 KiB readable unminified), **plus** existing surgical TOML line/comment rewriters must remain (~30 KiB) because `smol-toml` is parser/serializer-only without a comment-preserving CST (+35–45 KiB gzipped net delta) |
| **Auditability** | 100% readable, JSDoc-typed ESM checked directly by `npm run lint` (`oxlint`, `codeql-patterns`, `gitleaks`, `size-ratchet`) and `npm run typecheck` (`tsc --checkJs`). Every PR diff is line-reviewable with zero generated-bundle noise. | Vendored/bundled third-party code degrades PR diff auditability, requires `.size-ratchet.json` and `jsconfig.typecheck.json` exemptions, and requires a deterministic CI bundle-freshness check to prevent stale or tampered checked-in bundles. |
| **Correctness (Read)** | Covers all AI harness config idioms (Codex `config.toml`, Hermes `config.yaml`, OpenCode `.jsonc`, Cursor `.mdc`, Claude/Copilot/SKILL.md frontmatter). Differential-tested against Python `tomllib` (`test/toml-jsonc-oracle-649.test.js`). Fails closed on unsupported layouts (e.g., YAML anchors/merge keys, inline TOML tables on write) rather than corrupting files. | Full TOML 1.0 (`smol-toml`) and YAML 1.2 (`yaml`) spec compliance out of the box, including exotic YAML constructs (anchors, aliases, multi-document streams, complex flow mappings). |
| **Correctness (Comment-Preserving Write)** | Purpose-built span/line editors (`parseJsoncWithSpans`, `advisor-toml.js`, `mcp-windows-toml.js`, `statusline/native.js`, `lazy-load-toggles.js`) preserve comments, EOLs, BOMs, and untouched sections with fail-closed validation. | `yaml` (`parseDocument`) provides a full comment-preserving CST for YAML edits; **`smol-toml` does not**, so surgical TOML rewriters still require custom line/multiline scanning. |
| **Operational Complexity** | Zero build step; `node ./bin/hm.js` runs directly from a fresh `git clone`. | Adds a mandatory parser bundling step, bundle-drift CI gate, and offline/air-gapped contributor friction. |

### Choice and Re-evaluation Triggers

**Chosen:** **Option A — retain the unified zero-dependency internal `src/parsers/*` layer for `v3.0.0`**, backed by:
- Single-source enforcement in unit tests (`test/toml-jsonc-oracle-649.test.js` and `test/parsers-unified-300.test.js`).
- Differential oracle testing against Python stdlib `tomllib` on randomized valid/edge-case documents.
- Strict fail-closed behavior whenever a mutating operation encounters syntax outside the supported subset (e.g., `UNSUPPORTED_LAYOUT` / advise-only fallback).

**Re-evaluate Option B (build-time bundled CST library) only if any of these concrete triggers occur:**
1. A Tier-1 harness adopts YAML 1.2 features (anchors, aliases, merge keys, multi-line flow maps) that `hm` must surgically mutate rather than fail-close on.
2. `src/parsers/*` exceeds **3,500 LOC** or incurs **more than two parser-correctness regressions** in a single release cycle.
3. If Option B is ever adopted, `package.json#dependencies` MUST remain `{}`, third-party packages MUST be exact-version pinned with SHA integrity verification, bundles MUST be isolated under `src/parsers/vendor/` with a reproducible build script, and CI MUST enforce byte-identical bundle freshness.

---

## Decision 2: Node.js 24 LTS Baseline Migration Plan (`v3.0.0`)

Raising the minimum runtime from Node 20 (`>=20.0.0`) to **Node 24 LTS ("Krypton", `>=24.0.0`)** in `v3.0.0` eliminates EOL runtime support, simplifies CI and coverage tooling, and unlocks modern Node built-ins while keeping `package.json#dependencies: {}`.

### Concrete Node 24 LTS Migration Checklist

Execute these items on the `v3.0.0` cutover PR (do **not** flip `engines.node` on `v2.x` `main`, where `test/ci-security-lint-777.test.js` intentionally guards `>=20.0.0` compatibility):

#### 1. Package Metadata, Runtime Gates, and Docs
- [ ] **`package.json`:** Update `"engines": { "node": ">=24.0.0" }` and verify `"dependencies": {}` remains empty (zero runtime npm dependencies).
- [ ] **`src/cli/node-deprecation.js` & `src/node-runtime.js`:** Retire the Node `< 24` v3.0.0 deprecation notice (`NEXT_MIN_NODE_MAJOR = 24`) or advance it to the next future floor (Node 26 LTS for `v4.0.0`), and update `test/node-deprecation-502.test.js`.
- [ ] **Docs & contracts:** Update Node version requirements in `README.md`, `docs/install.md`, `docs/ci.md` (Mermaid diagram + Node.js support table), `docs/cli-reference.md`, and `test/ci-security-lint-777.test.js` (`>=20.0.0` assertions -> `>=24.0.0`).
- [ ] **Man page & trust docs:** Run `npm run man:generate`, `npm run api:generate`, and `npm run trust:generate` if CLI/API/trust surfaces change, and verify `--check` scripts pass.

#### 2. CI Matrix Updates
- [ ] **`.github/workflows/nightly-qa.yml`:** Shift `node-compat` matrix from `['20', '22', '24']` to `['24', '26']` (Ubuntu, macOS, Windows), and bump the standalone `node-version: '22'` job (line 90) to `'24'`.
- [ ] **`.github/workflows/release.yml`:** Shift `node-compat` pre-publish gate matrix from `['20', '22', '24']` to `['24', '26']` across Ubuntu, macOS, and Windows.
- [ ] **`.github/workflows/ci.yml`:** Keep PR / `push:main` runs on Node 26 Active LTS and ensure Node 24 Maintenance LTS coverage runs on `main`/nightly/release gates (update `test/ci-matrix-424.test.js` and `test/ci-docs-sync-467.test.js`).
- [ ] **Workflow static checks:** Run `actionlint` and `zizmor --offline .github/workflows` on every workflow edit.

#### 3. Retire Node 20 / Node 22 Workarounds
- [ ] **`scripts/check-coverage.mjs` & `scripts/lib/v8-coverage-env.mjs` (`#431`):**
  - Remove the Node 20 spec-reporter fallback and Node 20.0–20.12 flat coverage table parser (Node 24+ ships built-in `lcov` reporter and tree-indented output).
  - Remove the Node 20/22 Windows `SyntaxError: Unexpected end of JSON input` V8 coverage retry branch while keeping the Node 24 empty-coverage-file guard (`#809`) and `NODE_V8_COVERAGE: ''` stripping in force-killed fixture subprocesses until verified unnecessary on Windows Node 24/26.
- [ ] **`scripts/lib/test-concurrency.mjs`:** Remove the Node 20.0–20.9 `--test-concurrency` version gate (unconditionally supported on Node `>=24.0.0`).
- [ ] **`src/dirent-kind.js` (`#1166`):** Verify Windows directory-junction `Dirent.isSymbolicLink()` / `isDirectory()` behavior on Node 24/26; keep `lstat` fallback only if Windows junction edge cases still reproduce on Node 24.
- [ ] **`src/net.js` (`combineAbortSignals`):** Replace manual Node 20.0 composite-signal wiring with native `AbortSignal.any()`.

#### 4. Node 24 LTS Built-in Adoption Targets (Zero Runtime Deps)
Adopt incrementally after `engines.node >=24.0.0` lands:

| Built-in / Capability | Current Repo Footprint | Adoption Target & Safety Notes |
| --- | --- | --- |
| **`RegExp.escape()`** | 26 files hand-roll regex-metacharacter escaping (`src/bug-report.js`, `src/redaction.js`, `src/scanner.js`, `src/text.js`, `src/dotfiles.js`, `scripts/check-release.mjs`, etc.) | Replace custom regex-escape helpers with `RegExp.escape()` across `src/` and `scripts/`; eliminates CodeQL `incomplete-escaping` risk. |
| **`import.meta.dirname` / `import.meta.filename`** | 59 files compute `path.dirname(fileURLToPath(import.meta.url))` (`src/app-version.js`, `src/registry.js`, `scripts/*.mjs`) | Replace `fileURLToPath(import.meta.url)` boilerplate with `import.meta.dirname` / `import.meta.filename`. |
| **`AbortSignal.any()`** | Custom listener-binding helper in `src/net.js` | Simplify timeout + caller cancellation composition in `src/net.js` and subprocess timeouts. |
| **`fs.glob` / `fs.globSync`** | Custom recursive walkers in `scripts/` and non-security-sensitive test fixtures | Adopt in `scripts/` and tooling where symlink confinement is not required. **Keep** custom `O_NOFOLLOW` single-FD walkers in `src/backup.js`, `src/doctor/`, `src/ecosystem/`, and `src/project-audit.js` so symlink-escape and TOCTOU guarantees remain enforced. |
| **Global `URLPattern`** | Hand-rolled route/URL regex matching in `src/remote/server.js` and URL checks | Adopt for structured HTTP route dispatch and allowlisted URL pattern matching without regex backtracking. |
| **Explicit Resource Management (`using` / `Symbol.dispose`)** | Manual `try { ... } finally { fs.closeSync(fd); }` and temp-dir cleanup in `src/fs-safe.js`, `src/diff.js`, and `test/` | Introduce disposable FD and sandbox helpers where deterministic teardown improves readability and prevents FD leaks. |
| **Undici 7 + OpenSSL 3.5** | `src/net.js` HTTP/TLS proxy handling | Re-verify `CONNECT` proxy, custom CA bundles, and TLS cipher defaults under Undici 7 / OpenSSL 3.5 during `v3.0.0` E2E network tests. |
| **Native TypeScript type stripping** | `jsconfig.typecheck.json` JSDoc checks + 63k LOC of `.mjs` scripts | Evaluate `.ts` (type-stripped natively by Node 24 with zero build step) for new complex tooling under `scripts/` while keeping `src/` pure JSDoc ESM for zero-overhead startup. |
| **Production-ready `--permission` sandboxing** | Read-only `hm mcp-server` and live probe subprocesses | Add opt-in `--permission --allow-fs-read=<allowlist>` enforcement for read-only MCP server sessions and untrusted probe runners once tested across macOS, Linux, Windows, and WSL. |

## Consequences

- **Immediate (`v2.x` -> `v3.0.0` prep):** 28 `src/` files now share one dependency-free `src/parsers/{jsonc,toml,yaml,frontmatter}.js` layer with 2,201 duplicated lines removed, zero runtime dependencies, zero new `devDependencies`, and full Node 20/22/24/26 compatibility preserved until the `v3.0.0` cutover.
- **`v3.0.0` cutover:** Executing the checklist above moves `harness-mgr` cleanly to Node 24 LTS + Node 26 Active LTS, retires legacy Node 20/22 workarounds, and reduces boilerplate via Node 24 built-ins without compromising zero-install-dependency packaging or security boundaries.
