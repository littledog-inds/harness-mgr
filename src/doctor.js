// Pure diagnostic data engine + redacted Markdown support report generator (zero runtime dependencies).
// Thin public barrel: the implementation lives in focused submodules under src/doctor/.

export { stripJsoncComments } from './ecosystem.js';
export {
  FIX_TIER_BY_KIND,
  getFixTierBadge,
  getFixTierForKind,
  getItemFixTier,
  summarizeFixTiers,
  TIER3_STANDARDIZED_KINDS,
  TIER3_FILE_BACKED_PREVIEW_KINDS,
  buildTier3RemediationSteps,
  getTier3RemediationContract,
  buildRedactedDoctorPreview,
  buildRedactedDoctorHandoffPrompt,
} from './doctor-fixers.js';
export {
  DOCTOR_KIND_META,
  KIND_RANK,
  getDoctorKindRank,
  getDoctorKindCategory,
} from './doctor-kinds.js';
export {
  MAX_CONFIG_VALIDATION_BYTES,
  DEFAULT_CACHE_BLOAT_BYTES,
  DEFAULT_STATE_BLOAT_WARN_BYTES,
  DEFAULT_STATE_BLOAT_ERROR_BYTES,
  DEFAULT_CODEX_TURN_DIFF_REF_WARN_COUNT,
  DEFAULT_CODEX_PROJECT_DOC_MAX_BYTES,
  CLAUDE_MD_WARN_LINES,
  CLAUDE_MD_MAX_BYTES,
  CLAUDE_SUB_RULE_MAX_CHARS,
  CLAUDE_MEMORY_MAX_LINES,
  CLAUDE_MEMORY_MAX_BYTES,
  SKILL_MD_BODY_MAX_LINES,
  CLAUDE_IMPORT_MAX_HOPS,
  CORE_TOOLCHAINS,
  STANDARD_AUTH_ENV_VARS,
  PROVIDER_OVERRIDE_ENV_VARS,
} from './doctor/constants.js';
export {
  checkInstructionAndRulesHygiene,
} from './doctor/instructions.js';
export {
  isTrustedStaleLockPath,
  checkCacheAndLocks,
} from './doctor/locks-cache.js';
export {
  checkAuthPresence,
} from './doctor/auth.js';
export {
  isMacCryptexPath,
  checkPathAndToolchains,
} from './doctor/toolchains.js';
export {
  isWslUncPath,
} from './doctor/helpers.js';
export {
  getBatchNativeDoctorTargets,
  runDoctorDiagnostics,
  attachLiveProbeResults,
} from './doctor/diagnostics.js';
export {
  validateConfigSyntax,
} from './doctor/syntax.js';
export {
  validateTomlSyntax,
} from './doctor/toml.js';
export {
  validateYamlSyntax,
} from './doctor/yaml.js';
export {
  checkConfigSecurity,
} from './doctor/security.js';
export {
  checkEcosystemHealth,
} from './doctor/ecosystem-health.js';
export {
  isOwnedWindowsShimFile,
  isOwnedPosixWrapperContent,
  hasVerifiedReleaseMarkerNonblocking,
  detectInstallModeNonblocking,
  deriveNpmGlobalPackageAndPrefix,
  deriveVerifiedBrewBinary,
  isReleaseDirSafeForRecursiveCleanup,
} from './doctor/install-inspect.js';
export {
  detectCloudSyncProvider,
  checkHmInstallHygiene,
} from './doctor/installs.js';
export {
  buildCleanupCommandsForInstall,
} from './doctor/install-cleanup.js';
export {
  checkNpmAllowScriptsHygiene,
} from './doctor/npm-scripts.js';
export {
  redactReportText,
  buildDoctorReport,
} from './doctor/report.js';
