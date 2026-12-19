// Utility discovery, source classification, OS package ownership, version probing, and unified Installed row builders.
// Thin public facade: the implementation lives in focused submodules under src/utilities/.

export { isUncPath } from './utilities/paths.js';
export {
  OS_MANAGED_UTILITY_SOURCES,
  isOsManagedUtilitySource,
  createOsPackageOwnerResolver,
  buildUtilityUpdateGuidance,
  describeUtilityPackageOwner,
} from './utilities/os-owners.js';
export {
  detectBundledUtilityHarness,
  classifyUtilitySource,
  isNonActionableUtility,
} from './utilities/classify.js';
export {
  resolveStandaloneUtilityInstallAction,
  resolveStandaloneInstallerCommand,
  resolveInstallItemOutsideCheckout,
  checkBundledPathPrecedence,
} from './utilities/installers.js';
export {
  buildUtilityUpdateWithheldReason,
  buildUtilityUpdateAction,
  buildUtilityUninstallAction,
} from './utilities/actions.js';
export {
  extractSemver,
  resolveUtilityProbeInvocation,
  probeUtilityVersionAsync,
} from './utilities/probe.js';
export {
  buildUtilityScanContext,
  scanInstalledUtilities,
  getInstalledUtilities,
  scanInstalledUtilitiesAsync,
  getInstalledUtilitiesAsync,
} from './utilities/detect.js';
export {
  createWingetUtilityOwnerResolver,
  probeWingetUtilityPackageAsync,
} from './winget-owner.js';
export { checkUtilityLatestVersions } from './utilities/latest.js';
export {
  INSTALLED_UNIFIED_FILTERS,
  buildUnifiedInstalledRows,
  filterUnifiedInstalledRows,
} from './utilities/unified-rows.js';
