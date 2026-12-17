export {
  classifyDotfilePathExclusion,
  isExcludedDotfilePath,
} from './paths.js';
export {
  loadDotfilesState,
  readDotfilesState,
  resolveDotfilesEnv,
  runWithDotfilesLock,
  saveDotfilesState,
} from './state.js';
export {
  detectPlaintextSecrets,
  redactDotfileContent,
} from './redact.js';
export { inspectAndHashDirectory } from './fs-inspect.js';
export {
  discoverHostDotfiles,
  discoverSourceDotfiles,
  resolveAllowlistedSourceRelPath,
} from './discovery.js';
export {
  buildWslDotfilesProbeScript,
  buildWslDotfilesWriterScript,
} from './wsl-transport.js';
export { exportDotfiles } from './export.js';
export {
  linkDotfiles,
  unlinkDotfiles,
} from './link.js';
export {
  collectProposedHostContents,
  compareWslDotfiles,
  syncWslDotfiles,
} from './wsl.js';
export { getDotfilesStatus } from './status.js';
export { protectDotfilesSource } from './protect.js';
