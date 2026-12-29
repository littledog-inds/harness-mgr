import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveWindowsNpmNodeShim } from '../../src/updater.js';
import { scanLsps } from '../../src/ecosystem/lsps.js';
import { refreshUvLaunchers, sameLauncher } from '../../scripts/lib/discover-upgrade-wiring.mjs';
import { buildSingleUpdatePreview } from '../../src/cli/update-plan.js';
import { writeFileAtomic } from '../../src/fs-safe.js';
import { runSubprocess } from '../../scripts/discover-live-install-qa.mjs';
import { exerciseUpgrade, main } from '../../scripts/discover-live-upgrade-qa.mjs';
import { buildSandboxLayout, loadDiscoverCatalogForPlatform } from '../../scripts/lib/discover-live-core.mjs';
import { fileDiscoverIssues, loadReportsFromDir } from '../../scripts/lib/discover-live-issues.mjs';
import { upgradeReport, upgradeFailures, upgradeMarkdown } from '../../scripts/lib/discover-upgrade-report.mjs';
import { formatWindowsNpmCmdShim } from '../../scripts/lib/fuzz-monkey-shim-runtime.mjs';
import { withoutV8Coverage } from '../../scripts/lib/v8-coverage-env.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const win = process.platform === 'win32';
const ids = ['util-ccusage', 'mcp-context7', 'lsp-pyright', 'skill-superpowers'];
const catalog = loadDiscoverCatalogForPlatform();
const prior = '1.0.0';
const current = '1.1.0';
const success = (json = null, stdout = '') => ({ json, stdout, stderr: '', code: 0, timedOut: false });
const skillText = (name, version) => `---\nname: ${name}\ndescription: fixture\n---\n${version}\n`;

test('all four categories plan offline on Windows, macOS, Linux and WSL', async () => {
  for (const [platform, isWsl] of [['win32', false], ['darwin', false], ['linux', false], ['linux', true]]) {
    const items = loadDiscoverCatalogForPlatform({ platform, isWsl });
    for (const id of [...ids, 'util-tokenade']) {
      const result = await exerciseUpgrade(items.find((item) => item.id === id), { dryRun: true });
      assert.equal(result.status, 'dry-run', platform + id);
      assert.equal(result.source, id === 'skill-superpowers' ? 'skill' : 'npm');
    }
    for (const id of ['mcp-fetch', 'mcp-git', 'mcp-sqlite', 'lsp-ruff', 'util-gitingest']) {
      assert.equal((await exerciseUpgrade(items.find((item) => item.id === id), { dryRun: true })).source, 'pypi');
    }
  }
});

test('all shards partition the filtered catalog and write private JSON and Markdown', async (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-matrix-'));
  t.after(() => rmTemp(out));
  const seen = [];
  for (const shard of ['1/2', '2/2']) {
    const args = ['--category', 'all', '--only', ids.join(','), '--shard', shard, '--dry-run', '--out', out];
    assert.equal(await main(args, { stdout: () => {} }), 0);
    const { reports } = loadReportsFromDir(out);
    assert.equal(reports.length, 1);
    for (const file of ['report.json', 'summary.md']) {
      if (!win) assert.equal(fs.statSync(path.join(out, file)).mode & 0o777, 0o600);
    }
    const md = fs.readFileSync(path.join(out, 'summary.md'), 'utf8');
    for (const row of reports[0].results) {
      assert.equal(row.coverage, 'dry-run');
      assert.ok(md.includes(row.id));
      seen.push(row.id);
    }
  }
  assert.deepEqual(seen.sort(), [...ids].sort());
});

function writePackage(item, layout, version, fault, windows = win) {
  const command = item.checkCmd || item.mcpConfig.command;
  const pkg = path.join(layout.npmModules, item.npmPkg);
  const target = path.join(pkg, 'cli.js');
  const file = path.join(layout.npmBin, command + (windows ? '.cmd' : ''));
  const bin = { [command]: 'cli.js' };
  if (fault === 'retired' && version === prior) bin.retired = 'cli.js';
  writeFileAtomic(path.join(pkg, 'package.json'), JSON.stringify({ name: item.npmPkg, version, bin }));
  // Tokenade can replace its native executable without changing the npm manifest.
  const probe = fault === 'auto-update'
    ? `console.log('tokenade', process.env.TOKENADE_NO_AUTO_UPDATE === '1' ? '${version}' : '9.9.9');`
    : `console.log('${version}');`;
  writeFileAtomic(target, `#!/usr/bin/env node\n${probe}\n`, { mode: 0o700 });
  if (version === prior) {
    for (const name of Object.keys(bin)) {
      if (windows) {
        const shim = formatWindowsNpmCmdShim(path.relative(layout.npmBin, target));
        writeFileAtomic(path.join(layout.npmBin, name + '.cmd'), shim);
      } else fs.symlinkSync(target, path.join(layout.npmBin, name));
    }
  } else if (fault === 'duplicate') {
    fs.copyFileSync(file, path.join(layout.localBin, path.basename(file)));
  } else if (fault === 'shim') {
    fs.unlinkSync(file);
    writeFileAtomic(file, 'old launcher', { mode: 0o700 });
  } else if (fault === 'escape') {
    fs.unlinkSync(file);
    fs.symlinkSync(process.execPath, file);
  }
  return file;
}

test('Windows utility fixture resolves the same launcher to the updated npm manifest', (t) => {
  const npmBin = fs.mkdtempSync(path.resolve(os.tmpdir(), 'hm-npm-'));
  t.after(() => rmTemp(npmBin));
  const layout = { npmBin, npmModules: path.join(npmBin, 'node_modules') };
  const item = catalog.find((i) => i.id === 'util-ccusage');
  const pkg = path.join(layout.npmModules, item.npmPkg);
  for (const version of [prior, current]) {
    const shim = writePackage(item, layout, version, '', true);
    const target = resolveWindowsNpmNodeShim(shim, fs, { forOwnership: true });
    assert.equal(target, path.join(pkg, 'cli.js'));
    assert.equal(resolveWindowsNpmNodeShim(shim), target);
    assert.equal(JSON.parse(fs.readFileSync(path.join(path.dirname(target), 'package.json'), 'utf8')).version, version);
  }
});

// Real private filesystem layout, simulated registries and installers. The offline
// variant uses the CLI itself for status and Discover, including config scanning.
async function runItem(id, fault = '') {
  const item = catalog.find((i) => i.id === id);
  const kind = item.discoverKind;
  const tags = [{ name: 'v' + prior }, { name: current }];
  const metadata = kind === 'skill' ? tags : { 'dist-tags': { latest: current }, versions: { [prior]: {}, [current]: {} } };
  const calls = [];
  let root;
  let activePath;
  let version = prior;
  const action = kind === 'skill' ? item.sandboxInstall : { cmd: 'npm', args: ['install', '-g', item.npmPkg + '@latest'] };
  const runCmd = async (file, args, opts) => {
    root = opts.env.HM_SANDBOX_ROOT;
    const layout = buildSandboxLayout(root);
    const writeInstall = () => {
      if (kind === 'skill') {
        for (const dir of [layout.agentsSkillsDir, layout.claudeSkillsDir]) {
          for (const name of item.skillIds) {
            if (fault === 'skill-copy' && version === current && dir === layout.claudeSkillsDir) continue;
            writeFileAtomic(path.join(dir, name, 'SKILL.md'), skillText(name, version));
          }
        }
      } else activePath = writePackage(item, layout, version, fault);
    };
    if (args.join(' ').includes('--version')) {
      if (fault === 'auto-update') {
        const result = await runSubprocess(file, args, { ...opts, env: withoutV8Coverage(opts.env) });
        calls.push(result.stdout.trim());
        return result;
      }
      return success(null, fault === 'stale-exec' ? prior : version);
    }
    if (file !== process.execPath || !args[0].endsWith('hm.js')) {
      const command = args.join(' ').replaceAll('"', '');
      calls.push(command);
      if (command.includes('rev-parse')) return success(null, 'abc\nabc\n');
      if (command.includes('clone --depth')) {
        const v = command.includes('v' + prior) ? prior : current;
        for (const name of item.skillIds) {
          writeFileAtomic(path.join(layout.work, v, 'skills', '.system', name, 'SKILL.md'), skillText(name, fault === 'same' ? prior : v));
        }
      } else {
        if (kind === 'skill' && command.includes(path.join(layout.work, current))) version = current;
        writeInstall();
      }
      return success();
    }
    calls.push(args.slice(1).join(' '));
    const entry = { id, kind, installed: true, inPath: true, activePath, version, installedVersion: version,
      latestVersion: current, updateStatus: version === prior ? 'outdated' : 'up-to-date', updateAction: action };
    if (fault === 'offline' && ['status', 'discover'].includes(args[1])) {
      const res = await runSubprocess(file, [...args, '--offline'], opts);
      if (args[1] === 'status' && kind === 'utility') {
        const row = res.json?.utilities?.find((u) => u.id === id);
        if (row) Object.assign(row, { latestVersion: current, updateStatus: entry.updateStatus, updateAction: action });
      }
      return res;
    }
    if (args[1] === 'status') return success({
      utilities: [entry], ecosystemSummary: { mcps: 1, lsps: 1 }, skills: item.skillIds?.map((name) => ({ name })),
    });
    if (args[1] === 'discover') return success([{ id, discoverKind: kind, alreadyInstalled: true,
      configuredHarnesses: fault === 'invisible' ? [] : ['claude'] }]);
    if (args.includes('--check')) {
      if (fault === 'scan') return { ...success({ ok: false, code: 'SCAN_FAILED' }), code: 1 };
      if (fault !== 'supported' && (kind === 'skill' || kind === 'mcp')) return { ...success({ ok: false, code: 'NOT_INSTALLED' }), code: 1 };
      if (fault === 'wrong') entry.latestVersion = prior;
      if (fault === 'uninstall') entry.updateAction = { cmd: 'npm', args: ['uninstall', '-g', item.npmPkg] };
      if (fault === 'other-prefix') entry.updateAction = {
        cmd: 'npm', args: ['install', '-g', '--prefix', layout.work, item.npmPkg + '@latest'],
      };
      if (fault === 'prefix') entry.updateAction = {
        cmd: 'npm', args: ['install', '-g', '--prefix', layout.npmPrefix, item.npmPkg + '@latest'],
      };
      return success(buildSingleUpdatePreview(entry, { checkOnly: true }));
    }
    if (fault === 'failure') return { ...success(), code: 1, stderr: 'npm error code ETARGET\nprivate diagnostic' };
    if (fault !== 'noop') {
      version = current;
      writeInstall();
    }
    if (fault === 'wiring') writeFileAtomic(kind === 'mcp' ? layout.claudeConfig : layout.opencodeConfig, '{}');
    return success({ ok: true, id, kind, verified: true, code: 0 });
  };
  const result = await exerciseUpgrade(item, { runCmd, fetchImpl: async () => ({ ok: true, json: async () => metadata }) });
  assert.ok(root && !fs.existsSync(root));
  return { result, calls };
}

test('Tokenade stays pinned until hm update and reports the new version afterwards', async (t) => {
  const coverage = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-tokenade-cov-'));
  t.after(() => rmTemp(coverage));
  const previous = process.env.NODE_V8_COVERAGE;
  try {
    process.env.NODE_V8_COVERAGE = coverage;
    const { result, calls } = await runItem('util-tokenade', 'auto-update');
    assert.equal(result.status, 'passed', result.reason);
    assert.deepEqual(calls.filter((s) => s.startsWith('tokenade ') || s === 'update util-tokenade --json'),
      ['tokenade ' + prior, 'update util-tokenade --json', 'tokenade ' + current]);
    assert.deepEqual(fs.readdirSync(coverage), [], 'the disposable shim must not write parent coverage');
  } finally {
    if (previous === undefined) delete process.env.NODE_V8_COVERAGE;
    else process.env.NODE_V8_COVERAGE = previous;
  }
});

for (const id of ids) {
  test(`${id} uses real offline status and Discover before and after the upgrade`, async () => {
    const { result, calls } = await runItem(id, 'offline');
    const reinstall = id.startsWith('skill-') || id.startsWith('mcp-');
    assert.equal(result.status, reinstall ? 'failed' : 'passed', result.reason);
    if (reinstall) {
      assert.equal(result.reason, 'unsupported-update-target');
      assert.equal(result.reinstallVerified, true);
      if (id.startsWith('skill-')) {
        const adds = calls.filter((c) => c.includes('skills add'));
        assert.equal(adds.length, 2);
        assert.ok(adds[0].includes(path.sep + prior + ' '));
        assert.ok(adds[1].includes(path.sep + current + ' '));
        assert.ok(!calls.some((c) => c.startsWith('install ' + id)));
      } else assert.ok(calls.includes(`install ${id} --force --yes --harnesses claude --json`));
    } else assert.ok(calls.includes(`update ${id} --json`));
    assert.equal(calls.filter((c) => c === `update ${id} --check --json`).length, 2);
  });
}

test('a supported MCP or skill target must pass both version checks and use hm update', async () => {
  for (const id of [ids[1], ids[3]]) {
    const { result, calls } = await runItem(id, 'supported');
    assert.equal(result.status, 'passed', result.reason);
    assert.ok(calls.includes(`update ${id} --json`));
    assert.ok(!calls.some((c) => c.includes('--force')));
  }
});

test('failed checks never trigger an update, and failed updates cannot leak raw diagnostics', async () => {
  assert.equal((await runItem(ids[2], 'prefix')).result.status, 'passed');
  for (const [id, fault] of [[ids[0], 'wrong'], [ids[1], 'invisible'], [ids[2], 'wrong'], [ids[3], 'scan'],
    [ids[2], 'uninstall'], [ids[2], 'other-prefix']]) {
    const { result, calls } = await runItem(id, fault);
    assert.equal(result.coverage, 'failed-outdated-detect');
    assert.equal(calls.some((c) => c.startsWith('install ' + id + ' ') || c === `update ${id} --json`), false);
  }
  const { result } = await runItem(ids[0], 'failure');
  assert.equal(result.coverage, 'failed-upgrade');
  assert.equal(result.diagnostic, 'ETARGET');
  assert.doesNotMatch(JSON.stringify(result), /private diagnostic/);
});

test('no-op, duplicate, stale, escaped, retired and disconnected installs fail after a claimed success', async () => {
  for (const [id, fault, reason] of [
    [ids[0], 'stale-exec', 'stale-shim'], [ids[0], 'noop', 'stale-package'], [ids[0], 'retired', 'stale-shim'], [ids[1], 'duplicate', 'duplicate-shim'],
    [ids[1], 'wiring', 'changed-wiring'], [ids[2], 'shim', 'stale-shim'], [ids[2], 'wiring', 'changed-wiring'],
    [ids[3], 'skill-copy', 'stale-skill'], ...(!win ? [[ids[2], 'escape', 'shims']] : []),
  ]) {
    const { result } = await runItem(id, fault);
    assert.equal(result.coverage, 'stale-after-upgrade', fault);
    assert.equal(result.reason, 'after-' + reason, fault);
  }
  assert.equal((await runItem(ids[3], 'same')).result.status, 'unpinnable');
});

test('uv LSP checks the isolated distribution version and the launcher independently', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-qa-uv-'));
  t.after(() => rmTemp(dir));
  writeFileAtomic(path.join(dir, win ? 'uv.exe' : 'uv'), 'fixture', { mode: 0o700 });
  const item = catalog.find((i) => i.id === 'lsp-ruff');
  const { id } = item;
  for (const stale of [false, true]) {
    const probes = [];
    const scanned = [];
    let updated = false;
    const runCmd = async (file, args, { env }) => {
      const version = updated ? current : prior;
      if (file !== process.execPath) {
        const cmd = args.join(' ').replaceAll('"', '');
        if (cmd.includes('pip install')) {
          const exe = win ? 'ruff.exe' : 'ruff';
          const file = path.join(env.UV_TOOL_DIR, 'ruff', win ? 'Scripts' : 'bin', exe);
          const shim = path.join(env.UV_TOOL_BIN_DIR, exe);
          writeFileAtomic(file, 'fixture', { mode: 0o700 });
          if (win) writeFileAtomic(shim, 'launcher from current release');
          else fs.symlinkSync(file, shim);
        }
        if (cmd.includes('pip show')) {
          probes.push(cmd.includes(path.join(env.UV_TOOL_DIR, 'ruff')));
          return success(null, 'Version: ' + (stale ? prior : version) + '\r\n');
        }
        return success();
      }
      if (args[1] === 'status') return success({ ecosystemSummary: { lsps: 1 } });
      if (args[1] === 'discover') return success([{ id, discoverKind: 'lsp', alreadyInstalled: true }]);
      if (args.includes('--check')) {
        const rows = scanLsps({ env, homeDir: env.HOME, registry: { lsps: [item] }, pathEnv: env.PATH,
          cacheDir: env.HM_CACHE_DIR, probeVersions: false, skipCacheWrite: true });
        const installedVersion = rows.find((row) => row.id === id)?.version;
        scanned.push(installedVersion);
        return success(buildSingleUpdatePreview({
          id, kind: 'lsp', installedVersion, latestVersion: current, updateStatus: updated ? 'up-to-date' : 'outdated',
          updateAction: { cmd: 'uv', args: ['tool', 'upgrade', 'ruff'] },
        }, { checkOnly: true }));
      }
      updated = true;
      return success({ ok: true, code: 0, id, kind: 'lsp' });
    };
    const project = { info: { version: current }, releases: { [prior]: [{}], [current]: [{}] } };
    const result = await exerciseUpgrade(item, {
      hostEnv: { ...process.env, PATH: dir }, runCmd, fetchImpl: async () => ({ ok: true, json: async () => project }),
    });
    assert.deepEqual(scanned, stale ? [prior] : [prior, current], result.reason);
    assert.deepEqual(probes, [true, true], result.reason);
    assert.equal(result.status, stale ? 'failed' : 'passed');
    if (stale) assert.equal(result.reason, 'after-stale-package');
  }
});

test('Windows uv seed refreshes copied executables above the text cap without repairing later drift', (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-uv-bin-')));
  t.after(() => rmTemp(root));
  const layout = buildSandboxLayout(root);
  const launcher = path.join(layout.localBin, 'ruff.exe');
  const source = path.join(layout.uvToolDir, 'ruff', 'Scripts', 'ruff.exe');
  writeFileAtomic(launcher, 'newer');
  writeFileAtomic(source, Buffer.alloc(2 ** 21, 42));
  assert.equal(sameLauncher(launcher, source), false);
  refreshUvLaunchers(layout, 'ruff');
  assert.equal(sameLauncher(launcher, source), true);
  writeFileAtomic(source, Buffer.alloc(2 ** 21, 43));
  assert.equal(sameLauncher(launcher, source), false);
});

const bug = { id: ids[0], status: 'failed', prior, current, reason: 'after-duplicate-shim', coverage: 'stale-after-upgrade' };
const gap = { ...bug, id: ids[1], reason: 'unsupported-update-target', coverage: 'failed-outdated-detect', reinstallVerified: true };
const reportFor = (platform, results) => upgradeReport({ platform, maxAgeReleases: 2, dryRun: false, results });

test('both coverage matrices distinguish all six outcomes and never count a reinstall as an upgrade', () => {
  const report = reportFor('linux', [{ status: 'passed' }, { status: 'failed', reason: 'registry-http' },
    gap, { ...bug, coverage: 'failed-upgrade' }, bug, { status: 'unpinnable' }]);
  const md = upgradeMarkdown(report);
  assert.equal(report.failures.length, 4);
  const expected = ['upgraded', 'failed-downlevel-install', 'failed-outdated-detect', 'failed-upgrade',
    'stale-after-upgrade', 'unpinnable'];
  assert.deepEqual(report.results.map((r) => r.coverage), expected);
  for (const value of expected) assert.ok(md.includes('| ' + value + ' |'));
  assert.match(md, /reinstall=verified/);
});

test('dedup creates one bug per family, comments for new OS only, and files missing capability as feature', async () => {
  const issues = [];
  const comments = [];
  const gh = async (args, opts) => {
    if (args[1] === 'list') return success(null, JSON.stringify(issues.map(({ number }) => ({ number }))));
    if (args[1] === 'view') return success(null, JSON.stringify(issues[Number(args[2]) - 1]));
    if (args[1] === 'create') {
      const number = issues.length + 1;
      issues.push({ number, args, body: opts.input, comments: [] });
      return success(null, 'https://example.invalid/issues/' + number);
    }
    assert.equal(args[1], 'comment');
    comments.push(opts.input);
    issues[Number(args[2]) - 1].comments.push({ body: opts.input });
    return success();
  };
  const file = (reports) => fileDiscoverIssues(upgradeFailures(reports), { gh, assignee: null });
  const reports = [reportFor('linux', [bug, gap, bug]), reportFor('darwin', [bug])];
  const first = await file(reports);
  assert.equal(first.created.length, 2);
  assert.ok(issues[0].args.includes('type: bug'));
  assert.ok(issues[1].args.includes('type: feature'));
  assert.match(issues[0].body, /ubuntu-latest util-ccusage 1\.0\.0 -> 1\.1\.0 stale-after-upgrade after-duplicate-shim/);
  assert.match(issues[0].body, /macos-latest/);
  assert.match(issues[0].body, /node scripts\/discover-live-upgrade-qa\.mjs --category utilities --only util-ccusage --max-age-releases 2/);
  assert.match(issues[1].body, /reinstall=verified/);
  reports.push(reportFor('win32', [bug]));
  assert.equal((await file(reports)).commented.length, 1);
  assert.match(comments[0], /windows-latest/);
  assert.equal((await file(reports)).skipped.length, 4);
  assert.equal(issues.length, 2);
  assert.equal(comments.length, 1);
});

test('the issue job discards untrusted artifact fields, dry runs, skips, and invalid items', () => {
  const unsafe = 'private diagnostic\n@everyone';
  const bad = { ...bug, labels: [unsafe], family: unsafe, reproCommand: unsafe, detail: unsafe,
    reason: unsafe, diagnostic: unsafe, prior: unsafe, current: unsafe, exitCode: unsafe };
  const reports = [reportFor('linux', [bad, { ...bug, id: unsafe }, { ...bug, status: 'unpinnable' }]),
    reportFor(unsafe, [bug]), { ...reportFor('win32', [bug]), dryRun: true }];
  const rows = upgradeFailures(reports);
  assert.equal(rows.length, 1);
  assert.match(rows[0].detail, /unknown -> unknown stale-after-upgrade unknown-error/);
  assert.doesNotMatch(JSON.stringify(rows), /private diagnostic|@everyone/);
  assert.equal(upgradeFailures([{ ...reportFor('linux', [bug]), isWsl: true }])[0].platform, 'WSL');
});

test('#1289 live upgrade fallback only installs pinned uv wheels with SHA-256 checks', () => {
  const workflow = fs.readFileSync(new URL('../../.github/workflows/discover-live-upgrade.yml', import.meta.url), 'utf8');
  const installs = workflow.split('\n').filter(line => /\bpip\d*\s+install\b/.test(line));
  assert.deepEqual(installs.map(line => line.trim()), [
    'python -m pip install --require-hashes --only-binary=:all: -r .github/tools/requirements-uv.txt',
  ]);
  const requirements = fs.readFileSync(new URL('../../.github/tools/requirements-uv.txt', import.meta.url), 'utf8');
  const entries = requirements.replace(/\\\r?\n/g, ' ').trim().split(/\r?\n/).filter(line => !line.startsWith('#'));
  assert.equal(entries.length, 1);
  const [pin, ...hashes] = entries[0].split(/\s+/);
  assert.match(pin, /^uv==\d+\.\d+\.\d+$/);
  for (const hash of hashes) assert.match(hash, /^--hash=sha256:[a-f0-9]{64}$/);
  assert.equal(new Set(hashes).size, 7, 'two macOS, three manylinux and two Windows wheel hashes');
});

test('weekly and manual workflow keeps the token out of live upgrade jobs', () => {
  const workflow = fs.readFileSync(new URL('../../.github/workflows/discover-live-upgrade.yml', import.meta.url), 'utf8');
  const [live, filing] = workflow.split('\n  file-issues:');
  assert.match(live, /cron: '\d+ \d+ \* \* \d'/);
  assert.match(live, /workflow_dispatch:/);
  assert.match(live, /ubuntu-latest, macos-latest, windows-latest/);
  assert.match(live, /shard: \[1, 2, 3, 4, 5, 6\]/);
  assert.match(live, /--shard "\$SHARD\/6"/);
  assert.match(live, /always\(\)[\s\S]*report\.json[\s\S]*summary\.md/);
  assert.doesNotMatch(live, /issues: write|GH_TOKEN|github\.token/);
  assert.match(filing, /!cancelled\(\).*default_branch/);
  assert.match(filing, /!inputs\.dry_run/);
  assert.match(filing, /issues: write/);
  assert.match(filing, /node scripts\/lib\/discover-upgrade-report\.mjs/);
});

test('#1494 scan finds only the global npm MCP that owns the active launcher', async (t) => {
  const { scanExtraUpdateTargets } = await import('../../src/update-target-scan.js');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm mcp ')));
  t.after(() => rmTemp(root));
  const layout = buildSandboxLayout(root);
  fs.mkdirSync(layout.npmBin, { recursive: true });
  const item = catalog.find((entry) => entry.id === 'mcp-supabase');
  const env = { PATH: layout.npmBin, HM_SANDBOX_ROOT: root, HM_SANDBOX_PROBES: '1' };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = value;
  }
  const scan = async () => {
    const result = await scanExtraUpdateTargets({ kinds: ['mcp'], checkLatest: false });
    assert.deepEqual(result.failedKinds, []);
    return result.targets;
  };
  writeFileAtomic(layout.claudeConfig, JSON.stringify({ mcpServers: { supabase: { command: 'npx' } } }));
  assert.deepEqual(await scan(), []);
  const file = writePackage(item, layout, prior);
  const [target] = await scan();
  assert.equal(target?.id, item.id);
  assert.equal(target.kind, 'mcp');
  assert.equal(target.installedVersion, prior);
  assert.deepEqual(target.latestSource, { type: 'npm', pkg: item.npmPkg });
  assert.deepEqual(target.updateAction.args, ['install', '-g', '--prefix', layout.npmPrefix, item.npmPkg + '@latest']);
  const local = path.join(layout.work, 'node_modules', '.bin');
  writeFileAtomic(path.join(local, path.basename(file)), 'checkout launcher', { mode: 0o700 });
  const cwd = process.cwd();
  try {
    process.chdir(layout.work);
    process.env.PATH = [local, layout.npmBin].join(path.delimiter);
    assert.deepEqual(await scan(), []);
  } finally {
    process.env.PATH = layout.npmBin;
    process.chdir(cwd);
  }
  writePackage(item, layout, current);
  assert.equal((await scan())[0].installedVersion, current);
  process.env.HM_SANDBOX_PROBES = '0';
  assert.deepEqual(await scan(), []);
  process.env.HM_SANDBOX_PROBES = '1';
  const manifest = path.join(layout.npmModules, item.npmPkg, 'package.json');
  const original = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  for (const change of [{ name: 'other' }, { version: 'invalid' }, { bin: {} },
    { bin: { [item.mcpConfig.command]: '../cli.js' } }]) {
    writeFileAtomic(manifest, JSON.stringify({ ...original, ...change }));
    assert.deepEqual(await scan(), []);
  }
  writeFileAtomic(manifest, JSON.stringify(original));
  fs.unlinkSync(file);
  writeFileAtomic(file, 'unrelated launcher', { mode: 0o700 });
  assert.deepEqual(await scan(), []);
});

test('#1494 Windows MCP ownership requires a standard shim to the exact declared bin', async (t) => {
  const { readMcpNpmVersion } = await import('../../src/update-target-mcp.js');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm mcp ')));
  t.after(() => rmTemp(root));
  const npmBin = path.join(root, 'prefix');
  const layout = { npmBin, npmModules: path.join(npmBin, 'node_modules') };
  const item = catalog.find((i) => i.id === 'mcp-supabase');
  const pkg = path.join(layout.npmModules, item.npmPkg);
  const shim = writePackage(item, layout, prior, '', true);
  const version = () => readMcpNpmVersion(pkg, item.npmPkg, item.mcpConfig.command, shim, true);
  assert.equal(version(), prior);
  const alias = path.join(root, 'links', 'alias');
  fs.mkdirSync(path.dirname(alias));
  fs.symlinkSync(npmBin, alias, win ? 'junction' : 'dir');
  const viaAlias = () => readMcpNpmVersion(pkg, item.npmPkg, item.mcpConfig.command, path.join(alias, path.basename(shim)), true);
  assert.equal(viaAlias(), prior);
  const rel = path.relative(npmBin, path.join(pkg, 'cli.js'));
  writeFileAtomic(shim, formatWindowsNpmCmdShim(path.join('..', 'prefix', rel)));
  assert.equal(version(), prior);
  assert.equal(viaAlias(), null);
  const other = path.join(pkg, 'other.js');
  writeFileAtomic(other, 'throw new Error()');
  writeFileAtomic(shim, formatWindowsNpmCmdShim(path.relative(npmBin, other)));
  assert.equal(version(), null);
  writeFileAtomic(shim, formatWindowsNpmCmdShim(path.relative(npmBin, path.join(pkg, 'cli.js'))));
  const moved = path.join(npmBin, 'linked');
  fs.renameSync(pkg, moved);
  fs.symlinkSync(moved, pkg, win ? 'junction' : 'dir');
  assert.equal(version(), null);
});
