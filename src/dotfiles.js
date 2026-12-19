// Portable, secret-safe agent dotfiles linking, export/import, and Windows/WSL parity (Issue #290).
// Zero runtime dependencies (Node.js >= 20 built-ins only); all subprocess calls use `shell: false`.
// Thin backwards-compatible re-export facade (#866): implementation lives in focused submodules under src/dotfiles/.

/**
 * @typedef {import('./dotfiles/constants.js').DotfileCategory} DotfileCategory
 * @typedef {import('./dotfiles/constants.js').DotfileLinkMethod} DotfileLinkMethod
 * @typedef {import('./dotfiles/constants.js').DotfileEntryKind} DotfileEntryKind
 * @typedef {import('./dotfiles/constants.js').DotfileEnv} DotfileEnv
 */

export {
  buildWslDotfilesProbeScript,
  buildWslDotfilesWriterScript,
  classifyDotfilePathExclusion,
  collectProposedHostContents,
  compareWslDotfiles,
  detectPlaintextSecrets,
  discoverHostDotfiles,
  discoverSourceDotfiles,
  exportDotfiles,
  getDotfilesStatus,
  inspectAndHashDirectory,
  isExcludedDotfilePath,
  linkDotfiles,
  loadDotfilesState,
  protectDotfilesSource,
  readDotfilesState,
  redactDotfileContent,
  resolveAllowlistedSourceRelPath,
  resolveDotfilesEnv,
  runWithDotfilesLock,
  saveDotfilesState,
  syncWslDotfiles,
  unlinkDotfiles,
} from './dotfiles/index.js';
