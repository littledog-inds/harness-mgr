import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRegistryDesktopEntry } from '../../src/desktop-registry.js';
import { redactEnterpriseText, verifyBundleRedaction } from '../../src/doctor-bundle-redact.js';
import { redactErrorText } from '../../src/error-journal.js';
import { redactSensitiveOutput } from '../../src/redaction.js';

test('#1341: native escapes match literal home paths and preserve adjacent names', () => {
  for (const homeDir of ['/Users/A+b[1]', '/home/A+b[1]', '/mnt/c/A+b[1]', 'C:\\Users\\A+b[1]']) {
    const other = homeDir.replace('A+b[1]', 'AAb1');
    const input = `${homeDir}/file ${other}/file ${homeDir}x`;
    const expected = `~/file ${other}/file ${homeDir}x`;
    assert.equal(redactSensitiveOutput(input, homeDir), expected);
    assert.equal(redactErrorText(input, { homeDir, username: null, hostname: null }), expected);
  }
});

test('#1341: bundle redaction and leak checks agree on literal identities and workspace paths', () => {
  const ctx = {
    homeDir: '/fixture', homeVariants: ['/fixture'], workspaceVariants: ['C:\\work\\A+b[1]'],
    usernames: ['A+b'], hostnames: ['9-box'], workNames: ['App(2)'],
  };
  const raw = 'a+B 9-BOX App(2) c:\\work\\A+b[1] AAb App2';
  const clean = redactEnterpriseText(raw, ctx);
  assert.equal(clean, '[USER] [HOST] [REDACTED_REPO] <workspace> AAb App2');
  const { passed, checks } = verifyBundleRedaction(raw, ctx);
  assert.equal(passed, false);
  for (const category of ['usernames', 'hostnames', 'workRepoNames', 'homeAndWorkspacePaths']) {
    assert.equal(checks[category].leaksFound, 1, category);
  }
  assert.equal(verifyBundleRedaction(clean, ctx).passed, true);
  assert.equal(redactErrorText('a+B 9-BOX AAb', { username: 'A+b', hostname: '9-box' }), '[USER] [HOST] AAb');
});

test('#1341: desktop patterns encode leading alphanumerics and match only whole literal IDs', () => {
  const { desktopRe } = buildRegistryDesktopEntry({
    id: 'app-9-a+b', installLinux: { cmd: 'flatpak', args: ['install', '--user', '-y', 'flathub', 'App.Example.Test'] },
  }).linuxSpec;
  assert.ok(desktopRe.source.includes('\\x39'));
  assert.ok(desktopRe.source.includes('\\x41'));
  for (const name of ['9-a+b', '9-A+B.desktop', 'App.Example.Test', 'app.example.test.desktop']) assert.ok(desktopRe.test(name));
  for (const name of ['9-aaab', 'AppXExample.Test', 'x9-a+b', '9-a+b.desktop.bak']) assert.equal(desktopRe.test(name), false);
});
