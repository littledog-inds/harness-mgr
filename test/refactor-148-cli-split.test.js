import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as shared from '../src/cli/shared.js';
import * as statusCli from '../src/cli/status.js';
import * as doctorCli from '../src/cli/doctor.js';
import * as packagesCli from '../src/cli/packages.js';
import * as configCli from '../src/cli/config.js';
import * as ecosystemCli from '../src/cli/ecosystem.js';
import * as completionCli from '../src/cli/completion.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');
const CLI_DIR = path.join(REPO_ROOT, 'src', 'cli');
const DISPATCH_PATH = path.join(CLI_DIR, 'dispatch.js');

test('#148: all src/cli/* modules export expected command and helper symbols', () => {
  for (const fn of [
    'getAppVersion',
    'findCommandSpec',
    'parseCliArgs',
    'createCliContext',
    'createDebugLogger',
    'validateFlagsForSpec',
    'printCommandHelp',
    'printHelp',
    'isInteractiveTerminal',
    'cleanSingleLine',
    'redactUrlForLog',
    'redactUrlsInText',
    'linkUrl',
    'formatAgeMs',
    'sanitizeRegistryStatusForOutput',
    'countHarnessUpdates',
    'buildBugReportUrl',
  ]) {
    assert.equal(typeof shared[fn], 'function', `shared.${fn} must be a function`);
  }
  assert.ok(Array.isArray(shared.COMMAND_SPECS) && shared.COMMAND_SPECS.length >= 25);

  for (const fn of ['cmdRefresh', 'cmdStatus', 'cmdDesktop', 'cmdPs', 'cmdSessions', 'cmdChangelog', 'cmdWsl']) {
    assert.equal(typeof statusCli[fn], 'function', `status.${fn} must be a function`);
  }
  for (const fn of ['cmdDoctor', 'cmdRepair', 'getDedupeActiveCopyUnsafeReason', 'cmdDedupe', 'cmdClean']) {
    assert.equal(typeof doctorCli[fn], 'function', `doctor.${fn} must be a function`);
  }
  for (const fn of [
    'resolveDiscoverWorksWith',
    'sanitizeRegistryStatusForOutput',
    'runRegistryUpdate',
    'cmdDiscover',
    'cmdUpdate',
    'cmdInstall',
    'cmdSelfUpdate',
    'cmdRegistry',
  ]) {
    assert.equal(typeof packagesCli[fn], 'function', `packages.${fn} must be a function`);
  }
  for (const fn of ['reportConfigWriteFailure', 'reportConfigError', 'persistConfigOrFail', 'isSafePurgeDir', 'cmdConfig']) {
    assert.equal(typeof configCli[fn], 'function', `config.${fn} must be a function`);
  }
  for (const fn of ['cmdEcosystem', 'cmdRules', 'cmdMcp', 'cmdHooks', 'cmdSkills', 'cmdLsp']) {
    assert.equal(typeof ecosystemCli[fn], 'function', `ecosystem.${fn} must be a function`);
  }
  for (const fn of ['generatePwshCompletion', 'generateBashCompletion', 'generateZshCompletion', 'cmdCompletion']) {
    assert.equal(typeof completionCli[fn], 'function', `completion.${fn} must be a function`);
  }
});

test('#148: bin/hm.js is a thin lazy dispatcher covering every COMMAND_SPECS command', () => {
  const src = fs.readFileSync(BIN_PATH, 'utf8');
  const lineCount = src.split(/\r?\n/).length;
  assert.ok(lineCount < 500, `bin/hm.js should stay thin (<500 lines), got ${lineCount}`);
  assert.ok(src.startsWith('#!/usr/bin/env node'), 'bin/hm.js must keep shebang');
  const dispatchSrc = fs.readFileSync(DISPATCH_PATH, 'utf8');
  const loadersSrc = fs.readFileSync(path.join(CLI_DIR, 'command-loaders.js'), 'utf8');

  // Must not statically import any CLI subcommand module besides shared.js
  for (const mod of ['status.js', 'doctor.js', 'packages.js', 'config.js', 'ecosystem.js', 'completion.js']) {
    const staticRe = new RegExp(`^import\\s+[\\s\\S]*?from\\s+['"]\\.\\.\\/src\\/cli\\/${mod.replace('.', '\\.')}['"]`, 'm');
    assert.equal(staticRe.test(src), false, `bin/hm.js must lazy-import ../src/cli/${mod}`);
    assert.equal(dispatchSrc.includes(`from './${mod}'`), false, `src/cli/dispatch.js must lazy-import ./${mod}`);
    assert.equal(loadersSrc.includes(`from './${mod}'`), false, `src/cli/command-loaders.js must lazy-import ./${mod}`);
    assert.ok(loadersSrc.includes(`import(/** @type {string} */ ('./${mod}'))`), `src/cli/command-loaders.js must dynamically import ./${mod}`);
  }

  // The `string` cast hides these specifiers from lint's import check, so resolve them here.
  for (const [, specifier] of loadersSrc.matchAll(/\('(\.[^']+\.js)'\)/g)) {
    assert.ok(fs.existsSync(path.join(CLI_DIR, specifier)), `command-loaders.js imports missing module ${specifier}`);
  }

  // Every non-meta command in COMMAND_SPECS must have an explicit dispatch case in src/cli/dispatch.js
  const metaCommands = new Set(['help', 'version']);
  for (const spec of shared.COMMAND_SPECS) {
    if (metaCommands.has(spec.name)) continue;
    assert.ok(
      dispatchSrc.includes(`case '${spec.name}':`),
      `src/cli/dispatch.js switch must handle COMMAND_SPECS command "${spec.name}"`
    );
  }
});

test('#148: src/cli/* has zero circular imports and shared.js stays free of heavy modules', () => {
  const cliFiles = fs.readdirSync(CLI_DIR).filter((f) => f.endsWith('.js')).sort();
  assert.deepEqual(cliFiles, [
    'app-install.js',
    'backup-auto.js',
    'backup-config.js',
    'backup-explorer.js',
    'backup-path-hygiene.js',
    'backup-remote.js',
    'backup-undo.js',
    'backup.js',
    'bug-report.js',
    'command-loaders.js',
    'command-specs.js',
    'completion.js',
    'config-theme-list.js',
    'config.js',
    'discover-feeds.js',
    'discover-format.js',
    'dispatch.js',
    'doctor-all.js',
    'doctor-bundle.js',
    'doctor-json.js',
    'doctor-text.js',
    'doctor.js',
    'dotfiles.js',
    'ecosystem.js',
    'errors.js',
    'install-failure-reason.js',
    'install-from-snapshot.js',
    'install-verify.js',
    'launch.js',
    'layout.js',
    'log.js',
    'lsp-install.js',
    'mcp-hm.js',
    'mcp-install.js',
    'node-deprecation.js',
    'packages.js',
    'path-check.js',
    'plain.js',
    'pre-mutation.js',
    'progress.js',
    'refresh.js',
    'remote-compare.js',
    'remote.js',
    'repair.js',
    'repro.js',
    'safety.js',
    'sbom.js',
    'setup.js',
    'shared.js',
    'shell.js',
    'skill-install.js',
    'skill-output.js',
    'skill-size.js',
    'skill-update-hints.js',
    'skills-args.js',
    'skills-budget.js',
    'skills-split.js',
    'status.js',
    'statusline.js',
    'telemetry.js',
    'troubleshoot-report.js',
    'uninstall.js',
    'update-node.js',
    'update-plan.js',
    'workspace.js',
    'wsl-args.js',
    'wsl-bridge.js',
    'wsl-packages.js',
    'wsl-policy.js',
    'wsl-target.js',
  ]);

  const edges = new Map();
  for (const file of cliFiles) {
    const src = fs.readFileSync(path.join(CLI_DIR, file), 'utf8');
    const deps = [];
    for (const m of src.matchAll(/(?:from|import\((?:\s*\/\*\*[^*]*\*\/\s*\()?)\s*['"](\.\/[^'"]+\.js)['"]/g)) {
      deps.push(m[1].slice(2));
    }
    edges.set(file, deps);
  }

  // Only declarative specs and pure arg helpers belong in the shared CLI startup path.
  assert.deepEqual(new Set(edges.get('shared.js')), new Set(['command-specs.js', 'wsl-args.js']));
  assert.deepEqual(edges.get('command-specs.js'), []);
  assert.deepEqual(edges.get('wsl-args.js'), []);

  // Verify acyclic graph via DFS
  const visiting = new Set();
  const visited = new Set();
  function dfs(node) {
    if (visited.has(node)) return;
    assert.ok(!visiting.has(node), `Circular import detected involving src/cli/${node}`);
    visiting.add(node);
    for (const next of edges.get(node) || []) {
      dfs(next);
    }
    visiting.delete(node);
    visited.add(node);
  }
  for (const file of cliFiles) dfs(file);

  // shared.js and config.js must not import heavy runtime modules
  const heavyModules = [
    'tui.js',
    'scanner.js',
    'ecosystem.js',
    'doctor.js',
    'discover.js',
    'desktop.js',
    'processes.js',
    'utilities.js',
    'wsl.js',
    'sessions.js',
    'updater.js',
    'versions.js',
    'registry.js',
    'self-update.js',
    'diff.js',
    'arch.js',
  ];
  for (const lightFile of ['shared.js', 'config.js', 'config-theme-list.js', 'completion.js']) {
    const src = fs.readFileSync(path.join(CLI_DIR, lightFile), 'utf8');
    for (const heavy of heavyModules) {
      assert.equal(
        src.includes(`../${heavy}`),
        false,
        `src/cli/${lightFile} must not import heavy module ../${heavy}`
      );
    }
  }
});

test('#148: shared.js argument parsing, context creation, redaction, and helpers behave accurately', () => {
  assert.match(shared.getAppVersion(), /^\d+\.\d+\.\d+/);

  // Command lookup & aliases
  assert.equal(shared.findCommandSpec('ls')?.name, 'status');
  assert.equal(shared.findCommandSpec('ECO')?.name, 'ecosystem');
  assert.equal(shared.findCommandSpec('nonexistent'), null);

  // parseCliArgs
  const parsed = shared.parseCliArgs([
    'discover',
    'skills',
    '--category=writing',
    '--limit',
    '5',
    '--theme=nord',
    '--ascii',
    '--json',
    '-yh',
    '--',
    '--literal-arg',
  ]);
  assert.equal(parsed.cmd, 'discover');
  assert.deepEqual(parsed.positional, ['skills', '--literal-arg']);
  assert.equal(parsed.cliCategoryOverride, 'writing');
  assert.equal(parsed.cliLimitOverride, '5');
  assert.equal(parsed.cliThemeOverride, 'nord');
  assert.equal(parsed.cliIconOverride, 'ascii');
  assert.equal(parsed.cliArgError, null);
  assert.ok(parsed.flags.has('-y') && parsed.flags.has('-h') && parsed.flags.has('--json'));

  // Missing option value produces cliArgError
  const missingVal = shared.parseCliArgs(['--theme']);
  assert.match(missingVal.cliArgError || '', /--theme/);

  const missingDiff = shared.parseCliArgs(['skills', '--diff=']);
  assert.match(missingDiff.cliArgError || '', /--diff/);

  // createCliContext
  const ctx = shared.createCliContext(parsed, { debugEnabled: false, appVersion: '2.6.1' });
  assert.equal(ctx.jsonMode, true);
  assert.equal(ctx.asciiMode, true);
  assert.equal(ctx.debugMode, false);
  assert.equal(ctx.appVersion, '2.6.1');
  assert.equal(typeof ctx.debugLog, 'function');

  // Redaction & formatting helpers
  assert.equal(
    shared.redactUrlForLog('https://user:secret@example.com/catalog/reg.json?token=abc#frag'),
    'https://example.com/catalog/reg.json'
  );
  assert.equal(shared.redactUrlForLog('not-a-url'), '<invalid-url>');
  assert.equal(
    shared.redactUrlsInText('failed fetching https://example.com/a?key=secret now'),
    'failed fetching https://example.com/a now'
  );
  assert.equal(shared.formatAgeMs(-1), 'n/a');
  assert.equal(shared.formatAgeMs(500), 'just now');
  assert.equal(shared.formatAgeMs(12_000), '12s ago');
  assert.equal(shared.formatAgeMs(180_000), '3m ago');
  assert.equal(shared.formatAgeMs(7_200_000), '2h ago');
  assert.equal(shared.formatAgeMs(172_800_000), '2d ago');

  // sanitizeRegistryStatusForOutput
  const sanitized = shared.sanitizeRegistryStatusForOutput({
    source: 'remote-cached',
    registryUrl: 'https://example.com/reg.json?api_key=123',
  });
  assert.equal(sanitized.registryUrl, 'https://example.com/reg.json');

  // countHarnessUpdates
  const cmp = (a, b) => (a === b ? 0 : a < b ? -1 : 1);
  const counts = shared.countHarnessUpdates(
    [
      { id: 'a', updateStatus: 'outdated', updateAction: { cmd: 'npm' } },
      { id: 'b', updateStatus: 'outdated', updateAction: null },
      { id: 'c', ignored: true, updateStatus: 'outdated', updateAction: { cmd: 'npm' } },
      { id: 'd', pinnedVersion: '1.0.0', installedVersion: '1.0.0', latestVersion: '2.0.0', updateStatus: 'up-to-date' },
    ],
    cmp
  );
  assert.equal(counts.outdated.length, 1);
  assert.equal(counts.manualOutdated.length, 1);
  assert.equal(counts.skippedOutdated.length, 2);

  // buildBugReportUrl
  const bugUrl = shared.buildBugReportUrl(Object.assign(new Error('boom'), { code: 'ENOENT' }), 'status');
  assert.ok(bugUrl.startsWith(`https://github.com/${shared.HM_GITHUB_REPO}/issues/new?`));
  assert.ok(bugUrl.includes('ENOENT'));
  assert.ok(decodeURIComponent(bugUrl).includes('hm status'));

  // validateFlagsForSpec
  const prevExitCode = process.exitCode;
  try {
    assert.equal(shared.validateFlagsForSpec(shared.findCommandSpec('status'), new Set(['--json', '--fresh'])), true);
  } finally {
    process.exitCode = prevExitCode;
  }
});

test('#148: extracted domain helpers in doctor, packages, config, and completion work cleanly', () => {
  // doctor.js: getDedupeActiveCopyUnsafeReason
  assert.match(
    doctorCli.getDedupeActiveCopyUnsafeReason({}, null) || '',
    /not a healthy binary/
  );
  assert.match(
    doctorCli.getDedupeActiveCopyUnsafeReason({ shimOnly: true }, { role: 'ACTIVE', source: 'shim' }) || '',
    /shim/
  );
  assert.match(
    doctorCli.getDedupeActiveCopyUnsafeReason({ health: 'needs-repair' }, { role: 'ACTIVE', source: 'npm' }) || '',
    /needs repair/
  );

  // packages.js: resolveDiscoverWorksWith
  const universal = packagesCli.resolveDiscoverWorksWith({ worksWith: ['*'] });
  assert.equal(universal.isUniversal, true);
  const scoped = packagesCli.resolveDiscoverWorksWith({ worksWith: ['claude', 'codex'] });
  assert.equal(scoped.isUniversal, false);
  assert.equal(scoped.worksWithLabel, 'claude, codex');

  // config.js: isSafePurgeDir
  assert.equal(configCli.isSafePurgeDir(''), false);
  assert.equal(configCli.isSafePurgeDir(os.homedir()), false);
  assert.equal(configCli.isSafePurgeDir(path.join(os.tmpdir(), 'not-hm-dir')), false);
  assert.equal(configCli.isSafePurgeDir(path.join(os.tmpdir(), 'hm-nonexistent-check', 'harness-manager')), true);

  // completion.js: pwsh, bash, zsh generators include core commands
  const pwsh = completionCli.generatePwshCompletion();
  const bash = completionCli.generateBashCompletion();
  const zsh = completionCli.generateZshCompletion();
  assert.ok(pwsh.includes('Register-ArgumentCompleter') && pwsh.includes("'status'"));
  assert.ok(bash.includes('_hm_completions()') && bash.includes('discover'));
  assert.ok(zsh.includes('#compdef hm harness-mgr') && zsh.includes('registry'));
});
