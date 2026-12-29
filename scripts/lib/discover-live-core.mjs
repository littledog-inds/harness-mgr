// Core catalog filtering, sandbox environment, execution-mode classification, post-install
// verification, failure classification, and reporting for live Discovery install QA (#1185).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { HARNESS_CATALOG } from '../../src/catalog.js';
import { buildDiscoverCatalog, isEntrySupportedInEnvironment } from '../../src/discover.js';
import { resolveHarnessInstallSpec } from '../../src/install-spec.js';
import { IS_WSL } from '../../src/platform.js';
import { loadBundledRegistry, resolveRegistryInstallAction } from '../../src/registry.js';
import { normalizeError, redactForIssue } from './bug-filer.mjs';

export const DISCOVER_CATEGORIES = Object.freeze([
  'harnesses',
  'utilities',
  'mcps',
  'skills',
  'lsps',
  'apps',
]);

export const VALID_CATEGORY_FILTERS = Object.freeze(['all', ...DISCOVER_CATEGORIES]);

export const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 180_000;
export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 900_000;

export const SANDBOX_ISOLATABLE_COMMANDS = Object.freeze(
  new Set(['npm', 'npx', 'uv', 'cargo', 'go', 'bash', 'sh', 'pwsh', 'powershell'])
);

export const SYSTEM_PM_COMMANDS = Object.freeze(
  new Set([
    'brew',
    'winget',
    'flatpak',
    'apt',
    'apt-get',
    'dnf',
    'yum',
    'pacman',
    'zypper',
    'apk',
    'scoop',
    'choco',
    'rustup',
  ])
);

export const SYNTHETIC_USER = 'hmdiscoverqa';

/**
 * Failure classes mapped to GitHub issue taxonomy (`type: bug` vs `type: feature`).
 * @type {Readonly<Record<string, { issueType: 'bug' | 'feature', labels: readonly string[], description: string }>>}
 */
export const FAILURE_CLASSES = Object.freeze({
  missing_update_target: Object.freeze({
    issueType: 'feature',
    labels: Object.freeze(['type: feature', 'area: ecosystem']),
    description: 'An installed Discovery item has no named update target',
  }),
  upgrade_failure: Object.freeze({
    issueType: 'bug',
    labels: Object.freeze(['type: bug', 'area: ecosystem']),
    description: 'Downlevel install, outdated detection, update or post-update verification failed',
  }),
  broken_install_command: Object.freeze({
    issueType: 'bug',
    labels: Object.freeze(['type: bug', 'area: installer', 'triage: needed']),
    description: 'Install command failed or returned invalid structured output',
  }),
  upstream_package_missing: Object.freeze({
    issueType: 'bug',
    labels: Object.freeze(['type: bug', 'area: ecosystem', 'triage: needed']),
    description: 'Upstream package, cask, formula, repo, or skill was renamed, yanked, or 404',
  }),
  missing_prerequisite: Object.freeze({
    issueType: 'feature',
    labels: Object.freeze(['type: feature', 'area: installer', 'triage: needed']),
    description: 'Missing prerequisite toolchain or package manager (needs fallback or clearer preflight)',
  }),
  detection_mismatch: Object.freeze({
    issueType: 'bug',
    labels: Object.freeze(['type: bug', 'area: cli', 'triage: needed']),
    description: 'Install exited 0 but post-install detection or category postcondition did not match',
  }),
  wrong_platforms_declaration: Object.freeze({
    issueType: 'bug',
    labels: Object.freeze(['type: bug', 'area: ecosystem', 'triage: needed']),
    description: 'Catalog platforms declaration does not match real OS/architecture support',
  }),
  non_headless_installer_gap: Object.freeze({
    issueType: 'feature',
    labels: Object.freeze(['type: feature', 'area: installer', 'triage: needed']),
    description: 'Installer requires interactive GUI/elevation or lacks a headless validation path',
  }),
  timeout: Object.freeze({
    issueType: 'bug',
    labels: Object.freeze(['type: bug', 'area: installer', 'triage: needed']),
    description: 'Install or verification command timed out inside the sandbox',
  }),
});

/**
 * Map a Discovery `discoverKind` (`cli`, `tui`, `utility`, `mcp`, `skill`, `lsp`, `app`) to its
 * canonical QA category (`harnesses`, `utilities`, `mcps`, `skills`, `lsps`, `apps`).
 *
 * @param {string | undefined | null} kind
 * @returns {'harnesses' | 'utilities' | 'mcps' | 'skills' | 'lsps' | 'apps'}
 */
export function discoverKindToCategory(kind) {
  switch (String(kind || '').toLowerCase()) {
    case 'cli':
    case 'tui':
    case 'harness':
    case 'harnesses':
      return 'harnesses';
    case 'utility':
    case 'utilities':
      return 'utilities';
    case 'mcp':
    case 'mcps':
      return 'mcps';
    case 'skill':
    case 'skills':
      return 'skills';
    case 'lsp':
    case 'lsps':
      return 'lsps';
    case 'app':
    case 'apps':
      return 'apps';
    default:
      return 'harnesses';
  }
}

/**
 * CLI filter argument for `hm discover <arg> --json --limit all`.
 *
 * @param {string} category
 * @returns {string}
 */
export function categoryToDiscoverCliArg(category) {
  switch (category) {
    case 'harnesses':
      return 'cli';
    case 'utilities':
      return 'utilities';
    case 'mcps':
      return 'mcps';
    case 'skills':
      return 'skills';
    case 'lsps':
      return 'lsps';
    case 'apps':
      return 'apps';
    default:
      return 'all';
  }
}

/**
 * Normalize an install command basename (lowercase, without Windows script extensions).
 *
 * @param {unknown} rawCmd
 * @returns {string}
 */
export function normalizeCmdBase(rawCmd) {
  if (typeof rawCmd !== 'string') return '';
  const trimmed = rawCmd.trim().replace(/^["']|["']$/g, '').trim();
  if (!trimmed) return '';
  const base = trimmed.split(/[\\/]/).filter(Boolean).pop() || '';
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/i, '');
}

/**
 * Resolve the install action that `hm install` will actually select inside an isolated sandbox
 * (`HM_SANDBOX_ROOT` disables host Homebrew in `src/registry.js`).
 *
 * @param {any} item
 * @param {{ platform?: string, isWsl?: boolean }} [opts]
 */
export function resolveSandboxInstallAction(item, { platform = process.platform, isWsl = false } = {}) {
  const kind = item?.discoverKind || item?._kind || 'harness';
  if (kind === 'cli' || kind === 'tui' || kind === 'harness') {
    if (platform === 'win32') return item?.defaultInstall || null;
    const spec = resolveHarnessInstallSpec(item, { platform, brewCmd: null });
    if (spec?.cmd) return spec;
    return resolveRegistryInstallAction(item, 'harness', { platform, isWsl, brewCmd: null });
  }
  return resolveRegistryInstallAction(item, kind, { platform, isWsl, brewCmd: null });
}

/**
 * Load the effective Discovery catalog filtered to `platform` (with host probes disabled so host
 * state never perturbs the catalog list). Defaults `isWsl` to the host `IS_WSL` when targeting
 * `process.platform`.
 *
 * @param {{
 *   platform?: string,
 *   isWsl?: boolean,
 *   registry?: any,
 *   harnesses?: any[],
 * }} [opts]
 * @returns {any[]}
 */
export function loadDiscoverCatalogForPlatform({
  platform = process.platform,
  isWsl = platform === process.platform ? IS_WSL : false,
  registry = loadBundledRegistry(),
  harnesses = HARNESS_CATALOG,
} = {}) {
  const origHarnessById = new Map(
    (harnesses || []).filter((h) => h?.id).map((h) => [String(h.id).toLowerCase(), h])
  );
  const regHarnessById = new Map(
    (registry?.harnesses || []).filter((h) => h?.id).map((h) => [String(h.id).toLowerCase(), h])
  );
  const emptyState = {
    harnesses: harnesses.map((h) => ({ ...h, installed: false })),
    desktopInfo: { apps: [], installed: [], appxAvailable: false },
    utilities: [],
    ecosystem: { mcpServers: [], skills: [], lsps: [] },
  };
  const items = buildDiscoverCatalog(emptyState, {
    platform,
    isWsl,
    registry,
    hostProbes: false,
    includeInstalledApps: true,
    includeInstalledHarnesses: true,
    includeUnsupportedPlatforms: false,
    includeArchived: false,
  });
  const categoryOrder = new Map(DISCOVER_CATEGORIES.map((c, idx) => [c, idx]));
  return items
    .map((item) => {
      const qaCategory = discoverKindToCategory(item.discoverKind || item._kind);
      const idLower = String(item.id || '').toLowerCase();
      // For harnesses, resolve sandboxInstall from the pre-Discovery catalog entry so host
      // Homebrew overrides (e.g. macOS `agy`) do not mask the real sandbox fallback installer.
      const sourceForSandbox =
        qaCategory === 'harnesses'
          ? {
              ...regHarnessById.get(idLower),
              ...origHarnessById.get(idLower),
              discoverKind: item.discoverKind,
              _kind: item._kind,
            }
          : item;
      return {
        ...item,
        qaCategory,
        sandboxInstall: resolveSandboxInstallAction(sourceForSandbox, { platform, isWsl }),
      };
    })
    .sort((a, b) => {
      const ca = categoryOrder.get(a.qaCategory) ?? 99;
      const cb = categoryOrder.get(b.qaCategory) ?? 99;
      if (ca !== cb) return ca - cb;
      const ra = typeof a.popularRank === 'number' ? a.popularRank : 999;
      const rb = typeof b.popularRank === 'number' ? b.popularRank : 999;
      if (ra !== rb) return ra - rb;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });
}

/**
 * Collect the set of all known Discovery item IDs across all platforms (`linux`, `darwin`, `win32`).
 * Used to distinguish typos in `--only` from valid items that simply do not apply to the current OS.
 *
 * @param {{ registry?: any, harnesses?: any[] }} [opts]
 * @returns {Set<string>}
 */
export function collectAllCatalogIds({ registry = loadBundledRegistry(), harnesses = HARNESS_CATALOG } = {}) {
  /** @type {Set<string>} */
  const ids = new Set();
  for (const h of harnesses || []) {
    if (h?.id) ids.add(String(h.id).toLowerCase());
  }
  for (const key of ['apps', 'utilities', 'mcps', 'skills', 'lsps', 'harnesses']) {
    for (const entry of registry?.[key] || []) {
      if (entry?.id) ids.add(String(entry.id).toLowerCase());
    }
  }
  return ids;
}

/**
 * Parse `--shard <k/n>` strictly (1-indexed `k`, `1 <= k <= n <= 100`).
 *
 * @param {string} raw
 * @returns {{ index: number, total: number }}
 */
export function parseShardSpec(raw) {
  const text = String(raw ?? '').trim();
  const match = /^(\d+)\/(\d+)$/.exec(text);
  if (!match) {
    throw new Error(`Invalid --shard "${text}". Expected <k/n> (e.g. 1/4).`);
  }
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isInteger(index) || !Number.isInteger(total) || total < 1 || total > 100 || index < 1 || index > total) {
    throw new Error(`Invalid --shard "${text}". Expected 1 <= k <= n <= 100.`);
  }
  return { index, total };
}

/**
 * Filter a platform catalog by `--category`, `--only`, and `--shard <k/n>` (round-robin sharding).
 *
 * @param {any[]} items
 * @param {{
 *   category?: string,
 *   only?: string[],
 *   shard?: { index: number, total: number } | null,
 *   allCatalogIds?: Set<string> | null,
 * }} [opts]
 * @returns {{ items: any[], unknownIds: string[], inapplicableIds: string[] }}
 */
export function filterAndShardCatalog(
  items,
  { category = 'all', only = [], shard = null, allCatalogIds = null } = {}
) {
  const normCategory = String(category || 'all').toLowerCase();
  if (!VALID_CATEGORY_FILTERS.includes(normCategory)) {
    throw new Error(
      `Invalid --category "${category}". Valid values: ${VALID_CATEGORY_FILTERS.join(', ')}.`
    );
  }
  const platformIds = new Set(items.map((it) => String(it.id || '').toLowerCase()));
  const requestedOnly = [...new Set((only || []).map((id) => String(id || '').trim().toLowerCase()).filter(Boolean))];
  /** @type {string[]} */
  const unknownIds = [];
  /** @type {string[]} */
  const inapplicableIds = [];
  for (const id of requestedOnly) {
    if (!platformIds.has(id)) {
      if (allCatalogIds && allCatalogIds.has(id)) {
        inapplicableIds.push(id);
      } else {
        unknownIds.push(id);
      }
    }
  }
  let filtered = normCategory === 'all' ? [...items] : items.filter((it) => it.qaCategory === normCategory);
  if (requestedOnly.length > 0) {
    const onlySet = new Set(requestedOnly);
    filtered = filtered.filter((it) => onlySet.has(String(it.id || '').toLowerCase()));
  }
  if (shard) {
    filtered = filtered.filter((_, idx) => idx % shard.total === shard.index - 1);
  }
  return { items: filtered, unknownIds, inapplicableIds };
}

/**
 * Extract a read-only package-manager lookup specification for items whose installer uses a system
 * or GUI package manager (`brew`, `winget`, `flatpak`, `rustup`).
 *
 * @param {any} item
 * @returns {{
 *   manager: 'brew' | 'winget' | 'flatpak' | 'rustup' | 'none',
 *   kind: 'cask' | 'formula' | 'winget' | 'flatpak' | 'rustup-component' | 'none',
 *   packageId: string | null,
 *   remote: string | null,
 *   cmd: string | null,
 *   args: string[],
 *   fallbackUrl: string | null,
 * }}
 */
export function extractPackageManagerLookupSpec(item) {
  const action = item?.defaultInstall;
  const cmd = normalizeCmdBase(action?.cmd);
  const args = Array.isArray(action?.args) ? action.args.map((a) => String(a)) : [];
  if (cmd === 'brew') {
    const isCask = args.includes('--cask');
    const tokens = args.filter((a) => !a.startsWith('-') && a !== 'install');
    const pkg = tokens[tokens.length - 1] || null;
    if (pkg) {
      return {
        manager: 'brew',
        kind: isCask ? 'cask' : 'formula',
        packageId: pkg,
        remote: null,
        cmd: 'brew',
        args: isCask ? ['info', '--cask', '--json=v2', pkg] : ['info', '--json=v2', pkg],
        fallbackUrl: isCask
          ? `https://formulae.brew.sh/api/cask/${encodeURIComponent(pkg)}.json`
          : `https://formulae.brew.sh/api/formula/${encodeURIComponent(pkg)}.json`,
      };
    }
  }
  if (cmd === 'winget') {
    const idFlagIdx = args.findIndex((a) => a === '--id' || a === '-i');
    let pkgId = idFlagIdx >= 0 && args[idFlagIdx + 1] ? args[idFlagIdx + 1] : null;
    if (!pkgId) {
      const positional = args.filter((a) => !a.startsWith('-') && a !== 'install');
      pkgId = positional[0] || null;
    }
    if (pkgId) {
      return {
        manager: 'winget',
        kind: 'winget',
        packageId: pkgId,
        remote: null,
        cmd: 'winget',
        args: ['show', '--id', pkgId, '-e', '--accept-source-agreements'],
        fallbackUrl: null,
      };
    }
  }
  if (cmd === 'flatpak') {
    const positional = args.filter((a) => !a.startsWith('-') && a !== 'install');
    const remote = positional.length >= 2 ? positional[0] : 'flathub';
    const appId = positional.length >= 2 ? positional[1] : positional[0] || null;
    if (appId) {
      return {
        manager: 'flatpak',
        kind: 'flatpak',
        packageId: appId,
        remote,
        cmd: 'flatpak',
        args: ['remote-info', remote, appId],
        fallbackUrl: remote === 'flathub' ? `https://flathub.org/api/v2/appstream/${encodeURIComponent(appId)}` : null,
      };
    }
  }
  if (cmd === 'rustup') {
    const compIdx = args.indexOf('add');
    const component = compIdx >= 0 && args[compIdx + 1] ? args[compIdx + 1] : null;
    if (component) {
      return {
        manager: 'rustup',
        kind: 'rustup-component',
        packageId: component,
        remote: null,
        cmd: 'rustup',
        args: ['component', 'list'],
        fallbackUrl: null,
      };
    }
  }
  return {
    manager: 'none',
    kind: 'none',
    packageId: null,
    remote: null,
    cmd: null,
    args: [],
    fallbackUrl: null,
  };
}

/**
 * Classify how an item should be exercised on `platform`:
 * - `'live-install'` (`sandbox-isolated-install`): runs real `hm install <id>` inside an isolated
 *   per-item sandbox and verifies post-install detection & category postconditions.
 * - `'non-headless-validation'`: explicitly classified (`gui-app-installer`, `manual-download-only`,
 *   or `system-pm-unconfined`) and validated via `hm install --dry-run --json` + package-manager
 *   manifest/lookup or manual download metadata check (never silently skipped).
 *
 * @param {any} item
 * @param {string} [platform]
 * @param {{ isWsl?: boolean }} [opts]
 * @returns {{
 *   mode: 'live-install' | 'non-headless-validation',
 *   reason: 'sandbox-isolated-install' | 'gui-app-installer' | 'manual-download-only' | 'system-pm-unconfined',
 *   installCmd: string,
 *   installMethod: string,
 *   sandboxCommand: string | null,
 *   lookupSpec: ReturnType<typeof extractPackageManagerLookupSpec>,
 * }}
 */
export function classifyExecutionMode(item, platform = process.platform, { isWsl = platform === process.platform ? IS_WSL : false } = {}) {
  const category = item?.qaCategory || discoverKindToCategory(item?.discoverKind || item?._kind);
  const platformAction = item?.defaultInstall || null;
  const sandboxAction =
    item?.sandboxInstall !== undefined ? item.sandboxInstall : resolveSandboxInstallAction(item, { platform, isWsl });
  const platformCmd = normalizeCmdBase(platformAction?.cmd);
  const sandboxCmd = normalizeCmdBase(sandboxAction?.cmd);
  // For non-app items, prefer the sandbox-resolved action when it is sandbox-isolatable (e.g.
  // Linux `util-gh` falls back from host Homebrew to `go install` inside `HM_SANDBOX_ROOT`).
  const useSandboxFallback =
    category !== 'apps' &&
    Boolean(sandboxCmd) &&
    SANDBOX_ISOLATABLE_COMMANDS.has(sandboxCmd) &&
    platformCmd !== sandboxCmd;
  const action = useSandboxFallback ? sandboxAction : platformAction;
  const cmd = normalizeCmdBase(action?.cmd);
  const installMethod = String(action?.label || (cmd ? `${cmd} ${(action?.args || []).join(' ')}`.trim() : 'manual')).trim();
  const sandboxCommand = sandboxAction?.label ? String(sandboxAction.label).trim() : null;
  const lookupSpec = extractPackageManagerLookupSpec({ ...item, defaultInstall: action });

  if (!cmd || item?.manualInstall === true) {
    return {
      mode: 'non-headless-validation',
      reason: 'manual-download-only',
      installCmd: cmd || 'manual',
      installMethod,
      sandboxCommand,
      lookupSpec,
    };
  }
  if (category === 'apps') {
    const isHeadlessServer =
      (platform === 'linux' || isWsl) &&
      Boolean(isWsl ? item?.serverInstall?.wsl : item?.serverInstall?.linux) &&
      SANDBOX_ISOLATABLE_COMMANDS.has(cmd);
    if (!isHeadlessServer) {
      return {
        mode: 'non-headless-validation',
        reason: 'gui-app-installer',
        installCmd: cmd,
        installMethod,
        sandboxCommand,
        lookupSpec,
      };
    }
  }
  if (SYSTEM_PM_COMMANDS.has(cmd)) {
    return {
      mode: 'non-headless-validation',
      reason: 'system-pm-unconfined',
      installCmd: cmd,
      installMethod,
      sandboxCommand,
      lookupSpec,
    };
  }
  if (SANDBOX_ISOLATABLE_COMMANDS.has(cmd)) {
    return {
      mode: 'live-install',
      reason: 'sandbox-isolated-install',
      installCmd: cmd,
      installMethod,
      sandboxCommand,
      lookupSpec,
    };
  }
  return {
    mode: 'non-headless-validation',
    reason: 'system-pm-unconfined',
    installCmd: cmd,
    installMethod,
    sandboxCommand,
    lookupSpec,
  };
}

/**
 * Deterministic sandbox directory layout for a single isolated Discovery item run.
 *
 * @param {string} rootDir
 * @param {{ platform?: string }} [opts]
 */
export function buildSandboxLayout(rootDir, { platform = process.platform } = {}) {
  const isWin = platform === 'win32';
  const join = isWin ? path.win32.join : path.posix.join;
  const home = join(rootDir, 'home');
  const npmPrefix = join(rootDir, 'npm-global');
  const npmBin = isWin ? npmPrefix : join(npmPrefix, 'bin');
  const npmModules = isWin ? join(npmPrefix, 'node_modules') : join(npmPrefix, 'lib', 'node_modules');
  const uvToolDir = join(rootDir, 'uv-tools');
  const uvToolBinDir = join(rootDir, 'uv-bin');
  const uvCacheDir = join(rootDir, 'uv-cache');
  const cargoHome = join(rootDir, 'cargo');
  const cargoBin = join(cargoHome, 'bin');
  const cargoTargetDir = join(rootDir, 'cargo-target');
  const rustupHome = join(rootDir, 'rustup');
  const goPath = join(rootDir, 'go');
  const goBin = join(goPath, 'bin');
  const goCache = join(rootDir, 'go-cache');
  const goModCache = join(rootDir, 'go-mod-cache');
  const xdgConfig = join(home, '.config');
  const xdgCache = join(home, '.cache');
  const xdgData = join(home, '.local', 'share');
  const xdgState = join(home, '.local', 'state');
  const localBin = join(home, '.local', 'bin');
  const opencodeBin = join(home, '.opencode', 'bin');
  const appData = join(home, 'AppData', 'Roaming');
  const localAppData = join(home, 'AppData', 'Local');
  return {
    root: rootDir,
    home,
    work: join(rootDir, 'work'),
    tmp: join(rootDir, 'tmp'),
    hmConfig: join(rootDir, 'hm-config'),
    hmCache: join(rootDir, 'hm-cache'),
    hmBackups: join(rootDir, 'hm-backups'),
    toolchainsBin: join(rootDir, 'toolchains-bin'),
    npmPrefix,
    npmBin,
    npmModules,
    npmCache: join(rootDir, 'npm-cache'),
    npmrc: join(home, '.npmrc'),
    npmGlobalConfig: join(npmPrefix, 'etc', 'npmrc'),
    uvToolDir,
    uvToolBinDir,
    uvCacheDir,
    cargoHome,
    cargoBin,
    cargoTargetDir,
    rustupHome,
    goPath,
    goBin,
    goCache,
    goModCache,
    xdgConfig,
    xdgCache,
    xdgData,
    xdgState,
    localBin,
    opencodeBin,
    appData,
    localAppData,
    claudeConfig: join(home, '.claude.json'),
    claudeSkillsDir: join(home, '.claude', 'skills'),
    agentsSkillsDir: join(home, '.agents', 'skills'),
    opencodeConfig: join(xdgConfig, 'opencode', 'opencode.json'),
  };
}

/**
 * Ordered sandbox binary directories where installed tools/shims may land.
 *
 * @param {ReturnType<typeof buildSandboxLayout>} layout
 * @returns {string[]}
 */
export function buildSandboxBinDirs(layout) {
  return [
    layout.npmBin,
    layout.uvToolBinDir,
    layout.cargoBin,
    layout.goBin,
    layout.localBin,
    layout.opencodeBin,
  ];
}

/**
 * Build an allowlisted, host-isolated environment for one item's sandbox so installs never pollute
 * host directories, read host tokens, or cross-contaminate across items.
 *
 * @param {ReturnType<typeof buildSandboxLayout>} layout
 * @param {{
 *   platform?: string,
 *   hostEnv?: Record<string, string | undefined>,
 *   nodeDir?: string,
 *   extraPathDirs?: string[],
 *   confineProbes?: boolean,
 * }} [opts]
 * @returns {Record<string, string>}
 */
export function buildSandboxEnv(
  layout,
  {
    platform = process.platform,
    hostEnv = process.env,
    nodeDir = path.dirname(process.execPath),
    extraPathDirs = [],
    confineProbes = true,
  } = {}
) {
  const isWin = platform === 'win32';
  const delimiter = isWin ? ';' : ':';
  /** @type {Record<string, string>} */
  const inherited = {};
  const allowKeys = isWin
    ? [
        'SystemRoot',
        'windir',
        'ComSpec',
        'PATHEXT',
        'SystemDrive',
        'ProgramFiles',
        'ProgramFiles(x86)',
        'ProgramData',
        'PROCESSOR_ARCHITECTURE',
        'NUMBER_OF_PROCESSORS',
        'SSL_CERT_FILE',
        'SSL_CERT_DIR',
        'HTTP_PROXY',
        'HTTPS_PROXY',
        'NO_PROXY',
      ]
    : ['LANG', 'LC_ALL', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'];
  for (const key of allowKeys) {
    const val = hostEnv?.[key];
    if (typeof val === 'string' && val.length > 0) inherited[key] = val;
  }
  const sysRoot = inherited.SystemRoot || 'C:\\Windows';
  const systemDirs = isWin
    ? [
        path.win32.join(sysRoot, 'System32'),
        sysRoot,
        path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
      ]
    : ['/usr/bin', '/bin'];
  const pathParts = [
    ...buildSandboxBinDirs(layout),
    layout.toolchainsBin,
    nodeDir,
    ...extraPathDirs,
    ...systemDirs,
  ].filter(Boolean);
  const dedupedPath = [...new Set(pathParts)].join(delimiter);

  /** @type {Record<string, string>} */
  const env = {
    ...inherited,
    PATH: dedupedPath,
    HOME: layout.home,
    USERPROFILE: layout.home,
    USER: SYNTHETIC_USER,
    USERNAME: SYNTHETIC_USER,
    LOGNAME: SYNTHETIC_USER,
    APPDATA: layout.appData,
    LOCALAPPDATA: layout.localAppData,
    XDG_CONFIG_HOME: layout.xdgConfig,
    XDG_CACHE_HOME: layout.xdgCache,
    XDG_DATA_HOME: layout.xdgData,
    XDG_STATE_HOME: layout.xdgState,
    TMPDIR: layout.tmp,
    TEMP: layout.tmp,
    TMP: layout.tmp,
    NO_COLOR: '1',
    TERM: 'dumb',
    CI: 'true',
    DISABLE_AUTOUPDATER: '1',
    // Even --version can start a background update outside npm's pinned release.
    TOKENADE_NO_AUTO_UPDATE: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    // Even cline --version can start a detached npm update that races hm update (#1490).
    CLINE_NO_AUTO_UPDATE: '1',
    npm_config_prefix: layout.npmPrefix,
    npm_config_cache: layout.npmCache,
    npm_config_userconfig: layout.npmrc,
    npm_config_globalconfig: layout.npmGlobalConfig,
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
    UV_TOOL_DIR: layout.uvToolDir,
    UV_TOOL_BIN_DIR: layout.uvToolBinDir,
    UV_CACHE_DIR: layout.uvCacheDir,
    CARGO_HOME: layout.cargoHome,
    CARGO_TARGET_DIR: layout.cargoTargetDir,
    RUSTUP_HOME: layout.rustupHome,
    GOPATH: layout.goPath,
    GOBIN: layout.goBin,
    GOCACHE: layout.goCache,
    GOMODCACHE: layout.goModCache,
    GOFLAGS: '-modcacherw',
    HM_CONFIG_DIR: layout.hmConfig,
    HM_CACHE_DIR: layout.hmCache,
    HM_BACKUP_DIR: layout.hmBackups,
    HM_TELEMETRY: '0',
    HM_DISABLE_TELEMETRY: '1',
  };
  if (confineProbes) {
    env.HM_SANDBOX_ROOT = layout.root;
    env.HM_SANDBOX_PROBES = '1';
  }
  return env;
}

/**
 * Parse YAML frontmatter from a SKILL.md file and verify it has a non-empty `name` or `description`.
 *
 * @param {string} markdown
 * @returns {{ valid: boolean, name: string | null, description: string | null }}
 */
export function parseSkillFrontmatter(markdown) {
  const text = String(markdown ?? '').replace(/^\uFEFF/, '');
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---(?:[ \t]*(?:\r?\n|$))/.exec(text);
  if (!match) return { valid: false, name: null, description: null };
  const block = match[1];
  let name = null;
  let description = null;
  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trim();
    const nm = /^name\s*:\s*(.+)$/.exec(line);
    if (nm && !name) name = nm[1].trim().replace(/^["']|["']$/g, '');
    const dm = /^description\s*:\s*(.+)$/.exec(line);
    if (dm && !description) description = dm[1].trim().replace(/^["']|["']$/g, '');
  }
  return { valid: Boolean(name || description), name, description };
}

const NON_OWN_MCP_RUNNERS = new Set(['npx', 'uvx', 'bunx', 'pnpx', 'pipx', 'node', 'python', 'python3', 'docker']);

/**
 * Locate any expected binary/shim for `item` inside `binDirs`.
 *
 * @param {any} item
 * @param {string[]} binDirs
 * @param {{ platform?: string, fsOps?: typeof fs }} [opts]
 * @returns {string | null}
 */
export function findSandboxExecutable(item, binDirs, { platform = process.platform, fsOps = fs } = {}) {
  const isWin = platform === 'win32';
  const mcpCmd =
    typeof item?.mcpConfig?.command === 'string' && !NON_OWN_MCP_RUNNERS.has(normalizeCmdBase(item.mcpConfig.command))
      ? item.mcpConfig.command
      : null;
  const rawNames = [
    item?.checkCmd,
    ...(Array.isArray(item?.commands) ? item.commands : []),
    ...(Array.isArray(item?.altCmds) ? item.altCmds : []),
    mcpCmd,
  ].filter((n) => typeof n === 'string' && n.trim().length > 0);
  const names = [...new Set(rawNames)];
  const exts = isWin ? ['.exe', '.cmd', '.bat', '.ps1', ''] : [''];
  for (const dir of binDirs) {
    for (const name of names) {
      for (const ext of exts) {
        const candidate = path.join(dir, name + ext);
        try {
          const st = fsOps.statSync(candidate);
          if (st.isFile()) return candidate;
        } catch {
          // Candidate missing in this bin dir; try next.
        }
      }
    }
  }
  return null;
}

/**
 * Check whether an npm package is installed inside `layout.npmModules`.
 *
 * @param {string | null | undefined} npmPkg
 * @param {ReturnType<typeof buildSandboxLayout>} layout
 * @param {typeof fs} [fsOps]
 * @returns {boolean}
 */
function hasSandboxNpmPkg(npmPkg, layout, fsOps = fs) {
  if (!npmPkg || typeof npmPkg !== 'string') return false;
  const manifest = path.join(layout.npmModules, ...npmPkg.split('/'), 'package.json');
  try {
    return fsOps.statSync(manifest).isFile();
  } catch {
    return false;
  }
}

/**
 * Verify skill directories and SKILL.md frontmatter exist inside the sandbox.
 *
 * @param {any} item
 * @param {ReturnType<typeof buildSandboxLayout>} layout
 * @param {typeof fs} [fsOps]
 * @returns {{ ok: boolean, foundSkills: string[], invalidFrontmatter: string[] }}
 */
export function verifySandboxSkillFiles(item, layout, fsOps = fs) {
  const expectedIds = Array.isArray(item?.skillIds) ? item.skillIds.map((s) => String(s)) : [];
  const roots = [layout.agentsSkillsDir, layout.claudeSkillsDir];
  /** @type {string[]} */
  const foundSkills = [];
  /** @type {string[]} */
  const invalidFrontmatter = [];

  const checkSkillDir = (dirPath, skillName) => {
    const skillMd = path.join(dirPath, 'SKILL.md');
    let raw = null;
    try {
      raw = fsOps.readFileSync(skillMd, 'utf8');
    } catch {
      return false;
    }
    const fm = parseSkillFrontmatter(raw);
    if (fm.valid) {
      if (!foundSkills.includes(skillName)) foundSkills.push(skillName);
      return true;
    }
    if (!invalidFrontmatter.includes(skillName)) invalidFrontmatter.push(skillName);
    return false;
  };

  for (const root of roots) {
    let entries;
    try {
      entries = fsOps.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      checkSkillDir(path.join(root, ent.name), ent.name);
    }
  }
  const foundLower = new Set(foundSkills.map((s) => s.toLowerCase()));
  const matchedExpected =
    expectedIds.length === 0 ? foundSkills.length > 0 : expectedIds.every((id) => foundLower.has(id.toLowerCase()));
  return {
    ok: matchedExpected && invalidFrontmatter.length === 0,
    foundSkills,
    invalidFrontmatter,
  };
}

/**
 * Verify that the seeded MCP config file (`~/.claude.json`) contains an entry for `item`.
 *
 * @param {any} item
 * @param {ReturnType<typeof buildSandboxLayout>} layout
 * @param {typeof fs} [fsOps]
 * @returns {{ written: boolean, matchedName: string | null }}
 */
export function verifySandboxMcpConfig(item, layout, fsOps = fs) {
  const candidates = new Set(
    [item?.mcpConfig?.serverName, ...(Array.isArray(item?.mcpNames) ? item.mcpNames : [])]
      .filter((n) => typeof n === 'string' && n.trim())
      .map((n) => n.trim().toLowerCase())
  );
  if (candidates.size === 0) return { written: false, matchedName: null };
  let parsed = null;
  try {
    parsed = JSON.parse(fsOps.readFileSync(layout.claudeConfig, 'utf8'));
  } catch {
    return { written: false, matchedName: null };
  }
  const servers = parsed?.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : {};
  for (const key of Object.keys(servers)) {
    if (candidates.has(key.toLowerCase())) {
      return { written: true, matchedName: key };
    }
  }
  return { written: false, matchedName: null };
}

/**
 * Evaluate post-install detection (`hm status --json` + `hm discover --json`) and category-specific
 * postconditions after a live `hm install <id> --yes --json`.
 *
 * @param {{
 *   item: any,
 *   installRes: { code: number, stdout: string, stderr: string, timedOut?: boolean, json?: any },
 *   statusRes?: { code: number, stdout?: string, stderr?: string, timedOut?: boolean, json?: any } | null,
 *   discoverRes?: { code: number, stdout?: string, stderr?: string, timedOut?: boolean, json?: any } | null,
 *   statusJson?: any,
 *   discoverJson?: any,
 *   sandboxLayout: ReturnType<typeof buildSandboxLayout>,
 *   platform?: string,
 *   fsOps?: typeof fs,
 * }} params
 * @returns {{
 *   ok: boolean,
 *   detectedInstalled: boolean,
 *   detectedVersion: string | null,
 *   binaryPath: string | null,
 *   postconditions: Record<string, unknown>,
 *   errors: string[],
 * }}
 */
export function verifyPostInstallResult({
  item,
  installRes,
  statusRes = null,
  discoverRes = null,
  statusJson = null,
  discoverJson = null,
  sandboxLayout,
  platform = process.platform,
  fsOps = fs,
}) {
  const category = item?.qaCategory || discoverKindToCategory(item?.discoverKind || item?._kind);
  const idLower = String(item?.id || '').toLowerCase();
  /** @type {string[]} */
  const errors = [];
  /** @type {Record<string, unknown>} */
  const postconditions = {};
  let detectedInstalled = false;
  /** @type {string | null} */
  let detectedVersion = null;
  /** @type {string | null} */
  let binaryPath = null;

  if (!installRes || installRes.timedOut || installRes.code !== 0) {
    errors.push(
      installRes?.timedOut
        ? `hm install timed out (exit code ${installRes.code ?? -1})`
        : `hm install exited with code ${installRes?.code ?? -1}`
    );
  }
  if (!installRes?.json || typeof installRes.json !== 'object') {
    errors.push('hm install --json did not return valid JSON');
  } else if (installRes.json.ok !== true) {
    errors.push(`hm install JSON reported ok=${String(installRes.json.ok)}`);
  }

  const effectiveStatusJson = statusRes ? statusRes.json : statusJson;
  const effectiveDiscoverJson = discoverRes ? discoverRes.json : discoverJson;

  if (statusRes) {
    if (statusRes.code !== 0 || statusRes.timedOut) {
      errors.push(`hm status --json failed (exit ${statusRes.code}${statusRes.timedOut ? ', timeout' : ''})`);
    } else if (!effectiveStatusJson || typeof effectiveStatusJson !== 'object' || Array.isArray(effectiveStatusJson)) {
      errors.push('hm status --json did not return a valid JSON object');
    }
  }
  if (discoverRes) {
    if (discoverRes.code !== 0 || discoverRes.timedOut) {
      errors.push(`hm discover --json failed (exit ${discoverRes.code}${discoverRes.timedOut ? ', timeout' : ''})`);
    } else if (!Array.isArray(effectiveDiscoverJson)) {
      errors.push('hm discover --json did not return a valid JSON array');
    }
  } else if (discoverJson !== null && !Array.isArray(discoverJson)) {
    errors.push('hm discover --json did not return a valid JSON array');
  }

  const discoverValid = Array.isArray(effectiveDiscoverJson);
  const discoverList = discoverValid ? effectiveDiscoverJson : [];
  const discoverEntry = discoverList.find((d) => String(d?.id || '').toLowerCase() === idLower) || null;
  const binDirs = buildSandboxBinDirs(sandboxLayout);

  if (category === 'harnesses') {
    const statusEntry = (Array.isArray(effectiveStatusJson?.harnesses) ? effectiveStatusJson.harnesses : []).find(
      (h) => String(h?.id || '').toLowerCase() === idLower
    );
    const statusInstalled = Boolean(statusEntry?.installed);
    const discoverHiddenOrInstalled = discoverValid && (!discoverEntry || Boolean(discoverEntry.alreadyInstalled));
    binaryPath = statusEntry?.activePath || findSandboxExecutable(item, binDirs, { platform, fsOps });
    detectedVersion =
      typeof statusEntry?.installedVersion === 'string' &&
      statusEntry.installedVersion.trim() &&
      statusEntry.installedVersion !== 'unknown'
        ? statusEntry.installedVersion.trim()
        : null;
    detectedInstalled = statusInstalled && discoverHiddenOrInstalled;
    postconditions.statusInstalled = statusInstalled;
    postconditions.discoverConsistent = discoverHiddenOrInstalled;
    postconditions.binaryReachable = Boolean(binaryPath);
    if (!statusInstalled) errors.push(`hm status --json did not detect harness "${item.id}" as installed`);
    if (!discoverHiddenOrInstalled) errors.push(`hm discover --json still lists harness "${item.id}" as uninstalled`);
    if (!binaryPath) errors.push(`no reachable binary/shim found in sandbox for harness "${item.id}"`);
  } else if (category === 'utilities') {
    const discoverInstalled = Boolean(discoverEntry?.alreadyInstalled);
    const shortId = idLower.startsWith('util-') ? idLower.slice(5) : idLower;
    const statusUtilities = Array.isArray(effectiveStatusJson?.utilities) ? effectiveStatusJson.utilities : [];
    const statusEntry = statusUtilities.find((u) => {
      const uid = String(u?.id || '').toLowerCase();
      return uid === idLower || uid === shortId || `util-${uid}` === idLower;
    });
    binaryPath = statusEntry?.activePath || findSandboxExecutable(item, binDirs, { platform, fsOps });
    const hasNpm = hasSandboxNpmPkg(item?.npmPkg, sandboxLayout, fsOps);
    detectedVersion =
      typeof statusEntry?.version === 'string' && statusEntry.version.trim() && statusEntry.version !== 'unknown'
        ? statusEntry.version.trim()
        : typeof installRes?.json?.version === 'string' && installRes.json.version.trim()
          ? installRes.json.version.trim()
          : null;
    const statusProvided = Boolean(statusRes || statusJson !== null);
    const hasUtilitiesArray = Array.isArray(effectiveStatusJson?.utilities);
    const statusInstalled = hasUtilitiesArray && Boolean(statusEntry?.installed);
    detectedInstalled = discoverInstalled && (!statusProvided || statusInstalled);
    postconditions.discoverInstalled = discoverInstalled;
    postconditions.statusInstalled = statusProvided ? statusInstalled : null;
    postconditions.binaryReachable = Boolean(binaryPath || hasNpm);
    if (!discoverInstalled) errors.push(`hm discover --json did not detect utility "${item.id}" as alreadyInstalled`);
    if (statusProvided && !hasUtilitiesArray) {
      errors.push('hm status --json did not include a utilities array');
    } else if (statusProvided && !statusInstalled) {
      errors.push(`hm status --json did not report utility "${item.id}" as installed`);
    }
    if (!binaryPath && !hasNpm) errors.push(`no reachable binary/shim or npm package found in sandbox for utility "${item.id}"`);
  } else if (category === 'mcps') {
    const discoverInstalled = Boolean(discoverEntry?.alreadyInstalled);
    const mcpCfgCheck = verifySandboxMcpConfig(item, sandboxLayout, fsOps);
    const harnessStatuses = Array.isArray(installRes?.json?.mcp?.harnesses) ? installRes.json.mcp.harnesses : [];
    const winShimUnsupported =
      platform === 'win32' &&
      harnessStatuses.length > 0 &&
      harnessStatuses.every((h) => h?.status === 'unsupported');
    const pkgPresent =
      hasSandboxNpmPkg(item?.npmPkg, sandboxLayout, fsOps) ||
      Boolean(findSandboxExecutable(item, binDirs, { platform, fsOps }));
    detectedInstalled = discoverInstalled;
    postconditions.discoverInstalled = discoverInstalled;
    postconditions.mcpConfigWritten = mcpCfgCheck.written;
    postconditions.matchedServerName = mcpCfgCheck.matchedName;
    postconditions.windowsShimUnsupported = winShimUnsupported;
    postconditions.packagePresent = pkgPresent;
    if (!discoverInstalled) errors.push(`hm discover --json did not detect MCP "${item.id}" as alreadyInstalled`);
    if (!mcpCfgCheck.written && !(winShimUnsupported && pkgPresent)) {
      errors.push(`MCP config entry for "${item.id}" was not written to sandbox harness config`);
    }
  } else if (category === 'skills') {
    const discoverInstalled = Boolean(discoverEntry?.alreadyInstalled);
    const skillFiles = verifySandboxSkillFiles(item, sandboxLayout, fsOps);
    const statusSkills = Array.isArray(effectiveStatusJson?.skills) ? effectiveStatusJson.skills : [];
    const statusNames = new Set(
      statusSkills.flatMap((s) => [String(s?.id || '').toLowerCase(), String(s?.name || '').toLowerCase()]).filter(Boolean)
    );
    const expectedIds = Array.isArray(item?.skillIds) ? item.skillIds : [];
    const statusMatched =
      expectedIds.length === 0
        ? statusSkills.length > 0
        : expectedIds.some((id) => statusNames.has(String(id).toLowerCase()));
    detectedInstalled = discoverInstalled;
    postconditions.discoverInstalled = discoverInstalled;
    postconditions.statusMatched = statusMatched;
    postconditions.foundSkills = skillFiles.foundSkills;
    postconditions.invalidFrontmatter = skillFiles.invalidFrontmatter;
    if (!discoverInstalled) errors.push(`hm discover --json did not detect skill "${item.id}" as alreadyInstalled`);
    if (!skillFiles.ok) {
      errors.push(
        skillFiles.invalidFrontmatter.length > 0
          ? `invalid SKILL.md frontmatter for: ${skillFiles.invalidFrontmatter.join(', ')}`
          : `expected skill folders/SKILL.md missing in sandbox for "${item.id}"`
      );
    }
    if (!statusMatched) errors.push(`hm status --json did not report installed skills for "${item.id}"`);
  } else if (category === 'lsps') {
    const discoverInstalled = Boolean(discoverEntry?.alreadyInstalled);
    binaryPath = findSandboxExecutable(item, binDirs, { platform, fsOps });
    const hasNpm = hasSandboxNpmPkg(item?.npmPkg, sandboxLayout, fsOps);
    const lspBlock = installRes?.json?.lsp || null;
    const lspHarnesses = Array.isArray(lspBlock?.harnesses) ? lspBlock.harnesses : [];
    const lspWiringErrors = lspHarnesses.filter((h) => h?.status === 'error');
    const lspUnconfigured =
      lspBlock?.configure === true
        ? lspHarnesses.filter(
            (h) => h?.status !== 'unsupported' && h?.status !== 'error' && h?.configured === false
          )
        : [];
    const lspUnsupported = lspHarnesses.filter((h) => h?.status === 'unsupported').map((h) => h?.id);
    detectedVersion =
      typeof installRes?.json?.version === 'string' && installRes.json.version.trim()
        ? installRes.json.version.trim()
        : null;
    detectedInstalled = discoverInstalled;
    postconditions.discoverInstalled = discoverInstalled;
    postconditions.binaryReachable = Boolean(binaryPath || hasNpm);
    postconditions.lspWiringErrors = lspWiringErrors.length;
    postconditions.lspUnconfigured = lspUnconfigured.length;
    postconditions.lspUnsupportedHarnesses = lspUnsupported;
    if (!discoverInstalled) errors.push(`hm discover --json did not detect LSP "${item.id}" as alreadyInstalled`);
    if (!binaryPath && !hasNpm) errors.push(`no reachable LSP binary/shim found in sandbox for "${item.id}"`);
    if (lspBlock?.configure === true && lspBlock.error) {
      errors.push(`LSP harness configuration error for "${item.id}": ${String(lspBlock.error)}`);
    }
    if (lspWiringErrors.length > 0) errors.push(`LSP harness wiring failed for "${item.id}"`);
    if (lspUnconfigured.length > 0) {
      errors.push(
        `LSP harness wiring reported configured=false for "${item.id}" (${lspUnconfigured.map((h) => h?.id || 'unknown').join(', ')})`
      );
    }
  } else if (category === 'apps') {
    const discoverHidden = discoverValid && (!discoverEntry || Boolean(discoverEntry.alreadyInstalled));
    detectedInstalled = discoverHidden;
    postconditions.discoverConsistent = discoverHidden;
    if (!discoverHidden) errors.push(`hm discover --json still lists app "${item.id}" as uninstalled`);
  }

  return {
    ok: errors.length === 0,
    detectedInstalled,
    detectedVersion,
    binaryPath,
    postconditions,
    errors,
  };
}

/**
 * Evaluate non-headless item validation (`hm install --dry-run --json` + package-manager manifest
 * lookup or manual-download metadata check).
 *
 * @param {{
 *   item: any,
 *   modeInfo: ReturnType<typeof classifyExecutionMode>,
 *   dryRunRes: { code: number, stdout: string, stderr: string, timedOut?: boolean, json?: any },
 *   lookupRes?: { attempted: boolean, ok: boolean, method: string, detail?: string, missingTool?: boolean } | null,
 *   manualRes?: { attempted: boolean, ok: boolean, detail?: string } | null,
 *   platform?: string,
 *   isWsl?: boolean,
 * }} params
 * @returns {{ ok: boolean, checks: Record<string, unknown>, errors: string[] }}
 */
export function verifyNonHeadlessValidation({
  item,
  modeInfo,
  dryRunRes,
  lookupRes = null,
  manualRes = null,
  platform = process.platform,
  isWsl = platform === process.platform ? IS_WSL : false,
}) {
  /** @type {string[]} */
  const errors = [];
  /** @type {Record<string, unknown>} */
  const checks = {
    nonHeadlessReason: modeInfo.reason,
    dryRunPlanOk: false,
    platformDeclared: false,
  };

  const supported = isEntrySupportedInEnvironment(item, item?.discoverKind || 'app', { platform, isWsl });
  checks.platformDeclared = supported;
  if (!supported) {
    errors.push(`item "${item?.id}" platforms declaration does not include ${isWsl ? 'wsl' : platform}`);
  }

  const dryOk =
    Boolean(dryRunRes) &&
    dryRunRes.code === 0 &&
    !dryRunRes.timedOut &&
    dryRunRes.json?.ok === true &&
    dryRunRes.json?.dryRun === true &&
    String(dryRunRes.json?.id || '').toLowerCase() === String(item?.id || '').toLowerCase();
  checks.dryRunPlanOk = dryOk;
  if (!dryOk) {
    errors.push(
      `hm install --dry-run --json failed for "${item?.id}" (exit ${dryRunRes?.code ?? -1}${dryRunRes?.timedOut ? ', timeout' : ''})`
    );
  } else if (modeInfo.sandboxCommand) {
    const actualCmd = typeof dryRunRes.json?.command === 'string' ? dryRunRes.json.command.trim() : '';
    const expectedCmd = modeInfo.sandboxCommand;
    const commandMatches = actualCmd.length > 0 && actualCmd === expectedCmd;
    checks.dryRunCommandMatches = commandMatches;
    if (!commandMatches) {
      errors.push(
        actualCmd
          ? `hm install --dry-run selected "${actualCmd}" instead of expected "${expectedCmd}" for "${item?.id}"`
          : `hm install --dry-run omitted expected command "${expectedCmd}" for "${item?.id}"`
      );
    }
  }

  if (modeInfo.reason === 'manual-download-only') {
    const homepage = String(item?.docsUrl || item?.homepage || '').trim();
    const validHomepage = /^https:\/\/[^\s]+$/i.test(homepage);
    checks.validHomepage = validHomepage;
    if (!validHomepage) {
      errors.push(`manual item "${item?.id}" lacks a valid https:// homepage or docsUrl`);
    }
    if (manualRes?.attempted) {
      checks.manualContractOk = Boolean(manualRes.ok);
      if (!manualRes.ok) {
        errors.push(manualRes.detail || `manual install contract check failed for "${item?.id}"`);
      }
    }
  } else if (lookupRes?.attempted) {
    checks.packageLookupMethod = lookupRes.method;
    checks.packageLookupOk = Boolean(lookupRes.ok);
    if (!lookupRes.ok) {
      errors.push(lookupRes.detail || `package-manager lookup (${lookupRes.method}) failed for "${item?.id}"`);
    }
  }

  return { ok: errors.length === 0, checks, errors };
}

const UPSTREAM_MISSING_PATTERNS = [
  /\bE404\b/i,
  /\b404\s+not\s+found\b/i,
  /no\s+cask\s+with\s+this\s+name/i,
  /no\s+available\s+formula/i,
  /no\s+package\s+found\s+matching/i,
  /could\s+not\s+find\s+package/i,
  /not\s+found\s+in\s+(?:the\s+)?registry/i,
  /SKILLS_NO_MATCHING_SKILLS/i,
  /repository\s+not\s+found/i,
  /package\s+.*?\s+is\s+not\s+in\s+this\s+registry/i,
  /\bHTTP\s+404\b/i,
];

const WRONG_PLATFORM_PATTERNS = [
  /\bUNSUPPORTED_PLATFORM\b/i,
  /\bEBADPLATFORM\b/i,
  /not\s+supported\s+on\s+(?:linux|macos|darwin|windows|win32)/i,
  /unsupported\s+(?:platform|os|architecture)/i,
  /incompatible\s+(?:os|platform|architecture)/i,
];

const MISSING_PREREQ_PATTERNS = [
  /\bMISSING_PREREQUISITE\b/,
  /which\s+is\s+not\s+installed/i,
  /command\s+not\s+found/i,
  /not\s+recognized\s+as\s+an\s+internal\s+or\s+external\s+command/i,
  /\bENOENT\b/,
  /missing\s+prerequisite/i,
  /is\s+not\s+installed\s+or\s+not\s+on\s+PATH/i,
  /no\s+default\s+toolchain\s+configured/i,
];

const NON_HEADLESS_PATTERNS = [
  /requires\s+(?:an\s+)?interactive/i,
  /sudo:\s+a\s+terminal\s+is\s+required/i,
  /cannot\s+open\s+display/i,
  /gui\s+required/i,
  /administrator\s+privileges/i,
  /lacks\s+a\s+valid\s+https:\/\//i,
];

/**
 * Classify a failed item run into one of the normalized `FAILURE_CLASSES`, with its GitHub issue
 * type (`bug` vs `feature`), labels, repro command, and detail text.
 *
 * @param {{
 *   item: any,
 *   modeInfo: ReturnType<typeof classifyExecutionMode>,
 *   installRes?: { code: number, stdout?: string, stderr?: string, timedOut?: boolean, json?: any } | null,
 *   statusRes?: { code: number, stdout?: string, stderr?: string, timedOut?: boolean, json?: any } | null,
 *   discoverRes?: { code: number, stdout?: string, stderr?: string, timedOut?: boolean, json?: any } | null,
 *   verifyRes?: { ok: boolean, errors?: string[] } | null,
 *   lookupRes?: { attempted: boolean, ok: boolean, method?: string, detail?: string, missingTool?: boolean, timedOut?: boolean } | null,
 *   platform?: string,
 * }} params
 * @returns {{
 *   failureClass: keyof typeof FAILURE_CLASSES,
 *   issueType: 'bug' | 'feature',
 *   labels: string[],
 *   summary: string,
 *   detail: string,
 *   installMethod: string,
 *   reproCommand: string,
 * }}
 */
export function classifyFailure({
  item,
  modeInfo,
  installRes = null,
  statusRes = null,
  discoverRes = null,
  verifyRes = null,
  lookupRes = null,
  platform = process.platform,
}) {
  const category = item?.qaCategory || discoverKindToCategory(item?.discoverKind || item?._kind);
  const installMethod = modeInfo?.installMethod || 'manual';
  const reproCommand = `node scripts/discover-live-install-qa.mjs --category ${category} --only ${item?.id || 'unknown'}`;
  const combinedParts = [
    ...(verifyRes?.errors || []),
    lookupRes && !lookupRes.ok ? lookupRes.detail || '' : '',
    installRes?.json?.error || '',
    installRes?.stderr || '',
    installRes?.stdout || '',
    statusRes && statusRes.code !== 0 ? statusRes.stderr || statusRes.stdout || '' : '',
    discoverRes && discoverRes.code !== 0 ? discoverRes.stderr || discoverRes.stdout || '' : '',
  ].filter(Boolean);
  const combined = combinedParts.join('\n');
  const structuredCode = typeof installRes?.json?.code === 'string' ? installRes.json.code.trim().toUpperCase() : '';

  /** @type {keyof typeof FAILURE_CLASSES} */
  let failureClass = 'broken_install_command';

  if (installRes?.timedOut || statusRes?.timedOut || discoverRes?.timedOut || lookupRes?.timedOut) {
    failureClass = 'timeout';
  } else if (structuredCode === 'UNSUPPORTED_PLATFORM' || WRONG_PLATFORM_PATTERNS.some((re) => re.test(combined))) {
    failureClass = 'wrong_platforms_declaration';
  } else if (structuredCode === 'MISSING_PREREQUISITE' || lookupRes?.missingTool) {
    failureClass = 'missing_prerequisite';
  } else if (UPSTREAM_MISSING_PATTERNS.some((re) => re.test(combined))) {
    failureClass = 'upstream_package_missing';
  } else if (MISSING_PREREQ_PATTERNS.some((re) => re.test(combined))) {
    failureClass = 'missing_prerequisite';
  } else if (
    modeInfo?.mode === 'live-install' &&
    installRes?.code === 0 &&
    installRes?.json?.ok === true &&
    verifyRes &&
    !verifyRes.ok
  ) {
    failureClass = 'detection_mismatch';
  } else if (
    modeInfo?.reason === 'manual-download-only' ||
    NON_HEADLESS_PATTERNS.some((re) => re.test(combined))
  ) {
    failureClass = 'non_headless_installer_gap';
  }

  const meta = FAILURE_CLASSES[failureClass];
  const primaryError =
    (verifyRes?.errors && verifyRes.errors[0]) ||
    (lookupRes && !lookupRes.ok && lookupRes.detail) ||
    installRes?.json?.error ||
    combined.split(/\r?\n/).find((l) => l.trim().length > 0) ||
    `${failureClass} on ${platform}`;

  return {
    failureClass,
    issueType: meta.issueType,
    labels: [...meta.labels],
    summary: String(primaryError).trim().slice(0, 240),
    detail: combined.trim().slice(0, 4000),
    installMethod,
    reproCommand,
  };
}

/**
 * Deterministic family (cross-OS) and platform-specific fingerprint hashes for deduplicated issue
 * tracking. Reuses `normalizeError` from `scripts/lib/bug-filer.mjs`.
 *
 * @param {{
 *   itemId: string,
 *   category: string,
 *   failureClass: string,
 *   installMethod: string,
 *   detail: string,
 *   platform: string,
 * }} input
 * @returns {{ family: string, fingerprint: string, normalizedError: string }}
 */
export function buildFailureFingerprint({
  itemId,
  category,
  failureClass,
  installMethod,
  detail,
  platform,
}) {
  const normalizedError = normalizeError(detail);
  const base = [
    String(itemId || '').toLowerCase(),
    String(category || '').toLowerCase(),
    String(failureClass || '').toLowerCase(),
    String(installMethod || '').trim().toLowerCase(),
    normalizedError,
  ].join('\u0000');
  const family = crypto.createHash('sha256').update(base).digest('hex').slice(0, 16);
  const fingerprint = crypto
    .createHash('sha256')
    .update(`${base}\u0000${String(platform || '').toLowerCase()}`)
    .digest('hex')
    .slice(0, 16);
  return { family, fingerprint, normalizedError };
}

/**
 * Scrub sandbox paths, secrets, personal usernames, hostnames, and home directories from output.
 *
 * @param {unknown} text
 * @param {{
 *   sandboxRoot?: string | null,
 *   secrets?: string[],
 *   identity?: { home?: string, user?: string, host?: string },
 *   max?: number,
 * }} [opts]
 * @returns {string}
 */
export function scrubSandboxText(text, { sandboxRoot = null, secrets = [], identity = {}, max = 1600 } = {}) {
  let out = String(text ?? '');
  if (sandboxRoot) {
    const jsonEscaped = JSON.stringify(sandboxRoot).slice(1, -1);
    const spellings = [sandboxRoot, jsonEscaped, sandboxRoot.replace(/\\/g, '/')];
    if (sandboxRoot.startsWith('/private/')) spellings.push(sandboxRoot.slice('/private'.length));
    for (const s of [...new Set(spellings)].sort((a, b) => b.length - a.length)) {
      if (s) out = out.split(s).join('<sandbox>');
    }
  }
  out = out.replace(/[A-Za-z]:\\\\Users\\\\[^\\\s"'`]+/gi, '~');
  return redactForIssue(out, { secrets, max, ...identity });
}

/**
 * Aggregate per-item results into a structured JSON report.
 *
 * @param {any[]} itemResults
 * @param {{
 *   platform: string,
 *   arch: string,
 *   platformLabel?: string,
 *   nodeVersion?: string,
 *   hmVersion?: string,
 *   category?: string,
 *   shard?: string | null,
 *   dryRun?: boolean,
 *   startedAt?: string,
 *   finishedAt?: string,
 *   durationMs?: number,
 * }} meta
 */
export function summarizeRunResults(itemResults, meta) {
  const results = Array.isArray(itemResults) ? itemResults : [];
  const counts = {
    total: results.length,
    passed: 0,
    validatedNonHeadless: 0,
    failed: 0,
    dryRunPlanned: 0,
  };
  /** @type {Record<string, { total: number, passed: number, validatedNonHeadless: number, failed: number, dryRunPlanned: number }>} */
  const byCategory = {};
  /** @type {Record<string, number>} */
  const byFailureClass = {};

  for (const r of results) {
    const cat = r.category || 'unknown';
    if (!byCategory[cat]) {
      byCategory[cat] = { total: 0, passed: 0, validatedNonHeadless: 0, failed: 0, dryRunPlanned: 0 };
    }
    byCategory[cat].total += 1;
    if (r.status === 'passed') {
      counts.passed += 1;
      byCategory[cat].passed += 1;
    } else if (r.status === 'validated-non-headless') {
      counts.validatedNonHeadless += 1;
      byCategory[cat].validatedNonHeadless += 1;
    } else if (r.status === 'dry-run') {
      counts.dryRunPlanned += 1;
      byCategory[cat].dryRunPlanned += 1;
    } else {
      counts.failed += 1;
      byCategory[cat].failed += 1;
      const fc = r.failure?.failureClass || 'broken_install_command';
      byFailureClass[fc] = (byFailureClass[fc] || 0) + 1;
    }
  }

  const failures = results
    .filter((r) => r.status === 'failed' && r.failure)
    .map((r) => ({
      itemId: r.id,
      itemName: r.name,
      category: r.category,
      platform: meta.platformLabel || meta.platform,
      os: `${meta.platform}-${meta.arch}`,
      nodeVersion: meta.nodeVersion || process.version,
      hmVersion: meta.hmVersion || 'unknown',
      executionMode: r.executionMode,
      nonHeadlessReason: r.nonHeadlessReason || null,
      installMethod: r.installMethod,
      failureClass: r.failure.failureClass,
      issueType: r.failure.issueType,
      labels: r.failure.labels,
      family: r.failure.family,
      fingerprint: r.failure.fingerprint,
      summary: r.failure.summary,
      detail: r.failure.detail,
      reproCommand: r.failure.reproCommand,
    }));

  return {
    schemaVersion: 1,
    ok: counts.failed === 0,
    platform: meta.platform,
    arch: meta.arch,
    platformLabel: meta.platformLabel || meta.platform,
    nodeVersion: meta.nodeVersion || process.version,
    hmVersion: meta.hmVersion || 'unknown',
    category: meta.category || 'all',
    shard: meta.shard || null,
    dryRun: Boolean(meta.dryRun),
    startedAt: meta.startedAt || new Date().toISOString(),
    finishedAt: meta.finishedAt || new Date().toISOString(),
    durationMs: Number.isFinite(meta.durationMs) ? meta.durationMs : 0,
    counts,
    byCategory,
    byFailureClass,
    results,
    failures,
  };
}

/**
 * Escape a value for a Markdown table cell.
 * @param {unknown} value
 * @returns {string}
 */
function mdCell(value) {
  return String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/[|`<>]/g, (c) => `\\${c}`)
    .trim()
    .slice(0, 140);
}

/**
 * Render a human-readable Markdown summary report from a structured QA run report.
 *
 * @param {ReturnType<typeof summarizeRunResults>} report
 * @returns {string}
 */
export function renderMarkdownReport(report) {
  const lines = [
    `## Discovery Live Install QA — ${mdCell(report.platformLabel)} (${mdCell(report.category)}${report.shard ? `, shard ${mdCell(report.shard)}` : ''})`,
    '',
    `- Status: **${report.ok ? 'PASS' : 'FAIL'}**${report.dryRun ? ' (dry-run)' : ''}`,
    `- Platform: \`${mdCell(report.platform)}-${mdCell(report.arch)}\` · Node \`${mdCell(report.nodeVersion)}\` · hm \`${mdCell(report.hmVersion)}\``,
    `- Totals: **${report.counts.total}** items — ${report.counts.passed} live passed, ${report.counts.validatedNonHeadless} non-headless validated, ${report.counts.dryRunPlanned} dry-run, **${report.counts.failed}** failed (${Math.round((report.durationMs || 0) / 1000)}s)`,
    '',
    '### By Category',
    '',
    '| Category | Total | Live Passed | Non-Headless Validated | Dry-Run | Failed |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
  ];

  for (const cat of DISCOVER_CATEGORIES) {
    const row = report.byCategory?.[cat];
    if (!row) continue;
    lines.push(
      `| \`${cat}\` | ${row.total} | ${row.passed} | ${row.validatedNonHeadless} | ${row.dryRunPlanned} | ${row.failed} |`
    );
  }

  lines.push('', '### Item Results', '', '| Item | Category | Mode / Classification | Status | Duration | Install Method | Notes |', '| --- | --- | --- | --- | ---: | --- | --- |');
  for (const r of report.results || []) {
    const modeLabel = r.nonHeadlessReason ? `${r.executionMode} (${r.nonHeadlessReason})` : r.executionMode;
    const note = r.status === 'failed' ? r.failure?.summary || '' : r.detectedVersion ? `v${r.detectedVersion}` : r.note || '';
    lines.push(
      `| \`${mdCell(r.id)}\` | \`${mdCell(r.category)}\` | ${mdCell(modeLabel)} | **${mdCell(r.status)}** | ${Math.round((r.durationMs || 0) / 1000)}s | \`${mdCell(r.installMethod)}\` | ${mdCell(note)} |`
    );
  }

  if (Array.isArray(report.failures) && report.failures.length > 0) {
    lines.push('', '### Failures', '');
    for (const f of report.failures) {
      lines.push(
        `- **\`${mdCell(f.itemId)}\`** (\`${mdCell(f.failureClass)}\`, \`type: ${f.issueType}\`, family \`${mdCell(f.family)}\`): ${mdCell(f.summary)}`,
        `  - Repro: \`${mdCell(f.reproCommand)}\``
      );
    }
  }

  lines.push('');
  return lines.join('\n');
}
