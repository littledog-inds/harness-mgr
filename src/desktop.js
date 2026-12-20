// Desktop app detection, metadata probing, and detached launching (zero runtime dependencies).
// Thin public barrel: the implementation lives in focused submodules under src/desktop/.

export {
  DESKTOP_CATALOG,
} from './desktop/catalog.js';
export {
  resolveCompanionCandidatePaths,
  getPathAnchoredProcessNames,
  isCompanionProcessPathAnchored,
  detectCompanionBinaries,
} from './desktop/companions.js';
export {
  buildDesktopArchNote,
  execCaptureAbortable,
  runExecCapture,
} from './desktop/shared.js';
export {
  probeWindowsDesktopMeta,
} from './desktop/probe-win.js';
export {
  parseDesktopExecLine,
  isUsrSbinMerged,
  isLinuxZedEditorBinary,
  selectLinuxDesktopEntry,
  evaluateLinuxDesktopArch,
} from './desktop/probe-linux.js';
export {
  parseXmlPlist,
  parseBinaryPlist,
  parseInfoPlist,
} from './desktop/plist.js';
export {
  matchesMacBundleIdAllowlist,
  verifyMacAppBundleIdentity,
  scanMacDesktopApps,
} from './desktop/probe-mac.js';
export {
  scanDesktopApps,
  attachDesktopApps,
  launchDesktopApp,
} from './desktop/index.js';
