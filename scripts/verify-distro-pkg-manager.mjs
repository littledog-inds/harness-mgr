#!/usr/bin/env node
// Assert that hm attributes distro-installed `rg` and `jq` to the real OS package manager (#422).
// Run inside a distro container after installing ripgrep and jq with that distro's package manager:
//   node scripts/verify-distro-pkg-manager.mjs --expect apt
import { scanInstalledUtilities } from '../src/utilities.js';

const EXPECTED_COMMANDS = {
  apt: (pkg) => `sudo apt update && sudo apt install --only-upgrade ${pkg}`,
  dnf: (pkg) => `sudo dnf upgrade ${pkg}`,
  yum: (pkg) => `sudo yum update ${pkg}`,
  zypper: (pkg) => `sudo zypper update ${pkg}`,
  pacman: (pkg) => `sudo pacman -Syu ${pkg}`,
  apk: (pkg) => `sudo apk upgrade ${pkg}`,
};
const TARGETS = [
  { id: 'util-ripgrep', pkg: 'ripgrep' },
  { id: 'util-jq', pkg: 'jq' },
];

const expectIdx = process.argv.indexOf('--expect');
const expected = expectIdx > -1 ? process.argv[expectIdx + 1] : '';
if (!Object.hasOwn(EXPECTED_COMMANDS, expected)) {
  console.error(`usage: verify-distro-pkg-manager.mjs --expect <${Object.keys(EXPECTED_COMMANDS).join('|')}>`);
  process.exit(2);
}

const utilities = scanInstalledUtilities({ onlyInstalled: true, probeVersions: false });
const failures = [];
for (const { id, pkg } of TARGETS) {
  const u = utilities.find((x) => x.id === id);
  if (!u) {
    failures.push(`${id}: not detected as installed`);
    continue;
  }
  console.log(
    `${id}: path=${u.activePath} source=${u.source} package=${u.osPackageName} updateAction=${u.updateAction ? u.updateAction.label : 'null'} guidance=${u.updateGuidance}`
  );
  const want = {
    source: expected,
    osPackageManager: expected,
    osPackageName: pkg,
    updateGuidance: EXPECTED_COMMANDS[expected](pkg),
    updateAction: null,
  };
  for (const [key, value] of Object.entries(want)) {
    if (u[key] !== value) failures.push(`${id}: ${key} = ${JSON.stringify(u[key])}, expected ${JSON.stringify(value)}`);
  }
}

if (failures.length > 0) {
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log(`OK ${expected}: ${TARGETS.length} utilities attributed to the distro package manager`);
