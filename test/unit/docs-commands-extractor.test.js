// #598: unit and negative tests for the documented-command extractor and validator in
// test/helpers/doc-commands.js, on small inline fixtures (no repo docs, no spawning, no network).
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyHmCommand,
  extractCommands,
  isTemplate,
  normalizeCommand,
  splitShellChain,
  tokenize,
  validateHmCommand,
} from '../helpers/doc-commands.js';

const md = (...lines) => lines.join('\n');
const pick = (entries) => entries.map(({ line, kind, command }) => ({ line, kind, command }));

test('#598 extractCommands reads shell-like fences and strips prompts and env prefixes', () => {
  const doc = md(
    '# Title', //                       1
    '```bash', //                       2
    '$ hm doctor --fix --dry-run', //   3
    'HM_OFFLINE=1 hm status', //        4
    '```', //                           5
    '```sh', //                         6
    '$ HM_OFFLINE=1 hm log', //         7
    '```', //                           8
    '```powershell', //                 9
    'PS> hm status --json', //          10
    'PS C:\\x> hm doctor', //           11
    '```', //                           12
    '```', //                           13
    'npm test', //                      14
    '```' //                            15
  );
  assert.deepEqual(pick(extractCommands('x.md', doc)), [
    { line: 3, kind: 'block', command: 'hm doctor --fix --dry-run' },
    { line: 4, kind: 'block', command: 'hm status' },
    { line: 7, kind: 'block', command: 'hm log' },
    { line: 10, kind: 'block', command: 'hm status --json' },
    { line: 11, kind: 'block', command: 'hm doctor' },
    { line: 14, kind: 'block', command: 'npm test' },
  ]);
  for (const e of extractCommands('x.md', doc)) assert.equal(e.file, 'x.md');
});

test('#598 extractCommands joins line continuations and reports the first line', () => {
  const doc = md(
    'text', //                 1
    '```bash', //              2
    'hm update \\', //         3
    '  --all \\', //           4
    '  --check', //            5
    'hm status', //            6
    '```', //                  7
    '```powershell', //        8
    'hm doctor `', //          9
    '  --json', //             10
    '```' //                   11
  );
  assert.deepEqual(pick(extractCommands('x.md', doc)), [
    { line: 3, kind: 'block', command: 'hm update --all --check' },
    { line: 6, kind: 'block', command: 'hm status' },
    { line: 9, kind: 'block', command: 'hm doctor --json' },
  ]);
});

test('#598 extractCommands splits chains, keeps quoted pipes, drops trailing comments', () => {
  const doc = md(
    '```bash', //                                           1
    'hm check && hm status --json; npm run lint | cat', //  2
    'hm log || hm status', //                               3
    'echo "a | hm frob"', //                                4
    'hm status --json # machine-readable', //               5
    '```' //                                                6
  );
  assert.deepEqual(pick(extractCommands('x.md', doc)), [
    { line: 2, kind: 'block', command: 'hm check' },
    { line: 2, kind: 'block', command: 'hm status --json' },
    { line: 2, kind: 'block', command: 'npm run lint' },
    { line: 3, kind: 'block', command: 'hm log' },
    { line: 3, kind: 'block', command: 'hm status' },
    { line: 5, kind: 'block', command: 'hm status --json' },
  ]);
});

test('#598 extractCommands ignores non-shell fences and honours ~~~ fences', () => {
  const doc = md(
    '```json', //                    1
    '{"cmd": "hm bogus"}', //        2
    'hm json-line', //               3
    '```', //                        4
    '```ts', //                      5
    'hm ts-line', //                 6
    '```', //                        7
    '~~~', //                        8
    'hm log', //                     9
    '```', //                        10  (a backtick fence does not close a tilde fence)
    'hm status', //                  11
    '~~~' //                         12
  );
  assert.deepEqual(pick(extractCommands('x.md', doc)), [
    { line: 9, kind: 'block', command: 'hm log' },
    { line: 11, kind: 'block', command: 'hm status' },
  ]);
});

test('#598 extractCommands does not close a longer fence on a nested shorter fence', () => {
  const doc = md(
    '````markdown', //            1
    '```bash', //                 2
    'hm nested', //               3
    '```', //                     4
    '`hm nested-inline`', //      5
    '````', //                    6
    '`hm status` after' //        7
  );
  assert.deepEqual(pick(extractCommands('x.md', doc)), [{ line: 7, kind: 'inline', command: 'hm status' }]);
});

test('#598 extractCommands reads inline spans, including Markdown table escapes', () => {
  const doc = md(
    'Run `hm status` then `npm run lint`, not `git status`.', // 1
    '', //                                                       2
    '| Cmd | Use |', //                                          3
    '| --- | --- |', //                                          4
    '| `hm status [--plain\\|--json]` | output |' //             5
  );
  assert.deepEqual(pick(extractCommands('x.md', doc)), [
    { line: 1, kind: 'inline', command: 'hm status' },
    { line: 1, kind: 'inline', command: 'npm run lint' },
    { line: 5, kind: 'inline', command: 'hm status [--plain|--json]' },
  ]);
});

test('#598 extractCommands handles CRLF line endings', () => {
  const doc = ['```bash', 'hm status', '```', '`hm log`'].join('\r\n');
  assert.deepEqual(pick(extractCommands('x.md', doc)), [
    { line: 2, kind: 'block', command: 'hm status' },
    { line: 4, kind: 'inline', command: 'hm log' },
  ]);
});

test('#598 extractCommands reads man page examples, usage lines and inline spans', () => {
  const roff = md(
    '.SH EXAMPLES', //                                      1
    '\\ \\ hm doctor \\-\\-fix \\-\\-dry\\-run', //         2
    '.B hm status [\\-\\-plain|\\-\\-json]', //             3
    'Run `hm check \\-\\-json` or `\\fBhm log\\fR` now.', // 4
    '.PP' //                                                5
  );
  assert.deepEqual(pick(extractCommands('man/hm.1', roff)), [
    { line: 2, kind: 'block', command: 'hm doctor --fix --dry-run' },
    { line: 3, kind: 'usage', command: 'hm status [--plain|--json]' },
    { line: 4, kind: 'inline', command: 'hm check --json' },
    { line: 4, kind: 'inline', command: 'hm log' },
  ]);
});

test(
  '#598 extractCommands reads man page usage lines that generate-man emits as \\fB...\\fR',
  () => {
    const roff = md('.SH COMMANDS', '\\fBhm status \\-\\-title ""x""\\fR');
    const got = extractCommands('man/hm.1', roff);
    assert.equal(got.length, 1);
    assert.equal(got[0].kind, 'usage');
  }
);

test('#598 normalizeCommand strips trailing punctuation but keeps a path dot and ellipsis', () => {
  assert.equal(normalizeCommand('hm status,'), 'hm status');
  assert.equal(normalizeCommand('hm status:'), 'hm status');
  assert.equal(normalizeCommand('hm status;'), 'hm status');
  assert.equal(normalizeCommand('hm status.'), 'hm status');
  assert.equal(normalizeCommand('hm status.,'), 'hm status');
  assert.equal(normalizeCommand('hm doctor --cwd .'), 'hm doctor --cwd .');
  assert.equal(normalizeCommand('hm doctor --cwd .,'), 'hm doctor --cwd .');
  assert.equal(normalizeCommand('hm update ...'), 'hm update ...');
  assert.equal(normalizeCommand('  $ HM_OFFLINE=1 A=b hm log # tail  '), 'hm log');
  assert.equal(normalizeCommand('hm status [--plain\\|--json]'), 'hm status [--plain|--json]');
});

test('#598 splitShellChain splits &&, ||, ; and | outside quotes only', () => {
  assert.deepEqual(splitShellChain('a && b || c; d | e'), ['a ', ' b ', ' c', ' d ', ' e']);
  assert.deepEqual(splitShellChain('hm x "a|b;c" \'d&&e\' | grep z'), ['hm x "a|b;c" \'d&&e\' ', ' grep z']);
  assert.deepEqual(splitShellChain('hm status'), ['hm status']);
});

test('#598 tokenize honours single and double quotes', () => {
  assert.deepEqual(tokenize(`hm bug-report --title "a b" --description 'c d' e`), [
    'hm', 'bug-report', '--title', 'a b', '--description', 'c d', 'e',
  ]);
  assert.deepEqual(tokenize('hm x ""'), ['hm', 'x', '']);
});

test('#598 isTemplate detects synopsis markers only', () => {
  for (const s of ['hm update <id>', 'hm status [--json]', 'hm a|b', 'hm a {b}', 'hm update ...', 'hm update …']) {
    assert.equal(isTemplate(s), true, s);
  }
  for (const s of ['hm status', 'hm doctor --fix --dry-run', 'hm doctor --cwd .']) assert.equal(isTemplate(s), false, s);
});

test('#598 validateHmCommand accepts valid commands and templates', () => {
  for (const cmd of [
    'hm doctor --fix --dry-run',
    'hm update claude',
    'hm help discover',
    'hm doctor --fix auth-perms',
    'hm --version',
    'hm completion bash',
    'hm status --json',
  ]) {
    assert.equal(validateHmCommand(cmd).template, false, cmd);
  }
  const t = validateHmCommand('hm update [self|hm|<id>|--all] [--check|--apply]');
  assert.equal(t.template, true);
  assert.equal(t.spec.name, 'update');
});

test('#598 validateHmCommand rejects stale commands with the CLI error code', () => {
  const cases = [
    ['hm frobnicate', 'UNKNOWN_COMMAND'],
    ['hm help frobnicate', 'UNKNOWN_COMMAND'],
    ['hm status --frob', 'UNKNOWN_OPTION'],
    ['hm update [--bogus]', 'UNKNOWN_OPTION'],
    ['hm backup frobnicate', 'UNKNOWN_SUBCOMMAND'],
    ['hm update not-a-real-id', 'UNKNOWN_ID'],
    ['hm doctor --fix nope', 'UNKNOWN_FIX_KIND'],
    ['hm status --plain --json', 'CONFLICTING_OPTIONS'],
    ['hm status bogus', 'UNEXPECTED_ARG'],
    ['hm wsl --stop --shutdown', 'CONFLICTING_OPTIONS'],
    ['hm status --version', 'ROOT_ONLY_OPTION'],
    ['hm skills --diff', 'INVALID_OPTION'],
  ];
  for (const [cmd, code] of cases) {
    assert.throws(() => validateHmCommand(cmd), (err) => err?.code === code, `${cmd} -> ${code}`);
  }
});

test('#598 classifyHmCommand runs read-only commands live', () => {
  for (const cmd of [
    'hm --help',
    'hm status --help',
    'hm version',
    'hm --version',
    'hm status --json',
    'hm doctor --fix --dry-run',
    'hm config theme list',
    'hm refresh --local',
    'hm completion bash',
  ]) {
    assert.deepEqual(classifyHmCommand(validateHmCommand(cmd)), { live: true, reason: null }, cmd);
  }
});

test('#598 classifyHmCommand keeps mutating commands static with a reason', () => {
  const cases = [
    ['hm doctor --fix', '--fix'],
    ['hm clean --all --yes', '--yes'],
    ['hm install gemini', 'hm install'],
    ['hm config offline on', 'hm config'],
    ['hm bug-report --save /abs/path', '/abs/path'],
    ['hm remote spawn', 'hm remote'],
    ['hm refresh', 'hm refresh'],
  ];
  for (const [cmd, prefix] of cases) {
    const verdict = classifyHmCommand(validateHmCommand(cmd));
    assert.equal(verdict.live, false, cmd);
    assert.equal(typeof verdict.reason, 'string', cmd);
    assert.ok(verdict.reason.length > 0, `${cmd} has a reason`);
    assert.ok(verdict.reason.startsWith(prefix), `${cmd}: ${verdict.reason}`);
  }
});

test('#598 extractCommands maps the harness-mgr bin to hm and reads $(...) substitutions', () => {
  const doc = md('```bash', 'npx harness-mgr doctor', 'eval "$(hm completion bash)"', '```', 'Run `harness-mgr status`.');
  assert.deepEqual(
    extractCommands('x.md', doc).map((e) => e.command),
    ['hm doctor', 'hm completion bash', 'hm status']
  );
});

test('#598 validateHmCommand rejects literal values outside a flag enum', () => {
  for (const command of ['hm log --action bogus', 'hm doctor --format xml', 'hm discover apps --category bogus', 'hm doctor --format=xml']) {
    assert.throws(() => validateHmCommand(command), (err) => err.code === 'INVALID_VALUE', command);
  }
  for (const command of ['hm log --action update', 'hm doctor --format github', 'hm log --action <type>', 'hm doctor --format <text|json|github>']) {
    assert.doesNotThrow(() => validateHmCommand(command), command);
  }
});

test('#598 classifyHmCommand keeps `hm config view <mode>` static because it saves the mode', () => {
  const verdict = classifyHmCommand(validateHmCommand('hm config view full'));
  assert.equal(verdict.live, false);
  assert.ok(verdict.reason);
});

test('#598 extractCommands skips shell comments and drops output redirects', () => {
  const doc = md('```bash', '# hm status shows versions', 'hm status --json > out.json', 'hm doctor 2>&1', '```');
  const got = extractCommands('x.md', doc).map((e) => e.command);
  assert.deepEqual(got, ['hm status --json', 'hm doctor']);
});
