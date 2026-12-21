// Remote input source tagging and the remote mutation gate (#496)

import { appendActivity } from '../activity-log.js';
import { assertRemoteControlEnabled } from './policy.js';
import { AsyncLocalStorage } from 'node:async_hooks';

const inputSource = new AsyncLocalStorage();

/** `'remote'` while code runs on behalf of remote-control input, otherwise `'local'`. */
export const getInputSource = () => inputSource.getStore() ?? 'local';

/** Run `fn`, and every async continuation it creates, as input from `source`. */
export const runWithInputSource = (source, fn) => inputSource.run(source === 'remote' ? 'remote' : 'local', fn);

const refuse = (denial) => ({ ok: false, code: denial.code, error: denial.error });
const refuseAsync = (denial) => Promise.resolve(refuse(denial));

/**
 * Host-mutating TUI services, as `name: [operation, refusal]`. The refusal mirrors the shape the
 * service returns, so callers report it through their normal failure path.
 *
 * @type {Readonly<Record<string, [string, (denial: { code: string, operation: string, error: string }) => any]>>}
 */
export const GUARDED_SERVICES = Object.freeze({
  saveConfig: ['write config.json', refuse],
  saveConfigSafe: ['write config.json', refuse],
  replaceConfigSafe: ['write config.json', refuse],
  updateHostHarness: ['update a harness', refuseAsync],
  updateWslHarness: ['update a WSL harness', refuseAsync],
  installDiscoverHarness: ['install a package', refuseAsync],
  repairHostHarness: ['reinstall a harness', refuseAsync],
  removeInstallAction: ['uninstall a package', refuseAsync],
  uninstallCatalogItem: ['uninstall an MCP server, skill, utility or LSP', refuseAsync],
  runStreamingCommand: ['run an install command', refuseAsync],
  runSelfUpdate: ['update hm', refuseAsync],
  runNativeDoctor: ['run a harness doctor command', refuseAsync],
  fixHarnessArch: ['apply a Doctor fix', refuseAsync],
  addDirToUserPath: ['change the user PATH', refuseAsync],
  cleanLeftoverArtifacts: ['delete leftover files', refuseAsync],
  approveAndRebuildNpmScripts: ['run npm install scripts', refuseAsync],
  pruneHarnessCache: ['delete cached files', refuseAsync],
  createBackupSnapshot: ['create a backup', refuseAsync],
  createPreMutationBackup: ['create a backup', refuseAsync],
  createPreMutationBackupAsync: ['create a backup', refuseAsync],
  setBackupSnapshotPinned: ['change a backup', refuseAsync],
  deleteBackupSnapshot: ['delete a backup', refuseAsync],
  pruneBackupStore: ['prune backups', refuseAsync],
  exportBackupSnapshot: ['export a backup', refuseAsync],
  restoreBackupSnapshot: ['restore a backup', refuseAsync],
  applyCompareSelection: ['apply compared remote files', refuseAsync],
  exportGoldSetupManifest: ['export a Gold Setup manifest', refuseAsync],
  snapshotSettingsSession: ['create a backup', () => null],
  startInteractiveHandoff: ['launch an agent', (d) => ({ promise: Promise.resolve({ error: new Error(d.error), status: null, signal: null }) })],
  openSplitHandoff: ['launch an agent', refuseAsync],
  launchInMux: ['launch an agent', refuseAsync],
  openSessionInTerminal: ['open a terminal session', refuseAsync],
  focusMuxPane: ['switch the host terminal pane', refuseAsync],
  launchDesktopApp: ['launch a desktop app', refuse],
  openExternalTarget: ['open an external URL or file', () => false],
  terminateWslDistro: ['stop a WSL distribution', refuseAsync],
  shutdownWsl: ['shut down WSL', refuseAsync],
  submitBugReportViaGh: ['create a GitHub issue', refuseAsync],
  captureReproBundle: ['capture a repro bundle', refuseAsync],
});

/**
 * The single execution-time check for host-mutating actions.
 *
 * @param {{ onDenied?: (denial: { code: string, operation: string, error: string, userMessage?: string }) => void }} [opts]
 * @feature remote-control
 * @boundary Remote TUI input cannot authorize host changes. Only typed, plan-bound operations can use scoped grants.
 */
export function createMutationGate({ onDenied } = {}) {
  let denials = 0;
  let lastDenial = null;
  /** `null` when the operation may run, otherwise the denial. */
  function check(operation) {
    if (getInputSource() !== 'remote') return null;
    denials += 1;
    lastDenial = {
      code: 'MUTATION_FORBIDDEN',
      operation,
      error: `MUTATION_FORBIDDEN: remote input cannot ${operation}. Do it at the local keyboard (reopen any dialog first).`,
      userMessage: `Read-only remote session: cannot ${operation}. Use local keyboard.`,
    };
    onDenied?.(lastDenial);
    return lastDenial;
  }
  return {
    check,
    authorize: (operation) => check(operation) === null,
    getDenialCount: () => denials,
    getLastDenial: () => lastDenial,
  };
}

/** Wrap every guarded service present in `services`, in place. */
export function guardMutationServices(services, gate) {
  for (const [name, [operation, refusal]] of Object.entries(GUARDED_SERVICES)) {
    const real = services[name];
    if (typeof real !== 'function') continue;
    services[name] = (...args) => {
      const denial = gate.check(operation);
      return denial ? refusal(denial) : real(...args);
    };
  }
  return services;
}

export const REMOTE_SCOPES = Object.freeze([
  'read:inventory', 'read:screen', 'write:backup', 'write:doctor-tier1',
  'write:sync-artifact', 'write:update', 'exec:launch-harness',
]);
export const GRANT_TTL_MS = 60_000;
export const isPlanHash = (hash) => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash);

/**
 * Keep authority inside one process. A digest on the wire is never itself a grant.
 * @param {string} scope
 * @param {string} hash
 * @param {{side: 'local'|'remote', configDir?: string, now?: () => number}} opts
 * @feature remote-control
 * @boundary Binds one scope and SHA-256 digest for 60 seconds. Consumes before dispatch and refuses unaudited execution.
 */
export function grantCapability(scope, hash, { side, configDir, now = Date.now }) {
  assertRemoteControlEnabled({});
  if (!REMOTE_SCOPES.includes(scope) || !isPlanHash(hash)) throw new Error('Invalid remote capability');
  const issued = now();
  let used = false;
  const audit = (phase) => {
    const result = appendActivity({
      action: 'remote', targets: [scope], outcome: phase === 'failed' ? 'failed' : 'ok',
      summary: `Remote ${side} ${phase} ${scope} plan ${hash.slice(0, 16)}`,
    }, { configDir });
    if (!result.written) throw new Error('Remote operations need a writable activity log');
  };
  const check = () => {
    assertRemoteControlEnabled({});
    const age = now() - issued;
    if (!(age >= 0 && age < GRANT_TTL_MS)) throw new Error('Remote capability expired');
  };
  audit('grant');
  return async (requestedScope, currentHash, execute) => {
    if (used || requestedScope !== scope || currentHash !== hash) throw new Error('Remote capability denied');
    used = true;
    check();
    audit('execute');
    let result;
    try {
      check();
      result = await execute();
    } catch (err) {
      audit('failed');
      throw err;
    }
    audit(result?.ok === false ? 'failed' : 'complete');
    return result;
  };
}
