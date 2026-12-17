// `src/backup.js` and `src/scanner.js` are outside `jsconfig.typecheck.json` (they pull in
// `src/net.js`, `src/registry.js` and `src/versions.js`). Load them through URLs so `tsc` does not follow them, as `src/doctor-fixers.js` does.
const BACKUP_MOD_URL = new URL('../backup.js', import.meta.url);
const BACKUP_CREATED_MOD_URL = new URL('../backup-created-file.js', import.meta.url);
const SCANNER_MOD_URL = new URL('../scanner.js', import.meta.url);

/** @type {Record<string, any>} */
const backupMod = await import(BACKUP_MOD_URL.href);
/** @type {Record<string, any>} */
const backupCreatedMod = await import(BACKUP_CREATED_MOD_URL.href);
/** @type {Record<string, any>} */
const scannerMod = await import(SCANNER_MOD_URL.href);

export const {
  isBinaryBuffer,
  createPreMutationBackup,
  localCodexHome,
  publishDotfilesCreations,
  resolveBackupConfigDir,
  getBackupStoreDir,
} = backupMod;

export const {
  createVerifiedSymlinkExclusive,
  partitionSafeDotfilesTargets,
  collectDotfilesLinkBackupMeta,
  recordDotfilesCreationOutcome,
  finalizeDotfilesLinkReceipts,
} = backupCreatedMod;

export const { execCapture } = scannerMod;
