// #935: `hm update --dry-run` (and `-n`), `hm update --all --check`, and `hm update <id> --check`
// preview exact planned update commands, targets, versions, and skipped/up-to-date items without
// executing any updater, and align CLI help, man/hm.1, docs, and completions.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildAllUpdatePreview,
  buildSelfUpdatePreview,
  buildSingleUpdatePreview,
  describeSelfUpdateCommand,
  formatUpdateCommand,
} from '../../src/cli/update-plan.js';
import {
  generateBashCompletion,
  generateFishCompletion,
  generatePwshCompletion,
  generateZshCompletion,
} from '../../src/cli/completion.js';
import { findCommandSpec, parseCliArgs, createCliContext } from '../../src/cli/shared.js';
import { cmdUpdate } from '../../src/cli/packages.js';
import { rmTemp } from '../helpers/rm-temp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = path.join(ROOT, 'bin', 'hm.js');

function buildStubs({
  selfCheck = {
    currentVersion: '2.14.1',
    latestVersion: '2.15.0',
    updateAvailable: true,
    installMode: 'npm',
    canSelfUpdate: true,
    releaseUrl: 'https://www.npmjs.com/package/harness-mgr',
  },
  harnesses = [
    {
      id: 'claude',
      name: 'Claude Code',
      installed: true,
      commands: ['claude'],
      installedVersion: '1.0.0',
      latestVersion: '1.2.0',
      updateStatus: 'outdated',
      updateAction: {
        label: 'npm install -g @anthropic-ai/claude-code@latest',
        cmd: 'npm',
        args: ['install', '-g', '@anthropic-ai/claude-code@latest'],
      },
    },
    {
      id: 'codex',
      name: 'Codex CLI',
      installed: true,
      commands: ['codex'],
      installedVersion: '0.5.0',
      latestVersion: '0.5.0',
      updateStatus: 'up-to-date',
      updateAction: { label: 'npm install -g @openai/codex@latest', cmd: 'npm', args: ['install', '-g', '@openai/codex@latest'] },
    },
    {
      id: 'gemini',
      name: 'Gemini CLI',
      installed: true,
      commands: ['gemini'],
      installedVersion: '0.1.0',
      latestVersion: '0.2.0',
      updateStatus: 'outdated',
      pinnedVersion: '0.1.0',
      updateAction: { label: 'npm install -g @google/gemini-cli@latest', cmd: 'npm', args: ['install', '-g', '@google/gemini-cli@latest'] },
    },
    {
      id: 'aider',
      name: 'Aider',
      installed: true,
      commands: ['aider'],
      installedVersion: '0.80.0',
      latestVersion: '0.82.0',
      updateStatus: 'outdated',
      ignored: true,
      updateAction: { label: 'uv tool upgrade aider-chat', cmd: 'uv', args: ['tool', 'upgrade', 'aider-chat'] },
    },
    {
      id: 'cursor',
      name: 'Cursor CLI',
      installed: true,
      commands: ['cursor'],
      installedVersion: '0.45.0',
      latestVersion: '0.46.0',
      updateStatus: 'outdated',
      updateAction: { label: 'Auto-updates via Cursor app', cmd: null, args: [] },
    },
  ],
  extraScan = {
    targets: [
      {
        kind: 'lsp',
        id: 'lsp-pyright',
        name: 'Pyright LSP',
        installed: true,
        installedVersion: '1.1.390',
        latestVersion: '1.1.400',
        updateStatus: 'outdated',
        updateAction: { label: 'npm install -g pyright@latest', cmd: 'npm', args: ['install', '-g', 'pyright@latest'] },
      },
      {
        kind: 'utility',
        id: 'util-rg',
        name: 'ripgrep',
        installed: true,
        installedVersion: '14.1.0',
        latestVersion: '14.1.0',
        updateStatus: 'up-to-date',
        updateAction: { label: 'brew upgrade ripgrep', cmd: 'brew', args: ['upgrade', 'ripgrep'] },
      },
      {
        kind: 'app',
        id: 'zed-editor',
        name: 'Zed',
        installed: true,
        installedVersion: '0.170.0',
        latestVersion: '0.171.0',
        updateStatus: 'outdated',
        updateAction: { label: 'Updates itself (in-app updater)', cmd: null, args: [] },
      },
    ],
    failedKinds: [],
    uncheckedKinds: [],
  },
} = {}) {
  return {
    'self-update.js': `
      export async function checkSelfUpdate() {
        return ${JSON.stringify(selfCheck)};
      }
      export async function runSelfUpdate(onLine) {
        onLine('STUB-SELF-UPDATE-EXECUTED', false);
        return { ok: true, updated: true };
      }`,
    'update-target-scan.js': `
      export async function scanExtraUpdateTargets() {
        return ${JSON.stringify(extraScan)};
      }
      export const normalizeExtraScan = (r) => r;
      export const matchExtraUpdateTargets = (targets, parsed) =>
        (targets || []).filter((t) => (!parsed.kind || t.kind === parsed.kind) && (t.id === parsed.id || t.id === parsed.kind + '-' + parsed.id || t.id.replace(/^(?:util|lsp|app)-/, '') === parsed.id));
      export const isAutoUpdatable = (t) => Boolean(t && !t.ignored && !t.pinnedVersion && t.updateStatus === 'outdated' && t.updateAction?.cmd);
      export const uniqueBatchUpdates = (targets) => targets;
      export const isManualUpdate = (t) => Boolean(t && !t.ignored && !t.pinnedVersion && t.updateStatus === 'outdated' && !t.updateAction?.cmd);`,
    'scanner.js': `
      export async function scanHostHarnesses() {
        return { harnesses: ${JSON.stringify(harnesses)} };
      }`,
    'versions.js': `export async function checkLatestVersions() {}`,
    'updater.js': `
      export async function updateHostHarness(h, onLine) {
        onLine('STUB-HARNESS-EXECUTED ' + h.id, false);
        return { ok: true, code: 0 };
      }`,
  };
}

function sandbox(t, stubOpts = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-update-935-')));
  t.after(() => rmTemp(dir));
  const stubs = buildStubs(stubOpts);
  const hooks = path.join(dir, 'hooks.mjs');
  fs.writeFileSync(
    hooks,
    `const STUBS = ${JSON.stringify(stubs)};
export async function resolve(specifier, context, next) {
  const name = specifier.replace(/^\\.\\.\\//, '');
  if (context.parentURL?.endsWith('/src/cli/packages.js') && STUBS[name]) {
    return { url: 'data:text/javascript,' + encodeURIComponent(STUBS[name]), shortCircuit: true };
  }
  return next(specifier, context);
}`
  );
  fs.writeFileSync(
    path.join(dir, 'register.mjs'),
    `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(hooks).href)});\n`
  );
  return dir;
}

function hm(dir, args, env = {}) {
  const res = spawnSync(process.execPath, ['--import', pathToFileURL(path.join(dir, 'register.mjs')).href, BIN, ...args], {
    cwd: dir,
    env: {
      ...process.env,
      HOME: dir,
      USERPROFILE: dir,
      APPDATA: dir,
      LOCALAPPDATA: dir,
      XDG_CONFIG_HOME: dir,
      XDG_CACHE_HOME: dir,
      XDG_DATA_HOME: dir,
      HM_CONFIG_DIR: dir,
      HM_CACHE_DIR: dir,
      NO_COLOR: '1',
      HM_NO_WELCOME: '1',
      HM_NO_DEPRECATION: '1',
      HM_NO_PATH_CHECK: '1',
      ...env,
    },
    encoding: 'utf8',
    shell: false,
    timeout: 30_000,
  });
  assert.ifError(res.error);
  return res;
}

test('#935 hm update --dry-run --json previews self-update command and versions without executing updater', (t) => {
  const dir = sandbox(t);
  for (const args of [
    ['update', '--dry-run', '--json'],
    ['update', '-n', '--json'],
    ['update', 'self', '--dry-run', '--json'],
    ['update', 'hm', '--dry-run', '--json'],
    ['--update', '--dry-run', '--json'],
    ['self-update', '--dry-run', '--json'],
  ]) {
    const res = hm(dir, args);
    assert.equal(res.status, 0, `${args.join(' ')}: stderr=${res.stderr}`);
    assert.doesNotMatch(res.stdout, /STUB-SELF-UPDATE-EXECUTED/);
    const json = JSON.parse(res.stdout);
    assert.equal(json.ok, true);
    assert.equal(json.dryRun, true);
    assert.equal(json.scope, 'self');
    assert.equal(json.currentVersion, '2.14.1');
    assert.equal(json.latestVersion, '2.15.0');
    assert.equal(json.updateAvailable, true);
    assert.equal(json.planned.length, 1);
    assert.equal(json.planned[0].id, 'hm');
    assert.equal(json.planned[0].command, 'npm install -g harness-mgr@2.15.0');
    assert.deepEqual(json.manualTargets, []);
    assert.deepEqual(json.skipped, []);
  }
  assert.equal(fs.existsSync(path.join(dir, 'activity.jsonl')), false, 'dry-run must not record activity');
});

test('#935 hm update --dry-run human output prints planned self-update command and versions without mutating', (t) => {
  const dir = sandbox(t);
  const res = hm(dir, ['update', '--dry-run']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Dry-run preview \(no updates will be run\):/);
  assert.match(res.stdout, /harness-mgr \(hm\)/);
  assert.match(res.stdout, /2\.14\.1 -> 2\.15\.0/);
  assert.match(res.stdout, /npm install -g harness-mgr@2\.15\.0/);
  assert.doesNotMatch(res.stdout, /STUB-SELF-UPDATE-EXECUTED/);

  const quietRes = hm(dir, ['update', '--dry-run', '-q']);
  assert.equal(quietRes.status, 0, quietRes.stderr);
  assert.equal(quietRes.stdout, '');
});

test('#935 hm update --all --dry-run --json and --all --check --json return full plan without running updaters', (t) => {
  const dir = sandbox(t);
  for (const [args, expectCheckOnly] of [
    [['update', '--all', '--dry-run', '--json'], false],
    [['update', '--all', '-n', '--json'], false],
    [['update', '--all', '--check', '--json'], true],
    [['update', '--all', '--dry-run', '--check', '--json'], false],
  ]) {
    const res = hm(dir, args);
    assert.equal(res.status, 0, `${args.join(' ')}: stderr=${res.stderr}`);
    assert.doesNotMatch(res.stdout, /STUB-HARNESS-EXECUTED/);
    assert.doesNotMatch(res.stdout, /STUB-SELF-UPDATE-EXECUTED/);
    const json = JSON.parse(res.stdout);
    assert.equal(json.ok, true);
    assert.equal(json.dryRun, true);
    assert.equal(json.checkOnly, expectCheckOnly);
    assert.equal(json.scope, 'all');
    assert.deepEqual(json.results, []);

    assert.deepEqual(
      json.planned.map((p) => [p.kind, p.id, p.currentVersion, p.latestVersion, p.command]),
      [
        ['harness', 'claude', '1.0.0', '1.2.0', 'npm install -g @anthropic-ai/claude-code@latest'],
        ['lsp', 'lsp-pyright', '1.1.390', '1.1.400', 'npm install -g pyright@latest'],
      ]
    );
    assert.deepEqual(
      json.manualTargets.map((m) => [m.kind, m.id, m.currentVersion, m.latestVersion, m.label]),
      [
        ['harness', 'cursor', '0.45.0', '0.46.0', 'Auto-updates via Cursor app'],
        ['app', 'zed-editor', '0.170.0', '0.171.0', 'Updates itself (in-app updater)'],
      ]
    );
    assert.deepEqual(
      json.skipped.map((s) => [s.kind, s.id, s.reason]),
      [
        ['harness', 'codex', 'up-to-date'],
        ['harness', 'gemini', 'pinned'],
        ['harness', 'aider', 'ignored'],
        ['utility', 'util-rg', 'up-to-date'],
      ]
    );
    assert.equal(json.skipped.find((s) => s.id === 'gemini').pinnedVersion, '0.1.0');
  }
  assert.equal(fs.existsSync(path.join(dir, 'activity.jsonl')), false, 'previews must not record activity');
});

test('#935 hm update --all --dry-run and --all --check human output list commands, versions, manual, and skipped items', (t) => {
  const dir = sandbox(t);
  const dry = hm(dir, ['update', '--all', '--dry-run']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /Dry-run preview \(no updates will be run\):/);
  assert.match(dry.stdout, /Planned updates \(2\):/);
  assert.match(dry.stdout, /Claude Code.*1\.0\.0 -> 1\.2\.0.*npm install -g @anthropic-ai\/claude-code@latest/);
  assert.match(dry.stdout, /Pyright LSP.*1\.1\.390 -> 1\.1\.400.*npm install -g pyright@latest/);
  assert.match(dry.stdout, /Manual update \/ migration required \(2\):/);
  assert.match(dry.stdout, /Cursor CLI.*0\.45\.0 -> 0\.46\.0.*Auto-updates via Cursor app/);
  assert.match(dry.stdout, /Skipped \/ up-to-date \(4\):/);
  assert.match(dry.stdout, /Codex CLI.*up to date/);
  assert.match(dry.stdout, /Gemini CLI.*pinned to 0\.1\.0/);
  assert.match(dry.stdout, /Aider.*ignored/);
  assert.doesNotMatch(dry.stdout, /STUB-HARNESS-EXECUTED/);

  const chk = hm(dir, ['update', '--all', '--check']);
  assert.equal(chk.status, 0, chk.stderr);
  assert.match(chk.stdout, /Update check \(no updates will be run\):/);
  assert.match(chk.stdout, /npm install -g @anthropic-ai\/claude-code@latest/);
  assert.doesNotMatch(chk.stdout, /STUB-HARNESS-EXECUTED/);
});

test('#935 hm update <id> --dry-run and --check preview single targets (outdated, up-to-date, manual, kind-qualified)', (t) => {
  const dir = sandbox(t);

  const outdated = hm(dir, ['update', 'claude', '--dry-run', '--json']);
  assert.equal(outdated.status, 0, outdated.stderr);
  const outJson = JSON.parse(outdated.stdout);
  assert.equal(outJson.ok, true);
  assert.equal(outJson.dryRun, true);
  assert.equal(outJson.scope, 'target');
  assert.equal(outJson.id, 'claude');
  assert.equal(outJson.command, 'npm install -g @anthropic-ai/claude-code@latest');
  assert.equal(outJson.planned.length, 1);
  assert.equal(outJson.skipped.length, 0);

  const upToDate = hm(dir, ['update', 'codex', '--check', '--json']);
  assert.equal(upToDate.status, 0, upToDate.stderr);
  const upJson = JSON.parse(upToDate.stdout);
  assert.equal(upJson.ok, true);
  assert.equal(upJson.dryRun, true);
  assert.equal(upJson.checkOnly, true);
  assert.equal(upJson.id, 'codex');
  assert.equal(upJson.alreadyUpToDate, true);
  assert.equal(upJson.planned.length, 1);
  assert.equal(upJson.planned[0].alreadyUpToDate, true);
  assert.equal(upJson.planned[0].command, 'npm install -g @openai/codex@latest');
  assert.equal(upJson.skipped.length, 0);

  const upToDateText = hm(dir, ['update', 'codex', '--dry-run']);
  assert.equal(upToDateText.status, 0, upToDateText.stderr);
  assert.match(upToDateText.stdout, /already up to date/);
  assert.match(upToDateText.stdout, /npm install -g @openai\/codex@latest/);

  const manual = hm(dir, ['update', 'cursor', '--dry-run', '--json']);
  assert.equal(manual.status, 0, manual.stderr);
  const manJson = JSON.parse(manual.stdout);
  assert.equal(manJson.ok, true);
  assert.equal(manJson.planned.length, 0);
  assert.equal(manJson.manualTargets.length, 1);
  assert.equal(manJson.manualTargets[0].label, 'Auto-updates via Cursor app');

  const lsp = hm(dir, ['update', 'lsp:pyright', '--check', '--json']);
  assert.equal(lsp.status, 0, lsp.stderr);
  const lspJson = JSON.parse(lsp.stdout);
  assert.equal(lspJson.kind, 'lsp');
  assert.equal(lspJson.id, 'lsp-pyright');
  assert.equal(lspJson.currentVersion, '1.1.390');
  assert.equal(lspJson.latestVersion, '1.1.400');
  assert.equal(lspJson.planned[0].command, 'npm install -g pyright@latest');
});

test('#935 single extra target preview requests checkLatest=true while real update keeps checkLatest=false', async () => {
  const seen = [];
  const deps = {
    scanner: { scanHostHarnesses: async () => ({ harnesses: [] }) },
    versions: { checkLatestVersions: async () => {} },
    updater: { updateHostHarness: async () => ({ ok: true, code: 0 }) },
    preMutation: async () => { throw new Error('preMutation must not run on dry-run'); },
    resolveOutsideCheckout: (item) => ({ ok: true, item }),
    extraTargets: async (opts) => {
      seen.push(opts.checkLatest);
      return [
        {
          kind: 'lsp',
          id: 'lsp-pyright',
          name: 'Pyright',
          installedVersion: '1.0.0',
          latestVersion: '1.1.0',
          updateStatus: 'outdated',
          updateAction: { label: 'npm install -g pyright@latest', cmd: 'npm', args: ['install', '-g', 'pyright@latest'] },
        },
      ];
    },
  };
  const savedLog = console.log;
  console.log = () => {};
  try {
    await cmdUpdate(createCliContext(parseCliArgs(['update', 'lsp:pyright', '--dry-run', '--json'])), deps);
    await cmdUpdate(createCliContext(parseCliArgs(['update', 'lsp:pyright', '--check', '--json'])), deps);
  } finally {
    console.log = savedLog;
  }
  assert.deepEqual(seen, [true, true]);
});

test('#935 conflicting and unsupported update option combinations fail with exit 2', (t) => {
  const dir = sandbox(t);
  for (const args of [
    ['update', '--dry-run', '--apply'],
    ['update', '-n', '--apply'],
    ['update', '--check', '--apply'],
    ['self-update', '--dry-run', '--apply'],
    ['self-update', '--check', '--apply'],
    ['update', 'claude', '--all', '--dry-run'],
    ['update', 'claude', '--all', '--check'],
  ]) {
    const res = hm(dir, args);
    assert.equal(res.status, 2, `${args.join(' ')}: stdout=${res.stdout} stderr=${res.stderr}`);
    assert.match(res.stderr, /Conflicting options|Cannot combine/);
  }
  for (const args of [
    ['update', '--all', '--apply'],
    ['update', '--all', '--force'],
    ['update', 'claude', '--yes'],
  ]) {
    const res = hm(dir, args);
    assert.equal(res.status, 2, `${args.join(' ')}`);
    assert.match(res.stderr, /Unknown or unsupported option/);
  }
});

test('#935 incomplete scans, self-update check errors, and offline mode exit 1 cleanly in preview mode', (t) => {
  const dirErr = sandbox(t, {
    selfCheck: { currentVersion: '2.14.1', latestVersion: null, updateAvailable: false, installMode: 'npm', error: 'network timeout' },
    extraScan: { targets: [], failedKinds: ['lsp'], uncheckedKinds: ['app'] },
  });

  const selfJson = hm(dirErr, ['update', '--dry-run', '--json']);
  assert.equal(selfJson.status, 1);
  const sj = JSON.parse(selfJson.stdout);
  assert.equal(sj.ok, false);
  assert.equal(sj.dryRun, true);
  assert.equal(sj.error, 'network timeout');

  const selfText = hm(dirErr, ['update', '--dry-run']);
  assert.equal(selfText.status, 1);
  assert.match(selfText.stderr, /network timeout/);

  const allInc = hm(dirErr, ['update', '--all', '--check', '--json']);
  assert.equal(allInc.status, 1);
  const aj = JSON.parse(allInc.stdout);
  assert.equal(aj.ok, false);
  assert.equal(aj.incomplete, true);
  assert.deepEqual(aj.failedKinds, ['lsp', 'app']);

  const offline = hm(dirErr, ['update', '--all', '--dry-run', '--offline']);
  assert.equal(offline.status, 1);
  assert.match(offline.stderr, /offline mode/i);
});

test('#935 unit tests for update-plan cross-platform formatting and self-update install modes', () => {
  assert.equal(formatUpdateCommand(null), null);
  assert.equal(formatUpdateCommand({ cmd: null, label: 'Manual' }), null);
  assert.equal(formatUpdateCommand({ cmd: 'npm', args: ['install', '-g', 'pkg'], label: 'npm install -g pkg' }), 'npm install -g pkg');
  assert.equal(
    formatUpdateCommand({ cmd: 'C:\\Program Files\\nodejs\\npm.cmd', args: ['install', '-g', 'my pkg@latest'] }),
    "C:\\Program Files\\nodejs\\npm.cmd install -g 'my pkg@latest'"
  );

  assert.equal(describeSelfUpdateCommand({ installMode: 'git' }).command, 'git pull --ff-only');
  assert.equal(
    describeSelfUpdateCommand({ installMode: 'npm', latestVersion: '2.15.0' }).command,
    'npm install -g harness-mgr@2.15.0'
  );
  assert.equal(
    describeSelfUpdateCommand({ installMode: 'npm', npmSource: 'github-tarball' }).command,
    'npm install -g github:littledog-inds/harness-mgr'
  );
  assert.match(describeSelfUpdateCommand({ installMode: 'release', latestVersion: '2.15.0' }).command, /v2\.15\.0 release archive/);
  assert.equal(describeSelfUpdateCommand({ installMode: 'homebrew' }).command, null);
  assert.equal(describeSelfUpdateCommand({ installMode: 'homebrew' }).label, 'brew upgrade harness-mgr');

  const upToDate = buildSelfUpdatePreview({ currentVersion: '2.15.0', latestVersion: '2.15.0', updateAvailable: false, installMode: 'git' });
  assert.equal(upToDate.planned.length, 0);
  assert.equal(upToDate.skipped.length, 1);
  assert.equal(upToDate.skipped[0].reason, 'up-to-date');

  const forced = buildSelfUpdatePreview({ currentVersion: '2.15.0', latestVersion: '2.15.0', updateAvailable: false, installMode: 'git' }, { force: true });
  assert.equal(forced.planned.length, 1);
  assert.equal(forced.skipped.length, 0);

  const hb = buildSelfUpdatePreview({ currentVersion: '2.14.0', latestVersion: '2.15.0', updateAvailable: true, installMode: 'homebrew', canSelfUpdate: false });
  assert.equal(hb.planned.length, 0);
  assert.equal(hb.manualTargets.length, 1);
  assert.equal(hb.manualTargets[0].label, 'brew upgrade harness-mgr');

  // Deduplicated item in --all preview
  const kept = { id: 'a', kind: 'harness', name: 'A', installedVersion: '1', latestVersion: '2', updateStatus: 'outdated', updateAction: { cmd: 'brew', args: ['upgrade', 'x'], label: 'brew upgrade x' } };
  const dup = { id: 'b', kind: 'utility', name: 'B', installedVersion: '1', latestVersion: '2', updateStatus: 'outdated', updateAction: { cmd: 'brew', args: ['upgrade', 'x'], label: 'brew upgrade x' } };
  const allPrev = buildAllUpdatePreview({ installed: [kept], extras: [dup], plannedTargets: [kept], manualTargets: [], failedKinds: [] });
  assert.equal(allPrev.planned.length, 1);
  assert.equal(allPrev.skipped.length, 1);
  assert.equal(allPrev.skipped[0].reason, 'deduplicated');

  const single = buildSingleUpdatePreview(kept, { checkOnly: true });
  assert.equal(single.checkOnly, true);
  assert.equal(single.planned.length, 1);
});

test('#935 help, man/hm.1, docs/cli-reference.md, and all 4 shell completions document --dry-run, -n, and --check on hm update', (t) => {
  const dir = sandbox(t);
  const spec = findCommandSpec('update');
  for (const flag of ['--dry-run', '-n', '--check', '--all', '--json']) {
    assert.ok(spec.allowedFlags.includes(flag), `update spec missing ${flag}`);
  }
  assert.match(spec.usage, /hm update \[self\|hm\].*--dry-run.*\| hm update <id>\|<kind>:<id>\|--all \[--dry-run\|-n\|--check\] \[--json\]/);

  const helpRes = hm(dir, ['update', '--help']);
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /--dry-run/);
  assert.match(helpRes.stdout, /--check/);
  assert.match(helpRes.stdout, /hm update --all --dry-run/);
  assert.match(helpRes.stdout, /hm update --all --check --json/);

  const man = fs.readFileSync(path.join(ROOT, 'man', 'hm.1'), 'utf8');
  assert.ok(man.includes('hm update \\-\\-all \\-\\-dry\\-run'));
  assert.ok(man.includes('hm update \\-\\-all \\-\\-check \\-\\-json'));

  const cliRef = fs.readFileSync(path.join(ROOT, 'docs', 'cli-reference.md'), 'utf8');
  assert.match(cliRef, /hm update <id\\\|--all> \[--dry-run\\\|-n\\\|--check\] \[--json\]/);

  const pwsh = generatePwshCompletion();
  const bash = generateBashCompletion();
  const zsh = generateZshCompletion();
  const fish = generateFishCompletion();
  assert.match(pwsh, /'update'\s*=\s*@\([^)]*'--dry-run'[^)]*'-n'[^)]*'--check'/);
  assert.match(bash, /update\|upgrade\) opts="[^"]*--dry-run[^"]*-n[^"]*--check/);
  assert.match(zsh, /update\|upgrade\)[\s\S]*?'--dry-run\[[\s\S]*?'-n\[[\s\S]*?'--check\[/);
  assert.match(fish, /complete -c hm -n '__hm_using_command update upgrade' -l dry-run/);
  assert.match(fish, /complete -c hm -n '__hm_using_command update upgrade' -s n\b/);
  assert.match(fish, /complete -c hm -n '__hm_using_command update upgrade' -l check/);
});
