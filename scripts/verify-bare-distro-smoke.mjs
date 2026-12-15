#!/usr/bin/env node
// Verify hm on a bare Linux distro container (zero brew, zero go; #723):
//   1. Confirms neither `brew` nor `go` is installed.
//   2. Optionally confirms `/etc/os-release` carries the expected distro ID (e.g. `linuxmint`).
//   3. Runs `hm install util-gh --dry-run --json` and asserts native distro PM resolution (never `go install`).
//   4. Runs `hm install util-lazygit --dry-run --json` and asserts a 2-step executable `installPlan`
//      whose prerequisite `util-go` resolves via the native distro PM (never a dead end).
//   5. Runs `hm status --json` and asserts a clean JSON payload with harnesses, utilities, and nodeRuntime.
//
// Usage:
//   node scripts/verify-bare-distro-smoke.mjs --expect <apt|dnf|yum|zypper|pacman|apk> [--expect-os-id <id>]

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HM_BIN = path.join(ROOT, 'bin', 'hm.js');

export const EXPECTED_NATIVE_SPECS = Object.freeze({
  apt: Object.freeze({ bin: 'apt-get', ghPkg: 'gh', goPkg: 'golang-go' }),
  dnf: Object.freeze({ bin: 'dnf', ghPkg: 'gh', goPkg: 'golang' }),
  yum: Object.freeze({ bin: 'yum', ghPkg: 'gh', goPkg: 'golang' }),
  zypper: Object.freeze({ bin: 'zypper', ghPkg: 'gh', goPkg: 'go' }),
  pacman: Object.freeze({ bin: 'pacman', ghPkg: 'github-cli', goPkg: 'go' }),
  apk: Object.freeze({ bin: 'apk', ghPkg: 'github-cli', goPkg: 'go' }),
});

/** @param {string[]} argv */
export function parseBareDistroArgs(argv) {
  let expected = '';
  let expectOsId = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--expect') expected = String(argv[++i] || '').trim();
    else if (argv[i] === '--expect-os-id') expectOsId = String(argv[++i] || '').trim();
  }
  if (!Object.hasOwn(EXPECTED_NATIVE_SPECS, expected)) {
    return { ok: false, error: `usage: verify-bare-distro-smoke.mjs --expect <${Object.keys(EXPECTED_NATIVE_SPECS).join('|')}> [--expect-os-id <id>]` };
  }
  return { ok: true, expected, expectOsId: expectOsId || null };
}

/**
 * Pure validator for the outputs collected from a bare-distro smoke run.
 *
 * @param {{
 *   expected: keyof typeof EXPECTED_NATIVE_SPECS,
 *   expectOsId?: string | null,
 *   osReleaseText?: string,
 *   forbiddenBinsFound?: string[],
 *   ghDryRun: { code: number | null, json: any, stderr?: string },
 *   lazygitDryRun: { code: number | null, json: any, stderr?: string },
 *   statusRun: { code: number | null, json: any, stderr?: string },
 * }} input
 * @returns {string[]} list of failure descriptions (empty means pass)
 */
export function checkBareDistroResults({
  expected,
  expectOsId = null,
  osReleaseText = '',
  forbiddenBinsFound = [],
  ghDryRun,
  lazygitDryRun,
  statusRun,
}) {
  const failures = [];
  const spec = EXPECTED_NATIVE_SPECS[expected];
  if (!spec) return [`unknown expected package manager: ${expected}`];

  if (Array.isArray(forbiddenBinsFound) && forbiddenBinsFound.length > 0) {
    failures.push(`bare container must have zero brew and zero go, but found: ${forbiddenBinsFound.join(', ')}`);
  }

  if (expectOsId) {
    const m = /^ID=["']?([a-z0-9._-]+)["']?$/m.exec(String(osReleaseText || ''));
    if (!m || m[1] !== expectOsId) {
      failures.push(`/etc/os-release ID=${m ? m[1] : 'missing'}, expected ${expectOsId}`);
    }
  }

  if (ghDryRun.code !== 0 || !ghDryRun.json || ghDryRun.json.ok !== true || ghDryRun.json.dryRun !== true) {
    failures.push(`hm install util-gh --dry-run --json failed (exit ${ghDryRun.code})`);
  } else {
    const cmd = String(ghDryRun.json.command || '');
    if (!cmd.includes(spec.bin) || !cmd.split(/\s+/).includes(spec.ghPkg)) {
      failures.push(`util-gh dry-run resolved command "${cmd}", expected ${spec.bin} with package ${spec.ghPkg}`);
    }
    if (/\bgo\s+install\b/.test(cmd)) {
      failures.push(`util-gh dry-run fell back to go install instead of ${expected}: "${cmd}"`);
    }
    if (ghDryRun.json.missingPrerequisite) {
      failures.push(`util-gh dry-run reported missingPrerequisite=${JSON.stringify(ghDryRun.json.missingPrerequisite)} under ${expected}`);
    }
  }

  if (lazygitDryRun.code !== 0 || !lazygitDryRun.json || lazygitDryRun.json.ok !== true || lazygitDryRun.json.dryRun !== true) {
    failures.push(`hm install util-lazygit --dry-run --json failed (exit ${lazygitDryRun.code})`);
  } else {
    const plan = Array.isArray(lazygitDryRun.json.installPlan) ? lazygitDryRun.json.installPlan : [];
    const first = plan[0];
    const second = plan[1];
    const goCmd = String(first?.command || '');
    const targetCmd = String(second?.command || '');
    if (
      plan.length < 2 ||
      first?.role !== 'prereq' ||
      first?.id !== 'util-go' ||
      !goCmd.includes(spec.bin) ||
      !goCmd.split(/\s+/).includes(spec.goPkg)
    ) {
      failures.push(`util-lazygit installPlan step 1 must install util-go via ${spec.bin} (${spec.goPkg}): ${JSON.stringify(plan)}`);
    } else if (
      second?.role !== 'target' ||
      second?.id !== 'util-lazygit' ||
      !/\bgo\s+install\b/.test(targetCmd)
    ) {
      failures.push(`util-lazygit installPlan step 2 must install util-lazygit via go install after util-go: ${JSON.stringify(plan)}`);
    }
  }

  const rt = statusRun.json?.nodeRuntime;
  const hasNodeRuntime = Boolean(rt && typeof rt === 'object' && typeof rt.version === 'string' && rt.version.trim().length > 0 && rt.manager && typeof rt.manager.id === 'string');
  if (
    statusRun.code !== 0 ||
    !statusRun.json ||
    !Array.isArray(statusRun.json.harnesses) ||
    !Array.isArray(statusRun.json.utilities) ||
    !hasNodeRuntime
  ) {
    failures.push(`hm status --json failed or returned invalid payload / missing nodeRuntime (exit ${statusRun.code})`);
  }
  return failures;
}

function findForbiddenBins(names = ['brew', 'go']) {
  const dirs = [
    ...String(process.env.PATH || '').split(path.delimiter).filter(Boolean),
    '/usr/bin',
    '/usr/local/bin',
    '/home/linuxbrew/.linuxbrew/bin',
    '/opt/homebrew/bin',
  ];
  const found = [];
  for (const name of names) {
    for (const dir of dirs) {
      const cand = path.join(dir, name);
      try {
        if (fs.statSync(cand).isFile()) {
          fs.accessSync(cand, fs.constants.X_OK);
          found.push(`${name} (${cand})`);
          break;
        }
      } catch {
        continue;
      }
    }
  }
  return found;
}

function runHmJson(args, { offline = false } = {}) {
  const env = { ...process.env };
  if (offline) env.HM_OFFLINE = '1';
  else delete env.HM_OFFLINE;
  const res = spawnSync(process.execPath, [HM_BIN, ...args], {
    encoding: 'utf8',
    shell: false,
    env,
    timeout: 60_000,
  });
  let json = null;
  try {
    json = JSON.parse(String(res.stdout || ''));
  } catch {
    json = null;
  }
  return { code: res.status, json, stdout: res.stdout || '', stderr: res.stderr || '' };
}

export function main(argv = process.argv.slice(2)) {
  const parsed = parseBareDistroArgs(argv);
  if (!parsed.ok) {
    console.error(parsed.error);
    return 2;
  }
  let osReleaseText = '';
  if (parsed.expectOsId) {
    try {
      osReleaseText = fs.readFileSync('/etc/os-release', 'utf8');
    } catch {
      osReleaseText = '';
    }
  }
  const forbiddenBinsFound = findForbiddenBins(['brew', 'go']);
  // `hm install` checks online mode before `--dry-run`, so only `hm status` runs offline.
  const ghDryRun = runHmJson(['install', 'util-gh', '--dry-run', '--json'], { offline: false });
  const lazygitDryRun = runHmJson(['install', 'util-lazygit', '--dry-run', '--json'], { offline: false });
  const statusRun = runHmJson(['status', '--json'], { offline: true });

  console.log(`util-gh dry-run: command=${JSON.stringify(ghDryRun.json?.command ?? null)}`);
  console.log(`util-lazygit plan: ${JSON.stringify(lazygitDryRun.json?.installPlan ?? null)}`);
  console.log(`hm status: harnesses=${statusRun.json?.harnesses?.length ?? 0} utilities=${statusRun.json?.utilities?.length ?? 0}`);

  const failures = checkBareDistroResults({
    expected: parsed.expected,
    expectOsId: parsed.expectOsId,
    osReleaseText,
    forbiddenBinsFound,
    ghDryRun,
    lazygitDryRun,
    statusRun,
  });
  if (failures.length > 0) {
    for (const f of failures) console.error(`FAIL ${f}`);
    return 1;
  }
  console.log(`OK bare-distro ${parsed.expected}${parsed.expectOsId ? ` (${parsed.expectOsId})` : ''}: native util-gh, util-lazygit prerequisite plan, and hm status verified`);
  return 0;
}

const realOf = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
if (process.argv[1] && realOf(process.argv[1]) === realOf(fileURLToPath(import.meta.url))) {
  process.exitCode = main();
}
