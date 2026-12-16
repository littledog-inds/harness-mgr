// Lazy command imports. The `string` cast keeps `tsc` from following them into modules that are
// not yet in `jsconfig.typecheck.json`, so `dispatch.js` can be typechecked.
export const loadStatus = () => import(/** @type {string} */ ('./status.js'));
export const loadDoctor = () => import(/** @type {string} */ ('./doctor.js'));
export const loadPackages = () => import(/** @type {string} */ ('./packages.js'));
export const loadUpdateNode = () => import(/** @type {string} */ ('./update-node.js'));
export const loadUninstall = () => import(/** @type {string} */ ('./uninstall.js'));
export const loadLaunch = () => import(/** @type {string} */ ('./launch.js'));
export const loadWorkspace = () => import(/** @type {string} */ ('./workspace.js'));
export const loadEcosystem = () => import(/** @type {string} */ ('./ecosystem.js'));
export const loadConfig = () => import(/** @type {string} */ ('./config.js'));
export const loadSetup = () => import(/** @type {string} */ ('./setup.js'));
export const loadBackup = () => import(/** @type {string} */ ('./backup.js'));
export const loadDotfiles = () => import(/** @type {string} */ ('./dotfiles.js'));
export const loadLog = () => import(/** @type {string} */ ('./log.js'));
export const loadErrors = () => import(/** @type {string} */ ('./errors.js'));
export const loadBugReport = () => import(/** @type {string} */ ('./bug-report.js'));
export const loadTroubleshootReport = () => import(/** @type {string} */ ('./troubleshoot-report.js'));
export const loadRemote = () => import(/** @type {string} */ ('./remote.js'));
export const loadFleet = () => import(/** @type {string} */ ('./fleet.js'));
export const loadCompletion = () => import(/** @type {string} */ ('./completion.js'));
export const loadStatusline = () => import(/** @type {string} */ ('./statusline.js'));
export const loadTelemetry = () => import(/** @type {string} */ ('./telemetry.js'));
export const loadTui = () => import(/** @type {string} */ ('../tui.js'));
export const loadShell = () => import(/** @type {string} */ ('./shell.js'));
export const loadSbom = () => import(/** @type {string} */ ('./sbom.js'));
export const loadRepro = () => import(/** @type {string} */ ('./repro.js'));
export const loadClone = () => import(/** @type {string} */ ('./clone.js'));
