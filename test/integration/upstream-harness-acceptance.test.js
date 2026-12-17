import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ACCEPTANCE_HARNESSES,
  ACCEPTANCE_HARNESS_IDS,
  evaluateListing,
  parseAcceptanceArgs,
  parseClaudeMcpList,
  parseCodexMcpListJson,
  parseGeminiMcpList,
  parseOpencodeMcpList,
  renderSummaryMarkdown,
  resolvePackageLaunch,
  vettedPostinstall,
} from '../../scripts/lib/upstream-acceptance-core.mjs';
import { rmTemp } from '../helpers/rm-temp.js';
import { installHarnesses, mcpSectionDigest } from '../../scripts/upstream-harness-acceptance.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'upstream-harness-acceptance.mjs');
const IS_WIN = process.platform === 'win32';
const tmp = (prefix) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

const missing = { code: 1, stderr: 'npm error code E404\r\nnpm error 404 Not Found - GET https://registry.npmjs.org/example\r\nnpm error 404\r\nnpm error 404 Note that you can also install from a' };

async function simulateInstall(results, runtime = 1000) {
  const sb = { root: '/sandbox', harnessPrefix: '/sandbox/prefix', work: '/sandbox/work', env: { base: {} } };
  const calls = [];
  const pauses = [];
  const pkgs = ACCEPTANCE_HARNESSES.map((h) => h.pkg + '@latest');
  let clock = 0;
  const result = await installHarnesses(sb, { command: 'node', prefixArgs: ['npm-cli.js'] }, pkgs, {
    now: () => clock,
    wait(ms) { pauses.push(ms); clock += ms; },
    execute(command, args, opts) {
      assert.equal(command, 'node');
      assert.equal(opts.env, sb.env.base);
      assert.equal(opts.cwd, sb.work);
      assert.deepEqual(args, ['npm-cli.js', 'install', '-g', '--prefix', sb.harnessPrefix, '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error', ...(calls.length ? ['--prefer-online'] : []), ...pkgs]);
      calls.push(opts.timeoutMs);
      clock += runtime;
      return results[calls.length - 1];
    },
  });
  return { result, calls, pauses };
}

test('#1241: live npm install refreshes metadata after a missing tarball or version within one timeout budget', async () => {
  for (const failure of [missing, { code: 1, stderr: 'npm error code ETARGET\nnpm error notarget No matching version found' }]) {
    const { result, calls, pauses } = await simulateInstall([failure, { code: 0 }]);
    assert.equal(result.ok, true);
    assert.deepEqual(calls, [600_000, 589_000]);
    assert.deepEqual(pauses, [10_000]);
  }
});

test('#1241: a persistent registry 404 fails with the package diagnostic after two retries', async () => {
  const { result, calls, pauses } = await simulateInstall([missing, missing, missing]);
  assert.equal(result.ok, false);
  assert.equal(result.detail, 'exit 1; npm E404: example');
  assert.deepEqual(calls, [600_000, 589_000, 558_000]);
  assert.deepEqual(pauses, [10_000, 30_000]);
});

test('#1206: persistent npm E404 only reports public package paths', async () => {
  for (const [url, expected] of [
    ['https://registry.npmjs.org/@scope%2fcli/-/cli.tgz?private=value', '@scope%2fcli/-/cli.tgz'],
    ['https://example.org/private', 'package not found'],
  ]) {
    const failure = { ...missing, stderr: missing.stderr.replace('https://registry.npmjs.org/example', url) };
    const { result } = await simulateInstall([missing, missing, failure]);
    assert.equal(result.detail, 'exit 1; npm E404: ' + expected);
  }
  assert.deepEqual((await simulateInstall([{ code: 0 }])).calls, [600_000]);
});

test('#1241: npm install stops on other errors, timeout, or insufficient budget', async () => {
  for (const [failure, runtime] of [[{ code: 1, stderr: 'npm error code EACCES' }, 1], [{ code: 1, stderr: 'npm error code E401' }, 1], [{ ...missing, timedOut: true }, 1], [missing, 590_000]]) {
    const { result, calls, pauses } = await simulateInstall([failure], runtime);
    assert.equal(result.ok, false);
    assert.deepEqual(calls, [600_000]);
    assert.deepEqual(pauses, []);
  }
});

// Output captured from the real CLIs in a sandbox (paths replaced).
const CLAUDE_OK = `Checking MCP server health…

keep-me: node keep.js - ✓ Connected
hm-acc-stdio: node fixture-server.js --flag - ⏸ Pending approval (run \`claude\` to approve)
hm-acc-http: http://127.0.0.1:9/hm-acceptance (HTTP) - ✘ Failed to connect — ECONNREFUSED: Unable to connect. Is the computer able to access the url?

MCP config diagnostics ⚠

For help configuring MCP servers, see: https://code.claude.com/docs/en/mcp

[Has warnings] Project config (shared via .mcp.json)
Location: /tmp/sandbox/work/.mcp.json
 └ [Warning] [hm-acc-stdio] mcpServers.hm-acc-stdio: Missing environment variables: HM_ACC_TOKEN
`;
const CLAUDE_SKIPPED = `No MCP servers configured. Use \`claude mcp add\` to add a server.

MCP config diagnostics ⚠

[Has warnings] Project config (shared via .mcp.json)
Location: /tmp/sandbox/work/.mcp.json
 └ [Warning] [bad] mcpServers.bad: Skipped — invalid MCP server config for "bad": command: expected string, received number
`;
const CODEX_JSON = JSON.stringify(
  [
    { name: 'hm-acc-http', enabled: true, transport: { type: 'streamable_http', url: 'http://127.0.0.1:9/hm-acceptance', bearer_token_env_var: 'HM_ACC_TOKEN' } },
    { name: 'hm-acc-stdio', enabled: true, transport: { type: 'stdio', command: 'node', args: ['fixture-server.js', '--flag'], env: { HM_ACC_MODE: 'acceptance' }, env_vars: ['HM_ACC_TOKEN'] } },
  ],
  null,
  2
);
const CODEX_TOML_ERROR = `Error: failed to load bootstrap configuration

Caused by:
    0: /tmp/sandbox/home/.codex/config.toml:2:21: missing escaped value
    1: TOML parse error at line 2, column 21
`;
const GEMINI_OK = `Warning: MCP servers are configured but disabled because this folder is untrusted.
User-level servers are also suppressed in untrusted folders to prevent accidental side-effects.

Configured MCP servers:

○ keep-me: node keep.js (stdio) - Disabled
✓ hm-acc-http: http://127.0.0.1:9/hm-acceptance (http) - Connected
`;
const GEMINI_INVALID = `Invalid configuration in /tmp/sandbox/home/.gemini/settings.json:

Error in: mcpServers.bad.command
    Expected string, received number

Configured MCP servers:

○ bad: 42  (stdio) - Disabled
`;
const OPENCODE_OK = `\x1b[0m
┌  MCP Servers
│
●  ✗ hm-acc-stdio \x1b[90mfailed
│      MCP error -32000: Connection closed
│      \x1b[90mnode fixture-server.js --flag
│
●  ✓ hm-acc-http \x1b[90mconnected
│      http://127.0.0.1:9/hm-acceptance
│
└  2 server(s)
`;
// Windows CI: clack's ASCII fallback glyphs.
const OPENCODE_WIN = `T  MCP Servers\r\n|\r\n•  ✗ keep-me failed\r\n|      MCP error -32000: Connection closed\r\n|      node keep.js\r\n|\r\n•  ✗ hm-acc-http failed\r\n|      SSE error: ECONNREFUSED\r\n|      http://127.0.0.1:9/hm-acceptance\r\n|\r\n—  2 server(s)\r\n`;
const OPENCODE_INVALID = `Error: Configuration is invalid at /tmp/sandbox/home/.config/opencode/opencode.json
↳ Expected array, got "node x.js" mcp.bad.command
`;

test('#650: the harness table names the four harnesses and their non-interactive list commands', () => {
  assert.deepEqual(ACCEPTANCE_HARNESS_IDS, ['claude', 'codex', 'gemini', 'opencode']);
  const cmd = Object.fromEntries(ACCEPTANCE_HARNESSES.map((h) => [h.id, `${h.bin} ${h.listArgs.join(' ')}`]));
  assert.deepEqual(cmd, { claude: 'claude mcp list', codex: 'codex mcp list --json', gemini: 'gemini mcp list', opencode: 'opencode mcp list' });
  assert.ok(Object.isFrozen(ACCEPTANCE_HARNESSES) && ACCEPTANCE_HARNESSES.every((h) => Object.isFrozen(h)));
});

test('#650: claude parser reads server lines, ignores the help URL, and flags skipped configs', () => {
  const ok = parseClaudeMcpList(CLAUDE_OK);
  assert.deepEqual([...ok.servers.keys()], ['keep-me', 'hm-acc-stdio', 'hm-acc-http']);
  assert.match(ok.servers.get('hm-acc-http'), /^http:\/\/127\.0\.0\.1:9\/hm-acceptance \(HTTP\) - /);
  assert.deepEqual(ok.errors, [], 'a missing-env warning is not a rejection');
  const bad = parseClaudeMcpList(CLAUDE_SKIPPED);
  assert.equal(bad.servers.size, 0);
  assert.equal(bad.errors.length, 1);
  assert.match(bad.errors[0], /Skipped/);
  // Windows consoles: CRLF line ends and colour codes.
  const crlf = parseClaudeMcpList(`\x1b[32mkeep-me\x1b[0m: node keep.js - ✓ Connected\r\n`);
  assert.deepEqual([...crlf.servers.keys()], ['keep-me']);
});

test('#650: codex parser reads the JSON array after stderr noise and rejects non-JSON', () => {
  const ok = parseCodexMcpListJson(`WARNING: proceeding\n${CODEX_JSON}\n`);
  assert.deepEqual([...ok.servers.keys()], ['hm-acc-http', 'hm-acc-stdio']);
  assert.ok(ok.servers.get('hm-acc-stdio').includes('"env_vars":["HM_ACC_TOKEN"]'));
  assert.deepEqual(parseCodexMcpListJson('[]').errors, []);
  for (const bad of ['', '{"name":"x"}', '[{"name":', 'not json']) assert.equal(parseCodexMcpListJson(bad).errors.length, 1, bad);
  assert.equal(parseCodexMcpListJson('[{"x":1},null,{"name":"ok"}]').servers.size, 1);
});

test('#650: gemini parser reads only the list block and flags invalid-configuration lines', () => {
  const ok = parseGeminiMcpList(GEMINI_OK);
  assert.deepEqual([...ok.servers.keys()], ['keep-me', 'hm-acc-http']);
  assert.deepEqual(ok.errors, []);
  const bad = parseGeminiMcpList(GEMINI_INVALID);
  assert.ok(bad.errors.some((e) => e.startsWith('Invalid configuration in')));
  assert.ok(bad.errors.some((e) => e.startsWith('Error in:')));
  assert.equal(parseGeminiMcpList('No MCP servers configured.\n').servers.size, 0);
});

test('#650: opencode parser strips ANSI, joins detail lines, and flags an invalid config', () => {
  const ok = parseOpencodeMcpList(OPENCODE_OK);
  assert.deepEqual([...ok.servers.keys()], ['hm-acc-stdio', 'hm-acc-http']);
  assert.match(ok.servers.get('hm-acc-stdio'), /node fixture-server\.js --flag/);
  assert.match(ok.servers.get('hm-acc-http'), /http:\/\/127\.0\.0\.1:9\/hm-acceptance/);
  assert.ok(!ok.servers.get('hm-acc-stdio').includes('\x1b'));
  assert.equal(parseOpencodeMcpList(OPENCODE_INVALID).errors.length, 1);
  const win = parseOpencodeMcpList(OPENCODE_WIN);
  assert.deepEqual([...win.servers.keys()], ['keep-me', 'hm-acc-http']);
  assert.match(win.servers.get('keep-me'), /node keep\.js/);
  assert.match(win.servers.get('hm-acc-http'), /hm-acceptance/);
  assert.ok(!win.servers.has('MCP'), 'the ASCII start line is not a server');
  assert.deepEqual(win.errors, []);
});

test('#650: evaluateListing gives ok, dropped, mismatched, rejected, login-required, and timeout verdicts', () => {
  const want = [{ name: 'keep-me', match: ['keep.js'] }, { name: 'hm-acc-http', match: ['hm-acceptance'] }];
  const res = (stdout, extra = {}) => ({ code: 0, stdout, stderr: '', ...extra });
  const ok = evaluateListing(res(GEMINI_OK), 'gemini-text', want);
  assert.deepEqual([ok.status, ok.ok, ok.worksWithoutLogin], ['ok', true, true]);
  // Gemini prints its list on stderr.
  assert.equal(evaluateListing({ code: 0, stdout: '', stderr: GEMINI_OK }, 'gemini-text', want).status, 'ok');
  const dropped = evaluateListing(res(GEMINI_OK), 'gemini-text', [...want, { name: 'context7' }]);
  assert.deepEqual([dropped.status, dropped.missing], ['dropped', ['context7']]);
  const changed = evaluateListing(res(GEMINI_OK), 'gemini-text', [{ name: 'keep-me', match: ['keep.js', '--flag'] }]);
  assert.deepEqual(changed.mismatched, [{ name: 'keep-me', missing: ['--flag'] }]);
  assert.equal(changed.status, 'mismatched');
  assert.equal(evaluateListing(res(GEMINI_INVALID), 'gemini-text', []).status, 'rejected');
  assert.equal(evaluateListing(res(CLAUDE_SKIPPED), 'claude-text', []).status, 'rejected');
  const codexBad = evaluateListing({ code: 1, stdout: '', stderr: CODEX_TOML_ERROR }, 'codex-json', []);
  assert.deepEqual([codexBad.status, codexBad.worksWithoutLogin], ['rejected', true]);
  assert.ok(codexBad.errors.some((e) => /TOML parse error|failed to load/.test(e)));
  assert.equal(evaluateListing({ code: 1, stdout: OPENCODE_INVALID, stderr: '' }, 'opencode-text', []).status, 'rejected');
  for (const msg of ['Not logged in · Please run /login', 'Error: please log in first', 'Run `codex login` to continue', 'Authentication required', 'API key is missing']) {
    const v = evaluateListing({ code: 1, stdout: '', stderr: msg }, 'claude-text', []);
    assert.deepEqual([v.status, v.worksWithoutLogin], ['login-required', false], msg);
  }
  // A login word in a successful listing is not a failure.
  assert.equal(evaluateListing(res('auth-server: node unauthorized.js - ✓ Connected\n'), 'claude-text', [{ name: 'auth-server' }]).status, 'ok');
  const slow = evaluateListing({ code: null, stdout: '', stderr: '', timedOut: true }, 'claude-text', []);
  assert.deepEqual([slow.status, slow.ok], ['timeout', false]);
  assert.throws(() => evaluateListing(res(''), 'nope', []), /unknown listing format/);
});

test('#650: argument parsing picks one harness source and validates every value', () => {
  const def = parseAcceptanceArgs([]);
  assert.equal(def.ok, true);
  assert.deepEqual([def.source, def.only, def.keep, def.report], ['install', ACCEPTANCE_HARNESS_IDS, false, null]);
  const p = parseAcceptanceArgs(['--harness-prefix', '/x', '--only=Gemini, codex,gemini', '--report=r.json', '--summary', 's.md', '--root', '/r', '--keep']);
  assert.deepEqual(p.ok && [p.source, p.prefix, p.only, p.report, p.summary, p.root, p.keep], ['prefix', '/x', ['codex', 'gemini'], 'r.json', 's.md', '/r', true]);
  assert.equal(parseAcceptanceArgs(['--from-path']).ok && parseAcceptanceArgs(['--from-path']).source, 'path');
  assert.equal(parseAcceptanceArgs(['-h']).ok && parseAcceptanceArgs(['-h']).help, true);
  for (const bad of [['--install', '--from-path'], ['--install', '--harness-prefix', '/x'], ['--only', 'cursor'], ['--only', ','], ['--only'], ['--report', '--keep'], ['--root='], ['--report', 'a\0b'], ['--keep=1'], ['--bogus'], ['extra']]) {
    const r = parseAcceptanceArgs(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
  }
});

test('#650: --help and a usage error exit 0 and 2 without touching the network', async () => {
  const help = await runScript(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--harness-prefix <dir>/);
  const bad = await runScript(['--only', 'cursor']);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /--only takes claude, codex, gemini, opencode/);
});

test('#650: resolvePackageLaunch runs Node bins under Node, native bins directly, and refuses escapes', (t) => {
  const dir = tmp('hm-650-launch-');
  t.after(() => rmTemp(dir));
  const pkg = (name, bin, files) => {
    const p = path.join(dir, name);
    fs.mkdirSync(path.join(p, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(p, 'package.json'), JSON.stringify({ name, bin }));
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(p, f), text);
    return p;
  };
  const js = resolvePackageLaunch(pkg('js', { tool: 'bin/tool.js' }, { 'bin/tool.js': '' }), 'tool');
  assert.deepEqual(js.ok && [js.command, path.basename(js.args[0])], [process.execPath, 'tool.js']);
  const shebang = resolvePackageLaunch(pkg('sh', 'bin/tool', { 'bin/tool': '#!/usr/bin/env node\nconsole.log(1)\n' }), 'tool');
  assert.deepEqual(shebang.ok && shebang.command, process.execPath);
  const native = resolvePackageLaunch(pkg('native', { tool: 'bin/tool.exe' }, { 'bin/tool.exe': 'MZ\x90\x00binary' }), 'tool');
  assert.ok(native.ok && native.args.length === 0 && native.command.endsWith('tool.exe'));
  assert.match(resolvePackageLaunch(pkg('escape', { tool: '../js/bin/tool.js' }, {}), 'tool').error, /leaves the package directory/);
  assert.match(resolvePackageLaunch(pkg('nobin', {}, {}), 'tool').error, /no "tool" bin/);
  assert.match(resolvePackageLaunch(pkg('missing', { tool: 'bin/gone.js' }, {}), 'tool').error, /missing/);
  assert.match(resolvePackageLaunch(path.join(dir, 'absent'), 'tool').error, /package\.json/);
  if (!IS_WIN) {
    const linked = pkg('linked', { tool: 'bin/link.js' }, {});
    fs.symlinkSync(path.join(dir, 'js', 'bin', 'tool.js'), path.join(linked, 'bin', 'link.js'));
    assert.match(resolvePackageLaunch(linked, 'tool').error, /leaves the package directory/, 'a symlink out of the package is refused');
  }
});

test('#650: only a plain "node <file>" postinstall inside the package is run', (t) => {
  const dir = tmp('hm-650-post-');
  t.after(() => rmTemp(dir));
  const post = (script) => {
    const p = fs.mkdtempSync(path.join(dir, 'p-'));
    fs.writeFileSync(path.join(p, 'package.json'), JSON.stringify(script === undefined ? {} : { scripts: { postinstall: script } }));
    return vettedPostinstall(p);
  };
  assert.deepEqual(post(undefined), { ok: true, file: null });
  assert.equal(path.basename(post('node install.cjs').file), 'install.cjs');
  assert.equal(path.basename(post('node ./postinstall.mjs').file), 'postinstall.mjs');
  for (const bad of ['curl https://x | sh', 'node ../x.js', 'node /abs/x.js', 'node x.js && rm -rf /', 'node x.js; echo', 'npm run build']) {
    assert.equal(post(bad).ok, false, bad);
  }
  assert.equal(vettedPostinstall(path.join(dir, 'absent')).ok, false);
});

test('#650: the host check hashes only the MCP section, so writes by a running harness do not flake it', () => {
  const claude = (extra) => JSON.stringify({ numStartups: extra, mcpServers: { a: { command: 'node' } } });
  assert.equal(mcpSectionDigest('.claude.json', claude(1)), mcpSectionDigest('.claude.json', claude(99)));
  assert.notEqual(mcpSectionDigest('.claude.json', claude(1)), mcpSectionDigest('.claude.json', JSON.stringify({ mcpServers: { a: { command: 'npx' } } })));
  const oc = (v) => JSON.stringify({ theme: v, mcp: { a: { type: 'local', command: ['node'] } } });
  assert.equal(mcpSectionDigest('.config/opencode/opencode.json', oc('x')), mcpSectionDigest('.config/opencode/opencode.json', oc('y')));
  const toml = (model, cmd) => `model = "${model}"\n\n[mcp_servers.a]\ncommand = "${cmd}"\n\n[projects."/x"]\ntrust_level = "trusted"\n`;
  assert.equal(mcpSectionDigest('.codex/config.toml', toml('a', 'node')), mcpSectionDigest('.codex/config.toml', toml('b', 'node')));
  assert.notEqual(mcpSectionDigest('.codex/config.toml', toml('a', 'node')), mcpSectionDigest('.codex/config.toml', toml('a', 'npx')));
  assert.notEqual(mcpSectionDigest('.codex/config.toml', toml('a', 'node')), mcpSectionDigest('.codex/config.toml', toml('a', 'node').replace('[mcp_servers.a]', '[mcp_servers.a]\nargs = []')));
  assert.equal(mcpSectionDigest('.claude.json', null), 'absent');
  assert.notEqual(mcpSectionDigest('.claude.json', '{broken'), mcpSectionDigest('.claude.json', '{broken2'), 'an unparseable file is hashed whole');
});

test('#650: the Markdown summary escapes table cells and lists failed checks', () => {
  const md = renderSummaryMarkdown({
    ok: false,
    platform: 'linux-x64',
    failures: ['verify: gemini dropped'],
    harnesses: [
      { id: 'gemini', version: '1|2', listings: [{ scope: 'user', command: 'gemini mcp list', status: 'dropped', worksWithoutLogin: true, listed: ['a'], missing: ['b'], mismatched: [], errors: [] }] },
      { id: 'claude', version: null, listings: [] },
      { id: 'a\\|b', version: null, listings: [] },
      { id: 'win', version: null, listings: [{ scope: 'user', command: 'C:\\tools\\cli.exe a|b', status: 'ok', worksWithoutLogin: true, listed: [], missing: [], mismatched: [], errors: [] }] },
    ],
  });
  assert.match(md, /^## Upstream harness acceptance \(linux-x64\): FAIL\n/);
  assert.ok(md.includes('| gemini | 1\\|2 | `gemini mcp list` (user) | yes | dropped (missing b) | a |'));
  assert.ok(md.includes('| claude | n/a | | | not run | |'));
  assert.ok(md.includes('| a\\\\\\|b | n/a |'), 'a backslash before a pipe cannot unescape the pipe');
  assert.ok(md.includes('`C:\\tools\\cli.exe a\\|b`'), 'a code span keeps path backslashes as written');
  assert.ok(md.includes('### Failed checks\n\n- verify: gemini dropped'));
});

test('#650: the workflow runs nightly, on PRs that touch hm config writers, with read-only permissions', () => {
  const yml = read('.github', 'workflows', 'upstream-harness-acceptance.yml');
  assert.match(yml, /\n {2}schedule:\n {4}- cron: '\d+ \d+ \* \* \*'\n/);
  assert.match(yml, /\n {2}workflow_dispatch:\n/);
  const paths = yml.match(/\n {2}pull_request:\n {4}paths:\n((?: {6}- .*\n)+)/)?.[1] || '';
  const watched = ['src/sync/**', 'src/mcp-install.js', 'src/doctor-fixers.js', 'src/doctor/fixers/**', 'src/doctor/toml.js', 'src/mcp-catalog-config.js'];
  const ownFiles = ['scripts/upstream-harness-acceptance.mjs', 'scripts/lib/upstream-acceptance-core.mjs', 'scripts/lib/lifecycle-fixtures.mjs', 'scripts/e2e-lifecycle-smoke.mjs', '.github/workflows/upstream-harness-acceptance.yml'];
  for (const p of [...watched, ...ownFiles]) {
    assert.ok(paths.includes(`- '${p}'`), p);
  }
  assert.match(yml, /\npermissions:\n {2}contents: read\n/);
  assert.doesNotMatch(yml, /pull_request_target|secrets\.|continue-on-error|id-token/);
  assert.match(yml, /os: \[ubuntu-latest, macos-latest, windows-latest\]/);
  const jobMinutes = Number(yml.match(/timeout-minutes: (\d+)/)?.[1]);
  const budget = read('scripts', 'upstream-harness-acceptance.mjs').match(/SUITE_BUDGET_MS = (\d+) \* 60_000/);
  assert.ok(budget && Number(budget[1]) < jobMinutes, 'the suite deadline must end before the job timeout');
  assert.match(yml, /node \.\/scripts\/upstream-harness-acceptance\.mjs "\$\{args\[@\]\}"/);
  assert.match(yml, /args=\(--install /);
  // The dispatch input reaches the shell only through an env var, never a template expansion.
  assert.match(yml, /INPUT_ONLY: \$\{\{ inputs\.only \}\}/);
  assert.doesNotMatch(yml.slice(yml.indexOf('run: |')), /\$\{\{ inputs\./);
});

test('#650: test:e2e:upstream is declared and documented, and the scripts never use a shell', () => {
  assert.equal(JSON.parse(read('package.json')).scripts['test:e2e:upstream'], 'node ./scripts/upstream-harness-acceptance.mjs');
  const ci = read('docs', 'ci.md');
  assert.ok(ci.includes('## Upstream harness acceptance'));
  for (const cmd of ['claude mcp list', 'codex mcp list --json', 'gemini mcp list', 'opencode mcp list']) assert.ok(ci.includes(`\`${cmd}\``), cmd);
  assert.ok(read('CONTRIBUTING.md').includes('npm run test:e2e:upstream'));
  for (const file of ['scripts/upstream-harness-acceptance.mjs', 'scripts/lib/upstream-acceptance-core.mjs']) {
    const src = read(...file.split('/'));
    assert.doesNotMatch(src, /shell:\s*true|\bexecSync\(|(?<![.\w])exec\(/, file);
    for (const m of src.matchAll(/\bspawn\(/g)) assert.match(src.slice(m.index, m.index + 200), /shell: false/, file);
  }
});

// ---------------------------------------------------------------------------------------------
// Hermetic end-to-end run: fake harness packages that read the sandbox configs the way the real
// CLIs do, so the whole runner (hm doctor --fix, hm install, hm mcp sync, the gate) runs offline.

const FAKE_CLI = String.raw`'use strict';
const fs = require('fs');
const path = require('path');
const ID = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).fakeId;
let fault = {};
try { fault = JSON.parse(fs.readFileSync(path.join(__dirname, 'fault.json'), 'utf8')); } catch {}
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('fake-' + ID + ' 1.0.0'); process.exit(0); }
if (args[0] !== 'mcp' || args[1] !== 'list') { console.error('usage'); process.exit(2); }
if (fault.login) { console.error('Not logged in. Please run ' + ID + ' login'); process.exit(1); }
const drop = new Set(fault.drop || []);
const readJson = (f) => {
  let text;
  try { text = fs.readFileSync(f, 'utf8'); } catch { return {}; }
  try { return JSON.parse(text); } catch { console.error('Error: Configuration is invalid at ' + f); process.exit(1); }
};
const target = (s) => [s.command, ...(s.args || [])].join(' ');
const home = process.env.HOME;
const cwd = process.cwd();
const keep = (o) => Object.entries(o || {}).filter(([n]) => !drop.has(n));
if (ID === 'claude') {
  const servers = { ...readJson(path.join(home, '.claude.json')).mcpServers, ...readJson(path.join(cwd, '.mcp.json')).mcpServers };
  const out = keep(servers).map(([n, s]) => n + ': ' + (s.url ? s.url + ' (HTTP)' : target(s)) + ' - ✓ Connected');
  if (fault.reject) out.push('', 'MCP config diagnostics', ' └ [Error] [x] invalid');
  console.log(out.join('\r\n'));
} else if (ID === 'gemini') {
  if (fault.reject) console.error('Invalid configuration in settings.json');
  const servers = { ...readJson(path.join(home, '.gemini', 'settings.json')).mcpServers, ...readJson(path.join(cwd, '.gemini', 'settings.json')).mcpServers };
  const rows = keep(servers).map(([n, s]) => '○ ' + n + ': ' + (s.httpUrl || s.url ? (s.httpUrl || s.url) + ' (http)' : target(s) + ' (stdio)') + ' - Disabled');
  console.error('Configured MCP servers:\n\n' + rows.join('\n'));
} else if (ID === 'opencode') {
  if (fault.reject) { console.error('Error: Configuration is invalid at opencode.json'); process.exit(1); }
  const servers = { ...readJson(path.join(process.env.XDG_CONFIG_HOME, 'opencode', 'opencode.json')).mcp, ...readJson(path.join(cwd, 'opencode.json')).mcp };
  const out = ['┌  MCP Servers'];
  for (const [n, s] of keep(servers)) {
    if (s.type === 'local' && !Array.isArray(s.command)) { console.error('Error: Configuration is invalid: mcp.' + n + '.command'); process.exit(1); }
    out.push('●  ✓ ' + n + ' \x1b[90mconnected', '│      ' + (s.type === 'local' ? s.command.join(' ') : s.url));
  }
  out.push('└  done');
  console.log(out.join('\n'));
} else if (ID === 'codex') {
  if (fault.reject) { console.error('Error: failed to load configuration'); process.exit(1); }
  const file = path.join(process.env.CODEX_HOME, 'config.toml');
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch {}
  const servers = {};
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const table = /^\[(.+)\]$/.exec(line);
    if (table) {
      const m = /^mcp_servers\.([\w-]+)(\.env)?$/.exec(table[1]);
      cur = m ? (m[2] ? ((servers[m[1]] = servers[m[1]] || {}).env = {}) : (servers[m[1]] = servers[m[1]] || {})) : null;
      continue;
    }
    const kv = /^([\w-]+)\s*=\s*(.+)$/.exec(line);
    let value;
    try { value = JSON.parse(kv[2]); } catch { console.error('Error: TOML parse error in ' + file); process.exit(1); }
    if (cur) cur[kv[1]] = value;
  }
  const list = keep(servers).map(([name, s]) => ({
    name,
    enabled: true,
    transport: s.url ? { type: 'streamable_http', url: s.url, bearer_token_env_var: s.bearer_token_env_var || null } : { type: 'stdio', command: s.command, args: s.args || [], env: s.env || null, env_vars: s.env_vars || [] },
  }));
  console.error('WARNING: proceeding');
  console.log(JSON.stringify(list, null, 2));
}
`;

function fakePrefix(dir) {
  const nm = IS_WIN ? path.join(dir, 'node_modules') : path.join(dir, 'lib', 'node_modules');
  const pkgDirs = {};
  for (const h of ACCEPTANCE_HARNESSES) {
    const p = path.join(nm, ...h.pkg.split('/'));
    fs.mkdirSync(p, { recursive: true });
    fs.writeFileSync(path.join(p, 'package.json'), JSON.stringify({ name: h.pkg, version: '1.0.0', bin: { [h.bin]: 'cli.js' }, fakeId: h.id }));
    fs.writeFileSync(path.join(p, 'cli.js'), FAKE_CLI);
    pkgDirs[h.id] = p;
  }
  return pkgDirs;
}

function runScript(args, timeoutMs = 240_000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { cwd: REPO_ROOT, env: { ...process.env, NO_COLOR: '1' }, shell: false, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (c) => (stdout += c));
    child.stderr.setEncoding('utf8').on('data', (c) => (stderr += c));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

test('#650: hermetic run passes when every harness lists what hm wrote, and fails on login, drop, and rejection', { timeout: 600_000 }, async (t) => {
  const dir = tmp('hm-650-e2e-');
  t.after(() => rmTemp(dir));
  const prefix = path.join(dir, 'prefix');
  const pkgDirs = fakePrefix(prefix);
  const report = path.join(dir, 'report.json');
  const summary = path.join(dir, 'summary.md');
  const sandboxes = path.join(dir, 'sandboxes');

  const pass = await runScript(['--harness-prefix', prefix, '--root', sandboxes, '--report', report, '--summary', summary]);
  assert.equal(pass.code, 0, pass.stdout + pass.stderr);
  const ok = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.failures, []);
  assert.ok(pass.stdout.includes('ok   control: codex rejects the unescaped-backslash TOML before hm doctor --fix'));
  assert.ok(pass.stdout.includes('ok   fix: hm doctor --fix mcp-windows repairs the codex TOML'));
  const listings = ok.harnesses.flatMap((h) => h.listings.map((l) => [h.id, l.scope, l.status, l.worksWithoutLogin]));
  assert.deepEqual(listings, [
    ['claude', 'user + project', 'ok', true],
    ['codex', 'user', 'ok', true],
    ['codex', 'project', 'ok', true],
    ['gemini', 'user + project', 'ok', true],
    ['opencode', 'user + project', 'ok', true],
  ]);
  const codexUser = ok.harnesses.find((h) => h.id === 'codex').listings[0].listed;
  assert.ok(codexUser.includes('hm-acc-winpath') && codexUser.includes('keep-me'));
  assert.equal(codexUser.includes('context7'), !IS_WIN, 'context7 is configured except on native Windows (npm .cmd shim)');
  if (!IS_WIN) assert.equal(fs.statSync(report).mode & 0o777, 0o600);
  assert.equal(fs.readdirSync(sandboxes).length, 0, 'the sandbox is removed without --keep');
  assert.ok(!fs.readFileSync(report, 'utf8').includes(sandboxes), 'the report names no sandbox path');

  fs.writeFileSync(path.join(pkgDirs.claude, 'fault.json'), JSON.stringify({ login: true }));
  fs.writeFileSync(path.join(pkgDirs.gemini, 'fault.json'), JSON.stringify({ drop: ['hm-acc-http'] }));
  fs.writeFileSync(path.join(pkgDirs.opencode, 'fault.json'), JSON.stringify({ reject: true }));
  const fail = await runScript(['--harness-prefix', prefix, '--root', sandboxes, '--report', report, '--summary', summary]);
  assert.equal(fail.code, 1, fail.stdout + fail.stderr);
  const bad = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(bad.ok, false);
  const verdict = (id) => bad.harnesses.find((h) => h.id === id).listings[0];
  assert.deepEqual([verdict('claude').status, verdict('claude').worksWithoutLogin], ['login-required', false]);
  assert.deepEqual([verdict('gemini').status, verdict('gemini').missing], ['dropped', ['hm-acc-http']]);
  assert.equal(verdict('opencode').status, 'rejected');
  assert.ok(bad.harnesses.find((h) => h.id === 'codex').listings.every((l) => l.ok));
  const md = fs.readFileSync(summary, 'utf8');
  assert.match(md, /\): pass\n/);
  assert.match(md, /\): FAIL\n/);
  assert.match(md, /\| gemini \| fake-gemini 1\.0\.0 \| `gemini mcp list` \(user \+ project\) \| yes \| dropped \(missing hm-acc-http\) \|/);

  // --only limits both the hm targets and the harnesses run.
  for (const id of ['claude', 'gemini', 'opencode']) fs.rmSync(path.join(pkgDirs[id], 'fault.json'));
  const only = await runScript(['--harness-prefix', prefix, '--root', sandboxes, '--only', 'gemini', '--report', report]);
  assert.equal(only.code, 0, only.stdout + only.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(report, 'utf8')).harnesses.map((h) => h.id), ['gemini']);
  assert.ok(!only.stdout.includes('codex'));
});
