// Barrel index re-exporting the 73 public and internal backup-store symbols.

export {
  BACKUP_SCHEMA_VERSION,
  MAX_AUTO_SNAPSHOT_ENTRIES,
  MAX_FILE_BYTES,
  MAX_MANIFEST_BYTES,
  MAX_SKILL_DIR_BYTES,
  MAX_SNAPSHOTS,
  MAX_STORE_BYTES,
  exactFsKey,
  generateSnapshotId,
  isBackupTempFileName,
  isValidSnapshotId,
} from './constants.js';
export {
  classifyBackupTargetEligibility,
  classifyLiveBackupPath,
  classifyPathExclusion,
  computeBackupScope,
  computeCompatibleBackupScopes,
  getAllowedBackupRoots,
  getBackupStoreDir,
  isBinaryBuffer,
  isCapturableLink,
  isPathInsideOrEqual,
  isProtectedBackupAuthPath,
  localCodexHome,
  remapLegacyConfigEntryPath,
  resolveBackupConfigDir,
  resolveBackupPolicy,
} from './policy.js';
export {
  ensureDefaultBackupStoreMigrated,
  hasExplicitBackupStoreOverride,
  withBackupStoreLock,
  withBackupStoreLockAsync,
} from './store.js';
export {
  readAndVerifyBlob,
  readAndVerifyBlobAsync,
  readFileSingleFdForBackup,
  writeBlobAtomic,
  writeFileAtomicSecure,
} from './blobs.js';
export {
  loadAllSnapshotsDetailed,
  readSnapshotManifestFile,
  validateManifestEntry,
} from './manifests.js';
export {
  createLocalAncestryCheck,
  discoverBackupTargets,
  discoverBackupTargetsDetailed,
  discoverBackupTargetsDetailedAsync,
} from './discovery.js';
export {
  pruneBackupStore,
  pruneBackupStoreAsync,
  pruneBackupStoreUnlocked,
  pruneBackupStoreUnlockedAsync,
} from './retention.js';
export {
  createBackupSnapshot,
  createBackupSnapshotUnlocked,
  createPreMutationBackup,
} from './snapshot.js';
export {
  createBackupSnapshotAsync,
  createBackupSnapshotUnlockedAsync,
  createPreMutationBackupAsync,
} from './snapshot-async.js';
export {
  deleteBackupSnapshot,
  deleteBackupSnapshotAsync,
  findUndoBackupSnapshot,
  getBackupSnapshot,
  getBackupSnapshotAsync,
  listBackupSnapshots,
  listBackupSnapshotsAsync,
  publishDoctorCreation,
  publishDotfilesCreations,
  readBackupEntryBytes,
  resolveBackupSnapshotRef,
  setBackupSnapshotPinned,
  setBackupSnapshotPinnedAsync,
  tryWithBackupStoreLock,
} from './queries.js';
export {
  diffBackupSnapshot,
  diffBackupSnapshotAsync,
} from './diff.js';
export {
  restoreBackupSnapshot,
  restoreBackupSnapshotAsync,
} from './restore.js';
export {
  exportBackupSnapshot,
  exportBackupSnapshotAsync,
  importBackupSnapshot,
} from './export.js';
