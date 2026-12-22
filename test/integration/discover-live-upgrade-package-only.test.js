import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writeFileAtomic } from '../../src/fs-safe.js';
import { main } from '../../scripts/discover-live-upgrade-qa.mjs';
import { buildSandboxLayout, loadDiscoverCatalogForPlatform } from '../../scripts/lib/discover-live-core.mjs';
import { upgradeFailures, upgradeMarkdown } from '../../scripts/lib/discover-upgrade-report.mjs';
import { checkPackageShims } from '../../scripts/lib/discover-upgrade-wiring.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const id = 'util-stagehand';
const prior = '4.4.0';
const current = '4.5.0';
const pin = { source: 'npm', name: '@browserbasehq/stagehand' };

function seed(layout, overrides = {}) {
  const dir = path.join(layout.npmModules, pin.name);
  writeFileAtomic(path.join(dir, 'package.json'), JSON.stringify({ name: pin.name, version: prior, ...overrides }));
}

test('#1492 only a matching npm library without catalog commands or bins is package-only', (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-library-')));
  t.after(() => rmTemp(root));
  const layout = buildSandboxLayout(root);
  for (const [platform, isWsl] of [['win32', false], ['darwin', false], ['linux', false], ['linux', true]]) {
    const item = loadDiscoverCatalogForPlatform({ platform, isWsl }).find((i) => i.id === id);
    const check = (fields = {}) => checkPackageShims({ ...item, ...fields }, layout, pin, prior, null, new Set());
    seed(layout);
    assert.equal(check(), 'package-only-utility', platform);
    seed(layout, { bin: {} });
    assert.equal(check(), 'package-only-utility');
    seed(layout, { directories: { bin: 'tools' } });
    assert.equal(check(), 'missing-command');
    seed(layout, { bin: {}, directories: { bin: 'tools' } });
    assert.equal(check(), 'missing-command');
    seed(layout);
    for (const fields of [{ checkCmd: 'cli' }, { checkCmd: undefined }, { altCmds: ['cli'] },
      { commands: ['cli'] }, { discoverKind: 'lsp' }, { discoverKind: 'mcp' }]) {
      assert.equal(check(fields), 'missing-command');
    }
    for (const overrides of [{ name: 'other' }, { version: current }]) {
      seed(layout, overrides);
      assert.equal(check(), 'stale-package');
    }
    writeFileAtomic(path.join(layout.npmModules, pin.name, 'cli.js'), 'fixture');
    for (const bin of [null, [], false, 'cli.js', { cli: 'cli.js' }]) {
      seed(layout, { bin });
      assert.equal(check(), 'missing-command');
    }
  }
});

test('#1492 live QA checks the installed manifest and reports the coverage gap without filing a bug', async () => {
  const metadata = { 'dist-tags': { latest: current }, versions: { [prior]: {}, [current]: {} } };
  for (const fault of ['none', 'stale', 'missing', 'install', 'launcher']) {
    const calls = [];
    let root;
    let report;
    const code = await main(['--category', 'utilities', '--only', id, '--max-age-releases', '1'], {
      fetchImpl: async () => ({ ok: true, json: async () => metadata }),
      runCmd: async (_file, args, { env }) => {
        calls.push(args.join(' ').replaceAll('"', ''));
        root = env.HM_SANDBOX_ROOT;
        if (fault !== 'missing') seed(buildSandboxLayout(root), {
          version: fault === 'stale' ? current : prior,
          directories: fault === 'launcher' ? { bin: 'tools' } : undefined,
        });
        return { code: fault === 'install' ? 1 : 0, stdout: '', stderr: '', timedOut: false, json: null };
      },
      stdout: (text) => { report = JSON.parse(text); },
    });
    assert.equal(calls.length, 1);
    assert.ok(calls[0].includes('install -g ' + pin.name + '@' + prior));
    assert.ok(root && !fs.existsSync(root));
    const [row] = report.results;
    if (fault === 'none') {
      assert.equal(code, 0, row.reason);
      assert.deepEqual(row, { id, category: 'utilities', source: 'npm', prior, current, age: 1,
        status: 'unpinnable', coverage: 'unpinnable', reason: 'package-only-utility' });
      assert.match(upgradeMarkdown(report), /unpinnable \| package-only-utility/);
      assert.deepEqual(report.failures, []);
      assert.deepEqual(upgradeFailures([report]), []);
    } else {
      assert.equal(code, 1);
      assert.equal(row.coverage, 'failed-downlevel-install');
      assert.equal(row.reason, {
        stale: 'before-stale-package', missing: 'before-shims', install: 'seed', launcher: 'before-missing-command',
      }[fault]);
      assert.equal(upgradeFailures([report]).length, 1);
    }
  }
});
