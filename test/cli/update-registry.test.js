// Exercise the real scanner and CLI with isolated inventory and registry responses.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { cmdUpdate } from '../../src/cli/packages.js';
import { createCliContext, parseCliArgs } from '../../src/cli/shared.js';
import { rmTemp } from '../helpers/rm-temp.js';

test('#746 registry failures reach batch JSON, including failures with a cached latest version', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-update-registry-'));
  t.after(() => rmTemp(dir));
  fs.mkdirSync(path.join(dir, 'ecosystem'));
  for (const file of ['update-target-scan.js', 'update-target-id.js']) {
    fs.copyFileSync(new URL('../../src/' + file, import.meta.url), path.join(dir, file));
  }
  const modules = {
    'package.json': '{"type":"module"}',
    'utilities.js': `
      export const getInstalledUtilitiesAsync = () => [{ id: 'util-x', installed: true }];
      export function checkUtilityLatestVersions([u]) {
        u.latestCheckFailed = true;
      }`,
    'ecosystem/lsps.js': `
      export const scanLsps = () => ['cached', 'current-check'].map(id => ({
        kind: 'lsp', id, installedVersion: '1', latestSource: { type: 'pypi', pkg: id },
        updateAction: { cmd: 'uv', args: ['tool', 'upgrade', id] },
      }));
      export function probeLspVersionsAsync() {}`,
    'update-targets.js': 'export const createLspUpdateTargetResolver = () => record => record;',
    'subprocess.js': 'export function captureSubprocess() { throw new Error("Unexpected subprocess"); }',
    'versions.js': `
      export function checkLatestVersions(adapters) {
        for (const a of adapters) {
          a.latestVersion = '2';
          a.updateStatus = 'outdated';
          a.latestCheckFailed = a.id === 'lsp:cached';
        }
      }`,
  };
  for (const [file, contents] of Object.entries(modules)) fs.writeFileSync(path.join(dir, file), contents);
  const { scanExtraUpdateTargets } = await import(pathToFileURL(path.join(dir, 'update-target-scan.js')).href);
  const scan = await scanExtraUpdateTargets({ kinds: ['utility', 'lsp'] });
  assert.deepEqual(scan.failedKinds, []);
  assert.deepEqual(scan.uncheckedKinds, ['utility', 'lsp']);
  assert.deepEqual(scan.targets.map(t => [t.id, t.updateStatus]), [
    ['util-x', 'unknown'], ['cached', 'unknown'], ['current-check', 'outdated'],
  ]);

  const output = [];
  t.mock.method(console, 'log', text => output.push(text));
  const previousExit = process.exitCode;
  t.after(() => { process.exitCode = previousExit; });
  const updated = [];
  await cmdUpdate(createCliContext(parseCliArgs(['update', '--all', '--json'])), {
    scanner: { scanHostHarnesses: async () => ({ harnesses: [] }) },
    updater: { updateHostHarness: async (target) => (updated.push(target.id), { ok: true }) },
    versions: { checkLatestVersions: async () => {} },
    resolveOutsideCheckout: item => ({ ok: true, item }),
    extraTargets: async () => scan,
  });
  const json = JSON.parse(output.join('\n'));
  assert.deepEqual([json.ok, json.incomplete, json.failedKinds], [false, true, ['utility', 'lsp']]);
  assert.deepEqual(updated, ['current-check']);
  assert.equal(process.exitCode, 1);
});
