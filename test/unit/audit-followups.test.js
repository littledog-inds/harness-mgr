import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';

// Isolate home/config/cache BEFORE importing app modules so tests never read or write real user files.
const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-audit-436-437-'));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_LOCAL = path.join(ISOLATED_HOME, 'AppData', 'Local');
fs.mkdirSync(ISOLATED_LOCAL, { recursive: true });

const ISOLATED_ENV = {
  HOME: ISOLATED_HOME,
  USERPROFILE: ISOLATED_HOME,
  LOCALAPPDATA: ISOLATED_LOCAL,
  XDG_CONFIG_HOME: ISOLATED_LOCAL,
  XDG_CACHE_HOME: ISOLATED_LOCAL,
  HM_CONFIG_DIR: path.join(ISOLATED_LOCAL, 'harness-mgr'),
};
const SAVED_ENV = Object.fromEntries(Object.keys(ISOLATED_ENV).map((k) => [k, process.env[k]]));
Object.assign(process.env, ISOLATED_ENV);

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTemp(ISOLATED_ROOT);
});

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');
const IS_WIN = process.platform === 'win32';

const [shared, completion, welcome, input, { runTui }, { stripAnsi, visibleLength, setIconMode, getIconMode, setColorEnabled, theme }] =
  await Promise.all([
    import('../../src/cli/shared.js'),
    import('../../src/cli/completion.js'),
    import('../../src/tui/welcome.js'),
    import('../../src/tui/input.js'),
    import('../../src/tui.js'),
    import('../../src/ansi.js'),
  ]);

// Node warns on stderr when a child gets both NO_COLOR and FORCE_COLOR, so children never inherit the latter.
const { FORCE_COLOR: _forceColor, ...CHILD_BASE_ENV } = process.env;

function runHm(args, extraEnv = {}) {
  return spawnSync(process.execPath, [HM_BIN, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...CHILD_BASE_ENV, ...ISOLATED_ENV, NO_COLOR: '1', HM_NO_UPDATE_CHECK: '1', ...extraEnv },
  });
}

function flush(ms = 25) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 2000, stepMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await flush(stepMs);
  }
  return Boolean(predicate());
}

// ---------------------------------------------------------------------------------------------
// #436 — SIGHUP
// ---------------------------------------------------------------------------------------------

function makeSignalHarness(platform) {
  const signalTarget = new EventEmitter();
  const stderrChunks = [];
  const exits = [];
  let forced = 0;
  const controller = new AbortController();
  const handlers = shared.installCliSignalHandlers(controller, {
    signalTarget,
    stderr: { write: (chunk) => stderrChunks.push(String(chunk)) },
    exitFn: (code) => exits.push(code),
    onForceExit: () => {
      forced += 1;
    },
    runGlobalHooks: false,
    ...(platform ? { platform } : {}),
  });
  return { signalTarget, stderrChunks, exits, controller, handlers, forcedCount: () => forced };
}

test('#436: installCliSignalHandlers aborts on SIGHUP with exit 129 and force-exits on the second signal (POSIX)', () => {
  const h = makeSignalHarness('linux');
  assert.equal(h.signalTarget.listenerCount('SIGHUP'), 1, 'SIGHUP must be trapped next to SIGINT/SIGTERM');

  h.signalTarget.emit('SIGHUP');
  assert.equal(h.controller.signal.aborted, true, 'SIGHUP must abort the CLI controller');
  assert.equal(h.controller.signal.reason?.name, 'AbortError');
  assert.match(String(h.controller.signal.reason?.message), /SIGHUP/);
  assert.equal(h.handlers.getCancelExitCode(), 129);
  assert.equal(h.handlers.getCancelSignal(), 'SIGHUP');
  assert.equal(h.stderrChunks.length, 1, 'One cancellation notice on stderr');
  assert.deepEqual(h.exits, [], 'The first SIGHUP must leave cleanup to the command');

  h.signalTarget.emit('SIGHUP');
  assert.deepEqual(h.exits, [129], 'A second SIGHUP must force-exit with 129');
  assert.equal(h.forcedCount(), 1);

  h.handlers.cleanup();
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    assert.equal(h.signalTarget.listenerCount(sig), 0, `cleanup() must detach ${sig}`);
  }
});

test('#436: SIGINT and SIGTERM exit codes are unchanged, and a mixed second signal keeps its own code', () => {
  const a = makeSignalHarness('darwin');
  a.signalTarget.emit('SIGINT');
  assert.equal(a.handlers.getCancelExitCode(), 130);
  a.signalTarget.emit('SIGHUP');
  assert.deepEqual(a.exits, [129]);
  a.handlers.cleanup();

  const b = makeSignalHarness('darwin');
  b.signalTarget.emit('SIGTERM');
  assert.equal(b.handlers.getCancelExitCode(), 143);
  assert.equal(b.handlers.getCancelSignal(), 'SIGTERM');
  b.handlers.cleanup();
});

test('#436: installCliSignalHandlers does not trap SIGHUP on Windows', () => {
  const h = makeSignalHarness('win32');
  assert.equal(h.signalTarget.listenerCount('SIGHUP'), 0);
  assert.equal(h.signalTarget.listenerCount('SIGINT'), 1);
  assert.equal(h.signalTarget.listenerCount('SIGTERM'), 1);
  h.signalTarget.emit('SIGHUP');
  assert.equal(h.controller.signal.aborted, false);
  h.handlers.cleanup();
});

test('#436: `kill -HUP` on a running hm command exits 129 after cooperative cancel', { skip: IS_WIN }, async () => {
  // `hm mcp-server` waits on stdin, so it is still running when the signal arrives.
  const child = spawn(process.execPath, [HM_BIN, 'mcp-server'], {
    env: { ...CHILD_BASE_ENV, ...ISOLATED_ENV, NO_COLOR: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d;
  });
  const closed = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })));
  try {
    // An `initialize` reply proves main() ran far enough to install the handlers.
    let stdout = '';
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } })}\n`
    );
    assert.equal(await waitFor(() => stdout.includes('"id":1') || stdout.includes('"id": 1'), 20_000), true, `mcp-server never answered; stderr: ${stderr}`);
    child.kill('SIGHUP');
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    const res = await closed;
    clearTimeout(timer);
    assert.equal(res.signal, null, 'hm must exit by itself, not die from the default SIGHUP action');
    assert.equal(res.code, 129, `expected exit 129, got ${res.code}; stderr: ${stderr}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

// ---------------------------------------------------------------------------------------------
// #436 — completions
// ---------------------------------------------------------------------------------------------

test('#436: `hm completion powershell` is an alias for `pwsh` (case-insensitive)', () => {
  const pwsh = runHm(['completion', 'pwsh']);
  const alias = runHm(['completion', 'powershell']);
  const mixed = runHm(['completion', 'PowerShell']);
  assert.equal(pwsh.status, 0);
  assert.equal(alias.status, 0, alias.stderr);
  assert.equal(mixed.status, 0, mixed.stderr);
  assert.ok(pwsh.stdout.includes('Register-ArgumentCompleter'));
  assert.equal(alias.stdout, pwsh.stdout);
  assert.equal(mixed.stdout, pwsh.stdout);
});

test('#436: `hm completion fish` prints Fish completions for every command, alias, flag, and subaction', () => {
  const res = runHm(['completion', 'fish']);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, '');
  const script = res.stdout;
  assert.equal(script, completion.generateFishCompletion(), 'CLI output must equal the generator output');
  assert.doesNotMatch(script, /\x1b\[/, 'No ANSI in a completion script');
  assert.ok(script.includes('complete -c hm -f'), 'File completion is off by default');
  assert.ok(script.includes('complete -c harness-mgr -w hm'), 'harness-mgr wraps hm');

  const lines = script.split('\n');
  for (const spec of shared.COMMAND_SPECS) {
    assert.ok(
      lines.some((l) => l.startsWith(`complete -c hm -n __hm_no_command -a '${spec.name}' -d '`)),
      `Fish completion must offer subcommand "${spec.name}"`
    );
    const names = [spec.name, ...spec.aliases].join(' ');
    for (const flag of spec.allowedFlags) {
      if (shared.GLOBAL_FLAGS.includes(flag)) continue;
      const opt = flag.startsWith('--') ? `-l ${flag.slice(2)}` : `-s ${flag.slice(1)}`;
      assert.ok(
        lines.some((l) => l.startsWith(`complete -c hm -n '__hm_using_command ${names}' ${opt} `) || l === `complete -c hm -n '__hm_using_command ${names}' ${opt}`),
        `Fish completion must offer ${flag} for "${names}"`
      );
    }
    if (Array.isArray(spec.subactions) && spec.subactions.length > 0) {
      assert.ok(
        lines.includes(`complete -c hm -n '__hm_needs_subaction ${names}' -a '${spec.subactions.join(' ')}'`),
        `Fish completion must offer subactions for "${spec.name}"`
      );
    }
  }
  for (const flag of shared.GLOBAL_FLAGS) {
    const opt = flag.startsWith('--') ? `-l ${flag.slice(2)}` : `-s ${flag.slice(1)}`;
    assert.ok(lines.some((l) => l.startsWith(`complete -c hm ${opt}`)), `Fish completion must offer global ${flag}`);
  }
  assert.ok(lines.some((l) => l.startsWith('complete -c hm -n __hm_no_command -l update ')), 'Root --update is offered');
  assert.ok(lines.some((l) => l.startsWith("complete -c hm -n '__hm_needs_subaction help' -a '") && l.includes('status')));
  assert.ok(lines.some((l) => l.startsWith("complete -c hm -l timeout -x -a '5s 10s 30s 60s 2m'")));
  assert.ok(lines.some((l) => l.startsWith('complete -c hm -l theme -x -a ') && l.includes('copper-slate')));
  assert.ok(lines.some((l) => /__hm_using_command doctor' -l cwd -r -F /.test(l)), 'Path flags complete files');
  assert.ok(lines.some((l) => l.startsWith("complete -c hm -n '__hm_config_value_for theme' -a '")), 'Config values are offered');
  // `#525`: `--new-session` is a boolean on `hm launch` and `--session` takes a file path on `hm remote`.
  assert.ok(lines.some((l) => /__hm_using_command launch' -l new-session -d /.test(l)));
  assert.ok(lines.some((l) => /__hm_using_command remote[^']*' -l session -r -F -d /.test(l)));

  // Structure: every opener has an `end`, and every single-quoted string is closed.
  const openers = lines.filter((l) => /^\s*(function|for|if|switch)\b/.test(l)).length;
  const ends = lines.filter((l) => /^\s*end\s*$/.test(l)).length;
  assert.equal(ends, openers, 'function/for/if/switch blocks must be balanced with `end`');
  for (const line of lines) {
    if (!line.startsWith('complete ')) continue;
    const unescaped = line.replace(/\\\\/g, '').replace(/\\'/g, '');
    assert.equal((unescaped.match(/'/g) || []).length % 2, 0, `Unbalanced quotes in: ${line}`);
  }
});

test('#436: fish, bash, and pwsh agree on the value-taking flags that completion skips', () => {
  const requiredFlags = completion.COMPLETION_VALUE_FLAGS.filter((flag) => flag !== '--diff' && flag !== '--wsl');
  const bashCase = completion
    .generateBashCompletion()
    .split('\n')
    .find((l) => /^\s*--theme\|--limit\|/.test(l));
  assert.ok(bashCase, 'bash skip-list case line not found');
  const bashFlags = bashCase.trim().replace(/\)$/, '').split('|');
  assert.deepEqual([...completion.COMPLETION_VALUE_FLAGS], bashFlags);

  const pwshLine = completion
    .generatePwshCompletion()
    .split('\n')
    .find((l) => l.includes("$tok -eq '--theme'") && l.includes('$skipNext = $true'));
  assert.ok(pwshLine, 'pwsh skip-list line not found');
  const pwshFlags = [...pwshLine.matchAll(/'(--?[a-zA-Z0-9-]+)'/g)].map((m) => m[1]);
  assert.deepEqual(requiredFlags, pwshFlags);

  const fishCase = completion
    .generateFishCompletion()
    .split('\n')
    .find((l) => /^\s*case --theme /.test(l));
  assert.deepEqual(fishCase.trim().split(' ').slice(1), requiredFlags);
});

test('#812 optional shell diff accepts a path or another option in all completion scripts', () => {
  const zsh = completion.generateZshCompletion();
  assert.match(zsh.split('      shell|shells)')[1].split(';;')[0], /'--diff\[[^']+\]::file:_files'/);
  assert.match(zsh.split('      skills)')[1].split(';;')[0], /'--diff\[[^']+\]:diff: '/);
  const fish = completion.generateFishCompletion();
  assert.match(fish, /__hm_using_command shell shells' -l diff -F -d /);
  assert.match(fish, /__hm_using_command skills' -l diff -x -d /);
  assert.match(fish, /case --diff(?: --wsl)?\s+set optional_value 1/);
  const pwsh = completion.generatePwshCompletion();
  assert.ok(pwsh.includes("$tok -eq '--diff'") && pwsh.includes('{ $optionalValue = $true; continue }'));
  assert.ok(pwsh.includes("if (-not $tok.StartsWith('-')) { continue }"));
  assert.equal(shared.parseCliArgs(['shells', '--diff', '--json']).cliArgError, null);
  assert.match(shared.parseCliArgs(['skills', '--diff', '--json']).cliArgError, /requires a skill name/);
});

test('#812 Bash completes shell flags after bare, separate, or attached diff values', (t) => {
  const script = completion.generateBashCompletion() + `
check() {
  COMP_WORDS=(hm "$@" --sh)
  COMP_CWORD=$((\${#COMP_WORDS[@]} - 1))
  _hm_completions
  [[ " \${COMPREPLY[*]} " == *" --show "* ]] || exit 1
}
check shell --diff --json
check shell --diff 'profile with spaces' --json
check shells --diff = .bashrc --json
# A mistaken skip here consumes --theme and treats its value as the command.
check --diff --theme dracula shell
`;
  const res = spawnSync('bash', ['--noprofile', '--norc'], { input: script, encoding: 'utf8', shell: false, timeout: 10000 });
  if (res.error?.code === 'ENOENT') return t.skip('Bash unavailable');
  assert.equal(res.status, 0, res.stderr);
});

test('#436: an unsupported or missing shell exits 2 and names the four supported shells', () => {
  const bad = runHm(['completion', 'tcsh']);
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /Unsupported shell "tcsh"\. Supported shells: pwsh \(alias: powershell\), bash, zsh, fish\./);
  assert.match(bad.stderr, /^Code: INVALID_ARG$/m);

  const missing = runHm(['completion']);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /Missing required shell <pwsh\|bash\|zsh\|fish>\./);
  assert.match(missing.stderr, /^Code: MISSING_ARG$/m);

  const help = runHm(['completion', '--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /hm completion <pwsh\|bash\|zsh\|fish>/);
  assert.match(help.stdout, /alias: powershell/);
});

// ---------------------------------------------------------------------------------------------
// #436 — stray positionals
// ---------------------------------------------------------------------------------------------

const NO_POSITIONAL_COMMANDS = [
  'status', 'check', 'clean', 'desktop', 'ps', 'ecosystem', 'lsp', 'hooks',
  'setup', 'update-node', 'bug-report', 'sbom', 'version',
];

test('#1258: mcp-server accepts one known action and rejects stray arguments before startup', () => {
  const spec = shared.findCommandSpec('mcp-server');
  assert.equal(spec.maxPositionals, 1);
  assert.deepEqual(spec.subactions, ['install', 'uninstall', 'verify']);
  for (const args of [['bogus-positional'], ['install', 'extra'], ['uninstall', 'extra'], ['verify', 'extra']]) {
    const res = runHm(['mcp-server', ...args]);
    assert.equal(res.status, 2);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /Unknown mcp-server action|at most 1 positional argument/);
  }
});

test('#436: exactly the commands that take no positionals declare maxPositionals: 0', () => {
  const declared = shared.COMMAND_SPECS.filter((s) => s.maxPositionals === 0).map((s) => s.name).sort();
  assert.deepEqual(declared, [...NO_POSITIONAL_COMMANDS].sort());
  for (const spec of shared.COMMAND_SPECS) {
    if (spec.maxPositionals !== 0) continue;
    assert.doesNotMatch(
      spec.usage.replace(/--[a-z-]+ (?:<[^>]+>|\[[^\]]+\])/g, ''),
      /<[a-z|]+>|\[(?!-)[a-z|]+\]/i,
      `hm ${spec.name} usage documents a positional, so it must not reject them`
    );
  }
});

test('#436: validatePositionalsForSpec rejects extras with UNEXPECTED_ARG and leaves other specs alone', () => {
  const status = shared.findCommandSpec('status');
  assert.equal(shared.validatePositionalsForSpec(status, []), true);
  assert.throws(
    () => shared.validatePositionalsForSpec(status, ['bogus']),
    (err) => {
      assert.ok(err instanceof shared.CliError);
      assert.equal(err.exitCode, 2);
      assert.equal(err.code, 'UNEXPECTED_ARG');
      assert.equal(err.message, 'Unexpected argument "bogus": `hm status` takes no positional arguments.');
      assert.equal(err.usage, status.usage);
      assert.equal(err.hint, "Run 'hm status --help' for details.");
      return true;
    }
  );
  assert.throws(() => shared.validatePositionalsForSpec(status, ['a', 'b', 'c']), /Unexpected argument "a" \(and 2 more\)/);
  assert.throws(
    () => shared.validatePositionalsForSpec({ name: 'demo', usage: 'hm demo [id]', maxPositionals: 1 }, ['a', 'b']),
    /Unexpected argument "b": `hm demo` takes at most 1 positional argument\./
  );
  // Control characters in the stray argument never reach the terminal.
  assert.throws(
    () => shared.validatePositionalsForSpec(status, ['a\x1b[31mb\nc']),
    (err) => !/[\x1b\n]/.test(err.message)
  );
  // Specs without the field, and a null spec, validate nothing here.
  assert.equal(shared.validatePositionalsForSpec(shared.findCommandSpec('update'), ['a', 'b', 'c']), true);
  assert.equal(shared.validatePositionalsForSpec(null, ['a']), true);
  // validateFlagsForSpec checks positionals only when it is handed them.
  assert.equal(shared.validateFlagsForSpec(status, new Set(['--plain'])), true);
  assert.throws(() => shared.validateFlagsForSpec(status, new Set(['--plain']), ['bogus']), /Unexpected argument "bogus"/);
});

test('#436: every no-positional command exits 2 on a stray positional, before it does any work', () => {
  for (const cmd of NO_POSITIONAL_COMMANDS) {
    const res = runHm([cmd, 'bogus-positional']);
    assert.equal(res.status, 2, `hm ${cmd} bogus-positional must exit 2 (got ${res.status}): ${res.stderr}`);
    assert.equal(res.stdout, '', `hm ${cmd} must print nothing on stdout`);
    assert.match(res.stderr, new RegExp(`^Error: Unexpected argument "bogus-positional": \`hm ${cmd}\` takes no positional arguments\\.$`, 'm'));
    assert.match(res.stderr, /^Usage:$/m);
    assert.match(res.stderr, new RegExp(`^Try: Run 'hm ${cmd} --help' for details\\.$`, 'm'));
    assert.match(res.stderr, /^Code: UNEXPECTED_ARG$/m);
  }
});

test('#436: stray positionals are rejected through aliases, with --plain, and as a --json error envelope', () => {
  const plain = runHm(['status', 'bogus-positional', '--plain']);
  assert.equal(plain.status, 2);
  assert.equal(plain.stdout, '');

  const alias = runHm(['eco', 'foo']);
  assert.equal(alias.status, 2);
  assert.match(alias.stderr, /`hm ecosystem` takes no positional arguments/);

  const json = runHm(['desktop', 'foo', '--json']);
  assert.equal(json.status, 2);
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'UNEXPECTED_ARG');
  assert.match(payload.error, /Unexpected argument "foo"/);
});

test('#436: commands that accept positionals, and --help next to a stray positional, still work', () => {
  const help = runHm(['status', 'bogus', '--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /hm status/);

  const topic = runHm(['help', 'status']);
  assert.equal(topic.status, 0, topic.stderr);

  const version = runHm(['version']);
  assert.equal(version.status, 0, version.stderr);

  const config = runHm(['config', 'theme', '--json']);
  assert.notEqual(config.status, 2, `hm config theme must keep its positional: ${config.stderr}${config.stdout}`);

  const discover = runHm(['discover', 'nope-kind']);
  assert.doesNotMatch(discover.stderr, /UNEXPECTED_ARG/, 'discover validates its own positional');

  const install = runHm(['install']);
  assert.equal(install.status, 2);
  assert.match(install.stderr, /^Code: MISSING_ARG$/m);
});

// ---------------------------------------------------------------------------------------------
// #436 — error codes in human-readable errors
// ---------------------------------------------------------------------------------------------

test('#436: formatCliError ends human output with the same code that --json reports', () => {
  const err = new shared.CliError('Nope.', { exitCode: 2, code: 'UNKNOWN_OPTION', hint: "Run 'hm --help'." });
  const human = shared.formatCliError(err, { jsonMode: false, color: false });
  assert.equal(human, "Error: Nope.\nTry: Run 'hm --help'.\nCode: UNKNOWN_OPTION");
  assert.equal(JSON.parse(shared.formatCliError(err, { jsonMode: true })).code, 'UNKNOWN_OPTION');

  const withUsage = new shared.CliError('Missing.', { exitCode: 2, code: 'MISSING_ARG', usage: 'hm x <id>', examples: ['hm x a'], hint: 'h' });
  assert.equal(
    shared.formatCliError(withUsage, { jsonMode: false, color: false }),
    'Error: Missing.\n\nUsage:\n  hm x <id>\n\nExamples:\n  hm x a\n\nTry: h\nCode: MISSING_ARG'
  );

  const noHint = new shared.CliError('Bare.', { code: 'NOT_FOUND' });
  assert.equal(shared.formatCliError(noHint, { jsonMode: false, color: false }), 'Error: Bare.\nCode: NOT_FOUND');

  const colored = shared.formatCliError(err, { jsonMode: false, color: true });
  assert.ok(colored.endsWith('\x1b[90mCode: UNKNOWN_OPTION\x1b[39m'), 'The code line is dim when color is on');
});

test('#436: errors without a code print no Code line, and a hostile code stays on one line', () => {
  assert.equal(shared.formatCliError(new shared.CliError('Plain.'), { jsonMode: false, color: false }), 'Error: Plain.');
  assert.equal(shared.formatCliError(new Error('Generic.'), { jsonMode: false, color: false }), 'Error: Generic.');
  const hostile = new shared.CliError('X.', { code: 'A\nB\x1b[31m' });
  const out = shared.formatCliError(hostile, { jsonMode: false, color: false });
  assert.equal(out.split('\n').length, 2);
  assert.doesNotMatch(out, /\x1b/);
});

test('#436: the CLI prints the code for unknown options and commands, and JSON reports the same value', () => {
  const opt = runHm(['status', '--definitely-not-a-flag']);
  assert.equal(opt.status, 2);
  assert.match(opt.stderr, /^Code: UNKNOWN_OPTION$/m);
  const optJson = runHm(['status', '--definitely-not-a-flag', '--json']);
  assert.equal(JSON.parse(optJson.stdout).code, 'UNKNOWN_OPTION');

  const cmd = runHm(['not-a-real-command-xyz']);
  assert.equal(cmd.status, 2);
  assert.match(cmd.stderr, /^Code: UNKNOWN_COMMAND$/m);
});

test('#436: docs/cli-reference.md documents the Code line and every usage-error code that exists in the source', () => {
  const doc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'cli-reference.md'), 'utf8');
  assert.match(doc, /^### Error codes$/m);
  assert.match(doc, /^Code: UNEXPECTED_ARG$/m);
  const start = doc.indexOf('### Error codes');
  const section = doc.slice(start, doc.indexOf('\n## ', start));
  const documented = new Set([...section.matchAll(/`([A-Z][A-Z0-9_]{2,})`/g)].map((m) => m[1]));

  const srcDir = path.join(REPO_ROOT, 'src');
  const sources = fs
    .readdirSync(srcDir, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith('.js'))
    .map((f) => fs.readFileSync(path.join(srcDir, f), 'utf8'))
    .join('\n');
  const inSource = new Set([...sources.matchAll(/code: '([A-Z][A-Z0-9_]+)'/g)].map((m) => m[1]));
  for (const code of documented) {
    assert.ok(inSource.has(code), `docs/cli-reference.md documents ${code}, which no source file raises`);
  }
  for (const code of ['UNKNOWN_COMMAND', 'UNKNOWN_OPTION', 'UNEXPECTED_ARG', 'MISSING_ARG', 'INVALID_ARG', 'INVALID_OPTION', 'CONFLICTING_OPTIONS', 'NOT_FOUND']) {
    assert.ok(documented.has(code), `docs/cli-reference.md must document ${code}`);
  }
});

// ---------------------------------------------------------------------------------------------
// #436 — package.json "main"
// ---------------------------------------------------------------------------------------------

test('#436: package.json "main" equals exports["."] and resolves to the programmatic API', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.main, './src/api.js');
  assert.equal(pkg.main, pkg.exports['.'].default);
  assert.ok(fs.statSync(path.join(REPO_ROOT, pkg.main)).isFile());
  assert.equal(pkg.bin.hm, 'bin/hm.js', 'The CLI entry stays on "bin"');
  assert.deepEqual(pkg.dependencies, {}, 'Zero runtime dependencies');
  const api = await import('../../src/api.js');
  assert.ok(Object.keys(api).length > 0, 'The main module exports the API');
});

// ---------------------------------------------------------------------------------------------
// #437 — Welcome modal at 60x18
// ---------------------------------------------------------------------------------------------

const LONG_WHATS_NEW = {
  version: '2.10.0',
  date: '2026-12-09',
  items: Array.from({ length: 12 }, (_, i) => ({
    category: i % 2 ? 'Added' : 'Highlights',
    text: `Release note number ${i + 1} with enough words to wrap across several lines inside a narrow modal body.`,
  })),
};

function renderWelcome(mode, cols, bodyRows) {
  const wm = welcome.createWelcomeModalState({ mode, whatsNew: LONG_WHATS_NEW, activeTheme: 'copper-slate', activeIcons: 'auto' });
  const lines = welcome.buildWelcomeModal(wm, cols, bodyRows);
  return { lines, plain: lines.map((l) => stripAnsi(l)) };
}

function withIconMode(mode, fn) {
  const prev = getIconMode();
  setIconMode(mode);
  try {
    return fn();
  } finally {
    setIconMode(prev);
  }
}

function withColor(enabled, fn) {
  setColorEnabled(enabled);
  try {
    return fn();
  } finally {
    setColorEnabled(null);
  }
}

// A keycap is `[Enter]`, or a padded ` Enter ` pill on truecolor terminals (the Windows CI runner).
const keyCapText = (key) => stripAnsi(theme.keyCap(key));

// A 60x18 terminal leaves 15 body rows: 2 header lines and 1 footer line are outside the modal.
const BODY_ROWS_60X18 = 15;
const FOOTER_KEYS = {
  'first-run': (cap) => [cap('Enter'), cap('Esc'), 'Skip', 'change', `${cap('P')} Prefs`],
  'whats-new': (cap) => [cap('Enter'), 'Continue', cap('P'), 'scroll'],
  manual: (cap) => [`${cap('Enter')} Save`, cap('Esc'), 'Close', 'change', `${cap('P')} Prefs`],
};

for (const iconMode of ['unicode', 'ascii']) {
  for (const mode of ['first-run', 'whats-new', 'manual']) for (const color of [false, true]) {
    test(`#437: Welcome modal (${mode}, ${iconMode}, color ${color ? 'on' : 'off'}) fits 60x18 with whole title, intro, and hint rows`, () => {
      withColor(color, () => withIconMode(iconMode, () => {
        const { lines, plain } = renderWelcome(mode, 60, BODY_ROWS_60X18);
        assert.ok(lines.length <= BODY_ROWS_60X18, `modal is ${lines.length} rows, body has ${BODY_ROWS_60X18}`);
        for (const line of lines) {
          assert.ok(visibleLength(line) <= 60, `row wider than 60 columns: ${stripAnsi(line)}`);
        }
        const footer = plain[plain.length - 2];
        for (const token of FOOTER_KEYS[mode](keyCapText)) {
          assert.ok(footer.includes(token), `hint row must show "${token}" whole: ${footer}`);
        }
        const ellipsis = iconMode === 'ascii' ? /\.\.\.|…/ : /…/;
        assert.doesNotMatch(footer, ellipsis, `hint row is clipped: ${footer}`);
        assert.doesNotMatch(plain[0], ellipsis, `title row is clipped: ${plain[0]}`);
        if (mode !== 'whats-new') {
          assert.match(plain[1], /Quick setup/);
          assert.doesNotMatch(plain[1], ellipsis, `intro row is clipped: ${plain[1]}`);
          assert.ok(plain.some((l) => l.includes('View Mode')));
          assert.ok(plain.some((l) => l.includes('Color Theme')));
          assert.ok(plain.some((l) => l.includes('Icon & Border Set')));
        } else {
          const tip = plain[plain.length - 3];
          assert.match(tip, /Tip: mute/);
          assert.doesNotMatch(tip, ellipsis, `tip row is clipped: ${tip}`);
        }
        assert.ok(plain.some((l) => l.includes("What's New in v2.10.0")), 'release notes heading is visible');
        if (iconMode === 'ascii') {
          assert.doesNotMatch(plain.join('\n'), /[^\x00-\x7f]/, 'ASCII mode must stay ASCII');
        }
      }));
    });
  }
}

test('#437: Welcome modal keeps the hint row and setup rows on bodies shorter than 60x18', () => {
  for (const color of [false, true]) withColor(color, () => withIconMode('unicode', () => {
    for (const bodyRows of [8, 9, 10, 11, 12, 13, 14]) {
      for (const mode of ['first-run', 'whats-new', 'manual']) {
        const { lines, plain } = renderWelcome(mode, 60, bodyRows);
        assert.ok(lines.length <= bodyRows, `${mode}@${bodyRows}: ${lines.length} rows`);
        const footer = plain[plain.length - 2];
        assert.ok(footer.includes(keyCapText('Enter')), `${mode}@${bodyRows}: hint row missing: ${footer}`);
        assert.doesNotMatch(footer, /…/, `${mode}@${bodyRows}: hint row clipped: ${footer}`);
        if (mode !== 'whats-new') {
          assert.ok(plain.some((l) => l.includes('Icon & Border Set')), `${mode}@${bodyRows}: setup rows must stay`);
        }
      }
    }
  }));
});

test('#437: Welcome modal keeps the full-length wording when the terminal is wide', () => {
  withColor(false, () => withIconMode('unicode', () => {
    const first = renderWelcome('first-run', 110, 29).plain;
    assert.ok(first[0].includes('First-Run Setup'));
    assert.ok(first[1].includes('Quick setup (live preview - change anytime in [P] Prefs):'));
    assert.ok(first[first.length - 2].includes('[Enter] Get Started  [Esc]/[q] Skip'));
    const whatsNew = renderWelcome('whats-new', 110, 29).plain;
    assert.ok(whatsNew[whatsNew.length - 2].includes('[P] Open Preferences'));
    assert.ok(whatsNew[whatsNew.length - 3].includes("Tip: mute upgrade cards anytime in [P] Prefs -> Show What's New"));
    assert.ok(whatsNew[0].includes('v2.10.0 · 2026-12-09'));
  }));
});

test('#437: Welcome modal reports a scroll range that matches the rows it shows at 60x18', () => {
  withColor(false, () => withIconMode('unicode', () => {
    const wm = welcome.createWelcomeModalState({ mode: 'first-run', whatsNew: LONG_WHATS_NEW });
    wm.tab = 1;
    const meta = { maxScroll: 0 };
    const top = welcome.buildWelcomeModal(wm, 60, BODY_ROWS_60X18, meta).map((l) => stripAnsi(l));
    assert.ok(meta.maxScroll > 0);
    const m = /\(1-(\d+)\/(\d+)\)/.exec(top.join('\n'));
    assert.ok(m, 'scroll tag is shown');
    assert.equal(Number(m[2]) - Number(m[1]), meta.maxScroll);
    wm.scroll = meta.maxScroll;
    const bottom = welcome.buildWelcomeModal(wm, 60, BODY_ROWS_60X18, meta).map((l) => stripAnsi(l));
    assert.ok(bottom.join('\n').includes(`-${m[2]}/${m[2]})`), 'the last note is reachable');
    assert.ok(bottom[bottom.length - 2].includes('[Enter]'), 'hint row stays while scrolled');
  }));
});

// ---------------------------------------------------------------------------------------------
// #437 — Ctrl+Z / SIGTSTP / SIGCONT
// ---------------------------------------------------------------------------------------------

test('#437: isSuspendKey matches Ctrl+Z only', () => {
  assert.equal(input.isSuspendKey({ ctrl: true, name: 'z' }, '\x1a'), true);
  assert.equal(input.isSuspendKey(undefined, '\x1a'), true);
  assert.equal(input.isSuspendKey({ ctrl: true, name: 'z' }, undefined), true);
  assert.equal(input.isSuspendKey({ name: 'z' }, 'z'), false);
  assert.equal(input.isSuspendKey({ ctrl: true, meta: true, name: 'z' }, undefined), false);
  assert.equal(input.isSuspendKey({ ctrl: true, name: 'c' }, '\x03'), false);
});

function makeSuspender(overrides = {}) {
  const target = new EventEmitter();
  const events = [];
  const suspender = input.createJobControlSuspender({
    target,
    platform: 'linux',
    killFn: (pid, sig) => events.push(`kill:${pid}:${sig}:tstp-listeners=${target.listenerCount('SIGTSTP')}`),
    onSuspend: () => events.push('suspend'),
    onResume: () => events.push('resume'),
    onContinue: () => events.push('continue'),
    fallbackMs: 10_000,
    ...overrides,
  });
  return { target, events, suspender };
}

test('#437: suspender restores the terminal, raises SIGTSTP for the process group, and resumes on SIGCONT', () => {
  const { target, events, suspender } = makeSuspender();
  try {
    assert.equal(suspender.supported, true);
    assert.equal(target.listenerCount('SIGTSTP'), 1);
    assert.equal(target.listenerCount('SIGCONT'), 1);

    assert.equal(suspender.suspend(), true);
    assert.equal(suspender.isSuspended(), true);
    // The terminal is restored before the stop, and our SIGTSTP listener is off so the default action applies.
    assert.deepEqual(events, ['suspend', 'kill:0:SIGTSTP:tstp-listeners=0']);
    assert.equal(suspender.suspend(), false, 'A second request while suspended does nothing');
    assert.equal(events.length, 2);

    target.emit('SIGCONT');
    assert.deepEqual(events.slice(2), ['resume']);
    assert.equal(suspender.isSuspended(), false);
    assert.equal(target.listenerCount('SIGTSTP'), 1, 'The SIGTSTP listener is back after resume');

    target.emit('SIGCONT');
    assert.deepEqual(events.slice(3), ['continue'], 'SIGCONT without a suspend asks for a repaint only');
  } finally {
    suspender.dispose();
  }
  assert.equal(target.listenerCount('SIGTSTP'), 0);
  assert.equal(target.listenerCount('SIGCONT'), 0);
});

test('#437: an external SIGTSTP takes the same suspend path', () => {
  const { target, events, suspender } = makeSuspender();
  try {
    target.emit('SIGTSTP');
    assert.deepEqual(events, ['suspend', 'kill:0:SIGTSTP:tstp-listeners=0']);
    target.emit('SIGCONT');
    assert.deepEqual(events.slice(2), ['resume']);
    // A second cycle works the same way.
    target.emit('SIGTSTP');
    target.emit('SIGCONT');
    assert.deepEqual(events.slice(3), ['suspend', 'kill:0:SIGTSTP:tstp-listeners=0', 'resume']);
  } finally {
    suspender.dispose();
  }
});

test('#437: suspender resumes by itself when the stop never happens (orphaned process group) or kill throws', async () => {
  const ignored = makeSuspender({ fallbackMs: 20 });
  try {
    ignored.suspender.suspend();
    assert.equal(ignored.suspender.isSuspended(), true);
    assert.equal(await waitFor(() => ignored.events.includes('resume'), 2000), true, 'fallback timer must resume');
    assert.equal(ignored.suspender.isSuspended(), false);
    ignored.target.emit('SIGCONT');
    assert.equal(ignored.events.filter((e) => e === 'resume').length, 1, 'resume runs once');
  } finally {
    ignored.suspender.dispose();
  }

  const events = [];
  const throwing = makeSuspender({
    killFn: () => {
      throw new Error('EPERM');
    },
    onSuspend: () => events.push('suspend'),
    onResume: () => events.push('resume'),
  });
  try {
    assert.equal(throwing.suspender.suspend(), true);
    assert.deepEqual(events, ['suspend', 'resume']);
    assert.equal(throwing.suspender.isSuspended(), false);
  } finally {
    throwing.suspender.dispose();
  }
});

test('#437: suspender is inert on Windows and without a kill function, and dispose() cancels a pending resume', async () => {
  const win = makeSuspender({ platform: 'win32' });
  assert.equal(win.suspender.supported, false);
  assert.equal(win.suspender.suspend(), false);
  assert.equal(win.target.listenerCount('SIGTSTP'), 0);
  assert.equal(win.target.listenerCount('SIGCONT'), 0);
  assert.deepEqual(win.events, []);
  win.suspender.dispose();

  const noKill = makeSuspender({ killFn: null });
  assert.equal(noKill.suspender.supported, false);
  assert.equal(noKill.suspender.suspend(), false);
  assert.equal(noKill.target.listenerCount('SIGTSTP'), 0);
  noKill.suspender.dispose();

  const disposed = makeSuspender({ fallbackMs: 15 });
  disposed.suspender.suspend();
  disposed.suspender.dispose();
  disposed.target.emit('SIGCONT');
  await flush(60);
  assert.deepEqual(disposed.events.filter((e) => e === 'resume' || e === 'continue'), []);
  assert.equal(disposed.suspender.suspend(), false);
});

test('#437: a throwing onSuspend or onResume does not wedge the suspender', () => {
  const { target, suspender } = makeSuspender({
    onSuspend: () => {
      throw new Error('EIO');
    },
    onResume: () => {
      throw new Error('EIO');
    },
  });
  try {
    assert.equal(suspender.suspend(), true);
    target.emit('SIGCONT');
    assert.equal(suspender.isSuspended(), false);
    assert.equal(suspender.suspend(), true, 'A later suspend still works');
    target.emit('SIGCONT');
  } finally {
    suspender.dispose();
  }
});

function createMockTty({ cols = 110, rows = 32 } = {}) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.rawModeHistory = [];
  stdin.setRawMode = (flag) => {
    stdin.rawModeHistory.push(Boolean(flag));
    return stdin;
  };
  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = cols;
  stdout.rows = rows;
  stdout.chunks = [];
  const origWrite = stdout.write.bind(stdout);
  stdout.write = (chunk, ...rest) => {
    stdout.chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return origWrite(chunk, ...rest);
  };
  stdout.resume();
  const signalTarget = new EventEmitter();
  const exitCodes = [];
  return { stdin, stdout, signalTarget, exitCodes, exitFn: (code) => exitCodes.push(code) };
}

async function startTui(tty, extra = {}) {
  return runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget: tty.signalTarget,
    exitFn: tty.exitFn,
    env: { HM_NO_WELCOME: '1' },
    escapeCodeTimeout: 10,
    skipInitialRefresh: true,
    inventoryCache: false,
    ...extra,
  });
}

test('#437: Ctrl+Z in the main TUI leaves raw/alt-screen mode, stops, and SIGCONT re-enters and repaints', { skip: IS_WIN }, async () => {
  const tty = createMockTty();
  const kills = [];
  let ctl;
  try {
    ctl = await startTui(tty, {
      suspendKillFn: (pid, sig) => {
        // Snapshot what the terminal saw at the moment hm stops.
        kills.push({ pid, sig, raw: tty.stdin.rawModeHistory.at(-1), out: tty.stdout.chunks.join('') });
      },
    });
    assert.equal(tty.stdin.rawModeHistory.at(-1), true, 'TUI starts in raw mode');
    assert.ok(tty.stdout.chunks.join('').includes('\x1b[?1049h'), 'TUI starts in the alternate screen');
    assert.equal(ctl.state.mouseEnabled, true, 'fixture expects mouse reporting on');
    const resizeListeners = tty.stdout.listenerCount('resize');

    tty.stdout.chunks.length = 0;
    tty.stdin.write('\x1a');
    assert.equal(await waitFor(() => kills.length === 1), true, 'Ctrl+Z must raise SIGTSTP');

    const stop = kills[0];
    assert.equal(stop.sig, 'SIGTSTP');
    assert.equal(stop.pid, 0, 'The whole foreground process group stops, as with a cooked-mode Ctrl+Z');
    assert.equal(stop.raw, false, 'Raw mode is off before the stop');
    assert.ok(stop.out.includes('\x1b[?1049l'), 'Alternate screen is left before the stop');
    assert.ok(stop.out.includes('\x1b[?25h'), 'Cursor is shown before the stop');
    assert.ok(stop.out.includes('\x1b[?1000l') && stop.out.includes('\x1b[?1006l'), 'Mouse reporting is off before the stop');
    assert.ok(stop.out.includes('\x1b[?2004l'), 'Bracketed paste is off before the stop');
    assert.equal(tty.stdout.listenerCount('resize'), resizeListeners - 1, 'No resize repaint while stopped');
    assert.equal(tty.stdin.isPaused(), true, 'stdin is paused while stopped');

    // Nothing paints while hm is stopped, including a resize of the shell's terminal.
    tty.stdout.chunks.length = 0;
    ctl.render();
    tty.stdout.emit('resize');
    await flush(30);
    assert.equal(tty.stdout.chunks.join(''), '', 'A suspended TUI must not write to the shell');

    // `fg`: the shell sends SIGCONT.
    tty.signalTarget.emit('SIGCONT');
    const resumed = tty.stdout.chunks.join('');
    assert.equal(tty.stdin.rawModeHistory.at(-1), true, 'Raw mode is back after SIGCONT');
    assert.ok(resumed.includes('\x1b[?1049h'), 'Alternate screen is re-entered');
    assert.ok(resumed.includes('\x1b[?25l'), 'Cursor is hidden again');
    assert.ok(resumed.includes('\x1b[?2004h'), 'Bracketed paste is back on');
    assert.ok(resumed.includes('\x1b[?1000h') && resumed.includes('\x1b[?1006h'), 'Mouse reporting is back on');
    assert.ok(resumed.indexOf('\x1b[?1049h') < resumed.lastIndexOf('Installed'), 'The frame is repainted after re-entering');
    assert.ok(stripAnsi(resumed).includes('Installed'), 'The repaint shows the TUI');
    assert.equal(tty.stdout.listenerCount('resize'), resizeListeners, 'Resize handling is back, once');
    assert.equal(tty.stdin.isPaused(), false, 'stdin is read again');
    assert.deepEqual(tty.exitCodes, [], 'Suspend and resume never exit');

    // Keys work again, and a second Ctrl+Z cycle behaves the same.
    tty.stdin.write('?');
    assert.equal(await waitFor(() => ctl.state.showHelp === true), true, 'Keys reach the TUI after resume');
    tty.stdin.write('?');
    await waitFor(() => ctl.state.showHelp === false);
    tty.stdin.write('\x1a');
    assert.equal(await waitFor(() => kills.length === 2), true, 'A second Ctrl+Z suspends again');
    assert.equal(tty.stdin.rawModeHistory.at(-1), false);
    tty.signalTarget.emit('SIGCONT');
    assert.equal(tty.stdin.rawModeHistory.at(-1), true);
  } finally {
    ctl?.exitAltScreen?.();
  }
  assert.equal(tty.signalTarget.listenerCount('SIGTSTP'), 0, 'exit detaches SIGTSTP');
  assert.equal(tty.signalTarget.listenerCount('SIGCONT'), 0, 'exit detaches SIGCONT');
});

test('#437: an external SIGTSTP restores the terminal, and SIGCONT with no suspend re-asserts raw mode and repaints', { skip: IS_WIN }, async () => {
  const tty = createMockTty();
  const kills = [];
  let ctl;
  try {
    ctl = await startTui(tty, { suspendKillFn: (pid, sig) => kills.push(sig) });
    tty.stdout.chunks.length = 0;
    tty.signalTarget.emit('SIGTSTP');
    assert.deepEqual(kills, ['SIGTSTP']);
    assert.equal(tty.stdin.rawModeHistory.at(-1), false);
    assert.ok(tty.stdout.chunks.join('').includes('\x1b[?1049l'));
    tty.signalTarget.emit('SIGCONT');
    assert.equal(tty.stdin.rawModeHistory.at(-1), true);

    // `kill -STOP` then `kill -CONT`: hm never saw the stop, so SIGCONT must rebuild the screen.
    tty.stdout.chunks.length = 0;
    const before = tty.stdin.rawModeHistory.length;
    tty.signalTarget.emit('SIGCONT');
    assert.deepEqual(tty.stdin.rawModeHistory.slice(before), [false, true], 'Raw mode is cycled so termios is set again');
    const out = tty.stdout.chunks.join('');
    assert.ok(out.includes('\x1b[?1049h'));
    assert.ok(stripAnsi(out).includes('Installed'));
    assert.deepEqual(kills, ['SIGTSTP'], 'A bare SIGCONT never stops hm');
  } finally {
    ctl?.exitAltScreen?.();
  }
});

test('#437: SIGTERM while suspended exits once and restores the terminal state', { skip: IS_WIN }, async () => {
  const tty = createMockTty();
  let ctl;
  try {
    ctl = await startTui(tty, { suspendKillFn: () => {} });
    tty.stdin.write('\x1a');
    assert.equal(await waitFor(() => tty.stdin.rawModeHistory.at(-1) === false), true);
    tty.signalTarget.emit('SIGTERM');
    assert.equal(await waitFor(() => tty.exitCodes.length === 1), true, 'SIGTERM must exit');
    assert.equal(tty.exitCodes[0], 143);
    assert.equal(tty.stdin.rawModeHistory.at(-1), false, 'Raw mode stays off');
    // A late SIGCONT (the shell continuing a dying job) must not re-enter the alternate screen.
    tty.stdout.chunks.length = 0;
    tty.signalTarget.emit('SIGCONT');
    await flush(30);
    assert.equal(tty.stdout.chunks.join('').includes('\x1b[?1049h'), false);
    assert.equal(tty.signalTarget.listenerCount('SIGCONT'), 0);
  } finally {
    ctl?.exitAltScreen?.();
  }
});

test('#437: Ctrl+Z does nothing without job control (no kill function, non-TTY stdin, or Windows-style target)', async () => {
  // A custom signal target with no suspendKillFn: hm cannot stop a process, so the key passes through.
  const tty = createMockTty();
  let ctl;
  try {
    ctl = await startTui(tty);
    assert.equal(tty.signalTarget.listenerCount('SIGTSTP'), 0);
    const rawBefore = tty.stdin.rawModeHistory.length;
    tty.stdout.chunks.length = 0;
    tty.stdin.write('\x1a');
    await flush(60);
    assert.equal(tty.stdin.rawModeHistory.length, rawBefore, 'Raw mode is untouched');
    assert.equal(tty.stdout.chunks.join('').includes('\x1b[?1049l'), false, 'Alternate screen is kept');
    assert.deepEqual(tty.exitCodes, []);
  } finally {
    ctl?.exitAltScreen?.();
  }

  const pipe = createMockTty();
  pipe.stdin.isTTY = false;
  const kills = [];
  let ctl2;
  try {
    ctl2 = await startTui(pipe, { suspendKillFn: (pid, sig) => kills.push(sig) });
    pipe.stdin.write('\x1a');
    await flush(60);
    assert.deepEqual(kills, [], 'Ctrl+Z bytes on a non-TTY stdin never stop hm');
  } finally {
    ctl2?.exitAltScreen?.();
  }
});
