// Only publish structured runner events. Package stdout/stderr can contain arbitrary
// credentials, paths and workflow commands, including ones no secret regex recognizes.
import { pathToFileURL } from 'node:url';
import { buildFailureFingerprint, loadDiscoverCatalogForPlatform } from './discover-live-core.mjs';
import { fileDiscoverIssues, loadReportsFromDir } from './discover-live-issues.mjs';

const failures = ['failed-downlevel-install', 'failed-outdated-detect', 'failed-upgrade', 'stale-after-upgrade'];
const platforms = new Map([['linux', 'ubuntu-latest'], ['darwin', 'macos-latest'], ['win32', 'windows-latest']]);
const version = (s) => typeof s === 'string' && /^\d{1,15}\.\d{1,15}\.\d{1,15}$/.test(s) ? s : 'unknown';
const reasons = new Set([
  'missing-toolchain', 'unsupported-update-target', 'cleanup', 'sandbox', 'wrong-skill-tag', 'incomplete-skill-tag', 'update-result',
  'registry-http', 'invalid-metadata', 'registry-unavailable', 'registry-timeout', 'cancelled',
  'update-silent-noop', 'update-wrong-version', 'update-dual-install', 'update-lost-install',
  'update-lost-version', 'update-off-path', 'update-regressed', 'update-manual-success',
]);
for (const phase of ['before', 'after']) {
  for (const problem of ['wiring', 'changed-wiring', 'status', 'status-version', 'status-server', 'discover',
    'discover-wiring', 'discover-install', 'check', 'check-version', 'no-update-action', 'duplicate-install',
    'shims', 'active-path', 'unconfined-active-path', 'unconfined-bin', 'unconfined-shim', 'invalid-command',
    'stale-package', 'missing-command', 'wrong-package', 'invalid-bin', 'missing-shim', 'duplicate-shim',
    'stale-shim', 'missing-skills', 'stale-skill']) reasons.add(phase + '-' + problem);
}
for (const stage of ['seed', 'update', ...reasons]) {
  reasons.add(stage);
  reasons.add(stage + '-timeout');
}

// Only retain known diagnostic codes, never a free-form log line from the artifact.
const diagnostics = new Set(['NOT_INSTALLED', 'SCAN_FAILED', 'INSTALL_VERIFICATION_FAILED', 'AMBIGUOUS_TARGET',
  'ENOENT', 'EACCES', 'EPERM', 'E404', 'ETARGET', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'ERESOLVE']);

export function diagnosticCode(result) {
  if (diagnostics.has(result.json?.code)) return result.json.code;
  const code = /^npm (?:error|ERR!) code ([A-Z0-9]{2,30})\r?$/m.exec(result.stderr)?.[1];
  return diagnostics.has(code) ? code : undefined;
}

function event(row) {
  const reason = reasons.has(row.reason) ? row.reason : 'unknown-error';
  const http = reason.startsWith('registry-') && Number.isInteger(row.httpStatus) &&
    row.httpStatus >= 400 && row.httpStatus <= 599 ? ' http=' + row.httpStatus : '';
  const exit = Number.isInteger(row.exitCode) ? ' exit=' + row.exitCode : '';
  const fallback = row.reinstallVerified === true ? ' reinstall=verified' : '';
  const code = diagnostics.has(row.diagnostic) ? ' code=' + row.diagnostic : '';
  return reason + http + exit + code + fallback;
}

export function upgradeReport(meta) {
  const results = meta.results.map((row) => ({
    ...row,
    coverage: row.status === 'passed' ? 'upgraded' : row.status === 'failed'
      ? row.coverage || 'failed-downlevel-install' : row.status,
  }));
  return { ...meta, suite: 'live-upgrade', results, failures: results.filter((row) => row.status === 'failed') };
}

export function upgradeMarkdown(report) {
  const lines = [
    `# Discovery upgrades on ${report.isWsl ? 'WSL' : report.platform}`,
    '', '| Category | Item | Downlevel | Target | Coverage | Detail |', '|---|---|---|---|---|---|',
  ];
  for (const r of report.results) {
    const detail = r.status === 'failed' ? event(r) : r.reason || '';
    lines.push(`| ${r.category} | ${r.id} | ${r.prior || '-'} | ${r.current || '-'} | ${r.coverage} | ${detail} |`);
  }
  return lines.join('\n') + '\n';
}

// Reports come from unprivileged jobs that ran third-party code. Rebuild every field
// here, including labels, family markers and reproduction commands, from trusted data.
export function upgradeFailures(reports) {
  const catalogs = new Map();
  const out = [];
  for (const report of reports) {
    const { platform, isWsl, maxAgeReleases: age } = report;
    if (report.suite !== 'live-upgrade' || report.dryRun !== false || !platforms.has(platform) ||
        !Number.isSafeInteger(age) || age < 1 || !Array.isArray(report.results)) continue;
    const os = platform === 'linux' && isWsl === true ? 'WSL' : platforms.get(platform);
    if (!catalogs.has(os)) {
      const items = loadDiscoverCatalogForPlatform({ platform, isWsl: os === 'WSL' });
      catalogs.set(os, new Map(items.filter((i) => i.qaCategory !== 'apps').map((i) => [i.id, i])));
    }
    for (const row of report.results) {
      const item = catalogs.get(os).get(row?.id);
      if (!item || row.status !== 'failed' || !failures.includes(row.coverage)) continue;
      const itemId = item.id;
      const category = item.qaCategory;
      const failureClass = row.reason === 'unsupported-update-target' ? 'missing_update_target'
        : row.reason === 'missing-toolchain' ? 'missing_prerequisite' : 'upgrade_failure';
      const installMethod = 'live-upgrade/' + row.coverage;
      const range = version(row.prior) + ' -> ' + version(row.current);
      const { family, fingerprint } = buildFailureFingerprint({
        itemId, category, failureClass, installMethod, platform: os, detail: event(row),
      });
      out.push({
        itemId, category, platform: os, family, fingerprint, failureClass, installMethod, executionMode: 'live-upgrade',
        detail: `${os} ${itemId} ${range} ${row.coverage} ${event(row)}`,
        reproCommand: `node scripts/discover-live-upgrade-qa.mjs --category ${category} --only ${itemId} --max-age-releases ${age}`,
      });
    }
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { reports, skippedFiles } = loadReportsFromDir(process.argv[2]);
  if (!reports.length || skippedFiles.length) throw new Error('Missing or invalid upgrade reports');
  const ledger = await fileDiscoverIssues(upgradeFailures(reports), {
    repo: process.env.GITHUB_REPOSITORY, milestone: 'Dev Tooling & CI',
  });
  console.log(`Created ${ledger.created.length}, commented ${ledger.commented.length}, skipped ${ledger.skipped.length}`);
  if (ledger.failed.length) process.exitCode = 1;
}
