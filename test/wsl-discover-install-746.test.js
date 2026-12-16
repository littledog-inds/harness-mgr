// #746: preserve installer ownership across a WSL login shell and a custom catalog override.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getEffectiveCatalog } from '../src/catalog.js';
import { resolveInstallAction } from '../src/scanner.js';
import { buildDiscoverCatalog } from '../src/discover.js';
import { buildWslProbeScript, loadWslCache, parseWslProbeOutput } from '../src/wsl.js';

function discoverInstall(override, platform) {
  const harness = getEffectiveCatalog([{ id: 'agy', name: 'Custom CLI', ...override }]).find((h) => h.id === 'agy');
  const defaultInstall = resolveInstallAction(harness, { platform });
  const rows = buildDiscoverCatalog({ harnesses: [{ ...harness, defaultInstall, installed: false }] }, {
    platform, isWsl: false, registry: { harnesses: [] }, hostProbes: false,
  });
  return rows.find((row) => row.id === 'agy').defaultInstall;
}

test('#746 Discover keeps a compatible custom installer through the scanner and effective catalog', () => {
  const npm = { label: 'Custom npm', cmd: 'npm', args: ['install', '-g', 'example-cli'] };
  for (const platform of ['darwin', 'linux', 'win32']) {
    assert.deepEqual(discoverInstall({ defaultInstall: npm }, platform), npm, platform);
  }
  const mac = { label: 'Custom Mac', cmd: 'bash', args: ['install-example.sh'] };
  assert.deepEqual(discoverInstall({ defaultInstall: npm, installMac: mac }, 'darwin'), mac);
  const win = { label: 'Custom Windows', cmd: 'winget', args: ['install', 'example'] };
  assert.equal(discoverInstall({ defaultInstall: win }, 'darwin').cmd, 'brew');
  assert.equal(discoverInstall({ defaultInstall: { ...npm, cmd: 'npm.cmd' } }, 'darwin').cmd, 'brew');
  assert.equal(discoverInstall({}, 'darwin').cmd, 'brew');
  assert.equal(discoverInstall({ defaultInstall: win }, 'linux').cmd, 'bash');
});

function parseCodex(prefix, marker) {
  const real = prefix + '/lib/node_modules/@openai/codex/cli.js';
  return parseWslProbeOutput(['codex', prefix + '/bin/codex', '', real, marker].join('\t')).harnesses[0];
}

test('#746 WSL npm needs a safe prefix and a confirmed runtime, including cached rows', (t) => {
  const prefix = '/opt/nvm/versions/node/v22';
  for (const unsafe of ['/opt/../tmp', '/opt/dot/./tmp', '/opt/a:b', '//mnt/c/runtime']) {
    assert.equal(parseCodex(unsafe, '1').updateLabel, null);
  }
  for (const marker of ['', '0', 'unknown']) {
    assert.equal(parseCodex(prefix, marker).updateLabel, null);
  }
  const current = parseCodex(prefix, '1');
  const bin = prefix + '/bin';
  assert.equal(current.updateLabel, `PATH=${bin}:"$PATH" ${bin}/node ${bin}/npm install -g --prefix ${prefix} @openai/codex@latest`);
  const old = { ...current, updateLabel: `npm install -g --prefix ${prefix} @openai/codex@latest` };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-wsl-cache-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cacheFile = path.join(tmp, 'wsl-cache.json');
  fs.writeFileSync(cacheFile, JSON.stringify({ Ubuntu: { harnesses: [old, current] } }));
  const [stale, fresh] = loadWslCache(cacheFile).Ubuntu.harnesses;
  assert.equal(stale.updateLabel, null);
  assert.match(stale.updateNote, /Rescan/);
  assert.equal(fresh.updateLabel, current.updateLabel);
});

test('#746 WSL probe and update use the off-PATH nvm runtime', { skip: process.platform === 'win32' }, (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-wsl-nvm-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = fs.realpathSync(tmp);
  const prefix = path.join(home, '.nvm', 'versions', 'node', "v22 with ' and $");
  const bin = path.join(prefix, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const codex = path.join(prefix, 'lib', 'node_modules', '@openai', 'codex', 'cli.js');
  fs.mkdirSync(path.dirname(codex), { recursive: true });
  fs.writeFileSync(codex, '#!/usr/bin/env node\n', { mode: 0o755 });
  fs.symlinkSync(codex, path.join(bin, 'codex'));

  const loginBin = path.join(home, 'login-bin');
  fs.mkdirSync(loginBin);
  for (const exe of ['/bin/ls', '/usr/bin/sort', '/usr/bin/tail']) fs.symlinkSync(exe, path.join(loginBin, path.basename(exe)));
  const env = { HOME: home, PATH: loginBin, HM_TEST_NODE: process.execPath };
  const fullProbe = buildWslProbeScript({ offline: true, registry: { lsps: [] } });
  // macOS ships Bash 3.2, which cannot parse the later WSL LSP heredocs.
  const probe = process.platform === 'darwin' ? fullProbe.split('printf "__HM_SECTION:LSPS__')[0] : fullProbe;
  const scan = () => {
    const raw = execFileSync('/bin/bash', ['-c', probe], { env, encoding: 'utf8' });
    return parseWslProbeOutput(raw).harnesses.find((row) => row.id === 'codex');
  };
  const npm = path.join(bin, 'npm');
  const node = path.join(bin, 'node');
  fs.writeFileSync(npm, `#!/usr/bin/env node
const child = require('node:child_process').execFileSync('node', ['-p', 'process.env.HM_TEST_RUNTIME']);
console.log(JSON.stringify([process.env.HM_TEST_RUNTIME, child.toString().trim(), ...process.argv.slice(2)]));
`, { mode: 0o755 });
  assert.equal(scan().updateLabel, null, 'npm alone cannot run the update');
  fs.writeFileSync(node, '#!/bin/sh\nexport HM_TEST_RUNTIME="$0"\nexec "$HM_TEST_NODE" "$@"\n', { mode: 0o755 });
  const action = scan().updateLabel;
  const report = execFileSync('/bin/bash', ['-c', action], { env, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(report), [node, node, 'install', '-g', '--prefix', prefix, '@openai/codex@latest']);
  fs.unlinkSync(npm);
  for (const name of ['node', 'npm']) fs.writeFileSync(path.join(loginBin, name), '#!/bin/sh\nexit 64\n', { mode: 0o755 });
  assert.equal(scan().updateLabel, null, 'a different npm on PATH cannot replace the missing owner');
});
