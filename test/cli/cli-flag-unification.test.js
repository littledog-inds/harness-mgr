import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';
import {
  GLOBAL_FLAGS,
  ROOT_ALLOWED_FLAGS,
  VALUE_FLAGS,
  VALUE_FLAG_MAP,
  parseCliArgs,
  createCliContext,
  isDebugEnabled,
  findCommandSpec,
  validateFlagsForSpec,
  CliError,
} from '../../src/cli/shared.js';
import {
  COMPLETION_VALUE_FLAGS,
  generateBashCompletion,
  generateFishCompletion,
  generatePwshCompletion,
  generateZshCompletion,
} from '../../src/cli/completion.js';
import { cmdDedupe, cmdClean } from '../../src/cli/doctor.js';
import { cmdInstall } from '../../src/cli/packages.js';
import { cmdRemote } from '../../src/cli/remote.js';
import { analyzeStartup } from '../../src/cli/dispatch.js';
import { detectMissingInstallPrerequisite } from '../../src/discover.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeSandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-523-'));
  t.after(() => rmTemp(dir));
  const cfg = path.join(dir, 'config');
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cfg, { recursive: true });
  fs.mkdirSync(cache, { recursive: true });
  return {
    root: dir,
    env: {
      ...process.env,
      HOME: dir,
      USERPROFILE: dir,
      HM_CONFIG_DIR: cfg,
      HM_CACHE_DIR: cache,
      HM_NO_DEPRECATION: '1',
      NO_COLOR: '1',
    },
  };
}

function runHm(args, env) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

test('#523: --ci is in GLOBAL_FLAGS and hm status --ci succeeds', (t) => {
  assert.ok(GLOBAL_FLAGS.includes('--ci'));
  assert.ok(ROOT_ALLOWED_FLAGS.has('--ci'));
  const sb = makeSandbox(t);
  const res = runHm(['status', '--ci', '--json'], sb.env);
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stderr, /UNKNOWN_OPTION/);
  const data = JSON.parse(res.stdout);
  assert.ok(Array.isArray(data.harnesses));
});

test('#523: hm usage --plain and hm sessions --usage --plain emit clean TSV without exit 2', (t) => {
  const sb = makeSandbox(t);
  // Seed one Claude Code JSONL log so TSV emits at least one non-empty tab-separated row
  const claudeDir = path.join(sb.root, '.claude', 'projects', 'demo');
  fs.mkdirSync(claudeDir, { recursive: true });
  const todayIso = new Date().toISOString();
  fs.writeFileSync(
    path.join(claudeDir, 'session-1.jsonl'),
    JSON.stringify({
      type: 'assistant',
      timestamp: todayIso,
      message: {
        model: 'claude-sonnet-4-5',
        usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    }) + '\n'
  );

  for (const args of [['usage', '--plain'], ['sessions', '--usage', '--plain']]) {
    const res = runHm(args, sb.env);
    assert.equal(res.status, 0, `${args.join(' ')}: ${res.stderr}`);
    assert.doesNotMatch(res.stdout, /\x1b\[/);
    const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
    assert.ok(lines.length >= 1, `expected TSV lines for ${args.join(' ')}`);
    const cols = lines[0].split('\t');
    assert.equal(cols.length, 8, `expected 8 tab-separated columns, got: ${lines[0]}`);
    assert.match(cols[0], /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(cols[1], 'claude');
    assert.equal(cols[2], '1200');
    assert.equal(cols[3], '300');
    assert.equal(cols[6], '1500');
  }
});

test('#523: VALUE_FLAGS drives COMPLETION_VALUE_FLAGS and all 4 shell completions cover ROOT_ALLOWED_FLAGS + Zsh value specs', () => {
  assert.deepEqual([...COMPLETION_VALUE_FLAGS], VALUE_FLAGS.map((v) => v.flag));
  assert.ok(VALUE_FLAG_MAP.has('--token-file'));
  assert.ok(VALUE_FLAG_MAP.has('--output'));
  assert.ok(VALUE_FLAG_MAP.has('-o'));
  assert.ok(VALUE_FLAG_MAP.has('--session-file'));

  const bash = generateBashCompletion();
  const zsh = generateZshCompletion();
  const fish = generateFishCompletion();
  const pwsh = generatePwshCompletion();

  // All root-only flags from ROOT_ALLOWED_FLAGS appear in root completions of all 4 shells
  const rootOnly = [...ROOT_ALLOWED_FLAGS].filter((f) => !GLOBAL_FLAGS.includes(f));
  assert.ok(rootOnly.length >= 13);
  for (const rf of rootOnly) {
    assert.ok(bash.includes(rf), `bash missing root flag ${rf}`);
    assert.ok(zsh.includes(`'${rf}[`), `zsh missing root flag ${rf}`);
    const fishOpt = rf.startsWith('--') ? `-l ${rf.slice(2)}` : `-s ${rf.slice(1)}`;
    assert.ok(fish.includes(`complete -c hm -n __hm_no_command ${fishOpt}`), `fish missing root flag ${rf}`);
    assert.ok(pwsh.includes(`'${rf}'`), `pwsh missing root flag ${rf}`);
  }

  // Zsh emits value specs for file/dir/string value flags, including --token-file, --ca, --session-file, --output, -o
  assert.match(zsh, /'--token-file\[[^\]]+\]:file:_files'/);
  assert.match(zsh, /'--ca\[[^\]]+\]:file:_files'/);
  assert.match(zsh, /'--session-file\[[^\]]+\]:file:_files'/);
  assert.match(zsh, /'--output\[[^\]]+\]:file:_files'/);
  assert.match(zsh, /'-o\[[^\]]+\]:file:_files'/);
  assert.match(zsh, /'--repo\[[^\]]+\]:directory:_directories'/);
  assert.match(zsh, /'--url\[[^\]]+\]:url: '/);
  // --session stays valueless on launch and file-taking on remote
  const launchZshBlock = zsh.split('      launch)')[1]?.split(';;')[0] || '';
  assert.match(launchZshBlock, /'--session\[[^\]]+\]'/);
  assert.doesNotMatch(launchZshBlock, /'--session\[[^\]]+\]:file:_files'/);
  const remoteZshBlock = zsh.split('      remote|ctl)')[1]?.split(';;')[0] || '';
  assert.match(remoteZshBlock, /'--session\[[^\]]+\]:file:_files'/);
});

test('#812 dotfiles protect loads config only for a real run', () => {
  for (const [args, skip] of [
    [['protect'], false], [['protect', '--dry-run'], true], [['protect', '-n'], true],
    [['protect', '--help'], true], [['status'], true],
  ]) {
    assert.equal(analyzeStartup(parseCliArgs(['dotfiles', ...args])).shouldSkipConfigLoad, skip, args.join(' '));
  }
});

test('#523: --session works before launch, and --new-session / --session-file aliases work cleanly', () => {
  const beforeLaunch = parseCliArgs(['--session', 'launch', 'claude', '--dry-run']);
  assert.equal(beforeLaunch.cliArgError, null);
  assert.equal(beforeLaunch.cmd, 'launch');
  assert.deepEqual(beforeLaunch.positional, ['claude']);
  assert.equal(beforeLaunch.flags.has('--session'), true);
  assert.equal(beforeLaunch.cliSessionFile, null);

  const beforeLaunchWithFlag = parseCliArgs(['--session', '--dry-run', 'launch', 'claude']);
  assert.equal(beforeLaunchWithFlag.cliArgError, null);
  assert.equal(beforeLaunchWithFlag.cmd, 'launch');
  assert.deepEqual(beforeLaunchWithFlag.positional, ['claude']);
  assert.equal(beforeLaunchWithFlag.flags.has('--session'), true);

  const newSess = parseCliArgs(['launch', 'claude', '--new-session', '--dry-run']);
  assert.equal(newSess.cliArgError, null);
  assert.equal(newSess.flags.has('--new-session'), true);
  assert.equal(validateFlagsForSpec(findCommandSpec('launch'), newSess.flags, newSess.positional), true);

  const sessFile = parseCliArgs(['remote', '--session-file', '/tmp/hm-session.json', 'info']);
  assert.equal(sessFile.cliArgError, null);
  assert.equal(sessFile.cliSessionFile, '/tmp/hm-session.json');
  assert.equal(validateFlagsForSpec(findCommandSpec('remote'), sessFile.flags, sessFile.positional), true);

  // Leading --session <file> before `remote` still consumes the file path
  const leadingRemoteSess = parseCliArgs(['--session', '/tmp/hm-session.json', 'remote', 'info']);
  assert.equal(leadingRemoteSess.cliArgError, null);
  assert.equal(leadingRemoteSess.cmd, 'remote');
  assert.equal(leadingRemoteSess.cliSessionFile, '/tmp/hm-session.json');
});

test('#523: -d/--debug, scoped -f/--force, -o/--output (and - stdout), signed numbers, and literal --text whitespace', (t) => {
  const sb = makeSandbox(t);

  // -d global alias enables debug logging
  assert.equal(isDebugEnabled(new Set(['-d']), {}), true);
  const dbg = runHm(['-d', 'version'], sb.env);
  assert.equal(dbg.status, 0, dbg.stderr);
  assert.match(dbg.stderr, /\[hm:debug /);

  // -f is scoped to config and self-update (rejected on status)
  assert.equal(validateFlagsForSpec(findCommandSpec('config'), new Set(['-f'])), true);
  assert.equal(validateFlagsForSpec(findCommandSpec('self-update'), new Set(['-f'])), true);
  assert.throws(() => validateFlagsForSpec(findCommandSpec('status'), new Set(['-f'])), /Unknown or unsupported option "-f"/);

  // -o / --output parses into both cliOutPath and cliSavePath, including literal `-`
  const dashOut = parseCliArgs(['bug-report', '--no-diagnostics', '-o', '-']);
  assert.equal(dashOut.cliArgError, null);
  assert.equal(dashOut.cliSavePath, '-');
  assert.equal(dashOut.cliOutPath, '-');

  // `hm bug-report --no-diagnostics -o -` writes markdown to stdout without creating a `-` file
  const bugStdout = runHm(['bug-report', '--no-diagnostics', '-o', '-'], sb.env);
  assert.equal(bugStdout.status, 0, bugStdout.stderr);
  assert.match(bugStdout.stdout, /^# /);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, '-')), false);

  // Signed numeric tokens reach range validation instead of "requires a number/value"
  const negDays = parseCliArgs(['usage', '--days', '-1']);
  assert.equal(negDays.cliArgError, null);
  assert.equal(negDays.cliDays, '-1');
  const negDaysCli = runHm(['usage', '--days', '-1'], sb.env);
  assert.equal(negDaysCli.status, 2);
  assert.match(negDaysCli.stderr, /Invalid `--days` value "-1"/);

  const negLimit = parseCliArgs(['log', '--limit', '-1']);
  assert.equal(negLimit.cliArgError, null);
  assert.equal(negLimit.cliLimitOverride, '-1');

  // --text=<val> preserves leading/trailing literal whitespace
  const textWs = parseCliArgs(['remote', 'wait', '--text=  padded text  ']);
  assert.equal(textWs.cliArgError, null);
  assert.equal(textWs.cliWaitText, '  padded text  ');
});

test('#523: maxPositionals: 1 guards, dotfiles group, remote ping subaction, log --clear -yq quiet suppression, and remote CONFLICTING_OPTIONS', async (t) => {
  const sb = makeSandbox(t);

  for (const name of ['completion', 'help', 'registry', 'changelog']) {
    const spec = findCommandSpec(name);
    assert.equal(spec.maxPositionals, 1, `${name} must declare maxPositionals: 1`);
  }
  const extraComp = runHm(['completion', 'bash', 'extra'], sb.env);
  assert.equal(extraComp.status, 2);
  assert.match(extraComp.stderr, /Code: UNEXPECTED_ARG/);

  const extraHelp = runHm(['help', 'doctor', 'extra'], sb.env);
  assert.equal(extraHelp.status, 2);
  assert.match(extraHelp.stderr, /Code: UNEXPECTED_ARG/);

  const doctorBadOut = runHm(['doctor', '--report', '-o', path.join(sb.root, 'out.md')], sb.env);
  assert.equal(doctorBadOut.status, 2);
  assert.match(doctorBadOut.stderr, /require `--bug-report`/);

  const bugStdoutConflict = runHm(['bug-report', '--no-diagnostics', '--open', '-o', '-'], sb.env);
  assert.equal(bugStdoutConflict.status, 2);
  assert.match(bugStdoutConflict.stderr, /Code: CONFLICTING_OPTIONS/);

  // Bare `hm --ci` never launches the interactive TUI even when stdio is a TTY
  assert.equal(analyzeStartup(parseCliArgs(['--ci'])).willLaunchTui, false);

  assert.equal(findCommandSpec('dotfiles').group, 'Config & Tools');
  assert.ok(findCommandSpec('remote').subactions.includes('ping'));

  // hm log --clear -yq suppresses stdout
  const quietClear = runHm(['log', '--clear', '-yq'], sb.env);
  assert.equal(quietClear.status, 0, quietClear.stderr);
  assert.equal(quietClear.stdout, '');

  // Conflicting remote target selectors exit 2 with CONFLICTING_OPTIONS before lookup
  const conflictCtx = createCliContext(parseCliArgs(['remote', '--url', 'http://127.0.0.1:1234', '--pid', '99999', 'info']));
  await assert.rejects(
    () => cmdRemote(conflictCtx),
    (err) => err instanceof CliError && err.exitCode === 2 && err.code === 'CONFLICTING_OPTIONS'
  );
  const conflictCli = runHm(['remote', '--url', 'http://127.0.0.1:1234', '--pid', '99999', 'info'], sb.env);
  assert.equal(conflictCli.status, 2);
  assert.match(conflictCli.stderr, /Code: CONFLICTING_OPTIONS/);
});

test('#523: dedupe --json, clean --json, and install --dry-run emit structured output without mutating', async () => {
  const origLog = console.log;
  const capture = async (fn) => {
    const out = [];
    console.log = (...a) => out.push(a.join(' '));
    try {
      await fn();
    } finally {
      console.log = origLog;
    }
    return out.join('\n');
  };

  // dedupe --dry-run --json
  const dedupeOut = await capture(() =>
    cmdDedupe(createCliContext(parseCliArgs(['dedupe', '--dry-run', '--json'])), {
      scanner: { scanHostHarnesses: async () => ({ harnesses: [] }) },
      updater: { removeInstallAction: async () => ({ ok: true }), formatBytes: (n) => `${n}B` },
    })
  );
  const dedupeJson = JSON.parse(dedupeOut);
  assert.equal(dedupeJson.ok, true);
  assert.equal(dedupeJson.dryRun, true);
  assert.equal(dedupeJson.duplicatesFound, false);

  // clean --dry-run --json
  const cleanOut = await capture(() =>
    cmdClean(createCliContext(parseCliArgs(['clean', '--dry-run', '--json'])), {
      scanner: { scanLeftoverArtifacts: () => [{ path: '/tmp/foo.old', sizeBytes: 128, isDirectory: false }] },
      updater: {
        cleanLeftoverArtifacts: () => {
          throw new Error('must not mutate in dry-run');
        },
        planBackupCleanup: (items) => ({ toRemove: items, kept: [], skippedDirs: [], bytesToFree: 128 }),
        formatBytes: (n) => `${n}B`,
      },
      keepLatestOldBackup: false,
    })
  );
  const cleanJson = JSON.parse(cleanOut);
  assert.equal(cleanJson.ok, true);
  assert.equal(cleanJson.dryRun, true);
  assert.equal(cleanJson.wouldRemoveCount, 1);
  assert.equal(cleanJson.bytesToFree, 128);

  // dedupe --yes --json separates removed vs failed entries accurately
  const prevExitCode = process.exitCode;
  let dedupeFailOut;
  try {
    dedupeFailOut = await capture(() =>
      cmdDedupe(createCliContext(parseCliArgs(['dedupe', 'claude', '--yes', '--json'])), {
        scanner: {
          scanHostHarnesses: async () => ({
            harnesses: [
              {
                id: 'claude',
                name: 'Claude Code',
                installed: true,
                commands: ['claude'],
                source: 'native',
                installedVersion: '2.0.0',
                activePath: process.execPath,
                sizeBytes: 100,
                removeAction: { label: 'rm /usr/local/bin/claude' },
                duplicates: [
                  { source: 'npm', version: '1.9.0', path: '/opt/npm/claude', sizeBytes: 90, removeAction: { label: 'npm rm -g claude' } },
                  { source: 'brew', version: '1.8.0', path: '/opt/brew/claude', sizeBytes: 80, removeAction: { label: 'brew uninstall claude' } },
                ],
              },
            ],
          }),
        },
        updater: {
          removeInstallAction: async (action, onLine) => {
            if (action?.label?.includes('brew')) {
              onLine('EPERM: permission denied', true);
              return { ok: false, code: 1 };
            }
            return { ok: true, code: 0 };
          },
          formatBytes: (n) => `${n}B`,
        },
      })
    );
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = prevExitCode;
  }
  const dedupeFailJson = JSON.parse(dedupeFailOut);
  assert.equal(dedupeFailJson.ok, false);
  assert.equal(dedupeFailJson.removed.length, 1);
  assert.equal(dedupeFailJson.removed[0].source, 'npm');
  assert.equal(dedupeFailJson.failed.length, 1);
  assert.equal(dedupeFailJson.failed[0].source, 'brew');
  assert.match(dedupeFailJson.failed[0].error, /EPERM/);

  // install --dry-run --json uses real detectMissingInstallPrerequisite on target.defaultInstall
  let installed = false;
  const installOut = await capture(() =>
    cmdInstall(createCliContext(parseCliArgs(['install', 'util-cargo-demo', '--dry-run', '--json'])), {
      scanner: { scanHostHarnesses: async () => ({ harnesses: [] }) },
      desktop: { scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }) },
      ecosystem: { scanEcosystemAsync: async () => ({}) },
      registry: { getActiveRegistry: () => null, refreshRemoteRegistry: async () => null },
      prereqOpts: { isCommandAvailable: () => false },
      discover: {
        buildDiscoverCatalog: () => [
          {
            id: 'util-cargo-demo',
            name: 'Cargo Demo',
            discoverKind: 'utility',
            alreadyInstalled: false,
            defaultInstall: { cmd: 'cargo', args: ['install', 'demo'], label: 'cargo install demo' },
          },
        ],
        isEntrySupportedInEnvironment: () => true,
        detectMissingInstallPrerequisite,
        resolveInstalledPrerequisiteTarget: () => ({ resolved: true }),
      },
      updater: {
        installDiscoverHarness: async () => {
          installed = true;
          return { ok: true };
        },
      },
    })
  );
  assert.equal(installed, false);
  const installJson = JSON.parse(installOut);
  assert.equal(installJson.ok, true);
  assert.equal(installJson.dryRun, true);
  assert.equal(installJson.id, 'util-cargo-demo');
  assert.equal(installJson.command, 'cargo install demo');
  assert.ok(installJson.missingPrerequisite, 'dry-run must report missing cargo prerequisite');
  assert.equal(installJson.missingPrerequisite.tool, 'cargo');
});
