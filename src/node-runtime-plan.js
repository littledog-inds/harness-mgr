// Node.js manager metadata, upgrade plan builder, and global-package reinstall notice (#595, #714).
// Zero runtime dependencies. Pure functions only; no filesystem or subprocess access.

import { tarballGuidance } from './node-tarball-layout.js';

const VERSION_RE = /^v?(\d{1,4})\.(\d{1,6})\.(\d{1,6})$/;
export const SCOOP_APP_RE = /^nodejs[a-z0-9.-]{0,40}$/;
export const BREW_FORMULA_RE = /^node(?:@\d{1,3})?$/;
export const OS_PKG_RE = /^[A-Za-z0-9][A-Za-z0-9.+_@-]{0,127}$/;
const NPM_PKG_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,100}\/)?[a-z0-9][a-z0-9._-]{0,100}$/;
const SAFE_POSIX_TOKEN_RE = /^\/[A-Za-z0-9._/@+-]+$/;

/**
 * Node.js managers hm recognizes. `perVersionPrefix` managers give each Node.js version its own
 * global npm prefix, so a major switch needs global packages reinstalled.
 * @type {Readonly<Record<string, Readonly<{ label: string, kind: 'version-manager' | 'package-manager' | 'distro' | 'installer' | 'bundled' | 'unknown', perVersionPrefix: boolean }>>>}
 */
export const NODE_MANAGERS = Object.freeze({
  volta: Object.freeze({ label: 'Volta', kind: 'version-manager', perVersionPrefix: false }),
  fnm: Object.freeze({ label: 'fnm', kind: 'version-manager', perVersionPrefix: true }),
  nvm: Object.freeze({ label: 'nvm', kind: 'version-manager', perVersionPrefix: true }),
  'nvm-windows': Object.freeze({ label: 'nvm-windows', kind: 'version-manager', perVersionPrefix: true }),
  mise: Object.freeze({ label: 'mise', kind: 'version-manager', perVersionPrefix: true }),
  asdf: Object.freeze({ label: 'asdf', kind: 'version-manager', perVersionPrefix: true }),
  winget: Object.freeze({ label: 'WinGet', kind: 'package-manager', perVersionPrefix: false }),
  scoop: Object.freeze({ label: 'Scoop', kind: 'package-manager', perVersionPrefix: false }),
  choco: Object.freeze({ label: 'Chocolatey', kind: 'package-manager', perVersionPrefix: false }),
  brew: Object.freeze({ label: 'Homebrew', kind: 'package-manager', perVersionPrefix: false }),
  port: Object.freeze({ label: 'MacPorts', kind: 'package-manager', perVersionPrefix: false }),
  snap: Object.freeze({ label: 'snap', kind: 'package-manager', perVersionPrefix: false }),
  nix: Object.freeze({ label: 'Nix', kind: 'package-manager', perVersionPrefix: false }),
  apt: Object.freeze({ label: 'apt (distro package)', kind: 'distro', perVersionPrefix: false }),
  dnf: Object.freeze({ label: 'dnf (distro package)', kind: 'distro', perVersionPrefix: false }),
  yum: Object.freeze({ label: 'yum (distro package)', kind: 'distro', perVersionPrefix: false }),
  zypper: Object.freeze({ label: 'zypper (distro package)', kind: 'distro', perVersionPrefix: false }),
  rpm: Object.freeze({ label: 'rpm (distro package)', kind: 'distro', perVersionPrefix: false }),
  pacman: Object.freeze({ label: 'pacman (distro package)', kind: 'distro', perVersionPrefix: false }),
  apk: Object.freeze({ label: 'apk (distro package)', kind: 'distro', perVersionPrefix: false }),
  system: Object.freeze({ label: 'distro package', kind: 'distro', perVersionPrefix: false }),
  tarball: Object.freeze({ label: 'standalone Node.js tarball', kind: 'installer', perVersionPrefix: true }),
  official: Object.freeze({ label: 'official installer', kind: 'installer', perVersionPrefix: false }),
  bundled: Object.freeze({ label: 'App bundled', kind: 'bundled', perVersionPrefix: false }),
  hermes: Object.freeze({ label: 'Hermes bundled', kind: 'bundled', perVersionPrefix: false }),
  unknown: Object.freeze({ label: 'unknown', kind: 'unknown', perVersionPrefix: false }),
});

/** Homebrew prefixes whose `bin/brew` hm trusts to upgrade a keg it owns. */
/** Kept in sync with `TRUSTED_BREW_BINS` in doctor-fix-node.js. */
export const TRUSTED_BREW_PREFIXES = Object.freeze(['/opt/homebrew', '/usr/local', '/home/linuxbrew/.linuxbrew']);

/**
 * Parse `v22.11.0` / `22.11.0` into numeric parts.
 * @param {unknown} raw
 * @returns {{ version: string, major: number, minor: number, patch: number } | null}
 */
export function parseNodeVersion(raw) {
  const m = VERSION_RE.exec(String(raw ?? '').trim());
  if (!m) return null;
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return { version: `${major}.${minor}.${patch}`, major, minor, patch };
}

/** Validate a Homebrew prefix extracted from a Cellar path (clean absolute POSIX path, no dot-segments). */
export function sanitizeBrewPrefix(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().replace(/\/+$/, '');
  if (!s || !s.startsWith('/') || /[\x00-\x1f\x7f]/.test(s)) return null;
  if (s.split('/').some((seg) => seg === '.' || seg === '..')) return null;
  return s;
}

/** Format an absolute POSIX path for a guided shell command: bare when safe, else single-quoted. */
function quotePosixCmdToken(p) {
  return SAFE_POSIX_TOKEN_RE.test(p) ? p : `'${p.replace(/'/g, "'\\''")}'`;
}

const step = (cmd, args) => ({ cmd, args, label: [cmd, ...args].join(' ') });
const otherRoot = (/** @type {string} */ envVar) =>
  `The Node.js running hm is outside the root that ${envVar} (or its default) names, so the command would change a different install. Run these with ${envVar} set to the root that owns this Node.js.`;
const NEW_SHELL = 'Open a new terminal afterwards so PATH picks up the new version.';

function buildMiseUpgradePlan(manager, auto, guided) {
  const steps = [step('mise', ['use', '-g', 'node@lts'])];
  const pin = typeof manager?.localPin === 'string' && manager.localPin.trim() ? manager.localPin.trim() : null;
  const mismatchNote = manager?.rootMismatch ? [otherRoot('MISE_DATA_DIR')] : [];
  if (!pin) {
    if (manager?.rootMismatch) return guided(steps.map((s) => s.label), [...mismatchNote, NEW_SHELL]);
    return auto(steps, [NEW_SHELL]);
  }
  if (pin === 'MISE_NODE_VERSION') {
    return guided(['mise use -g node@lts'], [
      ...mismatchNote,
      'MISE_NODE_VERSION is set in this environment and overrides the global mise default. Unset or update MISE_NODE_VERSION, then run `mise use -g node@lts` to update the global default.',
      NEW_SHELL,
    ]);
  }
  if (/(?:^|\/)(?:\.node-version|\.nvmrc)$/.test(pin)) {
    return guided([], [
      ...mismatchNote,
      `A project version file (${pin}) pins Node.js for mise here, so \`mise use -g node@lts\` alone will not change it. Update ${pin} to the LTS version and run \`mise install\` (or switch the project with \`mise use node@lts\`).`,
      NEW_SHELL,
    ]);
  }
  if (pin.startsWith('../')) {
    return guided([], [
      ...mismatchNote,
      `A project pin in ${pin} overrides the global mise default, so \`mise use -g node@lts\` alone will not change Node.js here. Run \`mise use node@lts\` in the directory containing ${pin} (or edit ${pin}), and run \`mise use -g node@lts\` if you also want to update the global default.`,
      NEW_SHELL,
    ]);
  }
  return guided(['mise use node@lts'], [
    ...mismatchNote,
    `A project pin in ${pin} overrides the global mise default, so \`mise use -g node@lts\` alone will not change Node.js here. Run \`mise use node@lts\` to update ${pin} (and \`mise use -g node@lts\` if you also want to update the global default).`,
    NEW_SHELL,
  ]);
}

function buildHermesUpgradePlan(lts, platform, guided) {
  const targetLts = lts ? `Node.js ${lts} (Active LTS)` : 'Active LTS Node.js';
  const standaloneHint =
    platform === 'win32'
      ? 'WinGet (`winget install --id OpenJS.NodeJS.LTS -e`) or Scoop (`scoop install nodejs-lts`)'
      : platform === 'darwin'
        ? lts
          ? `Homebrew (\`brew install node@${lts}\`) or a version manager such as fnm or nvm`
          : 'Homebrew or a version manager such as fnm or nvm'
        : 'your platform package manager (or a version manager such as fnm, Volta, or nvm)';
  return guided([], [
    `This Node.js is bundled by Hermes Agent. Install a standalone ${targetLts} via ${standaloneHint} and put it ahead of Hermes on PATH, or update Hermes Agent (\`hermes update\`).`,
    NEW_SHELL,
  ]);
}

/**
 * The manager-specific upgrade to the Active LTS line. `auto` plans run their `steps` (shell: false)
 * after confirmation; the rest are `guided` with exact commands to run by hand.
 *
 * @param {{ id: string, packageName?: string | null, brewPrefix?: string, scope?: string, rootMismatch?: boolean, localPin?: string | null, installStyle?: string | null, wingetProbe?: string | null }} manager
 * @param {{ ltsMajor?: number | null, ltsVersion?: string | null, platform?: string }} [opts]
 * @returns {{ managerId: string, auto: boolean, steps: { cmd: string, args: string[], label: string }[], commands: string[], notes: string[] }}
 */
export function buildNodeUpgradePlan(manager, opts = {}) {
  const id = manager && Object.hasOwn(NODE_MANAGERS, manager.id) ? manager.id : 'unknown';
  const pkg = manager?.packageName || null;
  const lts = Number.isInteger(opts.ltsMajor) && opts.ltsMajor > 0 ? opts.ltsMajor : null;
  const ltsVersion = parseNodeVersion(opts.ltsVersion)?.version ?? null;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const auto = (/** @type {{ cmd: string, args: string[], label: string }[]} */ steps, notes = []) => ({
    managerId: id,
    auto: true,
    steps,
    commands: steps.map((s) => s.label),
    notes,
  });
  const guided = (/** @type {string[]} */ commands, notes = []) => ({ managerId: id, auto: false, steps: [], commands, notes });
  const download = 'Download the LTS installer from https://nodejs.org/en/download and run it; it upgrades the existing install in place.';
  const noTarget = 'The Node.js release index is unavailable, so hm does not know the LTS major. Run `hm doctor` online to get the exact commands.';

  switch (id) {
    // Only packages that track the LTS line upgrade unattended; a Current-channel package would move
    // to a newer non-LTS major, so it gets a guided channel switch instead.
    case 'winget':
      if (pkg === 'OpenJS.NodeJS.LTS') return auto([step('winget', ['upgrade', '--id', 'OpenJS.NodeJS.LTS', '-e'])], [NEW_SHELL]);
      if (pkg === 'OpenJS.NodeJS') {
        return guided(['winget uninstall --id OpenJS.NodeJS -e', 'winget install --id OpenJS.NodeJS.LTS -e'], [
          'OpenJS.NodeJS tracks the Current release line; switch to the LTS package.',
          NEW_SHELL,
        ]);
      }
      return guided(['winget upgrade --id OpenJS.NodeJS.LTS -e'], ['Check the package id with `winget list node` first.', NEW_SHELL]);
    case 'scoop': {
      const scoopEnv = manager?.scope === 'global' ? 'SCOOP_GLOBAL' : 'SCOOP';
      const g = manager?.scope === 'global' ? ' --global' : '';
      const globalNote = manager?.scope === 'global' ? ['This is a global Scoop install; run it from an elevated (administrator) terminal.'] : [];
      const mismatchNote = manager?.rootMismatch ? [otherRoot(scoopEnv)] : [];
      if (pkg === 'nodejs-lts') {
        if (manager?.scope === 'global' || manager?.rootMismatch) {
          return guided([`scoop update nodejs-lts${g}`], [...mismatchNote, ...globalNote, NEW_SHELL]);
        }
        return auto([step('scoop', ['update', 'nodejs-lts'])], [NEW_SHELL]);
      }
      if (pkg && SCOOP_APP_RE.test(pkg)) {
        return guided([`scoop uninstall ${pkg}${g}`, `scoop install nodejs-lts${g}`], [
          ...mismatchNote,
          `The Scoop app ${pkg} does not track the LTS line; switch to nodejs-lts.`,
          ...globalNote,
          NEW_SHELL,
        ]);
      }
      return guided([`scoop update nodejs-lts${g}`], [...mismatchNote, 'Check the app name with `scoop list node` first.', ...globalNote, NEW_SHELL]);
    }
    case 'brew': {
      const formula = pkg && BREW_FORMULA_RE.test(pkg) ? pkg : 'node';
      const kegMajor = /^node@(\d+)$/.exec(formula);
      const prefix = sanitizeBrewPrefix(manager?.brewPrefix);
      const trustedBrewBin = prefix && TRUSTED_BREW_PREFIXES.includes(prefix) ? `${prefix}/bin/brew` : null;
      const brewCmd = trustedBrewBin || (prefix ? quotePosixCmdToken(`${prefix}/bin/brew`) : 'brew');
      if (kegMajor && lts && Number(kegMajor[1]) >= lts) {
        // Run the `brew` of the prefix that owns this keg: with Intel and ARM Homebrew side by side, PATH may name the other one.
        if (trustedBrewBin) return auto([step(trustedBrewBin, ['upgrade', formula])], [NEW_SHELL]);
        return guided([`${brewCmd} upgrade ${formula}`], [NEW_SHELL]);
      }
      if (!lts) return guided([], [noTarget]);
      const optDir = prefix ? `${prefix}/opt` : '<brew prefix>/opt';
      return guided([`${brewCmd} install node@${lts}`, `${brewCmd} unlink ${formula}`, `${brewCmd} link --overwrite --force node@${lts}`], [
        formula === 'node'
          ? 'The Homebrew `node` formula tracks the Current release line, so `brew upgrade node` may skip LTS. These commands switch to the LTS formula.'
          : `${formula} is a versioned formula; move to node@${lts} rather than installing a second Node.js.`,
        `If your PATH lists ${optDir}/${formula}/bin, replace it with ${optDir}/node@${lts}/bin.`,
        NEW_SHELL,
      ]);
    }
    case 'volta': {
      const pinned = 'Volta pins each global tool to the Node.js it was installed with; reinstall them with `volta install` so they move to the new version.';
      if (manager?.rootMismatch) return guided(['volta install node@lts'], [otherRoot('VOLTA_HOME'), pinned]);
      return auto([step('volta', ['install', 'node@lts'])], [pinned]);
    }
    case 'fnm': {
      const steps = [step('fnm', ['install', '--lts']), step('fnm', ['default', 'lts-latest'])];
      if (manager?.rootMismatch) return guided(steps.map((s) => s.label), [otherRoot('FNM_DIR'), NEW_SHELL]);
      return auto(steps, [NEW_SHELL]);
    }
    case 'mise':
      return buildMiseUpgradePlan(manager, auto, guided);
    case 'nvm':
      return guided(["nvm install --lts --reinstall-packages-from=current", "nvm alias default 'lts/*'"], [
        'nvm is a shell function, so hm cannot run it for you. Run these in your shell.',
        NEW_SHELL,
      ]);
    case 'nvm-windows':
      return guided(['nvm install lts', 'nvm use lts'], ['Run these in a terminal; `nvm use` may ask for administrator approval.', NEW_SHELL]);
    case 'asdf':
      // `asdf set` writes its argument to .tool-versions verbatim, so both commands name the exact release.
      if (!ltsVersion) return guided([], [noTarget]);
      return guided([`asdf install nodejs ${ltsVersion}`, `asdf set --home nodejs ${ltsVersion}`], [
        'asdf before 0.16 uses `asdf global nodejs <version>` instead of `asdf set --home`.',
        NEW_SHELL,
      ]);
    case 'choco': {
      const elevated = 'Run these from an elevated (administrator) terminal.';
      if (pkg === 'nodejs') {
        return guided(['choco uninstall nodejs -y', 'choco install nodejs-lts -y'], [
          'The Chocolatey nodejs package tracks the Current release line; switch to nodejs-lts.',
          elevated,
          NEW_SHELL,
        ]);
      }
      return guided(['choco upgrade nodejs-lts -y'], [...(pkg === 'nodejs-lts' ? [] : ['Check the package name with `choco list nodejs` first.']), elevated, NEW_SHELL]);
    }
    case 'snap':
      if (pkg && pkg !== 'node') {
        return guided([], [`This Node.js is bundled inside the "${pkg}" snap rather than the \`node\` snap; update that snap or install Node.js separately.`]);
      }
      if (!lts) return guided([], [noTarget]);
      return guided([`sudo snap refresh node --channel=${lts}/stable`], [NEW_SHELL]);
    case 'port':
      if (!lts) return guided([], [noTarget]);
      return guided([`sudo port install nodejs${lts}`, `sudo port select --set nodejs nodejs${lts}`], [NEW_SHELL]);
    case 'nix': {
      const targetPkg = lts ? `nixpkgs#nodejs_${lts}` : 'an Active LTS nodejs_* package';
      return guided([], [
        `Update the Nix profile entry, flake dev shell, or configuration (e.g. flake.nix, home.nix, configuration.nix) that supplies Node.js to ${targetPkg}.`,
        'For an imperative profile, check `nix profile list` and upgrade or remove the existing Node.js entry before installing the new one (running `nix profile install` over an existing entry conflicts on `bin/node`, and does not update a flake dev shell).',
        'Re-enter your dev shell or open a new terminal afterwards so PATH picks up the new version.',
      ]);
    }
    case 'apt':
    case 'dnf':
    case 'yum':
    case 'zypper':
    case 'rpm':
    case 'pacman':
    case 'apk':
    case 'system': {
      const name = pkg && OS_PKG_RE.test(pkg) ? pkg : 'nodejs';
      const byPm = {
        apt: `sudo apt-get install --only-upgrade ${name}`,
        dnf: `sudo dnf upgrade ${name}`,
        yum: `sudo yum update ${name}`,
        zypper: `sudo zypper update ${name}`,
        pacman: `sudo pacman -Syu ${name}`,
        apk: `sudo apk upgrade ${name}`,
      };
      return guided(Object.hasOwn(byPm, id) ? [byPm[id]] : [], [
        ...(id === 'rpm' ? ['rpm owns this Node.js but hm found no dnf, yum, or zypper; upgrade the package with your distribution tools.'] : []),
        'Distro repositories often lag the Node.js LTS line. If the packaged version stays old, either add the NodeSource repository (its nodejs package replaces the distro one; keep it), or install Node.js with one version manager and then remove the distro nodejs package so only one Node.js stays on PATH.',
      ]);
    }
    case 'tarball':
      return guided([], [tarballGuidance(ltsVersion)]);
    case 'official':
      if (platform === 'win32') {
        const wingetProbe = manager?.wingetProbe || null;
        if (wingetProbe === 'inconclusive' || wingetProbe === 'offline' || wingetProbe === 'skipped') {
          return guided([], [
            download,
            'WinGet ownership could not be verified automatically; if you installed Node.js with WinGet, check `winget list --id OpenJS.NodeJS` to confirm whether `OpenJS.NodeJS` or `OpenJS.NodeJS.LTS` owns this install before running a WinGet upgrade.',
            NEW_SHELL,
          ]);
        }
        if (wingetProbe === 'ambiguous') {
          return guided([], [
            'Multiple Windows Node.js installs or WinGet channels were detected; run `where.exe node` and `winget list --id OpenJS.NodeJS` to confirm which install is active before upgrading or switching channels.',
            'Upgrade via WinGet only if a listed WinGet package owns the active install; if it is a standalone MSI, download the LTS installer from https://nodejs.org/en/download and run it (otherwise resolve the duplicate installs first).',
            NEW_SHELL,
          ]);
        }
        return guided([], [download, NEW_SHELL]);
      }
      if (platform !== 'darwin' || manager?.installStyle === 'archive') {
        const archiveExt = platform === 'linux' ? 'Linux LTS binary archive (.tar.xz)' : 'prebuilt LTS binary archive (.tar.gz / .tar.xz)';
        const tarCmd = platform === 'linux' ? 'tar -xJf' : 'tar -xf';
        return guided([], [
          `Download the ${archiveExt} from https://nodejs.org/en/download and extract it (e.g. with \`${tarCmd}\`).`,
          'Replace the existing install directory or update its symlink so PATH points to the new `bin/node`, then verify with `node -v`.',
          NEW_SHELL,
        ]);
      }
      return guided([], [download, NEW_SHELL]);
    case 'bundled':
      return guided([], ['Another app bundles this Node.js. Leave it intact and switch to a standalone Node.js LTS runtime.']);
    case 'hermes':
      return buildHermesUpgradePlan(lts, platform, guided);
    default:
      return guided([], [
        'hm could not tell which tool installed this Node.js. Upgrade it with the same tool you used to install it.',
        'Do not add a second Node.js manager on top of an existing one; two installs on PATH shadow each other.',
      ]);
  }
}

/**
 * Global-package migration notice for per-version prefix managers (`nvm`, `nvm-windows`, `fnm`, `mise`, `asdf`).
 * @param {{ id: string, label?: string, perVersionPrefix?: boolean }} manager
 * @param {{ npmPackages?: string[], includeHarnessMgr?: boolean }} [opts]
 * @returns {{ packages: string[], command: string, notice: string } | null}
 */
export function buildNodeReinstallNotice(manager, opts = {}) {
  const isVolta = manager?.id === 'volta';
  if (!manager || !Object.hasOwn(NODE_MANAGERS, manager.id) || (!NODE_MANAGERS[manager.id].perVersionPrefix && !isVolta)) return null;
  const packages = [];
  if (opts.includeHarnessMgr !== false) packages.push('harness-mgr');
  for (const p of Array.isArray(opts.npmPackages) ? opts.npmPackages : []) {
    if (typeof p === 'string' && NPM_PKG_RE.test(p) && !packages.includes(p)) packages.push(p);
  }
  const label = NODE_MANAGERS[manager.id].label;
  if (isVolta) {
    if (opts.includeHarnessMgr === false) return null;
    const command = `volta install ${packages.join(' ')}`;
    return {
      packages,
      command,
      notice: `Volta pins each global tool to the Node.js it was installed with. If Volta installed hm, run \`${command}\` after the upgrade so hm runs on the new version.`,
    };
  }
  if (packages.length === 0) {
    return {
      packages,
      command: '',
      notice: `${label} keeps global npm packages per Node.js version. After switching majors, reinstall your global npm tools under the new version.`,
    };
  }
  const command = `npm install -g ${packages.join(' ')}`;
  return {
    packages,
    command,
    notice: `${label} keeps global npm packages per Node.js version. After switching majors, reinstall harness-mgr and npm-installed harnesses under the new version: \`${command}\``,
  };
}
