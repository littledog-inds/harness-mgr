# Programmatic ESM API & `--json` Schema Contracts

[README](../README.md) › API and JSON contracts

`harness-mgr` exposes a zero-dependency Node.js `>= 24.11.0` ESM API and versioned `--json` CLI contracts for scripts, IDE extensions, and CI tooling.

**Audience:** Node.js developers, IDE extension authors, and CI scripts that consume `hm` data.

> [!NOTE]
> The [API reference](#api-reference) section is generated from JSDoc by `npm run api:generate`. Edit the JSDoc in `src/`. CI runs the API and contract checks through `npm run docs:check`.

Importing `harness-mgr` or `harness-mgr/contracts` performs no CLI argument parsing, TUI initialization, configuration migration, stdout/stderr writes, or `process.exit()` calls.

## Quick start

```js
import {
  JSON_SCHEMA_VERSION,
  scanStatus,
  runDoctor,
  scanEcosystem,
  listBackups,
  loadConfig,
} from 'harness-mgr';

const status = await scanStatus({ timeoutMs: 15_000 });
if (!status.ok) {
  console.error(status.error.code, status.error.message);
} else {
  console.log(`Schema v${status.schemaVersion}:`, status.data.harnesses.length, 'catalog entries');
}
```

Contract metadata and validators are also available from the subpath entrypoint:

```js
import {
  JSON_SCHEMA_VERSION,
  CLI_JSON_CONTRACTS,
  validateCliJsonPayload,
  validateApiEnvelope,
} from 'harness-mgr/contracts';
```

## Response envelope

Every async function exported from `harness-mgr` resolves to a uniform discriminated envelope and never exits the process:

```js
// Success
{
  ok: true,
  schemaVersion: 1,
  data: { ... }
}

// Failure
{
  ok: false,
  schemaVersion: 1,
  error: {
    code: 'ABORTED' | 'TIMEOUT' | 'INVALID_ARGUMENT' | 'INVALID_OPTIONS' | string,
    message: 'Human-readable description',
    details: { ... } // optional, only on errors that carry recovery data
  }
}
```

`error.details` is present only when the failure leaves state that the caller must know about. A `restoreBackup` call that fails, times out, or is aborted partway returns `details: { restored, failedPath, preRestoreSnapshotId }`: the files already written, the path that failed, and the id of the pre-restore safety snapshot to roll back to.

## Cancellation and timeouts

Every async function accepts optional `{ signal, timeoutMs }`:

- `signal`: an `AbortSignal`. A pre-aborted signal returns `{ ok: false, schemaVersion: 1, error: { code: 'ABORTED', message } }` immediately without scanning disk or spawning subprocesses.
- `timeoutMs`: a positive finite number of milliseconds. Exceeding the budget aborts in-flight work and returns `{ ok: false, schemaVersion: 1, error: { code: 'TIMEOUT', message } }`. The maximum is `2147483647`; a larger value returns `INVALID_OPTIONS`. A call that finishes after the deadline also returns `TIMEOUT`, and the pending timer keeps the process alive until the call settles.

```js
const ac = new AbortController();
setTimeout(() => ac.abort('User cancelled'), 5000);

const res = await runDoctor({
  mode: 'project',
  cwd: process.cwd(),
  signal: ac.signal,
  timeoutMs: 10_000,
});
```

## Exported API functions

The scan, doctor, and backup functions accept optional isolation overrides (`configDir`, `cacheDir`, `backupDir`, `homeDir`, `cwd`, `discoveryRoots`, `disableHostDiscoveryRoots`) so automated callers and tests can run without touching host configuration or backup stores.

> [!IMPORTANT]
> `loadConfig` and `saveConfig` select the config file with `configDir` only. `homeDir` does not move the config directory. To keep a sandboxed caller away from the host config, both functions return `INVALID_OPTIONS` (and `saveConfig` writes nothing) when `homeDir` is passed without `configDir`.

Option rules that return `INVALID_OPTIONS`:

- `runDoctor`: `allowWorkspaceMcp` must be a boolean. A string such as `"false"` never enables workspace MCP probes.
- `createBackup`: `paths`, when supplied, must be a non-empty array of non-empty strings. Default discovery runs only when `paths` is omitted.
- Every function: a supplied `backupDir`, `cacheDir`, `configDir`, `homeDir`, `appDataDir`, `localAppDataDir`, or `cwd` must be a non-empty string. A blank value never falls back to a host directory.
- Every function: each option must be an enumerable own property. A hidden option returns `INVALID_OPTIONS`.
- `createBackup`: a sparse `paths` array is rejected.
- `listBackups`, `createBackup`, `diffBackup`: `homeDir` always needs `backupDir` or `configDir`, also when `paths` is supplied. `homeDir` does not move the backup store, so the snapshot and the retention prune would otherwise use the host store.
- `restoreBackup`: `homeDir` needs `configDir`. A restore can write under the config directory, and `homeDir` does not move it.
- `createBackup`: `homeDir` without `paths` needs `configDir`. Default discovery reads the config directory, and `homeDir` does not move it.
- `runDoctor`: `cwd`, when supplied, must be a non-empty string in both modes. Only an omitted `cwd` defaults to `process.cwd()`.
- `listProcesses`: `harnesses` and `desktopApps`, when supplied, must be arrays. An explicit empty array matches nothing. An omitted `harnesses` list comes from the config in `configDir`, read without migration or writes.

`scanStatus`, `scanEcosystem`, and `runDoctor` resolve the Discover registry once from `configDir`/`cacheDir` (or the `registry` option) and use it for the utilities, ecosystem, and LSP scans. `runDoctor` passes `homeDir` and `pathEnv` to desktop discovery, reads disk footprints under `homeDir`, and runs host diagnostics in a worker thread so `signal` and `timeoutMs` can interrupt a slow scan.

More isolation and cancellation rules:

- `scanStatus` and `runDoctor` search for harnesses on `pathEnv` when the caller gives no `pathDirs` (option or `discoveryRoots.pathDirs`).
- `runDoctor({ includeLive: true })` with `homeDir` or `pathEnv` gives the live probes a scoped environment. Ambient `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `XDG_*`, `APPDATA`, and `PATH` values outside the selection do not reach a probe.
- `scanStatus` and `checkVersions` return copies. A caller can change the result (or pass frozen `harnesses` to `runDoctor`) without an effect on the built-in catalog or on another call.
- `listDiscoverCatalog` drops `alreadyInstalled` entries of every kind before the limit, unless `includeInstalled` is `true`.
- `skipCacheWrite` (default `true`) also stops the registry lookup from writing a re-keyed copy of a legacy-URL cache file.
- A custom `fetchJson(url, timeoutMs, { signal })` hook gets the operation `signal` as its third argument. In `checkVersions`, the first `fetchJson` call that throws aborts that `signal`, so the other version requests stop.
- `checkVersions` writes fresh results to `version-cache.json` in `cacheDir` by default. `checkVersions({ skipCacheWrite: true })` never writes that file.
- Every function reads its options once, before the first async step. A change to the options object after the call does not change the operation. An option accessor that throws returns `INVALID_OPTIONS`.
- A caller abort that comes before the timeout always returns `ABORTED`. The first cancellation reason wins.
- `saveConfig` backs up the existing config file into the backup store of `configDir` (or `HM_BACKUP_DIR`) before it writes. It checks `signal` and the `timeoutMs` deadline after the backup and before the write starts. A config save that reached disk returns `ok: true`, never `TIMEOUT` or `ABORTED`.
- `runDoctor` in an application worker thread sends no message to the application's `parentPort`.
- `restoreBackup({ dryRun: true })` commits nothing, so a cancel or timeout returns `ABORTED`/`TIMEOUT` like a read.
- `listDiscoverCatalog` without `harnesses` builds the harness entries from the built-in catalog. An explicit list, also an empty one, is used as it is.

Known limits of the isolation options:

- `scanStatus` and `runDoctor` find a harness binary on `pathEnv`, but the version probe starts that binary with the environment of the calling process. `homeDir` and `pathEnv` do not reach the probe.
- On Windows, desktop app discovery reads the per-user paths of the calling process. `localAppDataDir` does not move them.
- LSP version probes also start with the environment of the calling process, and on Windows LSP discovery reads the `APPDATA` of the calling process. `appDataDir` does not move it.
- `createBackup` and `restoreBackup` wait for the write to settle after a cancel or timeout. If the manifest is published or the targets are overwritten, the result is `ok: true` with the committed data. If the write stopped earlier, the error is `ABORTED`/`TIMEOUT`, and a partial restore keeps `error.details`.

| Function | Signature | Returns `data` shape |
|---|---|---|
| `scanStatus` | `scanStatus(opts?)` | `{ harnesses, artifacts, desktopApps, utilities, skills, ecosystemSummary }` |
| `scanEcosystem` | `scanEcosystem(opts?)` | `{ configs, mcpServers, mcpGroups, skills, lsps, rules, hooks }` |
| `runDoctor` | `runDoctor(opts?)` | Host diagnostics (`summary`, `items`, `configSyntax`, `pathHygiene`, `hmInstall`, `toolchains`, `authPresence`, `nativeDoctorTargets`, optional `liveProbes`) or repo-only project audit when `{ mode: 'project' }` |
| `listDiscoverCatalog` | `listDiscoverCatalog(opts?)` | `{ items, total, filter: { kind, category, limit, onlyNew, trending } }` |
| `checkVersions` | `checkVersions(opts?)` | `{ harnesses, summary: { total, installed, outdated, upToDate, ahead, managed, pinned, needsRepair, unknown } }`; the seven status counts add up to `installed` |
| `listProcesses` | `listProcesses(opts?)` | `{ available, wslVm, totalAiRamBytes, activeProcesses }` |
| `listBackups` | `listBackups(opts?)` | `{ storeDir, snapshots, totalBlobBytes, blobCount, scanErrors }` |
| `createBackup` | `createBackup(opts?)` | `{ snapshot, storeDir, deduplicatedCount, newBlobCount, totalRawBytes, retentionWarning? }` |
| `diffBackup` | `diffBackup(backupId, opts?)` | `{ snapshotId, files, hasErrors }` |
| `restoreBackup` | `restoreBackup(backupId, opts?)` | `{ dryRun, snapshotId, preRestoreSnapshotId, restored, skipped, retentionWarning? }`; a partial failure returns `error.details: { restored, failedPath, preRestoreSnapshotId }` |
| `loadConfig` | `loadConfig(opts?)` | `{ path, config }` (defaults to read-only loading; pass `readOnly: false` to allow legacy migration; `configDir` selects the directory) |
| `saveConfig` | `saveConfig(config, opts?)` | `{ path, config, backupId, backupWarning? }` (merges patch by default; pass `replace: true` to replace; `configDir` selects the directory; the existing config file is backed up first, and a failed backup sets `backupWarning` without stopping the save) |

Re-exported contract helpers from `harness-mgr`: `JSON_SCHEMA_VERSION`, `CLI_JSON_CONTRACTS`, `CLI_JSON_COMMAND_NAMES`, `resolveCliJsonContractName`, `validateCliJsonPayload`, `validateApiEnvelope`.

## Versioned `--json` CLI schema contracts

The versioning guarantee covers the commands and variants that show `1` in the `schemaVersion` column below. Each of them stamps `schemaVersion: 1` (`JSON_SCHEMA_VERSION`), and `validateCliJsonPayload` rejects such a payload when the field is missing. Array-root commands keep a JSON array root so existing consumers continue parsing lists directly.

These object-root outputs carry no `schemaVersion` and are outside the versioned contract; their shape can change in a minor release:

- `hm config <key> <value> --json` setter results, including `hm config theme <id> --json`.
- `hm registry status --json`.
- `hm doctor --bug-report --json` action results from `--open`, `--gh`, or a disabled or cancelled report.
- `hm rules sync --json`, `hm mcp sync --json`, and `hm statusline sync --json` results.

| Command | Root type | `schemaVersion` | Top-level contract |
|---|---|---|---|
| `hm status --json` (`check`) | object | `1` | `{ schemaVersion, harnesses[], artifacts[], desktopApps[], utilities[], skills[], ecosystemSummary: { mcps, skills, lsps, hooks } }` (`skills[]`: `{ name, installedVersion, source, commit?, sourceType?, updatedAt? }`) |
| `hm doctor --json` | object | `1` | Host: `{ schemaVersion, summary, items[], configSyntax[], pathHygiene, hmInstall, toolchains[], authPresence, nativeDoctorTargets[], liveProbes? }` (each item includes `guidance: { basis, source, url?, verifiedAt }`). Project (`--project`): `{ schemaVersion, mode: "project", cwd, gitRoot, ok, exitCode, failOn, summary, items[], budget, skillBudget, gitignore }` (each item includes `guidance`). Fix (`--fix`): `{ schemaVersion, ok, dryRun, safeOnly, kindFilter, summary, planned?, applied[], skipped[], failed[] }`. Bug report (`--bug-report`, read-only draft): `{ schemaVersion, title, body, bodyTruncated, githubUrl, issueUrl, urlTruncated, contextKind, includeDiagnostics, bugReportEnabled, savedPath?, diagnostics }` (`diagnostics` is an object or `null`). |
| `hm discover [kind] --json` | array / object | `1` on `--update` | Default: `DiscoverItem[]` (each with `id`, `name`, `discoverKind`, `worksWith[]`, `platforms`). `--update`: `{ schemaVersion, ok, cached, status, diff }`. |
| `hm ecosystem --json` (`eco`) | object | `1` | `{ schemaVersion, configs[], mcpServers[], mcpGroups[], skills[], lsps[], rules[], hooks[], statuslines[] }` |
| `hm mcp [--grouped] --json` | array | - | Flat: `McpServerRecord[]`. Grouped (`--grouped`): `McpGroup[]`. |
| `hm skills [--diff <name>\|--budget\|lint] --json` | array / object | `1` on `--diff`, `--budget`, and `lint` | Default: `SkillRecord[]`. Diff (`--diff`): `{ schemaVersion, ok, skill, duplicateStatus, identical, differsOnlyInRedacted, truncated, stats, left, right, unifiedDiff, pairs[] }`. Budget (`--budget`): `{ schemaVersion, thresholds, totals, harnesses[], skills[] }`. Lint (`lint`): `{ schemaVersion, mode: "skills-lint", strict, cwd, limits, summary, items[], skillCount }`. |
| `hm lsp --json` (`lsps`) | array | - | `LspRecord[]` (each with `name`, `language`, `command`, `inPath`, `broken`, `status`). |
| `hm rules [--budget] --json` | array / object | `1` on `--budget` | Default: `RuleRecord[]`. Budget (`--budget`): `{ schemaVersion, thresholds, totals, harnesses[], duplicateParagraphs[], deprecatedRules[] }`. |
| `hm hooks --json` (`plugins`) | array | - | `HookRecord[]` (secret-redacted hooks, plugins, custom commands, and agent configs). |
| `hm shell --json` (`shells`) | object | `1` | List: `{ schemaVersion, profiles[] }`. Show: `{ schemaVersion, profile, redacted, truncated, content }`. Diff: `{ schemaVersion, diffs[] }`. |
| `hm errors [list] --json` | object | `1` | `{ schemaVersion, path, enabled, total, shown, unfiled, refresh, entries[] }`. Use the `errors` contract for journal entries. The `error` contract describes CLI failures. |
| `hm statusline --json` (`statuslines`) | object | `1` | `{ schemaVersion, statuslines: StatuslineRecord[], canonical: { path, exists, valid, segments?, preset?, command? }, presets, segments }` |
| `hm backup <subcmd> --json` | object | `1` | `list`: `{ schemaVersion, ok, storeDir, snapshots[], totalBlobBytes, blobCount, scanErrors[] }`. `create`/`show`: `{ schemaVersion, ok, snapshot, ... }`. `diff`: `{ schemaVersion, ok, snapshotId, files[], hasErrors }`. `restore`: `{ schemaVersion, ok, dryRun, snapshotId, restored[], skipped[], preRestoreSnapshotId? }`. `export`: `{ schemaVersion, ok, snapshotId, destDir, manifestPath, redacted, warning?, exported[], skipped[] }`. `import`: `{ schemaVersion, ok, snapshotId, importedFrom, sourceDir, imported[], skipped[] }`. `delete`/`prune`: `{ schemaVersion, ok, ... }`. |
| `hm ps --json` (`ram`) | object | `1` | `{ schemaVersion, available, wslVm: { running, ramBytes }, totalAiRamBytes, activeProcesses[], mux: { backend, backends[], panes[] } }`. Each pane in `mux.panes[]` (and `activeProcesses[].muxPanes[]`) includes `agentStatus: { state, kind, app, updatedAt } \| null` (`state`: `blocked` \| `error` \| `done` \| `working` \| `idle`; `kind`: `permission` \| `question` \| `auth` \| `null`; unrecognized Rex `state` values map to `idle`, while empty Rex records, Herdr `unknown`/missing statuses, unavailable/timed-out probes, and `tmux` panes map to `null`; untrusted `msg` and `title` text is omitted), sorted `blocked`, `error`, `done`, `working`, `idle`, then `null`. |
| `hm wsl --json` | object | `1` | Default: `{ schemaVersion, available, error, distros[] }`. `--stop`/`--shutdown` (also with `--dry-run`): `{ schemaVersion, ok, action: "shutdown" \| "stop", distro?, error?, ... }`; `distro` is always present when `action` is `"stop"`. |
| `hm sessions --json` | array | - | `SessionRecord[]` (each with `harnessId`, `harnessName`, `title`, `mtimeMs`, `resumeLabel`). |
| `hm config [subcmd] --json` | object | `1` on `show`, `theme list`, `reset`, `purge`; none on setters | `show`: `{ schemaVersion, path, config }`. `theme list`: `{ schemaVersion, activeTheme, themesDir, themes[], warnings[] }`. Setters: `{ ok, key, value, path, ... }`. `reset`: `{ schemaVersion, ok, path, config, backupId? }`. `purge`: `{ schemaVersion, ok, removed[], unlinkedSymlinks[], missing[], errors[] }`. |
| Structured CLI error (`error`) | object | `1` | `{ schemaVersion, ok: false, error, code?, hint?, ...details }` emitted to stdout when a `--json` invocation fails. |

### Validating CLI payloads at runtime

```js
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateCliJsonPayload } from 'harness-mgr/contracts';

// Start `bin/hm.js` with Node directly: on Windows the `hm` command is a `.cmd` shim that
// `execFileSync` cannot start without a shell.
const hmBin = fileURLToPath(new URL('../bin/hm.js', import.meta.resolve('harness-mgr')));
const raw = execFileSync(process.execPath, [hmBin, 'status', '--json'], { encoding: 'utf8', shell: false });
const parsed = JSON.parse(raw);
const check = validateCliJsonPayload('status', parsed);
if (!check.ok) {
  throw new Error(`Contract mismatch: ${check.errors.join('; ')}`);
}
```

<!-- api-reference:start (generated by scripts/generate-api-docs.mjs; do not edit) -->

## API reference

Generated from JSDoc. Run `npm run api:generate` after you change it.

### `harness-mgr`

Re-exported from `harness-mgr/contracts`: `JSON_SCHEMA_VERSION`, `CLI_JSON_CONTRACTS`, `CLI_JSON_COMMAND_NAMES`, `resolveCliJsonContractName`, `validateCliJsonPayload`, `validateApiEnvelope`.

#### `scanStatus(opts = {})`

Scan installed AI coding harnesses, artifacts, optional companion desktop apps,
utilities, and ecosystem summary counts.

Parameter `[opts]`

```ts
ApiCallOptions & {
  fresh?: boolean,
  includeDesktop?: boolean,
  includeUtilities?: boolean,
  includeEcosystem?: boolean,
  includeVersions?: boolean,
  configDir?: string,
  cacheDir?: string,
  cwd?: string,
  homeDir?: string,
  appDataDir?: string,
  localAppDataDir?: string,
  pathEnv?: string,
  discoveryRoots?: Record<string, any>,
  disableHostDiscoveryRoots?: boolean,
  skipCacheWrite?: boolean,
  config?: Partial<HmConfig>,
  fetchJson?: Function,
  fetchFn?: Function,
  registry?: Record<string, any>,
}
```

Returns

```ts
Promise<ApiResult<{
  harnesses: HarnessItem[],
  artifacts: Array<Record<string, any>>,
  desktopApps: DesktopApp[],
  utilities: Array<Record<string, any>>,
  skills: Array<{ name: string, installedVersion: string | null, source: string | null, commit?: string, sourceType?: string, updatedAt?: string }>,
  ecosystemSummary: { mcps: number, skills: number, lsps: number, hooks: number },
}>>
```

#### `scanEcosystem(opts = {})`

Scan local AI coding ecosystem: configs/auth presence, MCP servers & sync matrix,
agent skills, LSP servers, rules/instructions, and hooks/plugins.

Parameter `[opts]`

```ts
ApiCallOptions & {
  cwd?: string,
  homeDir?: string,
  appDataDir?: string,
  localAppDataDir?: string,
  pathEnv?: string,
  cacheDir?: string,
  installedHarnesses?: HarnessItem[],
  registry?: Record<string, any>,
  configDir?: string,
  config?: Partial<HmConfig>,
  probeLspVersions?: boolean,
  skipCacheWrite?: boolean,
  useWorker?: boolean,
}
```

Returns

```ts
Promise<ApiResult<EcosystemResult>>
```

#### `runDoctor(opts = {})`

Run Harness Doctor diagnostics (`mode: 'host'` default, or fast repo-only `mode: 'project'`).

Parameter `[opts]`

```ts
ApiCallOptions & {
  mode?: 'host' | 'project',
  project?: boolean,
  cwd?: string,
  failOn?: 'error' | 'warn',
  configDir?: string,
  cacheDir?: string,
  homeDir?: string,
  appDataDir?: string,
  localAppDataDir?: string,
  pathEnv?: string,
  includeDesktop?: boolean,
  includeLive?: boolean,
  allowWorkspaceMcp?: boolean,
  skipDiskFootprints?: boolean,
  harnesses?: HarnessItem[],
  artifacts?: Array<Record<string, any>>,
  ecosystem?: EcosystemResult,
  discoveryRoots?: Record<string, any>,
  disableHostDiscoveryRoots?: boolean,
  pathDirs?: string[],
  config?: Partial<HmConfig>,
}
```

Returns

```ts
Promise<ApiResult<Record<string, any>>>
```

#### `listDiscoverCatalog(opts = {})`

List entries from the Discover catalog with optional kind, skill-category, trending, and limit filters.

Parameter `[opts]`

```ts
ApiCallOptions & {
  kind?: string,
  category?: string | null,
  onlyNew?: boolean,
  trending?: boolean,
  limit?: number,
  includeInstalled?: boolean,
  includeUnsupportedPlatforms?: boolean,
  harnesses?: HarnessItem[],
  desktopInfo?: DesktopScanResult | null,
  ecosystem?: EcosystemResult | null,
  registry?: Record<string, any> | null,
  useBundledOnly?: boolean,
  configDir?: string,
  cacheDir?: string,
  config?: Partial<HmConfig>,
  platform?: string,
  isWsl?: boolean,
  cwd?: string,
  repoFiles?: readonly string[],
  hostProbes?: boolean,
}
```

Returns

```ts
Promise<ApiResult<{
  items: Array<Record<string, any>>,
  total: number,
  filter: { kind: string, category: string | null, limit: number, onlyNew: boolean, trending: boolean },
}>>
```

#### `checkVersions(opts = {})`

Check latest upstream versions (and optional GitHub stars) for scanned or provided harnesses.

Parameter `[opts]`

```ts
ApiCallOptions & {
  harnesses?: HarnessItem[],
  force?: boolean,
  includeStars?: boolean,
  skipCacheWrite?: boolean,
  configDir?: string,
  cacheDir?: string,
  discoveryRoots?: Record<string, any>,
  disableHostDiscoveryRoots?: boolean,
  fetchJson?: Function,
  fetchFn?: Function,
  env?: Record<string, string | undefined>,
}
```

Returns

```ts
Promise<ApiResult<{
  harnesses: HarnessItem[],
  summary: {
    total: number,
    installed: number,
    outdated: number,
    upToDate: number,
    ahead: number,
    managed: number,
    pinned: number,
    needsRepair: number,
    unknown: number,
  },
}>>
```

#### `listProcesses(opts = {})`

Snapshot live running AI coding harnesses, companion desktop apps, and WSL2 VM RAM usage.

Parameter `[opts]`

```ts
ApiCallOptions & {
  platform?: string,
  harnesses?: HarnessItem[],
  desktopApps?: DesktopApp[],
  rawProcesses?: Array<Record<string, any>>,
  configDir?: string,
  config?: Partial<HmConfig>,
}
```

Returns

```ts
Promise<ApiResult<{
  available: boolean,
  wslVm: { running: boolean, ramBytes: number },
  totalAiRamBytes: number,
  activeProcesses: Array<Record<string, any>>,
}>>
```

#### `listBackups(opts = {})`

List content-addressable local backup snapshots in the backup store.

Parameter `[opts]`

```ts
ApiCallOptions & {
  backupDir?: string,
  configDir?: string,
  homeDir?: string,
}
```

Returns

```ts
Promise<ApiResult<{
  storeDir: string,
  snapshots: Array<Record<string, any>>,
  totalBlobBytes: number,
  blobCount: number,
  scanErrors: Array<Record<string, any>>,
}>>
```

#### `createBackup(opts = {})`

Create a new local content-addressable backup snapshot.

Parameter `[opts]`

```ts
ApiCallOptions & {
  trigger?: string,
  note?: string,
  paths?: string[],
  backupDir?: string,
  configDir?: string,
  homeDir?: string,
  extraAllowedRoots?: string[],
}
```

Returns

```ts
Promise<ApiResult<{
  snapshot: Record<string, any>,
  storeDir: string,
  deduplicatedCount: number,
  newBlobCount: number,
  totalRawBytes: number,
  retentionWarning?: string,
}>>
```

#### `diffBackup(backupId, opts = {})`

Diff a backup snapshot against current files on disk.

Parameter `backupId`

```ts
string
```

Parameter `[opts]`

```ts
ApiCallOptions & {
  targetPath?: string | null,
  backupDir?: string,
  configDir?: string,
  homeDir?: string,
}
```

Returns

```ts
Promise<ApiResult<{
  snapshotId: string,
  files: Array<Record<string, any>>,
  hasErrors: boolean,
}>>
```

#### `restoreBackup(backupId, opts = {})`

Restore files from a backup snapshot (supports `dryRun: true` preview mode).
A restore that fails partway returns `error.details: { restored, failedPath, preRestoreSnapshotId }`.

Parameter `backupId`

```ts
string
```

Parameter `[opts]`

```ts
ApiCallOptions & {
  targetPath?: string | null,
  dryRun?: boolean,
  backupDir?: string,
  configDir?: string,
  homeDir?: string,
  extraAllowedRoots?: string[],
}
```

Returns

```ts
Promise<ApiResult<{
  dryRun: boolean,
  snapshotId: string,
  preRestoreSnapshotId: string | null,
  restored: Array<Record<string, any>>,
  skipped: Array<Record<string, any>>,
  retentionWarning?: string,
}>>
```

#### `loadConfig(opts = {})`

Load normalized Harness Manager configuration (`config.json`).
Defaults to read-only loading (no legacy directory migration or filesystem writes).
`configDir` selects the config directory; `homeDir` without `configDir` returns `INVALID_OPTIONS`.

Parameter `[opts]`

```ts
ApiCallOptions & {
  configDir?: string,
  readOnly?: boolean,
}
```

Returns

```ts
Promise<ApiResult<{
  path: string,
  config: HmConfig,
}>>
```

#### `saveConfig(config, opts = {})`

Atomically persist a configuration patch (or full replacement when `opts.replace === true`).
`configDir` selects the config directory; `homeDir` without `configDir` returns `INVALID_OPTIONS`
and writes nothing.

Parameter `config`

```ts
Record<string, unknown>
```

Parameter `[opts]`

```ts
ApiCallOptions & {
  configDir?: string,
  replace?: boolean,
}
```

Returns

```ts
Promise<ApiResult<{
  path: string,
  config: HmConfig,
  backupId: string | null,
  backupWarning?: string,
}>>
```

### `harness-mgr/contracts`

#### `JSON_SCHEMA_VERSION`

Current version of the `--json` contracts and API envelopes.

#### `CLI_JSON_CONTRACTS`

Canonical CLI `--json` contract metadata keyed by command name.

Type

```ts
Readonly<Record<string, Readonly<{
  command: string,
  aliases: readonly string[],
  schemaVersion: number,
  rootType: 'object' | 'array' | 'object|array',
  versionedField: boolean,
  summary: string,
  variants: readonly string[],
}>>>
```

#### `CLI_JSON_COMMAND_NAMES`

Canonical command names that have a `--json` contract.

#### `resolveCliJsonContractName(command)`

Resolve a CLI command name or alias to its canonical JSON contract key.

Parameter `command`

```ts
string
```

Returns

```ts
string | null
```

#### `validateCliJsonPayload(command, payload)`

Validate a parsed CLI `--json` payload against its versioned schema contract.

Parameter `command`: CLI subcommand name (e.g. `'status'`, `'doctor'`, `'backup'`, `'error'`) or alias.

```ts
string
```

Parameter `payload`: Parsed JSON value emitted by the CLI command.

```ts
unknown
```

Returns

```ts
{ ok: boolean, command: string, schemaVersion: number, errors: string[] }
```

#### `validateApiEnvelope(envelope)`

Validate a programmatic ESM API response envelope (`{ ok, schemaVersion, data | error }`).

Parameter `envelope`

```ts
unknown
```

Returns

```ts
{ ok: boolean, schemaVersion: number, errors: string[] }
```

<!-- api-reference:end -->

## Semver stability policy

- **Patch releases (`x.y.Z`)**: bug fixes only. No breaking changes to exported ESM function signatures, envelope shapes, or `--json` field types.
- **Minor releases (`x.Y.0`)**: backward-compatible additions only: new exported functions, optional parameters, additive fields on `--json` objects, or new subcommand contracts. Consumers should ignore unknown object properties.
- **Major releases (`X.0.0`)**: required for removing or renaming exported functions, changing existing field types or root types (array vs object), removing documented fields, or incrementing `JSON_SCHEMA_VERSION`.
- **Internal modules**: only `"harness-mgr"` (`src/api.js`) and `"harness-mgr/contracts"` (`src/json-contracts.js`) are public package entrypoints enforced by `package.json` `"exports"`. Deep imports into internal `src/*` paths are unsupported.
