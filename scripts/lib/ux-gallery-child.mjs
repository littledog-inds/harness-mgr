// Headless TUI over fixed deterministic fixtures for the UX gallery and PR UX checks (#448, #755).
// Started in place of `hm remote spawn --foreground`, with the same arguments. Every service that
// would scan the host, probe WSL, or reach the network is replaced, so no real account data can
// appear in a frame.

import { isColorEnabled } from '../../src/ansi.js';
import { setTruncateStyle } from '../../src/text.js';
import { ASCII_CUT, ASCII_PATH_CUT } from './ux-invariants.mjs';
import { parseArgs } from 'node:util';
import { runHeadlessRemoteTui } from '../../src/remote/headless.js';
import { watchSoakParent } from '../../src/remote/soak-session.js';
import { SAMPLE_DISCOVER_OPTIONS } from './sample-state.mjs';
import { buildUxFixtureState } from './ux-fixtures.mjs';

const { values } = parseArgs({
  strict: false,
  options: { cols: { type: 'string' }, rows: { type: 'string' }, theme: { type: 'string' }, ascii: { type: 'boolean' }, nerd: { type: 'boolean' } },
});
const icons = values.ascii ? 'ascii' : values.nerd ? 'nerd' : 'unicode';
// Tag visible cuts in the isolated fixture only. The gallery restores '.' before saving any frame.
if (icons === 'ascii') setTruncateStyle({ isAsciiIcons: () => true, isColorEnabled, asciiEllipsis: ASCII_CUT, asciiPathMarker: ASCII_PATH_CUT });
const themeId = String(values.theme || 'copper-slate');
const fixture = process.env.HM_UX_FIXTURE || 'default';
const seedModal = process.env.HM_UX_SEED_MODAL || null;
const sample = buildUxFixtureState(fixture, { viewMode: 'full', themeId, seedModal });

const nothing = async () => null;
const none = async () => [];
// Path wrapping changes the About modal height and which background rows remain visible.
const profile = '~/Library/Application Support/harness-mgr/profiles/default';

const ctl = await runHeadlessRemoteTui({
  cols: Number(values.cols),
  rows: Number(values.rows),
  skipInitialRefresh: true,
  iconOverride: icons,
  themeOverride: themeId,
  viewModeOverride: 'full',
  initialState: sample,
  services: {
    getAboutPaths: () => ({
      installDir: '~/src/harness-mgr',
      configDir: `${profile}/config`,
      cacheDir: `${profile}/cache`,
      backupDir: `${profile}/backups`,
    }),
    // Modals reload the config; without this they would swap in the empty sandbox's defaults.
    loadConfig: () => structuredClone(sample.config),
    discoverOptions: SAMPLE_DISCOVER_OPTIONS,
    loadWslCache: () => ({}),
    listWslDistros: none,
    scanWslDistro: nothing,
    scanDesktopApps: nothing,
    scanRunningProcesses: async () => sample.processInfo?.activeProcesses || [],
    scanRecentSessions: none,
    scanHostHarnessesFast: () => sample.harnesses,
    scanHostHarnesses: async () => sample.harnesses,
    scanInstalledUtilitiesAsync: async () => sample.utilities || [],
    scanEcosystem: async () => sample.ecosystem,
    checkLatestVersions: nothing,
    checkUtilityLatestVersions: nothing,
    checkSelfUpdate: nothing,
    refreshRemoteRegistry: nothing,
    fetchReleaseNotes: nothing,
    listLiveMuxPanes: none,
    checkGhCliAvailability: async () => ({ available: true, authenticated: true }),
  },
});
watchSoakParent(ctl);
await ctl.waitForExit();
process.exit(0);
