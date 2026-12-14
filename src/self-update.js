// Self-update detection, release/npm version checks, and verified in-place upgrades (zero runtime dependencies).
// Thin public barrel: the implementation lives in focused submodules under src/self-update/.

export { hasActiveProtectedSwap } from './runtime-lifecycle.js';
export { HM_GITHUB_REPO, HM_RELEASES_URL, getAppVersion, getRepoRoot } from './app-version.js';
export { HM_NPM_URL } from './self-update/constants.js';
export { readAppVersionFresh, isGitCheckout, detectInstallMode } from './self-update/detect.js';
export { checkSelfUpdate } from './self-update/check.js';
export { resolveSelfUpdateBash, resolveSelfUpdateNpm } from './self-update/subprocess-env.js';
export {
  parseNpmEexistCollision,
  inspectCollidingHmLauncher,
  isExpectedNpmPrefixDestination,
  buildNpmEexistRemediation,
} from './self-update/npm-collision.js';
export { removeVerifiedCollidingLauncher } from './self-update/npm-staging.js';
export { runSelfUpdate } from './self-update/apply.js';
