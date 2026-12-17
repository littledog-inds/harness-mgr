// Remote input source tagging and the remote mutation gate (#496)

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
 * @param {{ allowMutations?: boolean, onDenied?: (denial: { code: string, operation: string, error: string, userMessage?: string }) => void, onAllowed?: (operation: string) => void }} [opts]
 * @feature remote-control
 * @boundary Refuses every host-mutating TUI action that originates from remote input (config writes, installs, updates, uninstalls, Doctor fixers, backup changes, agent and shell launches, external opens, GitHub issue creation) with MUTATION_FORBIDDEN unless the session was started with --remote-allow-mutations, which audit-logs each one.
 */
export function createMutationGate({ allowMutations = false, onDenied, onAllowed } = {}) {
  let denials = 0;
  let lastDenial = null;
  /** `null` when the operation may run, otherwise the denial. */
  function check(operation) {
    if (getInputSource() !== 'remote') return null;
    if (allowMutations === true) {
      onAllowed?.(operation);
      return null;
    }
    denials += 1;
    lastDenial = {
      code: 'MUTATION_FORBIDDEN',
      operation,
      error: `MUTATION_FORBIDDEN: remote input cannot ${operation}. Do it at the local keyboard (reopen any dialog first), or start with --remote-allow-mutations.`,
      userMessage: `Read-only remote session: cannot ${operation}. Use local keyboard or --remote-allow-mutations.`,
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
