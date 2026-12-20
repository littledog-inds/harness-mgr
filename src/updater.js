// Harness updater, streaming command runner, npm install-scripts approval, and cleanup utilities.
// Thin public barrel: the implementation lives in focused submodules under src/updater/.

export {
  forceKillActiveStreamingProcesses,
  killProcessTree,
} from './updater/process.js';
export {
  resolveWindowsTaskkillExe,
  resolveWindowsNpmNodeShim,
  resolveWindowsCmdExe,
  resolveWindowsPowerShellExe,
  resolveWindowsCommand,
  buildSafeCmdBatchArgs,
} from './updater/windows.js';
export {
  wrapBashPipefail,
  enforceBashPipefail,
  formatRedactedCommandForLog,
  MAX_STREAM_LINE_CHARS,
  createStreamLineParser,
} from './updater/shell.js';
export {
  isSafeNpmPackageName,
  parseNpmBlockedInstallScriptsDetailed,
  parseNpmBlockedInstallScripts,
  isSafeNpmPackageSpec,
  resolveLocalNpmPrefixFromInvocation,
  buildNpmAllowScriptsRemediation,
  deriveNpmPackageNameFromLockfilePath,
  evaluateNpmAllowScriptsPolicy,
  isPinnableNpmTarballUrl,
} from './updater/npm-scripts-policy.js';
export {
  approveAndRebuildNpmScripts,
} from './updater/npm-scripts-approve.js';
export {
  runStreamingCommand,
  resolveNpmGlobalPrefix,
} from './updater/runner.js';
export {
  updateHostHarness,
  installDiscoverHarness,
  updateWslHarness,
  repairHostHarness,
  runNativeDoctor,
  fixHarnessArch,
  removeInstallAction,
  runDedupeRemovalPlan,
} from './updater/actions.js';
export {
  validateUserPathDir,
  removeDirFromEnvPath,
  resolveUserPathProfile,
  addDirToUserPath,
} from './updater/user-path.js';
export {
  planBackupCleanup,
  cleanLeftoverArtifacts,
  formatBytes,
} from './updater/cleanup.js';
