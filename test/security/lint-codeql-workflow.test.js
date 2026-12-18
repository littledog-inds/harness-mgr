// #757: workflow lint (actionlint + zizmor --offline) and CodeQL-pattern checks in npm run lint.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { parseLintArgs, formatLintHelp } from '../../scripts/lint.mjs';
import { resolveExternalTool } from '../../scripts/external-tool.mjs';
import { checkWorkflowLint, formatWorkflowToolStatus, formatToolFailure } from '../../scripts/lib/workflow-lint.mjs';
import {
  CODEQL_PATTERN_RULES,
  checkCodeqlPatterns,
  findNestedQuantifier,
  findUnanchoredAlternation,
  formatFinding,
  parseRegexBody,
  scanSourceForCodeqlPatterns,
  simpleMatchedStrings,
} from '../../scripts/lib/codeql-patterns.mjs';
import { tokenizeJs } from '../../scripts/lib/js-tokenize.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LINT_SCRIPT = path.join(REPO_ROOT, 'scripts', 'lint.mjs');
const IS_WIN = process.platform === 'win32';

/** @param {string} src */
const scan = (src) => scanSourceForCodeqlPatterns(src, 'fixture.js');
/** @param {string} src @param {string} rule */
const rulesAt = (src, rule) => scan(src).filter((f) => f.rule === rule).map((f) => f.line);

function makeTempDir() {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-lint-757-')));
}

function pathEnv(value) {
  return IS_WIN ? { Path: value, PATHEXT: '.COM;.EXE;.BAT;.CMD' } : { PATH: value };
}

// ---------------------------------------------------------------------------
// CLI flags and env precedence
// ---------------------------------------------------------------------------

test('#757: parseLintArgs handles workflow-lint flags, env vars, precedence, and conflicts', () => {
  const base = parseLintArgs([], {});
  assert.equal(base.requireWorkflowLint, false);
  assert.equal(base.skipWorkflowLint, false);
  assert.equal(base.error, null);

  assert.equal(parseLintArgs(['--require-workflow-lint'], {}).requireWorkflowLint, true);
  assert.equal(parseLintArgs([], { HM_REQUIRE_WORKFLOW_LINT: '1' }).requireWorkflowLint, true);
  assert.equal(parseLintArgs(['--skip-workflow-lint'], {}).skipWorkflowLint, true);
  assert.equal(parseLintArgs([], { SKIP_WORKFLOW_LINT: '1' }).skipWorkflowLint, true);
  // Only the exact value "1" enables an env toggle.
  assert.equal(parseLintArgs([], { SKIP_WORKFLOW_LINT: 'true' }).skipWorkflowLint, false);
  assert.equal(parseLintArgs([], { HM_REQUIRE_WORKFLOW_LINT: '0' }).requireWorkflowLint, false);

  // A flag overrides the opposite env var.
  const skipWins = parseLintArgs(['--skip-workflow-lint'], { HM_REQUIRE_WORKFLOW_LINT: '1' });
  assert.deepEqual([skipWins.error, skipWins.skipWorkflowLint, skipWins.requireWorkflowLint], [null, true, false]);
  const requireWins = parseLintArgs(['--require-workflow-lint'], { SKIP_WORKFLOW_LINT: '1' });
  assert.deepEqual([requireWins.error, requireWins.requireWorkflowLint, requireWins.skipWorkflowLint], [null, true, false]);

  // Conflicts fail cleanly and name the pair.
  assert.match(parseLintArgs(['--require-workflow-lint', '--skip-workflow-lint'], {}).error ?? '', /Conflicting flags: --require-workflow-lint and --skip-workflow-lint/);
  assert.match(parseLintArgs([], { HM_REQUIRE_WORKFLOW_LINT: '1', SKIP_WORKFLOW_LINT: '1' }).error ?? '', /HM_REQUIRE_WORKFLOW_LINT=1 and SKIP_WORKFLOW_LINT=1/);
  // A flag resolves an env conflict, as for oxlint.
  assert.equal(parseLintArgs(['--skip-workflow-lint'], { HM_REQUIRE_WORKFLOW_LINT: '1', SKIP_WORKFLOW_LINT: '1' }).error, null);

  // The two toggles are independent.
  const mixed = parseLintArgs(['--skip-oxlint', '--require-workflow-lint'], { HM_REQUIRE_OXLINT: '1', SKIP_WORKFLOW_LINT: '1' });
  assert.deepEqual(
    [mixed.error, mixed.skipOxlint, mixed.requireOxlint, mixed.requireWorkflowLint, mixed.skipWorkflowLint],
    [null, true, false, true, false]
  );
  // Arguments after `--` are not flags.
  assert.match(parseLintArgs(['--', '--skip-workflow-lint'], {}).error ?? '', /Unknown argument "--skip-workflow-lint"/);
  assert.match(parseLintArgs(['--skip-workflow'], {}).error ?? '', /Unknown argument/);

  const help = formatLintHelp();
  for (const needle of ['--require-workflow-lint', '--skip-workflow-lint', 'HM_REQUIRE_WORKFLOW_LINT=1', 'SKIP_WORKFLOW_LINT=1', 'hm-lint-ignore[<rule-id>]']) {
    assert.ok(help.includes(needle), `help is missing ${needle}`);
  }
});

test('#757: scripts/lint.mjs exits 2 on conflicting workflow-lint flags and documents them in --help', () => {
  const opts = { cwd: REPO_ROOT, encoding: 'utf8', shell: false, windowsHide: true };
  const conflict = spawnSync(process.execPath, [LINT_SCRIPT, '--require-workflow-lint', '--skip-workflow-lint'], opts);
  assert.equal(conflict.status, 2);
  assert.match(conflict.stderr, /Conflicting flags/);

  const envConflict = spawnSync(process.execPath, [LINT_SCRIPT], {
    ...opts,
    env: { ...process.env, HM_REQUIRE_WORKFLOW_LINT: '1', SKIP_WORKFLOW_LINT: '1' },
  });
  assert.equal(envConflict.status, 2);
  assert.match(envConflict.stderr, /Conflicting environment variables/);

  const help = spawnSync(process.execPath, [LINT_SCRIPT, '--help'], opts);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--skip-workflow-lint/);
});

// ---------------------------------------------------------------------------
// Workflow lint (actionlint + zizmor)
// ---------------------------------------------------------------------------

function makeWorkflowRepo(root) {
  const dir = path.join(root, '.github', 'workflows');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'ci.yml'), 'name: ci\non: push\njobs: {}\n');
  return dir;
}

test('#757: checkWorkflowLint skips when disabled, when no workflows exist, and when tools are missing', () => {
  const tmp = makeTempDir();
  try {
    const neverSpawn = () => assert.fail('must not spawn');
    const notFound = () => ({ found: false, path: null });

    const disabled = checkWorkflowLint({ repoRoot: tmp, skipWorkflowLint: true, resolveTool: notFound, spawn: neverSpawn });
    assert.equal(disabled.ok, true);
    assert.deepEqual(disabled.tools.map((t) => [t.name, t.skipReason]), [['actionlint', 'disabled'], ['zizmor', 'disabled']]);
    assert.match(formatWorkflowToolStatus(disabled.tools[0]), /^\[lint\] actionlint: SKIP \(disabled via --skip-workflow-lint \/ SKIP_WORKFLOW_LINT=1\)$/);

    // No .github/workflows/*.yml: nothing to lint, even when required.
    const empty = checkWorkflowLint({ repoRoot: tmp, requireWorkflowLint: true, resolveTool: notFound, spawn: neverSpawn });
    assert.equal(empty.ok, true);
    assert.ok(empty.tools.every((t) => t.skipReason === 'no-workflows'));
    assert.match(formatWorkflowToolStatus(empty.tools[1]), /SKIP \(no \.github\/workflows\/\*\.yml files\)/);

    makeWorkflowRepo(tmp);
    const missing = checkWorkflowLint({ repoRoot: tmp, resolveTool: notFound, spawn: neverSpawn });
    assert.equal(missing.ok, true);
    assert.ok(missing.tools.every((t) => t.skipped && t.skipReason === 'not-found'));
    assert.match(formatWorkflowToolStatus(missing.tools[1]), /^\[lint\] zizmor: {5}SKIP \(zizmor not found on PATH; install with /);

    const required = checkWorkflowLint({ repoRoot: tmp, requireWorkflowLint: true, resolveTool: notFound, spawn: neverSpawn });
    assert.equal(required.ok, false);
    assert.equal(required.errors.length, 2);
    assert.match(required.errors[0], /^actionlint not found on PATH \(required by --require-workflow-lint \/ HM_REQUIRE_WORKFLOW_LINT=1;/);
    assert.match(required.errors[1], /^zizmor not found on PATH/);
  } finally {
    rmTemp(tmp);
  }
});

test('#757: an unreadable .github/workflows fails lint instead of skipping', { skip: (IS_WIN || process.getuid?.() === 0) && 'POSIX permissions as non-root' }, () => {
  const tmp = makeTempDir();
  const dir = makeWorkflowRepo(tmp);
  try {
    fs.chmodSync(dir, 0o000);
    const res = checkWorkflowLint({ repoRoot: tmp, resolveTool: () => assert.fail('must not resolve'), spawn: () => assert.fail('must not spawn') });
    assert.equal(res.ok, false);
    assert.equal(res.errors.length, 2);
    assert.match(res.errors[0], /^actionlint: \.github\/workflows: cannot read directory \(EACCES/);
    assert.match(formatWorkflowToolStatus(res.tools[0]), /FAIL \(\.github\/workflows\)/);
    // A file where the directory should be counts as no workflows.
    fs.chmodSync(dir, 0o755);
    rmTemp(path.join(tmp, '.github'));
    fs.writeFileSync(path.join(tmp, '.github'), '');
    assert.ok(checkWorkflowLint({ repoRoot: tmp, requireWorkflowLint: true }).tools.every((t) => t.skipReason === 'no-workflows'));
  } finally {
    try {
      fs.chmodSync(dir, 0o755);
    } catch {
      // already removed
    }
    rmTemp(tmp);
  }
});

test('#757: checkWorkflowLint runs both tools with safe spawn options and fails on findings', () => {
  const tmp = makeTempDir();
  try {
    const workflowDir = makeWorkflowRepo(tmp);
    /** @type {{ cmd: string, args: string[], opts: any }[]} */
    const calls = [];
    let lintResult = { status: 0, stdout: '', stderr: '' };
    const spawn = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      if (args.includes('-version') || args.includes('--version')) return { status: 0, stdout: `${path.basename(cmd)} 1.2.3\nextra\n`, stderr: '' };
      return lintResult;
    };
    const resolveTool = (name) => ({ found: true, path: path.join(os.tmpdir(), 'ext-bin', name) });

    const ok = checkWorkflowLint({ repoRoot: tmp, resolveTool, spawn, env: pathEnv('') });
    assert.equal(ok.ok, true, ok.errors.join('\n'));
    assert.deepEqual(ok.tools.map((t) => t.version), ['actionlint 1.2.3', 'zizmor 1.2.3']);
    assert.equal(formatWorkflowToolStatus(ok.tools[0]), '[lint] actionlint: OK (actionlint 1.2.3; .github/workflows)');

    const actionlintRun = calls.find((c) => c.cmd.endsWith('actionlint') && c.args.includes('-no-color'));
    const zizmorRun = calls.find((c) => c.cmd.endsWith('zizmor') && c.args.includes('--offline'));
    assert.ok(actionlintRun && zizmorRun);
    assert.equal(actionlintRun.opts.cwd, tmp, 'actionlint runs from the repo root to find .github/actionlint.yaml');
    assert.deepEqual(zizmorRun.args, ['--offline', '--no-progress', '--color', 'never', workflowDir]);
    for (const c of calls) {
      assert.equal(c.opts.shell, false);
      assert.equal(c.opts.windowsHide, true);
    }

    lintResult = { status: 14, stdout: 'error[template-injection]: code injection via template expansion\n', stderr: '' };
    const bad = checkWorkflowLint({ repoRoot: tmp, resolveTool, spawn });
    assert.equal(bad.ok, false);
    assert.equal(bad.errors.length, 2);
    assert.match(bad.errors[1], /^zizmor: error\[template-injection\]/);
    assert.match(formatWorkflowToolStatus(bad.tools[1]), /FAIL \(zizmor 1\.2\.3; \.github\/workflows\)/);
  } finally {
    rmTemp(tmp);
  }
});

test('#757: checkWorkflowLint reports version-probe failures and a tool that vanished after resolution', () => {
  const tmp = makeTempDir();
  try {
    makeWorkflowRepo(tmp);
    const resolveTool = (name) => ({ found: true, path: `/ext/${name}` });
    const vanished = () => ({ status: null, error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) });

    const optional = checkWorkflowLint({ repoRoot: tmp, resolveTool, spawn: vanished });
    assert.equal(optional.ok, true);
    assert.ok(optional.tools.every((t) => t.skipReason === 'not-found'));

    const required = checkWorkflowLint({ repoRoot: tmp, resolveTool, spawn: vanished, requireWorkflowLint: true });
    assert.equal(required.ok, false);
    assert.match(required.errors[0], /actionlint executable disappeared from PATH \(\/ext\/actionlint\)/);

    const crashed = checkWorkflowLint({ repoRoot: tmp, resolveTool, spawn: () => ({ status: null, signal: 'SIGKILL', stdout: '', stderr: '' }) });
    assert.equal(crashed.ok, false);
    assert.equal(crashed.tools[0].version, 'version probe failed');
    assert.match(crashed.errors[0], /actionlint -version \(\/ext\/actionlint\): terminated by signal SIGKILL/);

    assert.equal(formatToolFailure({ status: 3, stdout: '', stderr: '' }), 'exit 3');
    assert.equal(formatToolFailure({ status: 1, stdout: ' out ', stderr: ' err ' }), 'out\nerr');
    assert.equal(formatToolFailure({ status: null, error: Object.assign(new Error('boom'), { code: 'EACCES' }) }), '[EACCES] boom');
  } finally {
    rmTemp(tmp);
  }
});

test('#757: checkWorkflowLint runs real external executables and ignores repo-local ones on PATH', { skip: IS_WIN && 'POSIX shell fakes' }, () => {
  const tmp = makeTempDir();
  try {
    const repo = path.join(tmp, 'repo');
    const extBin = path.join(tmp, 'ext-bin');
    const repoBin = path.join(repo, 'node_modules', '.bin');
    makeWorkflowRepo(repo);
    fs.mkdirSync(extBin, { recursive: true });
    fs.mkdirSync(repoBin, { recursive: true });
    const log = path.join(tmp, 'calls.log');
    const fake = (name, failVar) =>
      [
        '#!/bin/sh',
        `printf '%s|%s|%s\\n' "${name}" "$PWD" "$*" >> "${log}"`,
        `case "$1" in -version|--version) echo "${name} 9.9.9"; exit 0;; esac`,
        `if [ -n "$${failVar}" ]; then echo "${name}: finding in ci.yml" >&2; exit 1; fi`,
        'exit 0',
        '',
      ].join('\n');
    for (const [name, failVar] of [['actionlint', 'FAKE_ACTIONLINT_FAIL'], ['zizmor', 'FAKE_ZIZMOR_FAIL']]) {
      fs.writeFileSync(path.join(extBin, name), fake(name, failVar), { mode: 0o755 });
      // A repo-local tool earlier on PATH must never run.
      fs.writeFileSync(path.join(repoBin, name), '#!/bin/sh\necho repo-local >&2\nexit 7\n', { mode: 0o755 });
    }
    const env = { PATH: `${repoBin}${path.delimiter}${extBin}${path.delimiter}/usr/bin${path.delimiter}/bin` };

    const resolved = resolveExternalTool('actionlint', repo, { env });
    assert.deepEqual(resolved, { found: true, path: path.join(extBin, 'actionlint') });

    const ok = checkWorkflowLint({ repoRoot: repo, env, requireWorkflowLint: true });
    assert.equal(ok.ok, true, ok.errors.join('\n'));
    assert.deepEqual(ok.tools.map((t) => t.version), ['actionlint 9.9.9', 'zizmor 9.9.9']);
    const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.ok(lines.includes(`actionlint|${repo}|-no-color`), lines.join('\n'));
    assert.ok(lines.some((l) => l.startsWith('zizmor|') && l.endsWith(`--offline --no-progress --color never ${path.join(repo, '.github', 'workflows')}`)));

    const bad = checkWorkflowLint({ repoRoot: repo, env: { ...env, FAKE_ZIZMOR_FAIL: '1' } });
    assert.equal(bad.ok, false);
    assert.deepEqual(bad.errors, ['zizmor: zizmor: finding in ci.yml']);
  } finally {
    rmTemp(tmp);
  }
});

test('#757: resolveExternalTool skips relative, repo-local, and symlinked-into-repo PATH entries', { skip: IS_WIN && 'POSIX exec bits and symlinks' }, () => {
  const tmp = makeTempDir();
  try {
    const repo = path.join(tmp, 'repo');
    const inRepo = path.join(repo, 'bin');
    const linkDir = path.join(tmp, 'link-to-repo-bin');
    const ext = path.join(tmp, 'ext');
    fs.mkdirSync(inRepo, { recursive: true });
    fs.mkdirSync(ext);
    fs.writeFileSync(path.join(inRepo, 'zizmor'), '#!/bin/sh\n', { mode: 0o755 });
    fs.symlinkSync(inRepo, linkDir);
    // A symlinked executable outside the repo that resolves into it.
    fs.symlinkSync(path.join(inRepo, 'zizmor'), path.join(ext, 'zizmor'));

    const cases = ['bin', inRepo, linkDir, ext].join(path.delimiter);
    assert.deepEqual(resolveExternalTool('zizmor', repo, { env: { PATH: cases } }), { found: false, path: null });
    assert.deepEqual(resolveExternalTool('zizmor', repo, { env: {} }), { found: false, path: null });

    // A non-executable file is skipped; an executable one later on PATH wins.
    const noExec = path.join(tmp, 'noexec');
    const good = path.join(tmp, 'good');
    fs.mkdirSync(noExec);
    fs.mkdirSync(good);
    fs.writeFileSync(path.join(noExec, 'zizmor'), '#!/bin/sh\n', { mode: 0o644 });
    fs.writeFileSync(path.join(good, 'zizmor'), '#!/bin/sh\n', { mode: 0o755 });
    assert.deepEqual(resolveExternalTool('zizmor', repo, { env: { PATH: `${noExec}${path.delimiter}${good}` } }), {
      found: true,
      path: path.join(good, 'zizmor'),
    });
  } finally {
    rmTemp(tmp);
  }
});

test('#757: resolveExternalTool honours PATHEXT and quoted Path entries on Windows', { skip: !IS_WIN && 'Windows only' }, () => {
  const tmp = makeTempDir();
  try {
    const repo = path.join(tmp, 'repo');
    const ext = path.join(tmp, 'ext dir');
    fs.mkdirSync(repo);
    fs.mkdirSync(ext);
    fs.writeFileSync(path.join(ext, 'actionlint.exe'), '');
    const res = resolveExternalTool('actionlint', repo, { env: { Path: `"${ext}"`, PATHEXT: '.COM;.EXE' } });
    assert.equal(res.found, true);
    assert.equal(res.path?.toLowerCase(), path.join(ext, 'actionlint.exe').toLowerCase());
  } finally {
    rmTemp(tmp);
  }
});

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

test('#757: tokenizeJs keeps regex body and flags and tells regex from division', () => {
  const toks = tokenizeJs(String.raw`const a = b / c / d; const r = /[/\]]+x/gi; return /y/.test(s);`);
  const regexes = toks.filter((t) => t.type === 'regex');
  assert.deepEqual(regexes.map((t) => [t.body, t.flags]), [[String.raw`[/\]]+x`, 'gi'], ['y', '']]);
  assert.equal(toks.filter((t) => t.type === 'punct' && t.value === '/').length, 2);
});

// ---------------------------------------------------------------------------
// file-system-race
// ---------------------------------------------------------------------------

test('#757: file-system-race flags CodeQL check-then-use shapes', () => {
  // The #749 shape: lstat check, then write and read of the same path.
  assert.deepEqual(
    rulesAt(['assert.ok(!fs.lstatSync(link, { throwIfNoEntry: false }));', "fs.writeFileSync(link, 'x');", "fs.readFileSync(link, 'utf8');"].join('\n'), 'file-system-race'),
    [2, 3]
  );
  // exists -> write, stat -> open, access -> append, open -> read.
  assert.deepEqual(rulesAt('if (!fs.existsSync(p)) {\n  fs.writeFileSync(p, d);\n}', 'file-system-race'), [2]);
  assert.deepEqual(rulesAt('const st = fs.statSync(file);\nif (st.isFile()) {\n  fd = fs.openSync(file, "r");\n}', 'file-system-race'), [3]);
  assert.deepEqual(rulesAt('fs.accessSync(cfg.path);\nfs.appendFileSync(cfg.path, line);', 'file-system-race'), [2]);
  // Promise API through an fs receiver.
  assert.deepEqual(rulesAt('await fsp.stat(p);\nawait fsp.writeFile(p, d);', 'file-system-race'), [2]);
  // Destructured Sync names.
  assert.deepEqual(rulesAt('if (existsSync(p)) {\n  writeFileSync(p, d);\n}', 'file-system-race'), [2]);
  // A check inside try whose catch always leaves still dominates code after the try.
  assert.deepEqual(
    rulesAt('for (const f of files) {\n  try {\n    lst = fs.lstatSync(f);\n  } catch (err) {\n    warn(err);\n    continue;\n  }\n  fd = fs.openSync(f, flags);\n}', 'file-system-race'),
    [8]
  );
  // Issue #757: an exists check guarding a delete of the same path expression.
  assert.deepEqual(rulesAt('if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true });', 'file-system-race'), [1]);
  assert.deepEqual(rulesAt('fs.existsSync(path.join(a, b)) && fs.unlinkSync(path.join(a, b));', 'file-system-race'), [1]);
  assert.deepEqual(rulesAt('if (!fs.existsSync(lock)) return;\nfs.unlinkSync(lock);', 'file-system-race'), [2]);
  assert.deepEqual(rulesAt('if (!fs.existsSync(lock)) {\n  warn();\n  continue;\n}\nfs.unlinkSync(lock);', 'file-system-race'), [5]);
});

test('#768: file-system-race keeps scanning past a reassignment that does not dominate the use', () => {
  const flagged = [
    'fs.statSync(p);\nif (redirect) p = other;\nfs.writeFileSync(p, d);',
    'fs.statSync(p);\nif (redirect) {\n  p = other;\n}\nfs.writeFileSync(p, d);',
    'fs.statSync(p);\nif (a) p = x;\nelse log();\nfs.writeFileSync(p, d);',
    'fs.statSync(p);\nfor (const q of qs) p = q;\nfs.writeFileSync(p, d);',
    'fs.statSync(p);\nredirect && (p = other);\nfs.writeFileSync(p, d);',
    'fs.statSync(p);\nwhile (x) {\n  p = next();\n}\nfs.writeFileSync(p, d);',
  ];
  for (const src of flagged) {
    assert.deepEqual(rulesAt(src, 'file-system-race'), [src.split('\n').length], src);
  }
  const quiet = [
    'fs.statSync(p);\np = other;\nfs.writeFileSync(p, d);',
    'fs.statSync(p);\nlog();\nif (a) { b(); }\np = other;\nfs.writeFileSync(p, d);',
    'fs.statSync(p);\nif (a) b();\np = other;\nfs.writeFileSync(p, d);',
  ];
  for (const src of quiet) assert.deepEqual(rulesAt(src, 'file-system-race'), [], src);
});

test('#851: file-system-race recognizes ASI (no semicolon) reassignments without losing conditional races', () => {
  const quiet = [
    'fs.statSync(p)\np = other\nfs.writeFileSync(p, d)',
    'fs.statSync(p)\r\np = other\r\nfs.writeFileSync(p, d)',
    'fs.statSync(p)\nconst n = 1\np = other\nfs.writeFileSync(p, d)',
    'fs.statSync(p)\nconst s = "a"\np = other\nfs.writeFileSync(p, d)',
    'fs.statSync(p)\nconst arr = list[0]\np = other\nfs.writeFileSync(p, d)',
    'fs.statSync(p)\ni++\np = other\nfs.writeFileSync(p, d)',
    'fs.statSync(p)\nconst v = obj.default\np = other\nfs.writeFileSync(p, d)',
    'fs.statSync(p)\nif (a) return\np = other\nfs.writeFileSync(p, d)',
    'fs.statSync(p)\n// comment\np = other\nfs.writeFileSync(p, d)',
    'fs.statSync(p)\ndo {} while (cond)\np = other\nfs.writeFileSync(p, d)',
    'fs.statSync(p); p = other, fs.writeFileSync(p, d);',
    'fs.statSync(p); p = join(a, b), fs.writeFileSync(p, d);',
    'if (!fs.existsSync(p)) return\np = other\nfs.unlinkSync(p)',
  ];
  for (const src of quiet) assert.deepEqual(rulesAt(src, 'file-system-race'), [], src);

  const flagged = [
    'fs.statSync(p)\nif (redirect)\n  p = other\nfs.writeFileSync(p, d)',
    'fs.statSync(p)\nwhile (cond)\n  p = next()\nfs.writeFileSync(p, d)',
    'fs.statSync(p)\nfor (const q of qs)\n  p = q\nfs.writeFileSync(p, d)',
    'fs.statSync(p)\nfor await (const q of qs)\n  p = q\nfs.writeFileSync(p, d)',
    'fs.statSync(p)\nif (a) foo()\nelse\n  p = other\nfs.writeFileSync(p, d)',
    'fs.statSync(p)\nredirect &&\n  (p = other)\nfs.writeFileSync(p, d)',
    'fs.statSync(p)\nconst f = () =>\n  p = other\nfs.writeFileSync(p, d)',
    'fs.statSync(p)\nconst v = cond\n  ? p = other\n  : fallback\nfs.writeFileSync(p, d)',
    'fs.statSync(p)\nconst v = cond ? a\n  : p = other\nfs.writeFileSync(p, d)',
    'fs.statSync(p)\nfor (let i = 0; i < n; p = next()) {\n  fs.writeFileSync(p, d)\n}',
    'for (let s = fs.statSync(p); ok; p = next()) {\n  fs.writeFileSync(p, d)\n}',
    'fs.statSync(p)\nconst { p = other } = obj\nfs.writeFileSync(p, d)',
    'fs.statSync(p)\nclass C {\n  p = other\n}\nfs.writeFileSync(p, d)',
  ];
  for (const src of flagged) {
    const lines = src.split('\n');
    const expectedLine = lines.findIndex((l) => l.includes('writeFileSync')) + 1;
    assert.deepEqual(rulesAt(src, 'file-system-race'), [expectedLine], src);
  }

  // A use on the RHS of the reassignment runs before the variable is overwritten.
  assert.deepEqual(
    rulesAt("fs.statSync(p)\np = fs.readFileSync(p, 'utf8')\nfs.writeFileSync(p, d)", 'file-system-race'),
    [2]
  );
});

test('#851: file-system-race respects in-branch reassignment while still flagging uses outside that branch', () => {
  const quiet = [
    'fs.statSync(p); if (ok) { p = other; fs.writeFileSync(p, d); }',
    'fs.statSync(p)\nif (ok) {\n  log()\n  p = other\n  fs.writeFileSync(p, d)\n}',
    'fs.statSync(p);\nif (ok) {\n  p = other;\n  if (nested) {\n    fs.writeFileSync(p, d);\n  }\n}',
    'if (fs.existsSync(p)) {\n  p = other;\n  fs.rmSync(p);\n}',
    'fs.statSync(p);\nfor (const item of items) {\n  p = item;\n  fs.writeFileSync(p, d);\n}',
  ];
  for (const src of quiet) assert.deepEqual(rulesAt(src, 'file-system-race'), [], src);

  // Reassignment in a branch protects writes after it inside that branch, not writes after the branch.
  assert.deepEqual(
    rulesAt('fs.statSync(p);\nif (ok) {\n  p = other;\n  fs.writeFileSync(p, d);\n}\nfs.writeFileSync(p, d);', 'file-system-race'),
    [6]
  );
  // A write before the in-branch reassignment is still flagged.
  assert.deepEqual(
    rulesAt('fs.statSync(p);\nif (ok) {\n  fs.writeFileSync(p, d);\n  p = other;\n}', 'file-system-race'),
    [3]
  );
  // A reassignment in a nested if inside the branch does not protect the rest of the branch.
  assert.deepEqual(
    rulesAt('fs.statSync(p);\nif (ok) {\n  if (extra) {\n    p = other;\n  }\n  fs.writeFileSync(p, d);\n}', 'file-system-race'),
    [6]
  );
  // Else branch does not inherit the then branch reassignment.
  assert.deepEqual(
    rulesAt('fs.statSync(p);\nif (ok) {\n  p = other;\n  fs.writeFileSync(p, d);\n} else {\n  fs.writeFileSync(p, d);\n}', 'file-system-race'),
    [6]
  );
  // Catch block does not inherit a reassignment inside try.
  assert.deepEqual(
    rulesAt('fs.statSync(p);\ntry {\n  p = other;\n  fs.writeFileSync(p, d);\n} catch (e) {\n  fs.writeFileSync(p, d);\n}', 'file-system-race'),
    [6]
  );
  // Switch case reassignment directly after a case/default label protects that case, not later cases.
  assert.deepEqual(
    rulesAt('fs.statSync(p);\nswitch (x) {\n  case 1:\n    p = other;\n    fs.writeFileSync(p, d);\n    break;\n  case 2:\n    fs.writeFileSync(p, d);\n    break;\n}', 'file-system-race'),
    [8]
  );
  assert.deepEqual(
    rulesAt('fs.statSync(p);\nswitch (x) {\n  case a ? 1 : 2:\n    p = other;\n    fs.writeFileSync(p, d);\n    break;\n  default:\n    p = other;\n    fs.writeFileSync(p, d);\n}', 'file-system-race'),
    []
  );
});

test('#851: file-system-race stops when all if/else branches replace the path variable', () => {
  const quiet = [
    'fs.statSync(p);\nif (a) p = x;\nelse p = y;\nfs.writeFileSync(p, d);',
    'fs.statSync(p)\nif (a) p = x\nelse p = y\nfs.writeFileSync(p, d)',
    'fs.statSync(p);\nif (a) {\n  p = x;\n} else {\n  p = y;\n}\nfs.writeFileSync(p, d);',
    'fs.statSync(p);\nif (a) {\n  log();\n  p = x;\n} else p = y;\nfs.writeFileSync(p, d);',
    'fs.statSync(p);\nif (a) p = x;\nelse {\n  log();\n  p = y;\n}\nfs.writeFileSync(p, d);',
    'fs.statSync(p);\nif (a) p = x;\nelse if (b) p = y;\nelse p = z;\nfs.writeFileSync(p, d);',
    'fs.statSync(p)\nif (a) {\n  p = x\n} else if (b) {\n  p = y\n} else {\n  p = z\n}\nfs.writeFileSync(p, d)',
    'fs.statSync(p);\nif (a) {\n  if (b) p = x;\n  else p = y;\n} else {\n  p = z;\n}\nfs.writeFileSync(p, d);',
    'fs.statSync(p);\nif (a) {\n  do {} while (b)\n  p = x;\n} else p = y;\nfs.writeFileSync(p, d);',
    'fs.statSync(p);\nif (a) {\n  let { q = p } = obj;\n  p = x;\n} else p = y;\nfs.writeFileSync(p, d);',
    'fs.statSync(p);\nif (a) p = x;\nelse return;\nfs.writeFileSync(p, d);',
    'fs.statSync(p);\nif (a) throw new Error("bad");\nelse p = y;\nfs.writeFileSync(p, d);',
  ];
  for (const src of quiet) assert.deepEqual(rulesAt(src, 'file-system-race'), [], src);

  // Scoped if/else inside an outer branch protects the rest of that branch, not outside it.
  assert.deepEqual(
    rulesAt('fs.statSync(p);\nif (ok) {\n  if (a) p = x;\n  else p = y;\n  fs.writeFileSync(p, d);\n}\nfs.writeFileSync(p, d);', 'file-system-race'),
    [7]
  );

  // Uses before reassignment inside a branch or condition are still flagged; the later write is quiet.
  assert.deepEqual(
    rulesAt('fs.statSync(p);\nif (a) {\n  fs.writeFileSync(p, d);\n  p = x;\n} else {\n  p = y;\n}\nfs.writeFileSync(p, d);', 'file-system-race'),
    [3]
  );
  assert.deepEqual(
    rulesAt("fs.statSync(p);\nif (a) p = x;\nelse if (fs.readFileSync(p, 'utf8')) p = y;\nelse p = z;\nfs.writeFileSync(p, d);", 'file-system-race'),
    [3]
  );
  assert.deepEqual(
    rulesAt("fs.statSync(p);\nif (a) p = fs.readFileSync(p, 'utf8');\nelse p = y;\nfs.writeFileSync(p, d);", 'file-system-race'),
    [2]
  );

  // Incomplete if/else shapes must still flag the later write.
  const flagged = [
    'fs.statSync(p);\nif (a) p = x;\nelse if (b) p = y;\nfs.writeFileSync(p, d);',
    'fs.statSync(p);\nif (a) p = x;\nelse if (b) log();\nelse p = z;\nfs.writeFileSync(p, d);',
    'fs.statSync(p);\nif (a) {\n  if (b) p = x;\n} else {\n  p = y;\n}\nfs.writeFileSync(p, d);',
    'fs.statSync(p);\nif (a) if (b) p = x; else p = y;\nfs.writeFileSync(p, d);',
    'fs.statSync(p);\nif (a) foo();\nelse if (b) p = x;\nelse p = y;\nfs.writeFileSync(p, d);',
    'fs.statSync(p);\nif (a) { const p = x; } else { const p = y; }\nfs.writeFileSync(p, d);',
    'fs.statSync(p);\nif (a) { let p; p = x; } else p = y;\nfs.writeFileSync(p, d);',
    'fs.statSync(p);\nif (a) { let a = 1, p; p = x; } else p = y;\nfs.writeFileSync(p, d);',
    'fs.statSync(p);\nif (a) { let { p } = obj; p = x; } else p = y;\nfs.writeFileSync(p, d);',
  ];
  for (const src of flagged) {
    assert.deepEqual(rulesAt(src, 'file-system-race'), [src.split('\n').length], src);
  }
});

test('#768: tokenizeJs decodes string escapes', () => {
  const str = (src) => tokenizeJs(src).find((t) => t.type === 'string')?.value;
  assert.equal(str("'\\x70'"), 'p');
  assert.equal(str("'\\u0070'"), 'p');
  assert.equal(str("'\\u{70}'"), 'p');
  assert.equal(str("'\\u{1F600}'"), '\u{1F600}');
  assert.equal(str("'\\uD83D\\uDE00'"), '\u{1F600}');
  assert.equal(str("'a\\tb\\nc\\rd\\be\\ff\\vg\\0'"), 'a\tb\nc\rd\be\ff\vg\0');
  assert.equal(str("'it\\'s \\\\ \\\"'"), 'it\'s \\ "');
  // Malformed, out-of-range, and legacy-octal escapes fall back to the escaped character.
  assert.equal(str("'\\xZZ'"), 'xZZ');
  assert.equal(str("'\\x7'"), 'x7');
  assert.equal(str("'\\u12'"), 'u12');
  assert.equal(str("'\\u{110000}'"), 'u{110000}');
  assert.equal(str("'\\u{70'"), 'u{70');
  assert.equal(str("'\\07'"), '07');
  // Line continuations drop the break and keep line numbers right.
  const toks = tokenizeJs("'a\\\nb' x\n'c\\\r\nd' y");
  assert.deepEqual(toks.map((t) => [t.value, t.line]), [['ab', 1], ['x', 2], ['cd', 3], ['y', 4]]);
  // A trailing backslash at end of input does not hang or throw.
  assert.equal(str("'abc\\"), 'abc\\');
});

test('#851: tokenizeJs decodes long braced Unicode escapes and counts U+2028/U+2029 line continuations', () => {
  const str = (src) => tokenizeJs(src).find((t) => t.type === 'string')?.value;
  // Braced Unicode escapes may carry arbitrary leading zeros.
  assert.equal(str("'\\u{000000070}'"), 'p');
  assert.equal(str("'\\u{00000000000000000070}'"), 'p');
  assert.equal(str("'\\u{000000000}'"), '\0');
  assert.equal(str("'\\u{0000010FFFF}'"), '\u{10FFFF}');
  // Out-of-range and empty braced escapes still fall back to literal text.
  assert.equal(str("'\\u{00000110000}'"), 'u{00000110000}');
  assert.equal(str("'\\u{100000000000000000000}'"), 'u{100000000000000000000}');
  assert.equal(str("'\\u{}'"), 'u{}');

  // Matching escaped path with > 8 hex digits in file-system-race.
  assert.deepEqual(rulesAt("fs.statSync('p');\nfs.writeFileSync('\\u{000000070}', d);", 'file-system-race'), [2]);

  // Backslash before literal U+2028 / U+2029 increments line count so later tokens keep exact lines.
  const lsToks = tokenizeJs("'a\\\u2028b' x\n'c\\\u2029d' y");
  assert.deepEqual(lsToks.map((t) => [t.value, t.line]), [['ab', 1], ['x', 2], ['cd', 3], ['y', 4]]);

  // End-to-end finding line numbers and hm-lint-ignore alignment after U+2028 / U+2029 continuations.
  const srcWithLsPs = "const s = 'a\\\u2028b\\\u2029c';\nfs.statSync(p);\nfs.writeFileSync(p, d);";
  assert.deepEqual(rulesAt(srcWithLsPs, 'file-system-race'), [5]);
  const suppressedWithLsPs = "const s = 'a\\\u2028b\\\u2029c';\nfs.statSync(p);\nfs.writeFileSync(p, d); // hm-lint-ignore[file-system-race] intentional";
  assert.deepEqual(rulesAt(suppressedWithLsPs, 'file-system-race'), []);
});

test('#768: file-system-race matches paths written with escapes and imports are unchanged', () => {
  assert.deepEqual(rulesAt("fs.statSync('p');\nfs.writeFileSync('\\x70', d);", 'file-system-race'), [2]);
  assert.deepEqual(rulesAt("fs.statSync('\\u0070');\nfs.writeFileSync('p', d);", 'file-system-race'), [2]);
  assert.deepEqual(rulesAt("fs.statSync('p');\nfs.writeFileSync('\\x71', d);", 'file-system-race'), []);
  const src = "import a from './a.js';\nimport('./b.js');\nexport * from \"./c.js\";\nimport d from './d\\x2ejs';";
  assert.deepEqual(
    tokenizeJs(src).filter((t) => t.type === 'string').map((t) => t.value),
    ['./a.js', './b.js', './c.js', './d.js']
  );
});

test('#757: file-system-race stays quiet where CodeQL does', () => {
  const quiet = [
    // A read after an exists check is allowed by CodeQL.
    'if (fs.existsSync(p)) {\n  data = fs.readFileSync(p, "utf8");\n}',
    // Different paths.
    'fs.statSync(a);\nfs.writeFileSync(b, d);',
    // Two calls never alias for the CodeQL rule.
    'const st = fs.statSync(logFile(dir));\nconst raw = fs.readFileSync(logFile(dir), "utf8");',
    // Use in a different function body.
    'function a() { fs.statSync(p); }\nfunction b() { fs.writeFileSync(p, d); }',
    'if (fs.existsSync(p)) {\n  queue(() => { fs.writeFileSync(p, d); });\n}',
    // Braceless if body: the check does not dominate the next statement.
    "if (fault === 'stale') assert.ok(fs.statSync(target).mtimeMs > 0);\nassert.equal(fs.readFileSync(target, 'utf8'), 'x');",
    // Check on a ternary branch or in an arrow expression body.
    'const pre = noFollow ? null : fs.lstatSync(file);\nfd = fs.openSync(file, flags);',
    'const fake = {\n  statSync: (p) => fs.statSync(p),\n  readFileSync: (p) => fs.readFileSync(p),\n};',
    // Conditional check in an if condition only dominates the guarded body.
    'if (prefix ? hasLink(file) : fs.lstatSync(file).isSymbolicLink()) return null;\nfd = fs.openSync(file, flags);',
    // Path variable reassigned between check and use.
    'fs.statSync(p);\np = other;\nfs.writeFileSync(p, d);',
    // Catch that does not always leave.
    "try {\n  fd = fs.openSync(lock, 'wx');\n} catch (err) {\n  if (err.code !== 'EEXIST') return refuse(err);\n}\nraw = fs.readFileSync(lock, 'utf8');",
    // The delete runs whether or not the check passed: outside the guarded body.
    'if (fs.existsSync(p)) log(p);\nfs.rmSync(p, { force: true });',
    'if (fs.existsSync(p)) {\n  log(p);\n}\nfs.rmSync(p, { force: true });',
    'if (!fs.existsSync(p)) {\n  if (x) return;\n}\nfs.unlinkSync(p);',
    // Exists asserted in a test, then cleanup: not a guard.
    'assert.equal(fs.existsSync(rec), true);\nfs.unlinkSync(rec);',
    // Exists followed by non-destructive reads or listings.
    'if (!fs.existsSync(dir)) continue;\nfor (const e of fs.readdirSync(dir)) use(e);',
    'if (fs.existsSync(p) && fs.statSync(p).isFile()) found = p;',
    // Template literal paths are not compared (their text is not tokenized).
    'if (fs.existsSync(`${a}/x`)) fs.rmSync(`${a}/y`);',
    // A function named like an fs call, a method definition, and text in strings/comments.
    'function existsSync(p) { return true; }\nwriteFileSync(p, d);',
    "const s = 'fs.statSync(p); fs.writeFileSync(p, d);'; // fs.statSync(p); fs.writeFileSync(p, d);",
    // Async API name on a non-fs receiver.
    'await client.stat(p);\nawait client.writeFile(p, d);',
  ];
  for (const src of quiet) {
    assert.deepEqual(rulesAt(src, 'file-system-race'), [], src);
  }
});

// ---------------------------------------------------------------------------
// incomplete-escaping
// ---------------------------------------------------------------------------

test('#757: incomplete-escaping flags backslash escapes that skip backslashes and first-only replaces', () => {
  const hits = [
    String.raw`out = String(s).replace(/\|/g, '\\|');`,
    String.raw`out = s.replace(/"/g, '\\"');`,
    String.raw`out = s.replace(/["']/g, '\\$&');`,
    String.raw`out = s.replace(/(')/g, '\\$1');`,
    String.raw`out = s.replaceAll(/'/g, "\\'");`,
    // Escaping backslashes *after* the quote escape is still wrong.
    String.raw`out = s.replace(/"/g, '\\"').replace(/\\/g, '\\\\');`,
    // Non-global replace of a metacharacter, a URL escape, or a path sanitizer.
    "const enc = encodeURIComponent(pkg).replace('%40', '@');",
    "safe = name.replace('<', '&lt;');",
    "rel = p.replace('../', '');",
    "q = s.replace(/'/, \"''\");",
    "u = s.replace(' ', '%20');",
  ];
  for (const src of hits) {
    assert.deepEqual(rulesAt(src, 'incomplete-escaping'), [1], src);
  }
  const [finding] = scan(String.raw`x = s.replace(/"/g, '\\"');`);
  assert.match(formatFinding(finding), /^fixture\.js:1: \[incomplete-escaping\] \.replace\(\/"\/g, \.\.\.\) adds backslash escapes but does not escape backslashes/);
  assert.match(scan("a = s.replace('%40', '@');")[0].message, /replaces only the first occurrence/);
});

test('#757: incomplete-escaping stays quiet where CodeQL does', () => {
  const quiet = [
    String.raw`out = s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');`,
    String.raw`out = s.replace(/[\\"]/g, '\\$&');`,
    "out = s.replace(/[.*+?^$" + "{}()|[\\]\\\\]/g, '\\\\$&');",
    // A non-simple regex is assumed to cover backslashes.
    String.raw`out = s.replace(/[^\w-]/g, '\\$&');`,
    String.raw`out = s.replace(/\s+/g, '\\ ');`,
    // Escaping through JSON.stringify or an intervening string method.
    String.raw`out = JSON.stringify(v).replace(/'/g, "\\'");`,
    String.raw`out = s.replace(/\\/g, '\\\\').trim().replace(/'/g, "\\'");`,
    // Newline to the two characters \n is not an escape of the matched character.
    String.raw`out = s.replace(/\n/g, '\\n');`,
    // replaceAll with a string pattern is global and not a regex escape.
    String.raw`out = dir.replaceAll("'", "\\'");`,
    // Non-global replace of a non-metacharacter.
    String.raw`re = mod.replace('.', '\\.');`,
    // Delimiter unwrapping and whitelisted single removals.
    "inner = s.replace('[', '').replace(']', '');",
    "t = s.replace('\\n', '');",
    // A self-assignment, as in a loop.
    "while (s.includes('<')) s = s.replace('<', '');",
  ];
  for (const src of quiet) {
    assert.deepEqual(rulesAt(src, 'incomplete-escaping'), [], src);
  }
});

// ---------------------------------------------------------------------------
// Regex rules
// ---------------------------------------------------------------------------

test('#757: unanchored-alternation mirrors CodeQL misleading anchor precedence', () => {
  const flagged = (body, ctx) => findUnanchoredAlternation(parseRegexBody(body), ctx);
  assert.match(flagged(String.raw`^\/(?:usr\/)?sbin\/zed\b|zeditor`) ?? '', /anchors only the first alternative/);
  assert.match(flagged('foo|bar$') ?? '', /anchors only the last alternative/);
  assert.match(flagged('^abc|def|ghi') ?? '', /first/);
  for (const body of [
    '^(?:abc|def)$', '^abc|^def', 'abc$|def$', '^abc$|^def$', // fully anchored
    '^-+|-+$', String.raw`^\s+|\s+$`, '^"|"$', // no letters
    '^(abc|def)|ghi', // explicit anchored group
    '^abc|', // empty alternative
    String.raw`^abc|\bdef`, // leading pseudo-anchor
    '^ab$c|def', // interior anchor
    'abc|def', 'abc',
  ]) {
    assert.equal(flagged(body), null, body);
  }
  assert.equal(flagged('^abc|def', { usedAsReplace: true }), null);

  // End-to-end: literals, RegExp('...') strings, and replace() exclusions.
  assert.deepEqual(rulesAt('const re = /^usr|bin/;', 'unanchored-alternation'), [1]);
  assert.deepEqual(rulesAt("const re = new RegExp('^usr|bin');", 'unanchored-alternation'), [1]);
  assert.deepEqual(rulesAt("s.replace(/^usr|bin/g, '');", 'unanchored-alternation'), []);
  assert.deepEqual(rulesAt("s.replace(new RegExp('^usr|bin'), '');", 'unanchored-alternation'), []);
  assert.deepEqual(rulesAt("s.replace(RegExp('^usr|bin', 'g'), '');", 'unanchored-alternation'), []);
});

test('#757: nested-quantifier flags ambiguous repeats and leaves separated repeats alone', () => {
  const hit = (body) => findNestedQuantifier(parseRegexBody(body));
  for (const body of ['(a+)+', '(.*)*', String.raw`(?:\w+\s?)+`, '(x|\\d+){2,}', '((ab)+)*', '([a-z]+-?)*$', '^(?:(?:a+))+$', '(a*)+?', String.raw`(?<n>\d+)+`]) {
    assert.match(hit(body) ?? '', /nested quantifier .* can backtrack exponentially/, body);
  }
  for (const body of [String.raw`(?:\s*,)*`, '(a+b)+', '(a|b)+', String.raw`(?:[^"\\]|\\.)*`, String.raw`(?:\r?\n)+`, '(a+)?', '(a+){2}', '(?=a+)+', String.raw`\(a+\)+`, '[(a+)]+', String.raw`(\p{L}+,)+`]) {
    assert.equal(hit(body), null, body);
  }
  assert.deepEqual(rulesAt('const re = /^(\\d+)*$/;', 'nested-quantifier'), [1]);
  assert.deepEqual(rulesAt('const ok = /^(\\d+,)*$/;', 'nested-quantifier'), []);
});

test('#757: parseRegexBody and simpleMatchedStrings handle escapes, classes, groups, and malformed input', () => {
  assert.deepEqual(simpleMatchedStrings(parseRegexBody(String.raw`["']`)), ['"', "'"]);
  assert.deepEqual(simpleMatchedStrings(parseRegexBody(String.raw`\\`)), ['\\']);
  assert.deepEqual(simpleMatchedStrings(parseRegexBody(String.raw`a(b|c)`)), ['ab', 'ac']);
  assert.deepEqual(simpleMatchedStrings(parseRegexBody(String.raw`\n`)), ['\n']);
  for (const body of ['a+', '[a-z]', '[^"]', String.raw`\d`, '.', '(?=a)b']) {
    assert.equal(simpleMatchedStrings(parseRegexBody(body)), null, body);
  }
  // Malformed bodies never throw.
  for (const body of ['(', ')', '[abc', '(?<x', String.raw`\p{L`, 'a{2,', '\\']) {
    assert.doesNotThrow(() => {
      const ast = parseRegexBody(body);
      findNestedQuantifier(ast);
      findUnanchoredAlternation(ast);
      simpleMatchedStrings(ast);
    }, body);
  }
});

// ---------------------------------------------------------------------------
// Suppressions, reporting, and the repository itself
// ---------------------------------------------------------------------------

test('#757: hm-lint-ignore suppresses one rule on its line (or the next, from a comment-only line) and needs a reason', () => {
  const src = [
    '// hm-lint-ignore[nested-quantifier] fixed-size input, cannot backtrack',
    'const a = /(a+)+/;',
    'const b = /(b+)+/; // hm-lint-ignore[nested-quantifier] bounded by caller',
    'const c = /(c+)+/; // hm-lint-ignore[unanchored-alternation] wrong rule',
    'const d = /(d+)+/; // hm-lint-ignore[nested-quantifier]',
    'const e = /(e+)+/;',
    "log('hm-lint-ignore[nested-quantifier] inside a string', /(f+)+/);",
    "const g = /(g+)+/; const u = 'http://x'; // hm-lint-ignore[nested-quantifier] after a URL string",
  ].join('\n');
  assert.deepEqual(rulesAt(src, 'nested-quantifier'), [4, 5, 6, 7]);
});

test('#757: checkCodeqlPatterns reports file:line diagnostics with repo-relative POSIX paths', () => {
  const tmp = makeTempDir();
  try {
    const sub = path.join(tmp, 'src', 'deep');
    fs.mkdirSync(sub, { recursive: true });
    const bad = path.join(sub, 'bad.js');
    fs.writeFileSync(bad, 'const ok = 1;\nconst re = /(a+)+/;\n');
    fs.writeFileSync(path.join(tmp, 'src', 'good.mjs'), 'export const re = /^a$/;\n');
    const missing = path.join(tmp, 'src', 'gone.js');
    const res = checkCodeqlPatterns([bad, path.join(tmp, 'src', 'good.mjs'), missing], tmp);
    assert.equal(res.ok, false);
    assert.equal(res.count, 3);
    assert.equal(res.findings.length, 1);
    assert.match(res.errors[0], /^src\/gone\.js: failed to read file/);
    assert.match(res.errors[1], /^src\/deep\/bad\.js:2: \[nested-quantifier\] /);
  } finally {
    rmTemp(tmp);
  }
});

test('#757: bin/, src/, scripts/, and test/ pass the CodeQL-pattern check', () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.m?js$/.test(entry.name)) files.push(full);
    }
  };
  for (const dir of ['bin', 'src', 'scripts', 'test']) walk(path.join(REPO_ROOT, dir));
  assert.ok(files.length > 100);
  const res = checkCodeqlPatterns(files, REPO_ROOT);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(CODEQL_PATTERN_RULES, ['file-system-race', 'incomplete-escaping', 'unanchored-alternation', 'nested-quantifier']);
});
