import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildInstallerUrl, parseChecksumsForWinZips, renderWingetManifests } from '../../scripts/update-winget-manifests.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const renderScript = fileURLToPath(new URL('../../scripts/update-winget-manifests.mjs', import.meta.url));
const buildScript = fileURLToPath(new URL('../../scripts/build-windows-zip.mjs', import.meta.url));

test('WinGet uses the published filename for the release line, including prereleases', () => {
  for (const [version, channel] of [
    ['2.9.1', 'win'], ['2.14.10', 'win'], ['2.15.0-rc.1', 'winget'],
    ['2.15.0', 'winget'], ['2.100.0', 'winget'], ['3.0.0', 'winget'],
  ]) {
    for (const arch of ['x64', 'arm64']) {
      assert.equal(buildInstallerUrl(version, arch),
        `https://github.com/littledog-inds/harness-mgr/releases/download/v${version}/harness-mgr-v${version}-${channel}-${arch}.zip`);
    }
  }
});

test('distribution verification renders only the WinGet URL and matching hash for each architecture', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm winget-'));
  t.after(() => rmTemp(dir));
  const sums = path.join(dir, 'SHA256SUMS.txt');
  const name = 'harness-mgr-v2.15.0';
  const portable = ['x64', 'arm64'].map((arch) => `${'c'.repeat(64)}  ${name}-win-${arch}.zip`);
  const x64 = `${'a'.repeat(64)} *dist\\${name}-winget-x64.zip`;
  const arm64 = `${'b'.repeat(64)}  dist/${name}-winget-arm64.zip`;
  for (const [only, missing] of [[x64, 'arm64'], [arm64, 'x64']]) {
    assert.throws(() => parseChecksumsForWinZips([...portable, only].join('\r\n'), '2.15.0'),
      { message: `Missing SHA-256 entry for "${name}-winget-${missing}.zip" in checksums file.` });
  }
  fs.writeFileSync(sums, [...portable, x64, arm64].join('\r\n'));
  const res = spawnSync(process.execPath, [renderScript, '--version', '2.15.0', '--checksums', sums, '--out-dir', dir],
    { encoding: 'utf8', shell: false });
  assert.equal(res.status, 0, res.stderr);
  const yaml = fs.readFileSync(path.join(dir, 'LittleDogInds.HarnessManager.installer.yaml'), 'utf8');
  for (const [arch, hash] of [['x64', 'A'], ['arm64', 'B']]) {
    assert.ok(yaml.includes(`/${name}-winget-${arch}.zip\n    InstallerSha256: ${hash.repeat(64)}\n`));
  }
  assert.throws(() => renderWingetManifests({
    version: '2.15.0', releaseDate: '2026-01-01', sha256X64: 'a'.repeat(64), sha256Arm64: 'b'.repeat(64),
    x64Url: buildInstallerUrl('2.15.0', 'x64').replace('-winget-', '-win-'),
  }), /does not match expected/);
});

test('a WinGet build without the native executable fails before writing archives', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-winget-launcher-'));
  t.after(() => rmTemp(dir));
  const res = spawnSync(process.execPath, [buildScript, '--include-winget', '--arch', 'arm64', '--out-dir', dir],
    { encoding: 'utf8', shell: false });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /requires a native arm64 launcher/);
  assert.deepEqual(fs.readdirSync(dir), []);
});
