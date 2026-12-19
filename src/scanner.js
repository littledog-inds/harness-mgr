// Host harness scanner, install classifier, update/removal/arch action resolvers, and leftover artifact scanner.
// Thin public barrel: the implementation lives in focused submodules under src/scanner/.

export {
  sanitizeNpmPkgName,
  sanitizeWingetPackageId,
  sanitizeBrewPkgName,
} from './package-names.js';
export {
  getKnownInstallDirs,
} from './scanner/paths.js';
export {
  execCapture,
  parseVersionString,
} from './scanner/exec.js';
export {
  classifyInstall,
} from './scanner/classify.js';
export {
  resolveInstallAction,
  resolveUpdateAction,
  buildRemoveAction,
} from './scanner/update-actions.js';
export {
  createBinaryOwnerLookup,
  resolveBinaryOwnerUpdate,
} from './scanner/owner.js';
export {
  probeBinaryVersion,
  classifyHermesProbeResult,
  getBinaryFileSignature,
  applyCachedProbeFallback,
  resolveHealthWithPath,
} from './scanner/probe.js';
export {
  scanLeftoverArtifacts,
} from './scanner/artifacts.js';
export {
  classifyScriptRuntimeArch,
  buildArchNote,
  buildFixArchAction,
} from './scanner/arch-actions.js';
export {
  scanHostHarnesses,
  scanHostHarnessesFast,
} from './scanner/harnesses.js';
