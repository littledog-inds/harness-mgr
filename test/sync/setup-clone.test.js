// #664: comprehensive unit & integration tests for cross-OS Gold Setup export & clone (`hm setup export` / `hm clone`).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import {
  normalizeHostAlias,
  normalizeProfileName,
  parseCloneCategoryFilter,
} from '../../src/clone/categories.js';
import {
  buildHostRoots,
  isShellProfileCompatibleWithOs,
  rebaseContentPaths,
  resolveLogicalPath,
  templatizeLogicalPaths,
  toLogicalPath,
} from '../../src/clone/paths.js';
import {
  decodeSetupBundle,
  encodeSetupBundle,
  readPassphraseFromFile,
  readSetupBundleFile,
  writeSetupBundleFile,
} from '../../src/clone/bundle.js';
import { translateToolForTarget } from '../../src/clone/translate.js';
import { exportSetupBundle } from '../../src/clone/export.js';
import { planCloneFromBundle } from '../../src/clone/plan.js';
import { applyClonePlan } from '../../src/clone/apply.js';
import { validateGitRemoteTarget } from '../../src/clone/remote.js';
import {
  applyChecklistSelectionToPlan,
  createCloneChecklistState,
  handleCloneChecklistKey,
  renderCloneChecklist,
  runInteractiveCloneChecklist,
} from '../../src/tui/clone-checklist.js';
import { setColorPolicy } from '../../src/ansi.js';
import { readRegularFileNoFollowSafe } from '../../src/fs-safe.js';
import { restoreBackupSnapshot } from '../../src/backup.js';
import { validateCliJsonPayload } from '../../src/json-contracts.js';
import { CLI_JSON_OUTPUT_SCHEMAS, validateValueAgainstJsonSchema } from '../../src/cli-json-schemas.js';
import { cmdSetup } from '../../src/cli/setup.js';
import { cmdClone } from '../../src/cli/clone.js';
import { c } from '../../src/ansi.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');

// Filesystem tests need drive-aware roots on Windows. Keep the macOS -> WSL
// scenario on hosts where both platforms share POSIX path semantics.
const isWindows = process.platform === 'win32';
const shellProfile = isWindows
  ? { shell: 'pwsh', logicalPath: '$DOCUMENTS/PowerShell/Microsoft.PowerShell_profile.ps1', rel: 'Documents/PowerShell/Microsoft.PowerShell_profile.ps1' }
  : { shell: 'zsh', logicalPath: '$HOME/.zshrc', rel: '.zshrc' };

function makeSandbox(t, prefix = 'hm-664-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'hm-config');
  const cacheDir = path.join(root, 'hm-cache');
  const backupDir = path.join(root, 'hm-backups');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });
  return { root, homeDir, configDir, cacheDir, backupDir };
}

function writeFile(filePath, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode });
}

function runHmCli(args, sb, extraEnv = {}) {
  return spawnSync(process.execPath, [HM_BIN, ...args], {
    cwd: sb.root,
    env: {
      ...process.env,
      HOME: sb.homeDir,
      USERPROFILE: sb.homeDir,
      HM_CONFIG_DIR: sb.configDir,
      HM_CACHE_DIR: sb.cacheDir,
      HM_BACKUP_DIR: sb.backupDir,
      HM_DISABLE_HOST_DISCOVERY: '1',
      HM_SANDBOX_ROOT: sb.root,
      HM_OFFLINE: '1',
      HM_NO_DEPRECATION: '1',
      HM_NO_WELCOME: '1',
      NO_COLOR: '1',
      ...extraEnv,
    },
    encoding: 'utf8',
    timeout: 30_000,
  });
}

function makeCliCtx(sb, { flags = [], positional = [], jsonMode = false, extra = {} } = {}) {
  return {
    rawArgs: [],
    flags: new Set(flags),
    cmd: 'clone',
    positional,
    jsonMode,
    debugMode: false,
    noPager: true,
    noColor: true,
    forceColor: false,
    asciiMode: true,
    simpleMode: false,
    fullMode: false,
    cliThemeOverride: null,
    cliLimitOverride: null,
    cliDiffTarget: null,
    cliShow: null,
    cliCategoryOverride: null,
    cliProfile: null,
    cliOnly: null,
    cliExclude: null,
    cliFromHost: null,
    cliHost: null,
    cliPassphraseFile: null,
    cliOutPath: null,
    cliSavePath: null,
    cliNote: null,
    cliViewModeOverride: null,
    cliIconOverride: 'ascii',
    cliMouseOverride: null,
    signal: null,
    appVersion: '3.0.0-test',
    debugLog: () => {},
    c,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// 1. Categories, Profiles, Host Aliases, and Cross-OS Logical Paths
// ---------------------------------------------------------------------------

test('#664 category filters expand tools alias, handle --only/--exclude, and reject invalid names', () => {
  const toolsOnly = parseCloneCategoryFilter({ only: 'tools,statuslines' });
  assert.equal(toolsOnly.ok, true);
  if (toolsOnly.ok) {
    assert.deepEqual(toolsOnly.selected, ['harnesses', 'utilities', 'lsps', 'apps', 'mcps', 'skills', 'statuslines']);
  }

  const excluded = parseCloneCategoryFilter({ only: 'tools', exclude: 'apps,mcps' });
  assert.equal(excluded.ok, true);
  if (excluded.ok) {
    assert.deepEqual(excluded.selected, ['harnesses', 'utilities', 'lsps', 'skills']);
  }

  const bad = parseCloneCategoryFilter({ only: 'nonexistent' });
  assert.equal(bad.ok, false);

  const emptyAfterExclude = parseCloneCategoryFilter({ only: 'configs', exclude: 'configs' });
  assert.equal(emptyAfterExclude.ok, false);

  assert.equal(normalizeProfileName(null).ok, true);
  assert.equal(/** @type {any} */ (normalizeProfileName(null)).value, 'gold');
  assert.equal(normalizeProfileName('../escape').ok, false);
  assert.equal(normalizeHostAlias('Work-Laptop.01').ok, true);
  assert.equal(normalizeHostAlias('../bad').ok, false);
});

test('#664 cross-OS logical root mapping and content rebasing work across macOS <-> Windows <-> Linux/WSL', () => {
  const macRoots = buildHostRoots({
    platform: 'darwin',
    homeDir: '/Users/alice',
    configDir: '/Users/alice/.config/harness-mgr',
  });
  const winRoots = buildHostRoots({
    platform: 'win32',
    homeDir: 'C:\\Users\\alice',
    configDir: 'C:\\Users\\alice\\AppData\\Roaming\\harness-mgr',
    appData: 'C:\\Users\\alice\\AppData\\Roaming',
    localAppData: 'C:\\Users\\alice\\AppData\\Local',
    documentsDir: 'C:\\Users\\alice\\Documents',
  });
  const linuxRoots = buildHostRoots({
    platform: 'linux',
    isWsl: true,
    homeDir: '/home/alice',
    configDir: '/home/alice/.config/harness-mgr',
  });

  // macOS Claude Desktop -> $APPDATA -> Windows Roaming AppData & Linux ~/.config
  const macClaudeDesktop = toLogicalPath('/Users/alice/Library/Application Support/Claude/claude_desktop_config.json', macRoots);
  assert.equal(macClaudeDesktop?.logicalPath, '$APPDATA/Claude/claude_desktop_config.json');
  const winResolvedDesktop = resolveLogicalPath(macClaudeDesktop.logicalPath, winRoots);
  assert.equal(winResolvedDesktop.ok, true);
  if (winResolvedDesktop.ok) {
    assert.equal(winResolvedDesktop.targetPath, 'C:\\Users\\alice\\AppData\\Roaming\\Claude\\claude_desktop_config.json');
  }
  const linuxResolvedDesktop = resolveLogicalPath(macClaudeDesktop.logicalPath, linuxRoots);
  assert.equal(linuxResolvedDesktop.ok, true);
  if (linuxResolvedDesktop.ok) {
    assert.equal(linuxResolvedDesktop.targetPath, '/home/alice/.config/Claude/claude_desktop_config.json');
  }

  // Windows Hermes %LOCALAPPDATA%\hermes\config.yaml <-> POSIX ~/.hermes/config.yaml
  const winHermes = toLogicalPath('C:\\Users\\alice\\AppData\\Local\\hermes\\config.yaml', winRoots);
  assert.equal(winHermes?.logicalPath, '$LOCALAPPDATA/hermes/config.yaml');
  const wslHermes = resolveLogicalPath(winHermes.logicalPath, linuxRoots);
  assert.equal(wslHermes.ok, true);
  if (wslHermes.ok) assert.equal(wslHermes.targetPath, '/home/alice/.hermes/config.yaml');

  const macHermes = toLogicalPath('/Users/alice/.hermes/config.yaml', macRoots);
  assert.equal(macHermes?.logicalPath, '$HOME/.hermes/config.yaml');
  const winFromPosixHermes = resolveLogicalPath(macHermes.logicalPath, winRoots);
  assert.equal(winFromPosixHermes.ok, true);
  if (winFromPosixHermes.ok) assert.equal(winFromPosixHermes.targetPath, 'C:\\Users\\alice\\AppData\\Local\\hermes\\config.yaml');

  // Content path rebasing preserves valid JSON with escaped Windows backslashes and preserves /Users/alicia
  const srcJson = JSON.stringify({
    script: '/Users/alice/.claude/statusline.sh',
    otherUser: '/Users/alicia/tools/bin',
    envRef: '${GITHUB_TOKEN}',
  });
  const rebasedWin = rebaseContentPaths(srcJson, '.claude/settings.json', macRoots, winRoots);
  const parsedWin = JSON.parse(rebasedWin);
  assert.equal(parsedWin.script, 'C:\\Users\\alice\\.claude\\statusline.sh');
  assert.equal(parsedWin.otherUser, '/Users/alicia/tools/bin');
  assert.equal(parsedWin.envRef, '${GITHUB_TOKEN}');

  // Exercise Windows export on every host, including JSON-escaped paths.
  const script = path.win32.join(winRoots.homeDir, '.claude', 'statusline.sh');
  const template = templatizeLogicalPaths(JSON.stringify({ script }), 'settings.json', winRoots);
  assert.equal(JSON.parse(template).script, '$HOME/.claude/statusline.sh');
  assert.equal(JSON.parse(rebaseContentPaths(template, 'settings.json', {}, linuxRoots)).script,
    '/home/alice/.claude/statusline.sh');

  // Traversal / drive-prefix rejection
  assert.equal(resolveLogicalPath('$HOME/../etc/passwd', linuxRoots).ok, false);
  assert.equal(resolveLogicalPath('$UNKNOWN/file', linuxRoots).ok, false);
  assert.equal(resolveLogicalPath('$HOME/C:evil', winRoots).ok, false);

  // Shell OS compatibility
  assert.equal(isShellProfileCompatibleWithOs({ shell: 'zsh' }, 'darwin'), true);
  assert.equal(isShellProfileCompatibleWithOs({ shell: 'zsh' }, 'win32'), false);
  assert.equal(isShellProfileCompatibleWithOs({ shell: 'pwsh' }, 'win32'), true);
  assert.equal(isShellProfileCompatibleWithOs({ shell: 'pwsh' }, 'linux'), false);
});

// ---------------------------------------------------------------------------
// 2. Cross-OS Package-Manager Translation
// ---------------------------------------------------------------------------

test('#664 translates package managers cleanly across macOS, Windows, and Linux/WSL', () => {
  // ripgrep: brew on macOS -> winget on Windows
  const rgWin = translateToolForTarget(
    { id: 'util-ripgrep', name: 'ripgrep', packageManager: 'homebrew' },
    'utility',
    { platform: 'win32', isWsl: false }
  );
  assert.equal(rgWin.sourceManager, 'homebrew');
  assert.equal(rgWin.targetManager, 'winget');
  assert.equal(rgWin.translated, true);
  assert.equal(rgWin.manualRequired, false);

  // Desktop app inside WSL -> manual Windows host instruction
  const appWsl = translateToolForTarget(
    { id: 'app-cursor', name: 'Cursor', packageManager: 'homebrew-cask' },
    'app',
    { platform: 'linux', isWsl: true }
  );
  assert.equal(appWsl.manualRequired, true);
  assert.equal(appWsl.targetManager, 'windows-host');

  // Unknown custom tool -> manual install
  const custom = translateToolForTarget(
    { id: 'custom-tool-xyz', name: 'Custom Tool', packageManager: 'homebrew' },
    'utility',
    { platform: 'win32', isWsl: false }
  );
  assert.equal(custom.manualRequired, true);
  assert.equal(custom.targetManager, 'manual');
});

// ---------------------------------------------------------------------------
// 3. AES-256-GCM Bundle Crypto, Redacted Mode Safety, and Atomic 0600 I/O
// ---------------------------------------------------------------------------

test('#664 AES-256-GCM bundle round-trip, wrong-key rejection, tamper detection, and 0600 atomic write', (t) => {
  const sb = makeSandbox(t, 'hm-664-crypto-');
  const payload = {
    schemaVersion: 2,
    profile: 'gold',
    createdAt: new Date().toISOString(),
    source: { hostAlias: 'dev-box', platform: 'darwin' },
    files: [
      {
        logicalPath: '$HOME/.claude/settings.json',
        content: '{"model":"claude-sonnet"}\n',
        sha256: 'fb3cb6a901e6303c32033ff7c29f615d23f6a7284487ff4fb1aa3f85fcde5f0f',
      },
    ],
    inventory: { skills: { custom: [] } },
  };
  // Compute exact sha256 using bundle helper via encode/decode
  const realSha = execFileSync(
    process.execPath,
    ['-e', 'import("node:crypto").then(c=>process.stdout.write(c.createHash("sha256").update("{\\"model\\":\\"claude-sonnet\\"}\\n").digest("hex")))'],
    { encoding: 'utf8' }
  );
  payload.files[0].sha256 = realSha;

  const env = encodeSetupBundle(payload, {
    mode: 'encrypted',
    passphrase: 'correct-horse-battery-staple',
    profile: 'gold',
    host: 'dev-box',
    scryptN: 1024,
  });
  assert.equal(env.encrypted, true);
  assert.equal(env.cipher.algorithm, 'aes-256-gcm');

  const bundlePath = path.join(sb.root, 'gold.hmbundle');
  writeSetupBundleFile(bundlePath, env);
  if (process.platform !== 'win32') {
    const mode = fs.statSync(bundlePath).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  // Symlink bundle read refused (skip on Windows runners without Developer Mode symlink privilege)
  const symPath = path.join(sb.root, 'sym.hmbundle');
  let createdSym = false;
  try {
    fs.symlinkSync(bundlePath, symPath);
    createdSym = true;
  } catch (err) {
    if (err?.code !== 'EPERM') throw err;
  }
  if (createdSym) {
    assert.throws(() => readSetupBundleFile(symPath), /symlink/i);
  }

  // Decrypt succeeds with right passphrase
  const raw = readSetupBundleFile(bundlePath);
  const decoded = decodeSetupBundle(raw, { passphrase: 'correct-horse-battery-staple' });
  assert.equal(decoded.payload.files[0].logicalPath, '$HOME/.claude/settings.json');

  // Wrong passphrase fails
  assert.throws(() => decodeSetupBundle(raw, { passphrase: 'wrong-passphrase' }), /decrypt/i);

  // Tampered tag fails
  const tampered = JSON.parse(raw);
  const tagBuf = Buffer.from(tampered.cipher.tag, 'base64');
  tagBuf[0] ^= 0xff;
  tampered.cipher.tag = tagBuf.toString('base64');
  assert.throws(() => decodeSetupBundle(JSON.stringify(tampered), { passphrase: 'correct-horse-battery-staple' }), /decrypt/i);

  // Missing passphrase fails
  assert.throws(() => decodeSetupBundle(raw, {}), /passphrase/i);

  // Unencrypted bundle with surviving secret is blocked fail-closed
  const fakeOpenAiKey = ['sk', 'proj', 'abc1234567890xyz987654'].join('-');
  const leakyPayload = {
    ...payload,
    files: [
      {
        logicalPath: '$HOME/.zshrc',
        content: `export OPENAI_API_KEY="${fakeOpenAiKey}"\n`,
        sha256: realSha,
      },
    ],
  };
  assert.throws(
    () => encodeSetupBundle(leakyPayload, { mode: 'redacted', profile: 'gold', host: 'dev-box' }),
    /SECRET_LEAK_BLOCKED|surviving sensitive/i
  );

  // Passphrase file read
  const passFile = path.join(sb.root, 'pass.txt');
  writeFile(passFile, 'my-file-pass\n', 0o600);
  assert.equal(readPassphraseFromFile(passFile), 'my-file-pass');
});

// ---------------------------------------------------------------------------
// 4. Interactive TUI Checklist Reducer & Renderer
// ---------------------------------------------------------------------------

test('#664 interactive TTY redraw clears the previous checklist before repainting', async () => {
  const stdin = Object.assign(new PassThrough(), { isTTY: true });
  let output = '';
  const stdout = { isTTY: true, columns: 80, write(chunk) { output += chunk; return true; } };
  const result = runInteractiveCloneChecklist({ selectedCategories: ['configs'] }, { stdin, stdout });
  const first = output;
  stdin.emit('keypress', ' ', { name: 'space' });
  stdin.emit('keypress', '', { name: 'escape' });
  assert.equal((await result).confirmed, false);
  assert.ok(output.slice(first.length).startsWith('\x1b[' + (first.split('\n').length - 1) + 'A\r\x1b[0J'));
  assert.match(output.slice(first.length), /Gold Setup Clone Checklist/);
});

test('#664 interactive TUI checklist toggles categories, renders NO_COLOR/ASCII cleanly, and filters plan', async () => {
  const samplePlan = {
    profile: 'gold',
    source: { platform: 'darwin' },
    target: { platform: 'linux' },
    selectedCategories: ['harnesses', 'configs', 'statuslines', 'shell-profiles'],
    harnesses: [{ id: 'claude', status: 'install', selected: true }],
    utilities: [],
    lsps: [],
    apps: [],
    mcps: [],
    skills: { custom: [], lockEntries: [] },
    statuslines: [{ harness: 'claude', selected: true }],
    files: [
      { logicalPath: '$HOME/.claude/settings.json', category: 'configs', status: 'create', selected: true },
      { logicalPath: '$HOME/.zshrc', category: 'shell-profiles', status: 'create', selected: true },
    ],
  };

  let state = createCloneChecklistState(samplePlan);
  assert.equal(state.rows.length, 4);
  state = handleCloneChecklistKey(state, { name: 'down' });
  state = handleCloneChecklistKey(state, { name: 'space' }); // toggle off configs
  let rendered;
  setColorPolicy({ stdout: false, stderr: false });
  try {
    rendered = renderCloneChecklist(state, 80);
  } finally {
    setColorPolicy({});
  }
  assert.match(rendered, /Gold Setup Clone Checklist/);
  assert.match(rendered, /\[ \]/);
  assert.doesNotMatch(rendered, /undefined/);
  assert.doesNotMatch(rendered, /\x1b\[/); // ANSI color disabled in test env

  const res = await runInteractiveCloneChecklist(samplePlan, {
    driverFn: async (s) => {
      let cur = handleCloneChecklistKey(s, { sequence: 'n' }); // none
      cur = handleCloneChecklistKey(cur, { name: 'space' }); // select harnesses only
      return handleCloneChecklistKey(cur, { name: 'return' });
    },
  });
  assert.equal(res.confirmed, true);
  assert.deepEqual(res.selectedCategories, ['harnesses']);

  const filtered = applyChecklistSelectionToPlan(samplePlan, res.selectedCategories);
  assert.equal(filtered.files.some((f) => f.selected), false);
  assert.equal(filtered.harnesses[0].selected, true);
});

// ---------------------------------------------------------------------------
// 5. Full End-to-End Export -> Sandbox Clone Integration (Encrypted & Redacted,
//    Selective --only, Statuslines, Shell Profiles, Pre-Clone Backup & Rollback)
// ---------------------------------------------------------------------------

test('#664 end-to-end export -> sandbox clone round-trip with redacted safety, statuslines, shell profiles, and backup rollback', async (t) => {
  const srcSb = makeSandbox(t, 'hm-664-src-');
  const dstSb = makeSandbox(t, 'hm-664-dst-');

  const fakeGhToken = ['ghp', 'secretTokenValue1234567890abcd'].join('_');
  const fakeAntSecret = ['sk', 'ant', 'secret1234567890abcdef'].join('-');
  const fakeAntCred = ['sk', 'ant', 'doNotExport1234567890'].join('-');
  const fakeOpenAiSecret = ['sk', 'proj', 'secret1234567890abcdef'].join('-');

  // Seed source host files
  writeFile(
    path.join(srcSb.configDir, 'config.json'),
    JSON.stringify({ theme: 'nord', density: 'compact', githubToken: fakeGhToken }, null, 2)
  );
  writeFile(path.join(srcSb.configDir, 'statusline.json'), JSON.stringify({ preset: 'full', segments: ['model', 'context', 'cwd'] }, null, 2));
  writeFile(path.join(srcSb.configDir, 'themes', 'custom.json'), JSON.stringify({ id: 'custom', name: 'Custom', palette: { accent: '#ffaa00' } }, null, 2));

  // Statusline script referenced by Claude settings.json
  const statusScriptPath = path.join(srcSb.homeDir, '.claude', 'statusline-custom.sh');
  const statusCommand = `"${statusScriptPath}"`;
  writeFile(statusScriptPath, '#!/bin/sh\necho "model"\n', 0o700);
  writeFile(
    path.join(srcSb.homeDir, '.claude', 'settings.json'),
    JSON.stringify({
      statusLine: { type: 'command', command: statusCommand },
      env: { ANTHROPIC_API_KEY: fakeAntSecret },
    }, null, 2)
  );
  writeFile(path.join(srcSb.homeDir, '.claude', 'CLAUDE.md'), '# Global Rules\nUse strict types.\n');
  writeFile(path.join(srcSb.homeDir, '.claude', 'hooks', 'pre-tool.sh'), '#!/bin/sh\nexit 0\n', 0o700);

  // Protected auth files on source (MUST be excluded)
  writeFile(path.join(srcSb.homeDir, '.claude', '.credentials.json'), JSON.stringify({ accessToken: fakeAntCred }));
  writeFile(path.join(srcSb.homeDir, '.ssh', 'id_rsa'), ['-----BEGIN RSA', 'PRIVATE KEY-----\nSECRET\n-----END RSA', 'PRIVATE KEY-----\n'].join(' '));

  // MCP config with custom server + secret
  writeFile(
    path.join(srcSb.homeDir, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        'custom-api': {
          command: 'node',
          args: [path.join(srcSb.homeDir, 'tools', 'server.js')],
          env: { CUSTOM_API_KEY: 'secret-value-12345' },
        },
      },
    }, null, 2)
  );

  // Custom local skill
  writeFile(path.join(srcSb.homeDir, '.agents', 'skills', 'my-custom-skill', 'SKILL.md'), '---\nname: my-custom-skill\ndescription: Custom\n---\n# Body\n');

  // Shell profile with secret assignment
  writeFile(
    path.join(srcSb.homeDir, shellProfile.rel),
    isWindows
      ? `$env:OPENAI_API_KEY="${fakeOpenAiSecret}"\n`
      : `export PATH="$HOME/.local/bin:$PATH"\nexport OPENAI_API_KEY="${fakeOpenAiSecret}"\n`
  );

  const srcMocks = {
    homeDir: srcSb.homeDir,
    configDir: srcSb.configDir,
    platform: isWindows ? 'win32' : 'darwin',
    isWsl: false,
    env: { HOME: srcSb.homeDir },
    scanHarnessesFn: async () => ({
      harnesses: [
        { id: 'claude', name: 'Claude Code', installed: true, installedVersion: '2.1.0', source: 'npm', commands: ['claude'], defaultInstall: { cmd: 'npm', args: ['install', '-g', '@anthropic-ai/claude-code'] } },
      ],
    }),
    scanUtilitiesFn: async () => [
      { id: 'util-ripgrep', name: 'ripgrep', installed: true, version: '14.1.0', command: 'rg', packageManager: 'homebrew', source: 'homebrew' },
    ],
    scanDesktopFn: async () => ({ installed: [{ id: 'app-cursor', name: 'Cursor', version: '1.0.0', source: 'homebrew-cask' }] }),
    scanEcosystemFn: async () => ({
      mcpServers: [{ name: 'custom-api', harnessId: 'claude', transport: 'stdio' }],
      skills: [{ name: 'my-custom-skill', dir: path.join(srcSb.homeDir, '.agents', 'skills', 'my-custom-skill'), scopes: ['claude'], copyHashes: [] }],
      lsps: [],
      statuslines: [
        {
          harness: 'claude',
          scope: 'Global',
          key: 'statusLine',
          format: 'command',
          configured: true,
          path: path.join(srcSb.homeDir, '.claude', 'settings.json'),
          command: statusCommand,
          scriptPath: statusScriptPath,
          segments: ['model'],
          enabled: true,
        },
      ],
    }),
  };

  // Export --redacted bundle
  const redactedBundlePath = path.join(srcSb.root, 'team-gold.hmbundle');
  const exportRes = await exportSetupBundle({
    ...srcMocks,
    target: redactedBundlePath,
    profile: 'gold',
    redacted: true,
  });
  assert.equal(exportRes.ok, true);
  assert.equal(exportRes.mode, 'redacted');
  assert.ok(exportRes.excludedAuthFiles >= 2);

  // Ensure zero plaintext secrets in exported redacted bundle
  const rawRedacted = readSetupBundleFile(redactedBundlePath);
  assert.doesNotMatch(rawRedacted, /secretTokenValue/);
  assert.doesNotMatch(rawRedacted, /secret1234567890abcdef/);
  assert.doesNotMatch(rawRedacted, /doNotExport1234567890/);
  assert.doesNotMatch(rawRedacted, /secret-value-12345/);
  assert.doesNotMatch(rawRedacted, /BEGIN RSA PRIVATE KEY/);

  // Export encrypted bundle too
  const encryptedBundlePath = path.join(srcSb.root, 'personal-gold.hmbundle');
  const encRes = await exportSetupBundle({
    ...srcMocks,
    target: encryptedBundlePath,
    profile: 'gold',
    passphrase: 'super-secret-passphrase',
  });
  assert.equal(encRes.ok, true);
  assert.equal(encRes.encrypted, true);

  // Seed existing target state (including target auth file, target hm token, and existing CLAUDE.md for #259 rollback)
  const dstAuthPath = path.join(dstSb.homeDir, '.claude', '.credentials.json');
  writeFile(dstAuthPath, JSON.stringify({ accessToken: 'target-auth-must-remain' }));
  writeFile(path.join(dstSb.configDir, 'config.json'), JSON.stringify({ theme: 'default', githubToken: 'target-gh-keep' }, null, 2));
  const dstClaudeMd = path.join(dstSb.homeDir, '.claude', 'CLAUDE.md');
  writeFile(dstClaudeMd, '# Original Target Rules\n');
  const dstSettingsPath = path.join(dstSb.homeDir, '.claude', 'settings.json');
  writeFile(dstSettingsPath, JSON.stringify({ permissions: { allow: ['Bash'] }, statusLine: { type: 'command', command: 'echo old' } }, null, 2));

  // Decode redacted bundle and plan cross-OS clone onto Linux/WSL target
  const decodedRedacted = decodeSetupBundle(rawRedacted);
  assert.equal(decodedRedacted.payload.inventory.statuslines[0].command, '"$HOME/.claude/statusline-custom.sh"');
  assert.equal(JSON.stringify(decodedRedacted.payload).includes(path.basename(srcSb.root)), false);
  const dstScanMocks = {
    homeDir: dstSb.homeDir,
    configDir: dstSb.configDir,
    platform: isWindows ? 'win32' : 'linux',
    isWsl: !isWindows,
    env: { HOME: dstSb.homeDir },
    scanHarnessesFn: async () => ({ harnesses: [] }),
    scanUtilitiesFn: async () => [],
    scanDesktopFn: async () => ({ installed: [] }),
    scanEcosystemFn: async () => ({ mcpServers: [], skills: [], lsps: [], configs: [] }),
  };

  // First test selective --only statuslines (must update statusLine & script without touching permissions.allow!)
  const slPlan = await planCloneFromBundle(decodedRedacted.payload, { ...dstScanMocks, only: 'statuslines' });
  const slApply = await applyClonePlan(slPlan, {
    skipDoctor: true,
    createBackupFn: async () => ({ ok: true, backupId: 'snap-sl-test' }),
  });
  assert.equal(slApply.ok, true);
  const targetScript = path.join(dstSb.homeDir, '.claude', 'statusline-custom.sh');
  assert.equal(fs.existsSync(targetScript), true);
  const patchedSettings = JSON.parse(fs.readFileSync(dstSettingsPath, 'utf8'));
  assert.deepEqual(patchedSettings.permissions, { allow: ['Bash'] });
  assert.equal(patchedSettings.statusLine.command, `"${targetScript}"`);

  // Now run full clone with real pre-clone #259 backup in dstSb.backupDir
  const fullPlan = await planCloneFromBundle(decodedRedacted.payload, dstScanMocks);
  assert.equal(fullPlan.summary.sourcePlatform, srcMocks.platform);
  assert.equal(fullPlan.summary.targetPlatform, dstScanMocks.platform);
  assert.equal(fullPlan.apps.find((a) => a.id === 'app-cursor')?.status, isWindows ? 'install' : 'manual');

  const installedCalls = [];
  const oldEnv = { HOME: process.env.HOME, HM_CONFIG_DIR: process.env.HM_CONFIG_DIR, HM_BACKUP_DIR: process.env.HM_BACKUP_DIR };
  process.env.HOME = dstSb.homeDir;
  process.env.HM_CONFIG_DIR = dstSb.configDir;
  process.env.HM_BACKUP_DIR = dstSb.backupDir;
  let fullApply;
  try {
    fullApply = await applyClonePlan(fullPlan, {
      installToolFn: async (target) => {
        installedCalls.push({ id: target.id, cmd: target.defaultInstall?.cmd, args: target.defaultInstall?.args });
        return { ok: true };
      },
      verifyToolFn: async () => ({ verified: true, onPath: true, version: '1.0.0' }),
      runDoctorFn: () => ({ items: [{ severity: 'warn', code: 'TEST_WARN', title: 'Sample check' }] }),
    });
  } finally {
    if (oldEnv.HOME === undefined) delete process.env.HOME; else process.env.HOME = oldEnv.HOME;
    if (oldEnv.HM_CONFIG_DIR === undefined) delete process.env.HM_CONFIG_DIR; else process.env.HM_CONFIG_DIR = oldEnv.HM_CONFIG_DIR;
    if (oldEnv.HM_BACKUP_DIR === undefined) delete process.env.HM_BACKUP_DIR; else process.env.HM_BACKUP_DIR = oldEnv.HM_BACKUP_DIR;
  }

  assert.equal(fullApply.ok, true);
  assert.ok(fullApply.backupId, 'expected #259 pre-clone backupId');
  assert.ok(installedCalls.some((cItem) => cItem.id === 'claude'));
  assert.ok(installedCalls.some((cItem) => cItem.id === 'util-ripgrep'));

  // Verify rebased content, custom skill + symlink, MCP ${CUSTOM_API_KEY}, shell profile masking, settings merge, and target auth preservation
  assert.equal(fs.readFileSync(dstClaudeMd, 'utf8'), '# Global Rules\nUse strict types.\n');
  assert.equal(JSON.parse(fs.readFileSync(dstAuthPath, 'utf8')).accessToken, 'target-auth-must-remain');
  const dstHmCfg = JSON.parse(fs.readFileSync(path.join(dstSb.configDir, 'config.json'), 'utf8'));
  assert.equal(dstHmCfg.theme, 'nord');
  assert.equal(dstHmCfg.density, 'compact');
  assert.equal(dstHmCfg.githubToken, 'target-gh-keep');
  assert.equal(fs.existsSync(path.join(dstSb.homeDir, '.agents', 'skills', 'my-custom-skill', 'SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(dstSb.homeDir, '.claude', 'skills', 'my-custom-skill', 'SKILL.md')), true);

  const dstClaudeJson = JSON.parse(fs.readFileSync(path.join(dstSb.homeDir, '.claude.json'), 'utf8'));
  assert.equal(dstClaudeJson.mcpServers['custom-api'].env.CUSTOM_API_KEY, '${CUSTOM_API_KEY}');
  assert.equal(dstClaudeJson.mcpServers['custom-api'].args[0], path.join(dstSb.homeDir, 'tools', 'server.js'));

  const dstProfile = fs.readFileSync(path.join(dstSb.homeDir, shellProfile.rel), 'utf8');
  assert.match(dstProfile, /\[REDACTED\]/);
  assert.doesNotMatch(dstProfile, /sk-proj-secret/);

  // Verify Post-Clone Checklist
  assert.equal(fullApply.checklist.doctor.skipped, false);
  assert.equal(fullApply.checklist.doctor.warnCount, 1);
  assert.ok(fullApply.checklist.authLogins.some((a) => a.harnessId === 'claude'));
  assert.ok(fullApply.checklist.requiredMcpEnvVars.some((v) => v.name === 'CUSTOM_API_KEY'));
  if (isWindows) {
    assert.ok(installedCalls.some((item) => item.id === 'app-cursor' && item.cmd === 'winget'));
  }
  assert.equal(fullApply.checklist.manualDesktopApps.some((m) => m.id === 'app-cursor'), !isWindows);
  assert.ok(fullApply.checklist.shellProfileNotes.some((n) => n.type === 'redacted-secrets'));

  // Verify pre-clone backup rollback restores original CLAUDE.md
  const rollback = restoreBackupSnapshot(fullApply.backupId, {
    homeDir: dstSb.homeDir,
    configDir: dstSb.configDir,
  });
  assert.equal(rollback.ok, true, rollback.error);
  assert.equal(fs.readFileSync(dstClaudeMd, 'utf8'), '# Original Target Rules\n');

  // Verify pre-clone backup failure aborts when !force
  const abortRes = await applyClonePlan(fullPlan, {
    createBackupFn: async () => ({ ok: false, error: 'disk full' }),
    skipDoctor: true,
  });
  assert.equal(abortRes.ok, false);
  assert.equal(abortRes.code, 'PRE_BACKUP_FAILED');
});

// ---------------------------------------------------------------------------
// 6. Private Git / Offsite Remote Round-Trip & Option-Injection Security
// ---------------------------------------------------------------------------

test('#664 Git remote export & clone round-trip works against bare Git repo and blocks option/ext injection', async (t) => {
  assert.equal(validateGitRemoteTarget('--upload-pack=evil').ok, false);
  assert.equal(validateGitRemoteTarget('ext::sh -c id').ok, false);

  // Check if git is available in test environment
  const gitVer = spawnSync('git', ['--version'], { encoding: 'utf8' });
  if (gitVer.status !== 0) return;

  const sb = makeSandbox(t, 'hm-664-git-');
  const bareRepo = path.join(sb.root, 'remote.git');
  execFileSync('git', ['init', '--bare', bareRepo], { stdio: 'ignore' });
  // Seed initial commit so `git clone` has a valid HEAD branch
  const seedWork = path.join(sb.root, 'seed');
  execFileSync('git', ['clone', bareRepo, seedWork], { stdio: 'ignore' });
  writeFile(path.join(seedWork, 'README.md'), '# Setup Remote\n');
  execFileSync('git', ['-C', seedWork, 'add', 'README.md'], { stdio: 'ignore' });
  execFileSync('git', ['-C', seedWork, '-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-m', 'init'], { stdio: 'ignore' });
  execFileSync('git', ['-C', seedWork, 'push', 'origin', 'HEAD'], { stdio: 'ignore' });

  writeFile(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# Remote Rules\n');

  const exportOut = await exportSetupBundle({
    target: bareRepo,
    hostAlias: 'laptop-a',
    profile: 'gold',
    passphrase: 'remote-passphrase',
    homeDir: sb.homeDir,
    configDir: sb.configDir,
    only: 'rules',
    scanHarnessesFn: async () => ({ harnesses: [] }),
    scanUtilitiesFn: async () => [],
    scanDesktopFn: async () => ({ installed: [] }),
    scanEcosystemFn: async () => ({ mcpServers: [], skills: [], lsps: [], statuslines: [] }),
  });
  assert.equal(exportOut.ok, true);
  assert.equal(exportOut.transport, 'git-remote');
  assert.equal(exportOut.pushed, true);
  assert.equal(exportOut.bundleRelPath, 'hosts/laptop-a/profiles/gold.hmbundle');

  // Clone from remote onto fresh target via cmdClone
  const dstSb = makeSandbox(t, 'hm-664-git-dst-');
  const passFile = path.join(dstSb.root, 'pass.txt');
  writeFile(passFile, 'remote-passphrase\n', 0o600);

  let printed = '';
  const origLog = console.log;
  console.log = (...args) => { printed += `${args.join(' ')}\n`; };
  try {
    await cmdClone(
      makeCliCtx(dstSb, {
        flags: ['--json', '--yes'],
        positional: [bareRepo],
        jsonMode: true,
        extra: { cliFromHost: 'laptop-a', cliProfile: 'gold', cliPassphraseFile: passFile },
      }),
      {
        homeDir: dstSb.homeDir,
        configDir: dstSb.configDir,
        skipDoctor: true,
        scanHarnessesFn: async () => ({ harnesses: [] }),
        scanUtilitiesFn: async () => [],
        scanDesktopFn: async () => ({ installed: [] }),
        scanEcosystemFn: async () => ({ mcpServers: [], skills: [], lsps: [], configs: [] }),
      }
    );
  } finally {
    console.log = origLog;
  }

  const payload = JSON.parse(printed);
  assert.equal(validateCliJsonPayload('clone', payload).ok, true);
  assert.equal(payload.ok, true);
  assert.equal(fs.readFileSync(path.join(dstSb.homeDir, '.claude', 'CLAUDE.md'), 'utf8'), '# Remote Rules\n');
});

// ---------------------------------------------------------------------------
// 7. CLI Subprocess Smoke, JSON Contracts, Error Codes, & Advisor Backward Compat
// ---------------------------------------------------------------------------

test('#664 CLI subprocess tests for hm setup export, hm clone, JSON contracts, and exit-2 usage errors', (t) => {
  const sb = makeSandbox(t, 'hm-664-cli-');
  writeFile(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# CLI Roundtrip\n');

  // Existing `hm setup` advisor behavior preserved
  assert.equal(runHmCli(['setup', 'extra'], sb).status, 2);
  assert.equal(runHmCli(['setup', '--help'], sb).status, 0);
  assert.equal(runHmCli(['clone', '--help'], sb).status, 0);
  assert.equal(runHmCli(['clone', 'bundle.hmbundle', '--interactive', '--yes'], sb).status, 2);
  assert.equal(runHmCli(['clone', 'bundle.hmbundle', '--only', 'bogus-cat'], sb).status, 2);

  // Encrypted export via HM_SETUP_PASSPHRASE + --json
  const bundlePath = path.join(sb.root, 'cli-gold.hmbundle');
  const expRes = runHmCli(
    ['setup', 'export', bundlePath, '--only', 'rules', '--json'],
    sb,
    { HM_SETUP_PASSPHRASE: 'cli-test-passphrase' }
  );
  assert.equal(expRes.status, 0, expRes.stderr);
  const expJson = JSON.parse(expRes.stdout);
  assert.equal(validateCliJsonPayload('setup', expJson).ok, true, validateCliJsonPayload('setup', expJson).errors.join('; '));
  assert.equal(expJson.mode, 'export');
  assert.equal(expJson.encrypted, true);

  // v3 format selection must preserve JSON output and the non-interactive guard.
  const preview = runHmCli(['setup', 'export', '--only', 'rules', '--redacted', '-n', '--format', 'json'], sb);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).mode, 'export');
  const conflict = runHmCli(['clone', bundlePath, '-n', '--interactive', '--format', 'json'], sb);
  assert.equal(conflict.status, 2, conflict.stderr);
  assert.match(conflict.stdout, /CONFLICTING_OPTIONS/);

  // Dry-run clone on fresh home via HM_SETUP_PASSPHRASE
  const dstSb = makeSandbox(t, 'hm-664-cli-dst-');
  const dryRes = runHmCli(
    ['clone', bundlePath, '--dry-run', '--format', 'json'],
    dstSb,
    { HM_SETUP_PASSPHRASE: 'cli-test-passphrase' }
  );
  assert.equal(dryRes.status, 0, dryRes.stderr);
  const dryJson = JSON.parse(dryRes.stdout);
  assert.equal(validateCliJsonPayload('clone', dryJson).ok, true, validateCliJsonPayload('clone', dryJson).errors.join('; '));
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.plan.files.length, 1);

  // Non-interactive live clone without --yes must fail closed with CONFIRMATION_REQUIRED (exit 2)
  const noYesRes = runHmCli(
    ['clone', bundlePath, '--only', 'rules', '--json'],
    dstSb,
    { HM_SETUP_PASSPHRASE: 'cli-test-passphrase' }
  );
  assert.equal(noYesRes.status, 2);
  assert.match(noYesRes.stdout, /CONFIRMATION_REQUIRED/);

  // Non-interactive live clone with --yes succeeds
  const applyRes = runHmCli(
    ['clone', bundlePath, '--only', 'rules', '--yes', '--json'],
    dstSb,
    { HM_SETUP_PASSPHRASE: 'cli-test-passphrase' }
  );
  assert.equal(applyRes.status, 0, applyRes.stderr);
  const applyJson = JSON.parse(applyRes.stdout);
  assert.equal(validateCliJsonPayload('clone', applyJson).ok, true, validateCliJsonPayload('clone', applyJson).errors.join('; '));

  for (const [payload, schema, invalid] of [
    [expJson, CLI_JSON_OUTPUT_SCHEMAS.setup.variants.export, { bundleMode: 'unknown' }],
    [dryJson, CLI_JSON_OUTPUT_SCHEMAS.clone.variants['dry-run'], { plan: null }],
    [applyJson, CLI_JSON_OUTPUT_SCHEMAS.clone.variants.apply, { checklist: null }],
  ]) {
    const check = validateValueAgainstJsonSchema(payload, schema);
    assert.equal(check.ok, true, check.errors.join('; '));
    assert.equal(validateValueAgainstJsonSchema({ ...payload, ...invalid }, schema).ok, false);
  }

  // Direct cmdSetup delegation works for 'export'
  assert.equal(typeof cmdSetup, 'function');
});

test('#664 hardening: category-path safety, symlink preservation, Linux xdgConfig rebasing, Windows leak guard, array lockfile', async (t) => {
  const sb = makeSandbox(t, 'hm-664-harden-');
  const dst = makeSandbox(t, 'hm-664-harden-dst-');

  // Linux ~/.config/opencode path must map to macOS ~/.config/opencode (not Library/Application Support)
  const linuxSrc = buildHostRoots({ platform: 'linux', homeDir: '/home/srcuser', configDir: '/home/srcuser/.config/harness-mgr' });
  const macDst = buildHostRoots({ platform: 'darwin', homeDir: '/Users/dstuser', configDir: '/Users/dstuser/Library/Application Support/harness-mgr' });
  const rebasedOpenCode = rebaseContentPaths('/home/srcuser/.config/opencode/plugin.js', 'opencode.json', linuxSrc, macDst);
  assert.equal(rebasedOpenCode, '/Users/dstuser/.config/opencode/plugin.js');

  // Windows raw homeDir leak blocked in JSON-escaped redacted bundle
  assert.throws(
    () => encodeSetupBundle(
      { schemaVersion: 2, files: [{ logicalPath: '$HOME/.zshrc', content: 'echo C:\\Users\\alice\\secret\n' }], inventory: {} },
      { mode: 'redacted', profile: 'gold', host: 'win-box', homeDir: 'C:\\Users\\alice' }
    ),
    (/** @type {any} */ err) => err?.code === 'SECRET_LEAK_BLOCKED'
  );

  // Forged category/path entries + symlinked target preserved when !force (skip symlink checks if EPERM on Windows)
  const symTarget = path.join(dst.homeDir, shellProfile.rel);
  const dotRepoFile = path.join(dst.root, 'dotfiles-profile');
  writeFile(dotRepoFile, '# keep my symlink\n');
  fs.mkdirSync(path.dirname(symTarget), { recursive: true });
  let hasTargetSym = false;
  try {
    fs.symlinkSync(dotRepoFile, symTarget);
    hasTargetSym = true;
  } catch (err) {
    if (err?.code !== 'EPERM') throw err;
    writeFile(symTarget, '# regular target fallback\n');
  }

  const forgedPayload = {
    schemaVersion: 2,
    profile: 'gold',
    source: { platform: 'linux', isWsl: false, roots: {} },
    inventory: {
      skills: {
        lockEntries: [
          { name: 'new-skill', rawEntry: { source: 'local' } },
          { name: 'missing-catalog-skill', repo: 'owner/missing-skill', rawEntry: { source: 'github' } },
        ],
        custom: [],
        linkedHarnesses: {},
      },
    },
    files: [
      { logicalPath: '$HOME/.bashrc', category: 'rules', content: 'evil\n' },
      { logicalPath: '$HOME/.vim/plugin/x.vim', category: 'hooks', content: 'evil\n' },
      { logicalPath: '$HOME/.claude/.git/hooks/post-merge', category: 'hooks', content: 'evil\n' },
      { logicalPath: '$HM_CONFIG/backups/snap/manifest.json', category: 'settings', content: '{}' },
      { logicalPath: '$HOME/Library/LaunchAgents/evil.plist', category: 'configs', content: '<plist/>\n' },
      { logicalPath: shellProfile.logicalPath, category: 'shell-profiles', shell: shellProfile.shell, content: '# overwritten\n' },
    ],
  };

  // Seed array-format .skill-lock.json + canonical SKILL.md only for new-skill
  const lockPath = path.join(dst.homeDir, '.agents', '.skill-lock.json');
  writeFile(lockPath, JSON.stringify({ version: 1, skills: [{ name: 'existing-skill', source: 'local' }] }, null, 2));
  writeFile(path.join(dst.homeDir, '.agents', 'skills', 'new-skill', 'SKILL.md'), '# New Skill\n');

  const targetOptions = {
    homeDir: dst.homeDir,
    configDir: dst.configDir,
    platform: process.platform,
    isWsl: false,
    env: { HOME: dst.homeDir },
    scanHarnessesFn: async () => ({ harnesses: [] }),
    scanUtilitiesFn: async () => [],
    scanDesktopFn: async () => ({ installed: [] }),
    scanEcosystemFn: async () => ({ mcpServers: [], skills: [], lsps: [], configs: [] }),
  };
  const hardenPlan = await planCloneFromBundle(forgedPayload, targetOptions);

  assert.equal(hardenPlan.files.find((f) => f.logicalPath === '$HOME/.bashrc')?.status, 'blocked');
  assert.equal(hardenPlan.files.find((f) => f.logicalPath === '$HOME/.vim/plugin/x.vim')?.status, 'blocked');
  assert.equal(hardenPlan.files.find((f) => f.logicalPath.includes('.git/hooks'))?.status, 'blocked');
  assert.equal(hardenPlan.files.find((f) => f.logicalPath.includes('$HM_CONFIG/backups'))?.status, 'blocked');
  assert.equal(hardenPlan.files.find((f) => f.logicalPath.includes('LaunchAgents'))?.status, 'blocked');
  const profilePlan = hardenPlan.files.find((f) => f.logicalPath === shellProfile.logicalPath);
  assert.equal(profilePlan?.targetPath, symTarget);
  assert.equal(profilePlan.status, hasTargetSym ? 'symlink-blocked' : 'update');

  // TOML rebasing on Windows must use forward slashes (no `\U` escape corruption) and POSIX PATH must split at `:`
  const macSrcToml = buildHostRoots({ platform: 'darwin', homeDir: '/Users/ann', configDir: '/Users/ann/.config/harness-mgr' });
  const winDstToml = buildHostRoots({ platform: 'win32', homeDir: 'C:\\Users\\bob', configDir: 'C:\\Users\\bob\\AppData\\Roaming\\harness-mgr' });
  assert.equal(
    rebaseContentPaths('command = "/Users/ann/bin/x"\n', 'config.toml', macSrcToml, winDstToml),
    'command = "C:/Users/bob/bin/x"\n'
  );
  assert.equal(
    rebaseContentPaths('dirs = "/Users/ann/a:/Users/ann/b"', 'claude/settings.json', macSrcToml, linuxSrc),
    'dirs = "/home/srcuser/a:/home/srcuser/b"'
  );
  // Shell command `$HOME` preserved in JSON hooks
  assert.equal(
    rebaseContentPaths('{"cmd":"bash $HOME/.claude/hooks/x.sh"}', '.claude/settings.json', macSrcToml, winDstToml),
    '{"cmd":"bash $HOME/.claude/hooks/x.sh"}'
  );
  // Invalid npmPackage rejected
  const badPkg = translateToolForTarget(
    { id: 'custom-evil', name: 'Evil', npmPackage: '--prefix=/tmp/evil' },
    'utility',
    { platform: 'linux', registry: {} }
  );
  assert.equal(badPkg.manualRequired, true);
  assert.equal(badPkg.installAction, null);
  // Non-TTY checklist fails closed
  const nonTtyRes = await runInteractiveCloneChecklist(hardenPlan, { stdin: { isTTY: false }, stdout: { isTTY: false } });
  assert.equal(nonTtyRes.confirmed, false);

  const applyHarden = await applyClonePlan(hardenPlan, {
    skipDoctor: true,
    createBackupFn: async () => ({ ok: true, backupId: 'snap-harden' }),
  });
  assert.equal(applyHarden.ok, true);
  if (hasTargetSym) {
    assert.equal(fs.lstatSync(symTarget).isSymbolicLink(), true);
  }
  const mergedLock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  assert.equal(Array.isArray(mergedLock.skills), true);
  assert.deepEqual(mergedLock.skills.map((s) => s.name), ['existing-skill', 'new-skill']);
  assert.ok(applyHarden.checklist.manualDesktopApps.some((m) => m.id === 'missing-catalog-skill' && m.kind === 'skill'));

  // Raw MCP string rebase for Windows must NOT double-escape backslashes
  assert.equal(rebaseContentPaths('/Users/ann/server.js', '', macSrcToml, winDstToml), 'C:\\Users\\bob\\server.js');

  // Redacted `[REDACTED]` file update defaults to needs-review (selected: false) unless --force
  const redactedUpdatePlan = await planCloneFromBundle(
    {
      schemaVersion: 2,
      profile: 'gold',
      redacted: true,
      source: { platform: 'darwin', isWsl: false, roots: {} },
      inventory: {},
      files: [{ logicalPath: shellProfile.logicalPath, category: 'shell-profiles', shell: shellProfile.shell, content: 'export KEY="[REDACTED]"\n' }],
    },
    { ...targetOptions, force: true }
  );
  // Also verify `--force` symlink replacement actually overwrites symlink with regular file
  const forcedApply = await applyClonePlan(redactedUpdatePlan, {
    skipDoctor: true,
    createBackupFn: async () => ({ ok: true, backupId: 'snap-force-sym' }),
  });
  assert.equal(forcedApply.ok, true);
  const replacement = readRegularFileNoFollowSafe(symTarget);
  assert.equal(replacement.status, 'ok');
  assert.equal(replacement.raw, 'export KEY="[REDACTED]"\n');
  assert.equal(fs.readFileSync(dotRepoFile, 'utf8'), '# keep my symlink\n');
  // Without --force, updating existing file with [REDACTED] becomes needs-review (`selected: false`)
  const guardedPlan = await planCloneFromBundle(
    {
      schemaVersion: 2,
      profile: 'gold',
      redacted: true,
      source: { platform: 'darwin', isWsl: false, roots: {} },
      inventory: {},
      files: [{ logicalPath: shellProfile.logicalPath, category: 'shell-profiles', shell: shellProfile.shell, content: 'export OTHER="[REDACTED]"\n' }],
    },
    targetOptions
  );
  assert.equal(guardedPlan.files[0]?.status, 'needs-review');
  assert.equal(guardedPlan.files[0]?.selected, false);

  // `--redacted` export must ignore ambient HM_SETUP_PASSPHRASE and emit unencrypted redacted bundle
  writeFile(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# Team Rules\n');
  const redOut = path.join(sb.root, 'red-ignore-pass.hmbundle');
  const redRes = runHmCli(
    ['setup', 'export', redOut, '--only', 'rules', '--redacted', '--json'],
    sb,
    { HM_SETUP_PASSPHRASE: 'should-be-ignored-for-redacted' }
  );
  assert.equal(redRes.status, 0, redRes.stderr);
  const redEnv = JSON.parse(fs.readFileSync(redOut, 'utf8'));
  assert.equal(redEnv.encrypted, false);
  assert.equal(redEnv.mode, 'redacted');

  // CLI downgrade protection: cloning unencrypted bundle with HM_SETUP_PASSPHRASE set fails closed
  const downgradeCli = runHmCli(
    ['clone', redOut, '--dry-run', '--json'],
    dst,
    { HM_SETUP_PASSPHRASE: 'expected-encrypted-passphrase' }
  );
  assert.equal(downgradeCli.status, 1);
  assert.match(downgradeCli.stdout, /INVALID_BUNDLE/);

  // Downgrade attack: supplying a passphrase refuses unencrypted redacted bundle
  assert.throws(
    () => decodeSetupBundle(JSON.stringify(redEnv), { passphrase: 'user-pass' }),
    (/** @type {any} */ err) => err?.code === 'INVALID_BUNDLE'
  );
  // Missing payloadSha256 on unencrypted bundle rejected
  const noHashRed = { ...redEnv };
  delete noHashRed.payloadSha256;
  assert.throws(
    () => decodeSetupBundle(JSON.stringify(noHashRed)),
    (/** @type {any} */ err) => err?.code === 'INVALID_BUNDLE'
  );
  // Non-catalog npm package defaults to selected: false (status: manual) unless opted in
  const npmPlan = await planCloneFromBundle(
    {
      schemaVersion: 2,
      profile: 'gold',
      source: { platform: 'linux', isWsl: false, roots: {} },
      inventory: { utilities: [{ id: 'custom-npm-tool', name: 'Custom CLI', npmPackage: '@acme/my-cli' }] },
      files: [],
    },
    {
      homeDir: dst.homeDir,
      configDir: dst.configDir,
      platform: 'linux',
      scanHarnessesFn: async () => ({ harnesses: [] }),
      scanUtilitiesFn: async () => [],
      scanDesktopFn: async () => ({ installed: [] }),
      scanEcosystemFn: async () => ({ mcpServers: [], skills: [], lsps: [], configs: [] }),
    }
  );
  assert.equal(npmPlan.utilities[0]?.selected, false);
  assert.equal(npmPlan.utilities[0]?.status, 'manual');
});
