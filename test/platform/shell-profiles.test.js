import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  maskShellSecrets,
  parseShellProfile,
  isAiEnvName,
  isSensitiveEnvName,
  scanShellProfiles,
  resolveShellProfile,
  listShellProfileLocations,
  inspectShellProfiles,
  showShellProfile,
  diffShellProfile,
} from '../../src/shell-profiles/index.js';
import { previewShellProfile } from '../../src/shell-profiles/preview.js';
import { collectAssignments } from '../../src/shell-profiles/mask.js';
import { createBackupSnapshot } from '../../src/backup.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { createKeypressHandler } from '../../src/tui/keypress.js';
import { createTuiActions } from '../../src/tui/actions.js';
import { buildEcosystemActionMenu, buildEcosystemInspectorPanel, ECOSYSTEM_SECTIONS, getEcosystemItems } from '../../src/tui/ecosystem.js';
import { buildShellProfileRows } from '../../src/tui/shell-profiles.js';
import { createActionMenuController } from '../../src/tui/action-menu.js';
import { renderFrame } from '../../src/tui/render.js';
import { stripAnsi } from '../../src/ansi.js';
import { listBackupSnapshots, restoreBackupSnapshot } from '../../src/backup.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HM_BIN = path.join(__dirname, '..', '..', 'bin', 'hm.js');
const IS_WIN = process.platform === 'win32';
const POSIX_ONLY = { skip: IS_WIN && 'POSIX shell profiles only' };

// Backups, activity logs and config must never touch the real directories.
const sandboxRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-668-')));
const prevConfigDir = process.env.HM_CONFIG_DIR;
process.env.HM_CONFIG_DIR = path.join(sandboxRoot, 'config');
after(() => {
  if (prevConfigDir === undefined) delete process.env.HM_CONFIG_DIR;
  else process.env.HM_CONFIG_DIR = prevConfigDir;
  rmTemp(sandboxRoot);
});

let sandboxSeq = 0;
/** Fresh fake home + config dir inside the sandbox. */
function makeSandbox() {
  const root = path.join(sandboxRoot, `s${++sandboxSeq}`);
  const home = path.join(root, 'home');
  const configDir = path.join(root, 'cfg');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  return { root, home, configDir, backup: { homeDir: home, configDir } };
}

// Token-shaped fixtures are assembled at runtime so no literal credential sits in the repo.
const FAKE_KEY = ['sk', 'proj', 'A1b2C3d4E5f6G7h8I9j0'].join('-');
const FAKE_KEY_2 = ['sk', 'proj', 'Z9y8X7w6V5u4T3s2R1q0'].join('-');
const FAKE_PLAIN = 'hunter2-plain-secret-value';

test('#668 mask: sensitive POSIX assignments lose their value, everything else is kept', () => {
  const text = [
    `export OPENAI_API_KEY="${FAKE_KEY}"`,
    `GH_TOKEN=${FAKE_PLAIN}`,
    'export PATH="$HOME/bin:$PATH"',
    'export EDITOR=vim',
    `# export ANTHROPIC_API_KEY=${FAKE_KEY_2}`,
    `declare -x MY_SECRET='a b ${FAKE_PLAIN}'`,
    `export DB_PASSWORD=$(pass show db/${FAKE_PLAIN})`,
    'alias ll="ls -la"',
    '',
  ].join('\n');
  const out = maskShellSecrets(text);
  for (const leaked of [FAKE_KEY, FAKE_KEY_2, FAKE_PLAIN]) assert.ok(!out.includes(leaked), `leaked ${leaked}`);
  assert.match(out, /export OPENAI_API_KEY=\[REDACTED\]/);
  assert.match(out, /GH_TOKEN=\[REDACTED\]/);
  assert.match(out, /export PATH="\$HOME\/bin:\$PATH"/);
  assert.match(out, /export EDITOR=vim/);
  assert.match(out, /alias ll="ls -la"/);
});

test('#668 mask: quoted values spanning lines and unterminated quotes fail closed', () => {
  const multi = `export MY_API_KEY="line-one-${FAKE_PLAIN}\nline-two-${FAKE_PLAIN}"\nexport AFTER=1\n`;
  const out = maskShellSecrets(multi);
  assert.ok(!out.includes(FAKE_PLAIN));
  assert.match(out, /export AFTER=1/);
  const open = maskShellSecrets(`export MY_TOKEN='unterminated ${FAKE_PLAIN}\nexport LATER=${FAKE_PLAIN}\n`);
  assert.ok(!open.includes(FAKE_PLAIN), 'unterminated quote must mask to end of text');
});

test('#668 mask: arrays, += and backslash continuations are masked', () => {
  const text = `export SECRET_LIST+=(one ${FAKE_PLAIN})\nexport API_KEY=abc\\\n${FAKE_PLAIN}\nexport KEEP=1\n`;
  const out = maskShellSecrets(text);
  assert.ok(!out.includes(FAKE_PLAIN));
  assert.match(out, /export KEEP=1/);
});

test('#668 mask: fish set -gx masks values, set -e and non-secrets stay', () => {
  const text = [
    `set -gx OPENAI_API_KEY ${FAKE_KEY}`,
    `set -Ux GITHUB_TOKEN "${FAKE_PLAIN}" # note`,
    'set -e OLD_TOKEN',
    'set -gx EDITOR nvim',
    `set -gx ANTHROPIC_API_KEY (pass show anthropic/${FAKE_PLAIN})`,
    'fish_add_path ~/.local/bin',
    '',
  ].join('\n');
  const out = maskShellSecrets(text);
  assert.ok(!out.includes(FAKE_KEY));
  assert.ok(!out.includes(FAKE_PLAIN));
  assert.match(out, /set -gx OPENAI_API_KEY \[REDACTED\]/);
  assert.match(out, /set -e OLD_TOKEN/);
  assert.match(out, /set -gx EDITOR nvim/);
  assert.match(out, /fish_add_path ~\/\.local\/bin/);
});

test('#668 mask: PowerShell $env:, SetEnvironmentVariable, Set-Item and here-strings', () => {
  const text = [
    `$env:OPENAI_API_KEY = "${FAKE_KEY}"`,
    `$env:MY_SECRET='${FAKE_PLAIN}'; Write-Host ready`,
    `[Environment]::SetEnvironmentVariable('API_TOKEN', '${FAKE_PLAIN}', 'User')`,
    `Set-Item Env:GEMINI_API_KEY ${FAKE_KEY_2}`,
    '$env:SERVICE_KEY = @"',
    `multi ${FAKE_PLAIN}`,
    '"@',
    '$env:Path += ";C:\\tools"',
    '$env:EDITOR = "code"',
    '',
  ].join('\r\n');
  const out = maskShellSecrets(text);
  for (const leaked of [FAKE_KEY, FAKE_KEY_2, FAKE_PLAIN]) assert.ok(!out.includes(leaked), `leaked ${leaked}`);
  assert.match(out, /\$env:OPENAI_API_KEY = \[REDACTED\]/);
  assert.match(out, /Write-Host ready/);
  assert.match(out, /\$env:Path \+= ";C:\\tools"/);
  assert.match(out, /\$env:EDITOR = "code"/);
});

test('#668 mask: a long benign value never hides a later secret on the same text', () => {
  const text = `export NOTE="a b ${'x'.repeat(50)} OPENAI_API_KEY=${FAKE_KEY}"\nexport OPENAI_API_KEY=${FAKE_KEY_2}\nFOO=bar GH_TOKEN=${FAKE_PLAIN}\n`;
  const out = maskShellSecrets(text);
  for (const leaked of [FAKE_KEY, FAKE_KEY_2, FAKE_PLAIN]) assert.ok(!out.includes(leaked), `leaked ${leaked}`);
});

test('#668 mask: AI env values are always masked, even for non-secret-looking names', () => {
  const out = maskShellSecrets('export GEMINI_MODEL=pro\nset -gx CLAUDE_CODE_USE_BEDROCK 1\n$env:OLLAMA_HOST = "box"\nexport HOME_DIR=/x\n');
  assert.match(out, /GEMINI_MODEL=\[REDACTED\]/);
  assert.match(out, /CLAUDE_CODE_USE_BEDROCK \[REDACTED\]/);
  assert.match(out, /OLLAMA_HOST = \[REDACTED\]/);
  assert.match(out, /HOME_DIR=\/x/);
});

test('#668 mask: non-string input and empty text are safe', () => {
  assert.equal(maskShellSecrets(''), '');
  assert.equal(maskShellSecrets(null), '');
  assert.equal(maskShellSecrets(undefined), '');
  assert.deepEqual(parseShellProfile(''), { pathAdditions: [], aiEnvNames: [], maskedAssignments: 0 });
});

test('#668 mask: pathological input stays linear (no regex blowup)', () => {
  const evil = `export A_KEY=${'"('.repeat(5000)}`;
  const start = Date.now();
  const out = maskShellSecrets(evil);
  assert.ok(Date.now() - start < 2000, 'masking must finish quickly');
  assert.ok(!out.includes('"("'));
  const many = 'FOO=bar '.repeat(20000);
  const t0 = Date.now();
  collectAssignments(many);
  assert.ok(Date.now() - t0 < 3000);
  // Regression for CodeQL ReDoS witness on fish `set` flag parsing.
  const fishEvil = `set ${'--\t-'.repeat(5000)}!`;
  const t1 = Date.now();
  collectAssignments(fishEvil);
  assert.ok(Date.now() - t1 < 1000, 'fish set flag scan must stay linear');
  // End-of-options `--` still masks the following variable.
  assert.match(maskShellSecrets(`set -gx -- OPENAI_API_KEY ${FAKE_KEY}\n`), /OPENAI_API_KEY \[REDACTED\]/);
  // A long run of valid flags stays linear and still finds the variable.
  const manyFlags = `set ${'-gx '.repeat(20000)}OPENAI_API_KEY ${FAKE_KEY}\n`;
  const t2 = Date.now();
  assert.deepEqual(collectAssignments(manyFlags).map((a) => a.name), ['OPENAI_API_KEY']);
  assert.ok(Date.now() - t2 < 1000, 'fish set flag run must stay linear');
  // `set set NAME v` assigns to a variable named `set`; NAME is a value, not a second assignment.
  assert.deepEqual(collectAssignments('set set OPENAI_API_KEY example\n').map((a) => a.name), ['set']);
  // A rejected token such as `|set` must not hide the real `set` after the pipe.
  assert.doesNotMatch(maskShellSecrets('echo set |set -gx OPENAI_API_KEY example\n'), /example/);
  assert.doesNotMatch(maskShellSecrets('set $x;set -gx OPENAI_API_KEY example\n'), /example/);
});

test('#668 env name classification', () => {
  for (const n of ['OPENAI_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_X', 'GEMINI_API_KEY', 'HF_TOKEN', 'AGY_HOME', 'OLLAMA_HOST']) {
    assert.equal(isAiEnvName(n), true, n);
  }
  for (const n of ['PATH', 'EDITOR', 'HOME', 'LANG', 'GOPATH']) {
    assert.equal(isAiEnvName(n), false, n);
    assert.equal(isSensitiveEnvName(n), false, n);
  }
  for (const n of ['MY_SECRET', 'DB_PASSWORD', 'AWS_SESSION_TOKEN', 'GH_PAT', 'SSH_AUTH_SOCK']) {
    assert.equal(isSensitiveEnvName(n), true, n);
  }
});

test('#668 parse: PATH additions across POSIX, zsh arrays, fish and PowerShell', () => {
  const posix = parseShellProfile('export PATH="$HOME/bin:/opt/x/bin:$PATH"\nPATH=$PATH:/usr/local/foo\npath+=(~/go/bin "$HOME/.cargo/bin")\n# export PATH=/commented/out\n');
  assert.deepEqual(posix.pathAdditions, ['$HOME/bin', '/opt/x/bin', '/usr/local/foo', '~/go/bin', '$HOME/.cargo/bin']);
  const fish = parseShellProfile('fish_add_path -g ~/.local/bin /opt/homebrew/bin\nset -gx PATH /a/b $PATH\nset -U fish_user_paths ~/x\n');
  assert.deepEqual(fish.pathAdditions, ['~/.local/bin', '/opt/homebrew/bin', '/a/b', '~/x']);
  const ps = parseShellProfile('$env:PATH = "C:\\tools;" + $env:PATH\n$env:Path += ";C:\\more"\n[Environment]::SetEnvironmentVariable("Path", "D:\\bin;" + $env:Path, "User")\n');
  assert.deepEqual(ps.pathAdditions, ['C:\\tools', 'C:\\more', 'D:\\bin']);
});

test('#668 parse: AI env names are listed without values; commented assignments are ignored', () => {
  const text = `export OPENAI_API_KEY=${FAKE_KEY}\n# export ANTHROPIC_API_KEY=${FAKE_KEY_2}\nset -gx GEMINI_API_KEY ${FAKE_PLAIN}\n$env:XAI_API_KEY = "${FAKE_PLAIN}"\nexport EDITOR=vim\n`;
  const parsed = parseShellProfile(text);
  assert.deepEqual(parsed.aiEnvNames, ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'XAI_API_KEY']);
  assert.equal(parsed.maskedAssignments >= 4, true);
  const json = JSON.stringify(parsed);
  for (const leaked of [FAKE_KEY, FAKE_KEY_2, FAKE_PLAIN]) assert.ok(!json.includes(leaked));
});

test('#668 discovery: POSIX locations cover the seven documented profiles', () => {
  const locs = listShellProfileLocations({ home: '/home/tester', platform: 'linux' });
  assert.deepEqual(locs.map((l) => l.name), ['.profile', '.bashrc', '.bash_profile', '.zshrc', '.zprofile', '.zshenv', '.config/fish/config.fish']);
  assert.equal(new Set(locs.map((l) => l.id)).size, locs.length);
  const macLocs = listShellProfileLocations({ home: '/Users/tester', platform: 'darwin' });
  assert.equal(macLocs.length, 7);
  const xdg = listShellProfileLocations({ home: '/home/tester', platform: 'linux', xdgConfigHome: '/home/tester/xdg' });
  assert.equal(xdg.find((l) => l.id === 'fish').path, '/home/tester/xdg/fish/config.fish');
  const relativeXdg = listShellProfileLocations({ home: '/home/tester', platform: 'linux', xdgConfigHome: 'relative/xdg' });
  assert.equal(relativeXdg.find((l) => l.id === 'fish').path, '/home/tester/.config/fish/config.fish', 'relative XDG_CONFIG_HOME is ignored');
});

test('#668 discovery: Windows lists PowerShell 7 and Windows PowerShell profiles (plus OneDrive when set)', () => {
  const locs = listShellProfileLocations({ home: 'C:\\Users\\tester', platform: 'win32' });
  assert.deepEqual(locs.map((l) => l.path), [
    'C:\\Users\\tester\\Documents\\PowerShell\\Microsoft.PowerShell_profile.ps1',
    'C:\\Users\\tester\\Documents\\WindowsPowerShell\\Microsoft.PowerShell_profile.ps1',
  ]);
  assert.deepEqual(locs.map((l) => l.shell), ['pwsh', 'powershell']);
  const oneDrive = listShellProfileLocations({ home: 'C:\\Users\\tester', platform: 'win32', oneDriveDir: 'C:\\Users\\tester\\OneDrive' });
  assert.equal(oneDrive.length, 4);
  assert.ok(oneDrive.some((l) => l.id === 'pwsh-onedrive' && l.path.includes('OneDrive')));
  assert.ok(!locs.some((l) => l.name.startsWith('.')), 'no POSIX profiles on Windows');
});

test('#668 scan: reports existence, size, mtime, PATH additions and AI names', POSIX_ONLY, () => {
  const sb = makeSandbox();
  fs.writeFileSync(path.join(sb.home, '.zshrc'), `export PATH="$HOME/bin:$PATH"\nexport OPENAI_API_KEY=${FAKE_KEY}\n`);
  const profiles = scanShellProfiles({ home: sb.home, platform: 'linux', env: {} });
  assert.equal(profiles.length, 7);
  const zshrc = profiles.find((p) => p.id === 'zshrc');
  assert.equal(zshrc.exists, true);
  assert.equal(zshrc.readable, true);
  assert.ok(zshrc.size > 10);
  assert.match(zshrc.modified, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(zshrc.pathAdditions, ['$HOME/bin']);
  assert.deepEqual(zshrc.aiEnvNames, ['OPENAI_API_KEY']);
  assert.equal(zshrc.displayPath, '~/.zshrc');
  assert.ok(!JSON.stringify(profiles).includes(FAKE_KEY), 'scan output never carries values');
  assert.equal(profiles.find((p) => p.id === 'bashrc').exists, false);
});

test('#668 scan: symlinked dotfiles are followed, dangling links and directories are reported', POSIX_ONLY, (t) => {
  const sb = makeSandbox();
  const real = path.join(sb.root, 'dotfiles-zshrc');
  fs.writeFileSync(real, 'export EDITOR=vim\n');
  try {
    fs.symlinkSync(real, path.join(sb.home, '.zshrc'));
    fs.symlinkSync(path.join(sb.root, 'nowhere'), path.join(sb.home, '.bashrc'));
  } catch {
    t.skip('symlinks unavailable');
    return;
  }
  fs.mkdirSync(path.join(sb.home, '.profile'));
  const profiles = scanShellProfiles({ home: sb.home, platform: 'linux', env: {} });
  const zshrc = profiles.find((p) => p.id === 'zshrc');
  assert.equal(zshrc.isSymlink, true);
  assert.equal(zshrc.readable, true);
  const dangling = profiles.find((p) => p.id === 'bashrc');
  assert.equal(dangling.exists, false);
  assert.match(dangling.error, /dangling/);
  const dir = profiles.find((p) => p.id === 'profile');
  assert.equal(dir.readable, false);
  assert.equal(dir.error, 'ENOTFILE');
});

test('#668 scan: oversized profile is truncated, not fully read', POSIX_ONLY, () => {
  const sb = makeSandbox();
  fs.writeFileSync(path.join(sb.home, '.bashrc'), 'x'.repeat(2 * 1024 * 1024 + 4096));
  const bashrc = scanShellProfiles({ home: sb.home, platform: 'linux', env: {} }).find((p) => p.id === 'bashrc');
  assert.equal(bashrc.truncated, true);
});

test('#668 scan: Windows scan only lists existing OneDrive profiles', () => {
  const sb = makeSandbox();
  const profiles = scanShellProfiles({ home: sb.home, platform: 'win32', env: { OneDrive: path.join(sb.root, 'OneDrive') } });
  assert.ok(profiles.every((p) => !p.id.endsWith('-onedrive')), 'absent OneDrive variants are not listed');
  assert.deepEqual(profiles.map((p) => p.id), ['pwsh', 'windows-powershell']);
});

test('#668 resolve: selectors map to discovered profiles only', POSIX_ONLY, () => {
  const sb = makeSandbox();
  const profiles = scanShellProfiles({ home: sb.home, platform: 'linux', env: {} });
  const ok = (sel) => resolveShellProfile(profiles, sel, { home: sb.home, platform: 'linux' });
  for (const sel of ['zshrc', '.zshrc', 'ZSHRC', '~/.zshrc', path.join(sb.home, '.zshrc')]) {
    const r = ok(sel);
    assert.equal(r.ok, true, sel);
    assert.equal(r.profile.id, 'zshrc');
  }
  assert.equal(ok('config.fish').profile.id, 'fish');
  assert.equal(ok('.config/fish/config.fish').profile.id, 'fish');
  assert.equal(ok('/etc/passwd').code, 'ENOENT');
  assert.equal(ok('../../etc/passwd').code, 'ENOENT');
  assert.equal(ok('').code, 'EINVAL');
  assert.equal(ok('   ').code, 'EINVAL');
  assert.equal(ok('a\0b').code, 'EINVAL');
  assert.equal(ok('bash_profile').profile.id, 'bash_profile');
  assert.equal(ok('profile').profile.id, 'profile');
});

test('#668 resolve: a name matching several profiles is ambiguous', () => {
  const profiles = [
    { id: 'a', name: 'x/config', path: '/h/a/config' },
    { id: 'b', name: 'y/config', path: '/h/b/config' },
  ];
  const r = resolveShellProfile(profiles, 'config', { home: '/h', platform: 'linux' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'EAMBIGUOUS');
  assert.deepEqual(r.matches, ['x/config', 'y/config']);
});

test('#668 drift: not-backed-up, in-sync, changed, missing and none', POSIX_ONLY, () => {
  const sb = makeSandbox();
  const zshrc = path.join(sb.home, '.zshrc');
  fs.writeFileSync(zshrc, `export OPENAI_API_KEY=${FAKE_KEY}\nexport EDITOR=vim\n`);
  const status = (id) => inspectShellProfiles({ home: sb.home, platform: 'linux', env: {}, backup: sb.backup }).find((p) => p.id === id).drift;

  assert.equal(status('zshrc').status, 'not-backed-up');
  assert.equal(status('bashrc').status, 'none');

  const snap = createBackupSnapshot({ ...sb.backup, targets: [zshrc] });
  assert.equal(snap.ok, true, snap.error);
  assert.equal(status('zshrc').status, 'in-sync');
  assert.equal(status('zshrc').snapshotId, snap.snapshot.id);

  fs.writeFileSync(zshrc, `export OPENAI_API_KEY=${FAKE_KEY_2}\nexport EDITOR=nano\n`);
  assert.equal(status('zshrc').status, 'changed');

  fs.rmSync(zshrc);
  const missing = inspectShellProfiles({ home: sb.home, platform: 'linux', env: {}, backup: sb.backup }).find((p) => p.id === 'zshrc');
  assert.equal(missing.exists, false);
  assert.equal(missing.drift.status, 'missing');
});

test('#668 drift: a rotated secret alone still reports changed (hash, not masked text)', POSIX_ONLY, () => {
  const sb = makeSandbox();
  const zshrc = path.join(sb.home, '.zshrc');
  fs.writeFileSync(zshrc, `export OPENAI_API_KEY=${FAKE_KEY}\n`);
  assert.equal(createBackupSnapshot({ ...sb.backup, targets: [zshrc] }).ok, true);
  fs.writeFileSync(zshrc, `export OPENAI_API_KEY=${FAKE_KEY_2}\n`);
  const profile = inspectShellProfiles({ home: sb.home, platform: 'linux', env: {}, backup: sb.backup }).find((p) => p.id === 'zshrc');
  assert.equal(profile.drift.status, 'changed');
  const res = diffShellProfile(profile, sb.backup);
  assert.equal(res.ok, true);
  assert.equal(res.identical, false);
  const shown = res.lines.join('\n');
  assert.match(shown, /differences exist only in masked secret values/);
  assert.ok(!shown.includes(FAKE_KEY) && !shown.includes(FAKE_KEY_2));
});

test('#668 drift: newest snapshot wins and the diff never prints secrets from either side', POSIX_ONLY, () => {
  const sb = makeSandbox();
  const zshrc = path.join(sb.home, '.zshrc');
  fs.writeFileSync(zshrc, 'export EDITOR=vim\n');
  assert.equal(createBackupSnapshot({ ...sb.backup, targets: [zshrc] }).ok, true);
  fs.writeFileSync(zshrc, `export EDITOR=nano\nexport GH_TOKEN=${FAKE_PLAIN}\n`);
  const second = createBackupSnapshot({ ...sb.backup, targets: [zshrc] });
  assert.equal(second.ok, true);
  fs.writeFileSync(zshrc, `export EDITOR=nano\nexport GH_TOKEN=${FAKE_KEY}\nexport EXTRA=1\n`);
  const profile = inspectShellProfiles({ home: sb.home, platform: 'linux', env: {}, backup: sb.backup }).find((p) => p.id === 'zshrc');
  assert.equal(profile.drift.snapshotId, second.snapshot.id);
  const res = diffShellProfile(profile, sb.backup);
  assert.equal(res.ok, true);
  const shown = stripAnsi(res.lines.join('\n'));
  assert.match(shown, /\+export EXTRA=1/);
  assert.ok(!shown.includes(FAKE_PLAIN) && !shown.includes(FAKE_KEY));
  assert.match(shown, /GH_TOKEN=\[REDACTED\]/);
});

test('#668 diff: no snapshot gives ENOBACKUP with a pointer to backups', POSIX_ONLY, () => {
  const sb = makeSandbox();
  fs.writeFileSync(path.join(sb.home, '.zshrc'), 'x=1\n');
  const profile = inspectShellProfiles({ home: sb.home, platform: 'linux', env: {}, backup: sb.backup }).find((p) => p.id === 'zshrc');
  const res = diffShellProfile(profile, sb.backup);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ENOBACKUP');
  assert.match(res.error, /hm backup create/);
});

test('#668 show: masks values and reports missing files', POSIX_ONLY, () => {
  const sb = makeSandbox();
  fs.writeFileSync(path.join(sb.home, '.zshrc'), `export OPENAI_API_KEY=${FAKE_KEY}\nexport EDITOR=vim\n`);
  const profiles = scanShellProfiles({ home: sb.home, platform: 'linux', env: {} });
  const shown = showShellProfile(profiles.find((p) => p.id === 'zshrc'));
  assert.equal(shown.ok, true);
  assert.ok(!shown.text.includes(FAKE_KEY));
  assert.match(shown.text, /export EDITOR=vim/);
  const absent = showShellProfile(profiles.find((p) => p.id === 'bashrc'));
  assert.equal(absent.ok, false);
  assert.equal(absent.code, 'ENOENT');
});

// ---------- CLI ----------

function runHm(sb, args, extraEnv = {}) {
  return spawnSync(process.execPath, [HM_BIN, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: sb.home,
      USERPROFILE: sb.home,
      HM_CONFIG_DIR: sb.configDir,
      XDG_CONFIG_HOME: '',
      NO_COLOR: '1',
      HM_NO_UPDATE_CHECK: '1',
      ...extraEnv,
    },
  });
}

function seedCliHome(sb) {
  fs.writeFileSync(path.join(sb.home, '.zshrc'), `export PATH="$HOME/bin:$PATH"\nexport OPENAI_API_KEY=${FAKE_KEY}\nexport GH_TOKEN=${FAKE_PLAIN}\nexport EDITOR=vim\n`);
  fs.mkdirSync(path.join(sb.home, '.config', 'fish'), { recursive: true });
  fs.writeFileSync(path.join(sb.home, '.config', 'fish', 'config.fish'), `set -gx ANTHROPIC_API_KEY ${FAKE_KEY_2}\nfish_add_path ~/.local/bin\n`);
}

test('#668 CLI: `hm shell` lists profiles with PATH, AI env names and drift', POSIX_ONLY, () => {
  const sb = makeSandbox();
  seedCliHome(sb);
  const r = runHm(sb, ['shell']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Shell startup profiles/);
  assert.match(r.stdout, /~\/\.zshrc/);
  assert.match(r.stdout, /PATH:\s+\$HOME\/bin/);
  assert.match(r.stdout, /AI env: OPENAI_API_KEY/);
  assert.match(r.stdout, /drift: not backed up/);
  assert.match(r.stdout, /~\/\.config\/fish\/config\.fish/);
  assert.match(r.stdout, /\(not present\)/);
  for (const leaked of [FAKE_KEY, FAKE_KEY_2, FAKE_PLAIN]) assert.ok(!r.stdout.includes(leaked));
  assert.ok(!r.stdout.includes(sb.home), 'human output collapses the home directory');
});

test('#668 CLI: `hm shell --json` and `--plain` carry no secret values', POSIX_ONLY, () => {
  const sb = makeSandbox();
  seedCliHome(sb);
  const json = runHm(sb, ['shell', '--json']);
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.profiles.length, 7);
  const zshrc = parsed.profiles.find((p) => p.id === 'zshrc');
  assert.deepEqual(zshrc.aiEnvNames, ['OPENAI_API_KEY']);
  assert.equal(zshrc.aiEnvValues, 'redacted');
  assert.equal(zshrc.drift.status, 'not-backed-up');
  assert.deepEqual(zshrc.pathAdditions, ['$HOME/bin']);
  const plain = runHm(sb, ['shell', '--plain']);
  assert.equal(plain.status, 0, plain.stderr);
  const rows = plain.stdout.trim().split('\n').map((l) => l.split('\t'));
  assert.equal(rows.length, 7);
  const zrow = rows.find((r2) => r2[0] === '.zshrc');
  assert.equal(zrow[2], 'present');
  assert.equal(zrow[3], 'not-backed-up');
  for (const out of [json.stdout, plain.stdout]) {
    for (const leaked of [FAKE_KEY, FAKE_KEY_2, FAKE_PLAIN]) assert.ok(!out.includes(leaked));
  }
});

test('#668 CLI: `hm shell --show` prints structurally redacted contents', POSIX_ONLY, () => {
  const sb = makeSandbox();
  seedCliHome(sb);
  const r = runHm(sb, ['shell', '--show', 'zshrc']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /export OPENAI_API_KEY=\[REDACTED\]/);
  assert.match(r.stdout, /export GH_TOKEN=\[REDACTED\]/);
  assert.match(r.stdout, /export EDITOR=vim/);
  for (const leaked of [FAKE_KEY, FAKE_PLAIN]) assert.ok(!r.stdout.includes(leaked));
  const eq = runHm(sb, ['shell', '--show=config.fish']);
  assert.equal(eq.status, 0, eq.stderr);
  assert.match(eq.stdout, /set -gx ANTHROPIC_API_KEY \[REDACTED\]/);
  assert.ok(!eq.stdout.includes(FAKE_KEY_2));
  const json = runHm(sb, ['shell', '--show', '~/.zshrc', '--json']);
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.redacted, true);
  assert.ok(!payload.content.includes(FAKE_KEY));
  assert.equal(payload.profile.id, 'zshrc');
});

test('#668 CLI: `--show` rejects unknown names, paths outside the profile set and missing values', POSIX_ONLY, () => {
  const sb = makeSandbox();
  seedCliHome(sb);
  const unknown = runHm(sb, ['shell', '--show', 'nope']);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /No detected shell profile matches/);
  const passwd = runHm(sb, ['shell', '--show', '/etc/passwd']);
  assert.equal(passwd.status, 1);
  assert.doesNotMatch(passwd.stdout, /root:/);
  const absent = runHm(sb, ['shell', '--show', 'bashrc']);
  assert.equal(absent.status, 1);
  assert.match(absent.stderr, /does not exist/);
  const noValue = runHm(sb, ['shell', '--show']);
  assert.equal(noValue.status, 2);
  assert.match(noValue.stderr, /requires a value/);
  const both = runHm(sb, ['shell', '--show', 'zshrc', '--diff']);
  assert.equal(both.status, 2);
  assert.match(both.stderr, /Choose one of/);
  const extra = runHm(sb, ['shell', 'zshrc']);
  assert.equal(extra.status, 2);
  assert.match(extra.stderr, /Unexpected argument/);
});

test('#668 CLI: `hm shell --diff` compares against the latest backup with masked values', POSIX_ONLY, () => {
  const sb = makeSandbox();
  seedCliHome(sb);
  const zshrc = path.join(sb.home, '.zshrc');
  const noBackup = runHm(sb, ['shell', '--diff', 'zshrc']);
  assert.equal(noBackup.status, 1);
  assert.match(noBackup.stderr, /No backup snapshot contains/);

  assert.equal(createBackupSnapshot({ ...sb.backup, targets: [zshrc] }).ok, true);
  const same = runHm(sb, ['shell', '--diff', 'zshrc']);
  assert.equal(same.status, 0, same.stderr);
  assert.match(same.stdout, /no differences/);

  fs.writeFileSync(zshrc, `export GH_TOKEN=${FAKE_KEY_2}\nexport EDITOR=nano\n`);
  const changed = runHm(sb, ['shell', '--diff', 'zshrc']);
  assert.equal(changed.status, 0, changed.stderr);
  assert.match(changed.stdout, /^-export EDITOR=vim$/m);
  assert.match(changed.stdout, /^\+export EDITOR=nano$/m);
  for (const leaked of [FAKE_KEY, FAKE_KEY_2, FAKE_PLAIN]) assert.ok(!changed.stdout.includes(leaked));

  const all = runHm(sb, ['shell', '--diff']);
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /export EDITOR=nano/);
  assert.match(all.stdout, /config\.fish: No backup snapshot/);

  const json = runHm(sb, ['shell', '--diff', '--json']);
  const payload = JSON.parse(json.stdout);
  const entry = payload.diffs.find((d) => d.name === '.zshrc');
  assert.equal(entry.status, 'changed');
  assert.ok(entry.snapshotId);
  const missing = payload.diffs.find((d) => d.name === '.config/fish/config.fish');
  assert.equal(missing.code, 'ENOBACKUP');
  for (const leaked of [FAKE_KEY, FAKE_KEY_2, FAKE_PLAIN]) assert.ok(!json.stdout.includes(leaked));
});

test('#668 CLI: help, aliases and completion know `shell`', () => {
  const sb = makeSandbox();
  const help = runHm(sb, ['shell', '--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /hm shell/);
  assert.match(help.stdout, /--show/);
  const alias = runHm(sb, ['shells', '--json']);
  assert.equal(alias.status, 0, alias.stderr);
  const comp = runHm(sb, ['completion', 'bash']);
  assert.match(comp.stdout, /shell/);
  assert.match(comp.stdout, /--show/);
});

test('#668 CLI: `--diff` without a value still errors for other commands', () => {
  const sb = makeSandbox();
  const r = runHm(sb, ['skills', '--diff']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /requires a skill name/);
});

// ---------- TUI ----------

function fakeProfile(overrides = {}) {
  return {
    id: 'zshrc',
    name: '.zshrc',
    shell: 'zsh',
    path: '/home/u/.zshrc',
    displayPath: '~/.zshrc',
    exists: true,
    isSymlink: false,
    size: 120,
    modified: '2026-01-02T03:04:05.000Z',
    readable: true,
    truncated: false,
    pathAdditions: ['$HOME/bin', '~/.cargo/bin'],
    aiEnvNames: ['OPENAI_API_KEY'],
    drift: { status: 'changed', snapshotId: '20260101T000000Z-aaaabbbb', snapshotAt: '2026-01-01T00:00:00.000Z' },
    ...overrides,
  };
}

test('#668 TUI rows: only existing (or backed-up-but-deleted) profiles become rows', () => {
  const rows = buildShellProfileRows([
    fakeProfile(),
    fakeProfile({ id: 'bashrc', name: '.bashrc', displayPath: '~/.bashrc', exists: false, drift: { status: 'none' } }),
    fakeProfile({ id: 'zshenv', name: '.zshenv', displayPath: '~/.zshenv', exists: false, drift: { status: 'missing', snapshotId: 's' } }),
  ]);
  assert.deepEqual(rows.map((r) => r.key), ['shell:zshrc', 'shell:zshenv']);
  assert.ok(rows.every((r) => r.kind === 'shell' && r.hasIssue === false));
  assert.equal(buildShellProfileRows(undefined).length, 0);
});

test('#668 TUI section: Shell Profiles is an Ecosystem section and appears in All', () => {
  assert.ok(ECOSYSTEM_SECTIONS.some((s) => s.id === 'shell' && /Shell/.test(s.label)));
  const state = createInitialTuiState({ loading: false });
  state.shellProfiles = [fakeProfile()];
  state.tabFilter.ecosystem = 'shell';
  assert.deepEqual(getEcosystemItems(state).map((i) => i.kind), ['shell']);
  state.tabFilter.ecosystem = 'all';
  assert.ok(getEcosystemItems(state).some((i) => i.kind === 'shell'));
});

function ecosystemFrame(state, cols = 140, rows = 36) {
  state.tab = 2;
  state.tempRevealedTab = 'ecosystem';
  const hitMap = { modalItems: [], tabs: [], rows: [], topChips: [], filterPills: [], filterPillArrows: [], settingsCategories: [] };
  return stripAnsi(renderFrame(state, cols, rows, hitMap));
}

test('#668 TUI render: list shows path, shell and drift badge; inspector shows PATH and AI names (never values)', () => {
  const state = createInitialTuiState({ loading: false });
  state.shellProfiles = [fakeProfile()];
  state.tabFilter.ecosystem = 'shell';
  const list = ecosystemFrame(state);
  assert.match(list, /~\/\.zshrc/);
  assert.match(list, /changed/);
  assert.match(list, /Shell Profi/);
  const item = getEcosystemItems(state)[0];
  const panel = stripAnsi(buildEcosystemInspectorPanel(state, item, 80, 30).join('\n'));
  assert.match(panel, /~\/\.zshrc/);
  assert.match(panel, /changed since backup/);
  assert.match(panel, /20260101T000000Z-aaaabbbb/);
  assert.match(panel, /\$HOME\/bin/);
  assert.match(panel, /OPENAI_API_KEY = \[REDACTED\]/);
  assert.match(panel, /120 B/);
});

test('#668 TUI render: empty section explains itself', () => {
  const state = createInitialTuiState({ loading: false });
  state.tabFilter.ecosystem = 'shell';
  assert.match(ecosystemFrame(state), /No shell startup profiles detected/);
});

test('#668 TUI action menu: Enter offers preview, diff, history and restore', () => {
  const item = buildShellProfileRows([fakeProfile()])[0];
  const calls = [];
  const menu = buildEcosystemActionMenu(item, {
    onPreview: () => calls.push('preview'),
    onShellDiff: () => calls.push('diff'),
    onShellHistory: () => calls.push('history'),
    onShellRestore: () => calls.push('restore'),
    onCopyPath: () => calls.push('copy'),
  });
  assert.deepEqual(menu.actions.map((a) => a.id), ['preview', 'diff', 'history', 'restore', 'copy-path']);
  for (const a of menu.actions) a.run();
  assert.deepEqual(calls, ['preview', 'diff', 'history', 'restore', 'copy']);
  const noBackup = buildEcosystemActionMenu(buildShellProfileRows([fakeProfile({ drift: { status: 'not-backed-up' } })])[0], {});
  assert.ok(!noBackup.actions.some((a) => a.id === 'restore'), 'restore needs a backup');
});

test('#668 TUI action menu controller: diff, history and restore reach the shell actions', async () => {
  const state = createInitialTuiState({ loading: false });
  state.tab = 2;
  state.tempRevealedTab = 'ecosystem';
  state.tabFilter.ecosystem = 'shell';
  state.shellProfiles = [fakeProfile()];
  const calls = [];
  const controller = createActionMenuController({
    state,
    services: { loadConfig: () => state.config },
    core: { setNotice: () => {}, render: () => {}, getActiveSelectionIdx: () => 0 },
    actions: {
      shellProfileDiff: async (row) => calls.push(['diff', row.kind]),
      shellProfileHistory: async (row) => calls.push(['history', row.kind]),
      shellProfileRestore: async (row) => calls.push(['restore', row.kind]),
    },
  });
  controller.openActionMenu();
  assert.ok(state.actionMenu, 'Enter opens the action menu');
  for (const id of ['diff', 'history', 'restore']) await state.actionMenu.actions.find((a) => a.id === id).run();
  assert.deepEqual(calls, [['diff', 'shell'], ['history', 'shell'], ['restore', 'shell']]);
});

/** Real TUI keypress + action controllers pointed at a sandbox home and config directory. */
function tuiHarness(sb) {
  const state = createInitialTuiState({ loading: false });
  state.tab = 2;
  state.tempRevealedTab = 'ecosystem';
  state.tabFilter.ecosystem = 'shell';
  const notices = [];
  const core = {
    render: () => {},
    isSmallTerminal: () => false,
    clearToastTimer: () => {},
    resetTabSelection: () => {},
    setNotice: (level, text) => notices.push({ level, text }),
    refreshAll: async () => {},
    getActiveItem: () => getEcosystemItems(state)[0],
  };
  const services = { listBackupSnapshots, restoreBackupSnapshot };
  const runtime = { lastHitMap: {}, exited: false };
  const actions = { ...createTuiActions({ state, runtime, services, core }) };
  const press = createKeypressHandler({ state, runtime, services, core, actions, actionMenu: {} });
  return { state, notices, press, actions, sb };
}

test('#668 TUI keys: `d` shows a redacted diff, `h` opens backups, `u` asks before restoring', POSIX_ONLY, async () => {
  const sb = makeSandbox();
  const zshrc = path.join(sb.home, '.zshrc');
  fs.writeFileSync(zshrc, `export EDITOR=vim\nexport GH_TOKEN=${FAKE_PLAIN}\n`);
  // The TUI reads the default store (HM_CONFIG_DIR), so snapshot into it with the sandbox home as an allowed root.
  const snap = createBackupSnapshot({ homeDir: sb.home, configDir: process.env.HM_CONFIG_DIR, targets: [zshrc] });
  assert.equal(snap.ok, true, snap.error);
  fs.writeFileSync(zshrc, `export EDITOR=nano\nexport GH_TOKEN=${FAKE_KEY}\nexport OPENAI_API_KEY=${FAKE_KEY_2}\n`);

  const h = tuiHarness(sb);
  h.state.shellProfiles = inspectShellProfiles({ home: sb.home, platform: 'linux', env: {}, backup: { homeDir: sb.home, configDir: process.env.HM_CONFIG_DIR } });
  const item = getEcosystemItems(h.state)[0];
  assert.equal(item.kind, 'shell');
  assert.equal(item.shell.drift.status, 'changed');

  await h.press('d', { name: 'd' });
  assert.ok(h.state.textModal, 'diff opens in the read-only text modal');
  const diffText = stripAnsi(h.state.textModal.lines.join('\n'));
  assert.match(diffText, /^-export EDITOR=vim$/m);
  assert.match(diffText, /^\+export EDITOR=nano$/m);
  for (const leaked of [FAKE_PLAIN, FAKE_KEY, FAKE_KEY_2]) assert.ok(!diffText.includes(leaked));
  assert.match(h.state.textModal.subtitle, /changed since backup/);
  h.state.textModal = null;

  await h.press('h', { name: 'h' });
  assert.ok(h.state.backupModal, 'h jumps to the backup history');
  const ids = (h.state.backupModal.snapshots || []).map((s) => s.id);
  if (ids.length > 0) assert.equal(h.state.backupModal.snapshots[h.state.backupModal.selectedSnap].id, item.shell.drift.snapshotId);
  h.state.backupModal = null;

  await h.press('u', { name: 'u' });
  assert.ok(h.state.confirm, 'restore asks for confirmation');
  assert.equal(h.state.confirm.destructive, true);
  assert.equal(h.state.confirm.selected, 1, 'Cancel is the default');
  assert.match(stripAnsi(h.state.confirm.lines.join('\n')), /\.zshrc/);
});

test('#668 TUI keys: `d` without a backup explains instead of failing', POSIX_ONLY, async () => {
  const sb = makeSandbox();
  fs.writeFileSync(path.join(sb.home, '.bashrc'), 'x=1\n');
  const h = tuiHarness(sb);
  h.state.shellProfiles = inspectShellProfiles({ home: sb.home, platform: 'linux', env: {}, backup: sb.backup });
  await h.press('d', { name: 'd' });
  assert.equal(h.state.textModal, null);
  assert.ok(h.notices.some((n) => /No backup snapshot contains/.test(n.text)), JSON.stringify(h.notices));
  await h.press('u', { name: 'u' });
  assert.equal(h.state.confirm, null);
});

test('#668 TUI preview: only discovered profiles open and secrets stay masked', POSIX_ONLY, () => {
  const sb = makeSandbox();
  const prevHome = process.env.HOME;
  process.env.HOME = sb.home;
  try {
    fs.writeFileSync(path.join(sb.home, '.zshrc'), `export OPENAI_API_KEY=${FAKE_KEY}\nexport EDITOR=vim\n`);
    const ok = previewShellProfile({ kind: 'shell', shell: { path: path.join(sb.home, '.zshrc') } });
    assert.equal(ok.ok, true);
    const text = ok.lines.join('\n');
    assert.ok(!text.includes(FAKE_KEY));
    assert.match(text, /export EDITOR=vim/);
    assert.match(text, /\[REDACTED\]/);
    const outside = previewShellProfile({ kind: 'shell', shell: { path: '/etc/passwd' } });
    assert.equal(outside.ok, false);
    assert.deepEqual(outside.lines, []);
    assert.equal(previewShellProfile({ kind: 'shell' }).ok, false);
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
});
