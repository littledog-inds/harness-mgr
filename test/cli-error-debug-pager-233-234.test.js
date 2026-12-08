import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as shared from '../src/cli/shared.js';
import {
  generatePwshCompletion,
  generateBashCompletion,
  generateZshCompletion,
} from '../src/cli/completion.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');
const LOOPBACK_REGISTRY_URL = 'https://127.0.0.1:1/catalog/registry.json';

function buildMinimalPath() {
  const dirs = [path.dirname(process.execPath)];
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    dirs.push(path.join(sysRoot, 'System32'));
  } else {
    dirs.push('/usr/bin', '/bin');
  }
  return [...new Set(dirs.filter(Boolean))].join(path.delimiter);
}

function writeOfflineFetchStub(dir) {
  const stubPath = path.join(dir, 'offline-fetch-stub.mjs');
  const src = `
globalThis.fetch = async (input) => {
  const url = typeof input === 'string' ? input : input?.url || String(input);
  throw new Error('offline test stub blocked network request: ' + url);
};
`;
  fs.writeFileSync(stubPath, src, 'utf8');
  return pathToFileURL(stubPath).href;
}

function createSandbox(prefix = 'hm-233-234-') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(tmp, 'home');
  const xdgConfig = path.join(tmp, 'xdg-config');
  const xdgCache = path.join(tmp, 'xdg-cache');
  const appdata = path.join(tmp, 'appdata');
  const localappdata = path.join(tmp, 'localappdata');
  const work = path.join(tmp, 'work');
  for (const d of [home, xdgConfig, xdgCache, appdata, localappdata, work]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const configDir =
    process.platform === 'win32'
      ? path.join(localappdata, 'harness-mgr')
      : path.join(xdgConfig, 'harness-mgr');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, 'config.json'),
    JSON.stringify({ detectDesktopApps: false, registryUrl: LOOPBACK_REGISTRY_URL }, null, 2),
    'utf8'
  );
  const offlineStubUrl = writeOfflineFetchStub(tmp);

  const env = {
    PATH: buildMinimalPath(),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_CACHE_HOME: xdgCache,
    APPDATA: appdata,
    LOCALAPPDATA: localappdata,
    HM_CONFIG_DIR: configDir,
    HM_NO_WELCOME: '1',
    NO_COLOR: '1',
    CI: '1',
  };
  if (process.platform === 'win32' && process.env.SystemRoot) {
    env.SystemRoot = process.env.SystemRoot;
  }

  return {
    tmp,
    home,
    xdgConfig,
    localappdata,
    work,
    configDir,
    offlineStubUrl,
    env,
    cleanup() {
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

function runHm(args, sandbox, extraEnv = {}) {
  const mergedEnv = { ...sandbox.env, ...extraEnv };
  for (const [k, v] of Object.entries(mergedEnv)) {
    if (v === undefined) delete mergedEnv[k];
  }
  return spawnSync(process.execPath, ['--import', sandbox.offlineStubUrl, HM_BIN, ...args], {
    cwd: sandbox.work,
    env: mergedEnv,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 20_000,
  });
}

function createFakeChildProcess({ emitSpawn = true, closeCode = 0, closeSignal = null, emitError = null, emitEpipe = false, deferClose = false } = {}) {
  const child = new EventEmitter();
  child.killed = false;
  child.killSignals = [];
  child.kill = (sig = 'SIGTERM') => {
    child.killed = true;
    child.killSignals.push(sig);
    setImmediate(() => child.emit('close', null, sig));
    return true;
  };
  const stdin = new EventEmitter();
  stdin.written = '';
  stdin.end = (chunk) => {
    stdin.written += String(chunk ?? '');
    if (emitEpipe) {
      setImmediate(() => {
        const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
        stdin.emit('error', epipe);
      });
    }
    if (!deferClose) {
      setImmediate(() => {
        if (emitError) {
          child.emit('error', emitError);
          return;
        }
        if (emitSpawn) child.emit('spawn');
        setImmediate(() => child.emit('close', closeCode, closeSignal));
      });
    } else if (emitSpawn) {
      setImmediate(() => child.emit('spawn'));
    }
  };
  child.stdin = stdin;
  return child;
}

// ── #233 Part 1: Centralized CliError, formatCliError, renderCliError ───────

test('#233: CliError class stores structured metadata and validates exitCode', () => {
  assert.equal(typeof shared.CliError, 'function', 'shared.CliError must be exported');

  const defaultErr = new shared.CliError('Something failed');
  assert.ok(defaultErr instanceof Error);
  assert.ok(defaultErr instanceof shared.CliError);
  assert.equal(defaultErr.name, 'CliError');
  assert.equal(defaultErr.message, 'Something failed');
  assert.equal(defaultErr.exitCode, 1);
  assert.equal(defaultErr.hint, null);
  assert.equal(defaultErr.code, null);
  assert.equal(defaultErr.details, null);
  assert.equal(defaultErr.usage, null);
  assert.equal(defaultErr.examples, null);

  const customErr = new shared.CliError('Missing arg', {
    exitCode: 2,
    hint: "Run 'hm install --help' for details.",
    code: 'MISSING_ARG',
    details: { field: 'id' },
    usage: 'hm install <id>',
    examples: ['hm install gemini', 'hm install util-tokenade'],
  });
  assert.equal(customErr.exitCode, 2);
  assert.equal(customErr.hint, "Run 'hm install --help' for details.");
  assert.equal(customErr.code, 'MISSING_ARG');
  assert.deepEqual(customErr.details, { field: 'id' });
  assert.equal(customErr.usage, 'hm install <id>');
  assert.deepEqual(customErr.examples, ['hm install gemini', 'hm install util-tokenade']);

  const badExit = new shared.CliError('Bad exit code', { exitCode: -5 });
  assert.equal(badExit.exitCode, 1, 'Out-of-range exitCode must default to 1');
});

test('#233: formatCliError sanitizes control chars, URL creds, JSON quoted secrets, and prefixed env assignments', () => {
  assert.equal(typeof shared.formatCliError, 'function', 'shared.formatCliError must be exported');

  const syntheticBearer = ['Bear', 'er ', 'demo_secret_token_987654321'].join('');
  const syntheticUrl = 'https://demo-user:demo-pass@example.com/api/v1?api_key=demo_query_val';
  const syntheticKv = ['EXAMPLE_', 'API_KEY=demo_prefixed_env_12345'].join('');
  const syntheticJsonSecret = `{"${['pass', 'word'].join('')}":"demo_json_pw_999"}`;

  const dirty = new shared.CliError(
    `Failed\x1b[31m\x1b]0;title\x07\nwith ${syntheticBearer} and ${syntheticUrl} and ${syntheticKv} and ${syntheticJsonSecret}\x00`,
    {
      exitCode: 2,
      code: 'BAD_INPUT',
      usage: 'hm install <id>',
      examples: ['hm install gemini', 'hm install codex'],
      hint: `Check ${syntheticKv} and run 'hm install --help'.`,
    }
  );

  const plain = shared.formatCliError(dirty, { jsonMode: false, color: false });
  assert.equal(plain.includes('\x1b'), false, 'color:false must not contain ANSI escapes');
  assert.equal(plain.includes('\x00'), false, 'control chars must be stripped');
  assert.equal(plain.includes('demo_secret_token_987654321'), false, 'Bearer token must be redacted');
  assert.equal(plain.includes('demo-pass'), false, 'URL password must be redacted');
  assert.equal(plain.includes('demo_query_val'), false, 'URL query param must be redacted');
  assert.equal(plain.includes('demo_prefixed_env_12345'), false, 'Prefixed env secret must be redacted');
  assert.equal(plain.includes('demo_json_pw_999'), false, 'Quoted JSON secret must be redacted');

  const jsonFormatted = shared.formatCliError(dirty, { jsonMode: true, color: true });
  assert.equal(jsonFormatted.includes('demo_prefixed_env_12345'), false, 'JSON error must redact prefixed env secret');
  assert.equal(jsonFormatted.includes('demo_json_pw_999'), false, 'JSON error must redact quoted JSON secret');
  const parsedDirty = JSON.parse(jsonFormatted);
  assert.equal(parsedDirty.ok, false);
  assert.equal(parsedDirty.error.includes('demo_json_pw_999'), false);
  assert.equal(parsedDirty.hint.includes('demo_prefixed_env_12345'), false);

  const lines = plain.split('\n');
  assert.ok(lines[0].startsWith('Error: Failed'), `First line must start with "Error:", got: ${lines[0]}`);
  assert.ok(plain.includes('Usage:\n  hm install <id>'), `Expected Usage block:\n${plain}`);
  assert.ok(plain.includes('Examples:\n  hm install gemini\n  hm install codex'), `Expected Examples block:\n${plain}`);
  assert.ok(plain.includes("Try: Check EXAMPLE_API_KEY=[REDACTED] and run 'hm install --help'."), `Expected redacted Try hint:\n${plain}`);

  const colored = shared.formatCliError(new shared.CliError('Simple error', { hint: 'Try again' }), {
    jsonMode: false,
    color: true,
  });
  assert.ok(colored.includes('\x1b['), 'color:true should include ANSI SGR styling');
  assert.ok(colored.includes('Error:'));
  assert.ok(colored.includes('Try: Try again'));
});

test('#233: createDebugLogger and redactMultilineText redact secrets while preserving stack newlines', () => {
  const envLeak = ['MY_', 'API_KEY=demo_debug_leak_777'].join('');
  const jsonLeak = `{"${['sec', 'ret'].join('')}":"demo_stack_secret_888"}`;
  const multi = `Error: boom ${envLeak}\n    at fn (${jsonLeak})\n    at main (bin/hm.js:1:1)`;
  const redactedStack = shared.redactMultilineText(multi);
  assert.equal(redactedStack.split('\n').length, 3, 'redactMultilineText must preserve stack newlines');
  assert.equal(redactedStack.includes('demo_debug_leak_777'), false, 'stack env secret must be redacted');
  assert.equal(redactedStack.includes('demo_stack_secret_888'), false, 'stack JSON secret must be redacted');

  // Round 2 Finding 4: multiline PEM private key block & multiline JSON secret scrubbed BEFORE line split
  const pemBegin = ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join('');
  const pemEnd = ['-----END ', 'RSA PRIVATE KEY-----'].join('');
  const pemStack = `Error: key parse failed\n${pemBegin}\nMIIE_DEMO_SECRET_LINE_1\nMIIE_DEMO_SECRET_LINE_2\n${pemEnd}\n    at loadKey (app.js:42:5)`;
  const redactedPem = shared.redactMultilineText(pemStack);
  assert.equal(redactedPem.includes('MIIE_DEMO_SECRET_LINE_1'), false, 'PEM body line 1 must be redacted');
  assert.equal(redactedPem.includes('MIIE_DEMO_SECRET_LINE_2'), false, 'PEM body line 2 must be redacted');
  assert.ok(redactedPem.includes('[REDACTED PRIVATE KEY]'), 'PEM block must be replaced with marker');
  assert.ok(redactedPem.includes('at loadKey (app.js:42:5)'), 'Stack frames after PEM block must survive');

  // Round 2 Finding 3 & Round 3 Finding 3: nested diagnostic fields, secret arrays/objects/numbers, & circular refs
  const circularDetails = {
    check: {
      hasAuth: false,
      error: `Request failed with ${['Bear', 'er ', 'demo_nested_bearer_555'].join('')}`,
      nested: {
        apiKey: 'demo_nested_apikey_666',
        tokens: ['demo_arr_tok_1', 'demo_arr_tok_2'],
        auth: { user: 'alice', pass: 'demo_obj_pass_3' },
        secret: 987654321,
        count: 3,
      },
    },
  };
  circularDetails.self = circularDetails;
  const nestedJsonErr = new shared.CliError('Check failed', {
    exitCode: 1,
    code: 'CHECK_FAILED',
    details: circularDetails,
  });
  const nestedJsonStr = shared.formatCliError(nestedJsonErr, { jsonMode: true, color: false });
  assert.equal(nestedJsonStr.includes('demo_nested_bearer_555'), false, 'Nested error string secret must be redacted');
  assert.equal(nestedJsonStr.includes('demo_nested_apikey_666'), false, 'Nested secret-named key must be redacted');
  assert.equal(nestedJsonStr.includes('demo_arr_tok_1'), false, 'Secret array element 1 must be redacted');
  assert.equal(nestedJsonStr.includes('demo_arr_tok_2'), false, 'Secret array element 2 must be redacted');
  assert.equal(nestedJsonStr.includes('demo_obj_pass_3'), false, 'Secret object value must be redacted');
  assert.equal(nestedJsonStr.includes('987654321'), false, 'Numeric secret value must be redacted');
  const parsedNested = JSON.parse(nestedJsonStr);
  assert.equal(parsedNested.check.hasAuth, false, 'Benign boolean hasAuth must not be clobbered');
  assert.equal(parsedNested.check.nested.apiKey, '[REDACTED]');
  assert.equal(parsedNested.check.nested.tokens, '[REDACTED]');
  assert.equal(parsedNested.check.nested.auth, '[REDACTED]');
  assert.equal(parsedNested.check.nested.secret, '[REDACTED]');
  assert.equal(parsedNested.check.nested.count, 3);
  assert.equal(parsedNested.self, '[CIRCULAR]');

  // Round 3 Finding 3 (text scrubbing): JSON secret arrays/objects redacted completely (not stopping at first comma)
  const jsonArrObjText = `payload {"tokens":["demo_txt_arr_1","demo_txt_arr_2"],"auth":{"u":"x","p":"demo_txt_obj_3"},"ok":true}`;
  const scrubbedJsonText = shared.sanitizeCliErrorText(jsonArrObjText);
  assert.equal(scrubbedJsonText.includes('demo_txt_arr_1'), false, 'Text JSON secret array item 1 must be redacted');
  assert.equal(scrubbedJsonText.includes('demo_txt_arr_2'), false, 'Text JSON secret array item 2 must be redacted');
  assert.equal(scrubbedJsonText.includes('demo_txt_obj_3'), false, 'Text JSON secret object value must be redacted');
  assert.ok(scrubbedJsonText.includes('"ok":true'), 'Non-secret sibling JSON fields must remain intact');

  // Round 3 Finding 4: ANSI escape codes stripped BEFORE secret matching
  const ansiBearer = `${['Bear', 'er '].join('')}\x1b[31mdemo_ansi_evasion_999\x1b[0m`;
  const scrubbedAnsiSingle = shared.sanitizeCliErrorText(`Failed: ${ansiBearer}`);
  const scrubbedAnsiMulti = shared.redactMultilineText(`Error: ${ansiBearer}\n    at fn (a.js:1:1)`);
  assert.equal(scrubbedAnsiSingle.includes('demo_ansi_evasion_999'), false, 'ANSI-wrapped Bearer token must be redacted in single-line');
  assert.equal(scrubbedAnsiMulti.includes('demo_ansi_evasion_999'), false, 'ANSI-wrapped Bearer token must be redacted in multiline');

  const chunks = [];
  const origWrite = process.stderr.write;
  process.stderr.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    const log = shared.createDebugLogger(true);
    log(`cmd ${envLeak}`, { raw: jsonLeak });
  } finally {
    process.stderr.write = origWrite;
  }
  const logged = chunks.join('');
  assert.ok(logged.includes('[hm:debug '), 'debugLog should emit timestamped prefix');
  assert.equal(logged.includes('demo_debug_leak_777'), false, 'debugLog message must redact secrets');
  assert.equal(logged.includes('demo_stack_secret_888'), false, 'debugLog details must redact secrets');
});

test('#233: formatCliError JSON mode emits structured JSON and renderCliError routes stdout/stderr cleanly', () => {
  assert.equal(typeof shared.renderCliError, 'function', 'shared.renderCliError must be exported');

  const err = new shared.CliError('Harness "foo" not found', {
    exitCode: 1,
    code: 'NOT_FOUND',
    hint: "Run 'hm status' to list harnesses.",
    details: { ok: true, error: 'ignored-override', extraField: 42 },
  });

  const jsonStr = shared.formatCliError(err, { jsonMode: true, color: true });
  assert.equal(jsonStr.includes('\x1b'), false, 'JSON mode must never include ANSI escapes');
  const parsed = JSON.parse(jsonStr);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error, 'Harness "foo" not found');
  assert.equal(parsed.code, 'NOT_FOUND');
  assert.equal(parsed.hint, "Run 'hm status' to list harnesses.");
  assert.equal(parsed.extraField, 42);

  // renderCliError human -> stderr only
  let outBuf = '';
  let errBuf = '';
  const humanCode = shared.renderCliError(
    new shared.CliError('Bad flag', { exitCode: 2, code: 'UNKNOWN_OPTION' }),
    { jsonMode: false },
    {
      color: false,
      stdout: { write: (s) => (outBuf += s) },
      stderr: { write: (s) => (errBuf += s) },
    }
  );
  assert.equal(humanCode, 2);
  assert.equal(outBuf, '');
  assert.ok(errBuf.startsWith('Error: Bad flag'));

  // renderCliError json -> stdout only
  outBuf = '';
  errBuf = '';
  const jsonCode = shared.renderCliError(
    new shared.CliError('Bad flag', { exitCode: 2, code: 'UNKNOWN_OPTION', hint: 'Use --help' }),
    { jsonMode: true },
    {
      color: true,
      stdout: { write: (s) => (outBuf += s) },
      stderr: { write: (s) => (errBuf += s) },
    }
  );
  assert.equal(jsonCode, 2);
  assert.equal(errBuf, '');
  const renderedJson = JSON.parse(outBuf);
  assert.equal(renderedJson.ok, false);
  assert.equal(renderedJson.code, 'UNKNOWN_OPTION');
  assert.equal(renderedJson.hint, 'Use --help');
});

test('#233: expected CliErrors via bin/hm.js never emit crash bug-report URL, validate --theme & --limit independently, skip migration on malformed args, and preserve config write exit 1', () => {
  const sb = createSandbox('hm-233-cli-err-');
  try {
    const cases = [
      { args: ['nonexistent-cmd-xyz'], expectedCode: 2 },
      { args: ['status', '--bogus-opt-xyz'], expectedCode: 2 },
      { args: ['--simple', '--full'], expectedCode: 2 },
      { args: ['--theme', 'nonexistent-theme-xyz'], expectedCode: 2 },
      { args: ['discover', '--limit', 'not-a-number'], expectedCode: 2 },
      // Finding 5: --limit validated independently of valid --theme
      { args: ['discover', '--theme', 'nord', '--limit', 'invalid'], expectedCode: 2 },
      { args: ['update', 'nonexistent-harness-xyz'], expectedCode: 1 },
    ];
    for (const tc of cases) {
      const res = runHm(tc.args, sb);
      assert.equal(res.status, tc.expectedCode, `hm ${tc.args.join(' ')}: got exit ${res.status}\nstderr=${res.stderr}`);
      assert.equal(res.stdout, '', `hm ${tc.args.join(' ')}: human error must keep stdout empty`);
      assert.ok(res.stderr.includes('Error:'), `hm ${tc.args.join(' ')}: stderr must start with Error:\n${res.stderr}`);
      assert.equal(
        res.stderr.includes('issues/new'),
        false,
        `hm ${tc.args.join(' ')}: expected CliError must NOT print crash bug-report URL`
      );
    }

    // Finding 6: malformed args must NOT trigger loadConfig() / legacy migration
    const migTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-233-nomig-'));
    try {
      const xdgCfg = path.join(migTmp, 'xdg-config');
      const localApp = path.join(migTmp, 'localappdata');
      const legacyBase = process.platform === 'win32' ? localApp : xdgCfg;
      const legacyDir = path.join(legacyBase, 'harness-manager');
      const newDir = path.join(legacyBase, 'harness-mgr');
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.writeFileSync(path.join(legacyDir, 'config.json'), JSON.stringify({ theme: 'nord' }), 'utf8');
      const malRes = runHm(['--simple', '--full'], sb, {
        HM_CONFIG_DIR: undefined,
        XDG_CONFIG_HOME: xdgCfg,
        LOCALAPPDATA: localApp,
      });
      assert.equal(malRes.status, 2);
      assert.equal(fs.existsSync(newDir), false, 'Malformed args must NOT trigger legacy config migration');
      assert.equal(fs.existsSync(legacyDir), true, 'Legacy dir must remain untouched on malformed args');
    } finally {
      fs.rmSync(migTmp, { recursive: true, force: true });
    }

    // Finding 7: config registry write failure exits 1 (CONFIG_WRITE_FAILED), NOT exit 2 (INVALID_ARG)
    const badCfgDir = path.join(sb.tmp, 'unwritable-cfg');
    fs.mkdirSync(path.join(badCfgDir, 'config.json'), { recursive: true }); // directory where config.json file is expected
    const regWriteFail = runHm(['config', 'registry', 'https://example.com/registry.json', '--json'], sb, {
      HM_CONFIG_DIR: badCfgDir,
    });
    assert.equal(regWriteFail.status, 1, `Config write failure must exit 1, got ${regWriteFail.status}: ${regWriteFail.stdout} ${regWriteFail.stderr}`);
    const regWriteJson = JSON.parse(regWriteFail.stdout);
    assert.equal(regWriteJson.ok, false);
    assert.equal(regWriteJson.code, 'CONFIG_WRITE_FAILED');

    // --json mode error on missing arg / invalid value
    const jsonBadCfg = runHm(['config', 'view', 'invalid-mode', '--json'], sb);
    assert.equal(jsonBadCfg.status, 2);
    assert.equal(jsonBadCfg.stderr, '');
    const parsedCfg = JSON.parse(jsonBadCfg.stdout);
    assert.equal(parsedCfg.ok, false);
    assert.equal(typeof parsedCfg.error, 'string');

    const jsonMissingReg = runHm(['registry', '--json'], sb);
    assert.equal(jsonMissingReg.status, 2);
    assert.equal(jsonMissingReg.stderr, '');
    const parsedReg = JSON.parse(jsonMissingReg.stdout);
    assert.equal(parsedReg.ok, false);
    assert.equal(parsedReg.code, 'MISSING_ARG');
  } finally {
    sb.cleanup();
  }
});

// ── #233 Part 2: Standard DEBUG env var ─────────────────────────────────────

test('#233: isDebugEnabled honors --debug, HM_DEBUG, and standard DEBUG tokens with exact & global negation', () => {
  assert.equal(typeof shared.isDebugEnabled, 'function', 'shared.isDebugEnabled must be exported');

  // --debug flag always wins
  assert.equal(shared.isDebugEnabled(new Set(['--debug']), {}), true);
  assert.equal(shared.isDebugEnabled(new Set(['--debug']), { HM_DEBUG: '0', DEBUG: '-hm' }), true);

  // HM_DEBUG
  assert.equal(shared.isDebugEnabled(new Set(), { HM_DEBUG: '1' }), true);
  assert.equal(shared.isDebugEnabled(new Set(), { HM_DEBUG: 'true' }), true);
  assert.equal(shared.isDebugEnabled(new Set(), { HM_DEBUG: '0' }), false);
  assert.equal(shared.isDebugEnabled(new Set(), { HM_DEBUG: 'false' }), false);
  assert.equal(shared.isDebugEnabled(new Set(), { HM_DEBUG: '' }), false);

  // Standard DEBUG positive tokens
  for (const val of [
    '1',
    'true',
    'TRUE',
    '*',
    'hm',
    'HM',
    'hm:*',
    'hm:cli',
    'harness-mgr',
    'harness-mgr:*',
    'harness-mgr:net',
    'express:*,hm',
    'other hm:*',
    'hm,-other',
    'hm:cli,-hm:net',
    'hm:cli,hm:net,-hm:cli',
    // Round 3 Finding 9: specific wildcard exclusion only negates matching namespace
    'hm:net,-hm:cl*',
    'hm:cli,hm:net,-hm:cl*',
  ]) {
    assert.equal(
      shared.isDebugEnabled(new Set(), { DEBUG: val }),
      true,
      `Expected DEBUG=${JSON.stringify(val)} to enable debug`
    );
  }

  // Standard DEBUG negative / non-matching tokens (including Finding 11 exact & Round 3 Finding 9 wildcard exclusions)
  for (const val of [
    '',
    '   ',
    '0',
    'false',
    'other',
    'express:*',
    'myhm',
    'foo-hm',
    '*,-hm',
    'hm,-hm',
    'hm:*,-hm',
    'hm:*,-hm:*',
    'hm:cli,-hm:cli',
    'hm:cli,-hm:cl*',
    'harness-mgr:net,-harness-mgr:net',
    '*,-harness-mgr',
    '1,-hm',
    'harness-mgr,-harness-mgr',
  ]) {
    assert.equal(
      shared.isDebugEnabled(new Set(), { DEBUG: val }),
      false,
      `Expected DEBUG=${JSON.stringify(val)} to keep debug disabled`
    );
  }
});

test('#233: bin/hm.js activates debug logs for DEBUG=hm and suppresses for DEBUG=other or DEBUG=*,-hm', () => {
  const sb = createSandbox('hm-233-debug-');
  try {
    const enabled = runHm(['config', '--json'], sb, { DEBUG: 'hm' });
    assert.equal(enabled.status, 0);
    assert.ok(enabled.stderr.includes('[hm:debug '), `Expected [hm:debug in stderr:\n${enabled.stderr}`);

    const wildcard = runHm(['config', '--json'], sb, { DEBUG: 'harness-mgr:*' });
    assert.equal(wildcard.status, 0);
    assert.ok(wildcard.stderr.includes('[hm:debug '), `Expected [hm:debug for DEBUG=harness-mgr:*:\n${wildcard.stderr}`);

    const negated = runHm(['config', '--json'], sb, { DEBUG: '*,-hm' });
    assert.equal(negated.status, 0);
    assert.equal(negated.stderr.includes('[hm:debug '), false, 'DEBUG=*,-hm must suppress debug logs');

    const other = runHm(['config', '--json'], sb, { DEBUG: 'other' });
    assert.equal(other.status, 0);
    assert.equal(other.stderr.includes('[hm:debug '), false, 'DEBUG=other must suppress debug logs');

    // Finding 9: DEBUG logs must redact secrets embedded in unknown command args
    const secretArg = ['API_', 'KEY=demo_cmd_debug_leak_444'].join('');
    const debugRedacted = runHm([secretArg], sb, { DEBUG: 'hm' });
    assert.equal(debugRedacted.status, 2);
    assert.equal(debugRedacted.stderr.includes('demo_cmd_debug_leak_444'), false, 'DEBUG stderr must redact secrets');

    const helpRes = runHm(['--help'], sb);
    assert.equal(helpRes.status, 0);
    assert.ok(helpRes.stdout.includes('DEBUG'), 'hm --help must document DEBUG env var');
    assert.ok(helpRes.stdout.includes('HM_DEBUG'), 'hm --help must document HM_DEBUG env var');
    assert.ok(helpRes.stdout.includes('--no-pager'), 'hm --help must document --no-pager');
    assert.ok(helpRes.stdout.includes('PAGER'), 'hm --help must document PAGER env var');
  } finally {
    sb.cleanup();
  }
});

// ── #233 Part 3: Optional safe TTY PAGER & --no-pager ───────────────────────

test('#233: --no-pager is wired into GLOBAL_FLAGS, FLAG_DESCRIPTIONS, createCliContext, and completions', () => {
  assert.ok(shared.GLOBAL_FLAGS.includes('--no-pager'), 'GLOBAL_FLAGS must include --no-pager');
  assert.ok(shared.GLOBAL_FLAG_SET.has('--no-pager'), 'GLOBAL_FLAG_SET must include --no-pager');
  assert.ok(shared.ROOT_ALLOWED_FLAGS.has('--no-pager'), 'ROOT_ALLOWED_FLAGS must include --no-pager');
  assert.equal(typeof shared.FLAG_DESCRIPTIONS['--no-pager'], 'string');

  const parsed = shared.parseCliArgs(['discover', '--no-pager']);
  assert.equal(parsed.flags.has('--no-pager'), true);
  const ctx = shared.createCliContext(parsed);
  assert.equal(ctx.noPager, true);

  assert.ok(generatePwshCompletion().includes('--no-pager'), 'pwsh completion must include --no-pager');
  assert.ok(generateBashCompletion().includes('--no-pager'), 'bash completion must include --no-pager');
  assert.ok(generateZshCompletion().includes('--no-pager'), 'zsh completion must include --no-pager');
});

test('#233: resolvePagerCommand validates PAGER safely, blocks enclosing Git checkout roots, and splits quoted args', () => {
  assert.equal(typeof shared.resolvePagerCommand, 'function', 'shared.resolvePagerCommand must be exported');

  const outsideExe = process.execPath;

  // Explicit empty PAGER disables paging
  assert.equal(shared.resolvePagerCommand({ PAGER: '' }, { platform: 'linux' }), null);
  assert.equal(shared.resolvePagerCommand({ PAGER: '   ' }, { platform: 'linux' }), null);

  // Control characters & unclosed quotes rejected
  assert.equal(shared.resolvePagerCommand({ PAGER: 'less\x00 -R' }, { platform: 'linux' }), null);
  assert.equal(shared.resolvePagerCommand({ PAGER: 'less\n -R' }, { platform: 'linux' }), null);
  assert.equal(shared.resolvePagerCommand({ PAGER: 'less "unclosed' }, { platform: 'linux' }), null);

  // Relative / checkout-local executables rejected
  assert.equal(shared.resolvePagerCommand({ PAGER: './less' }, { platform: 'linux' }), null);
  assert.equal(shared.resolvePagerCommand({ PAGER: '../less' }, { platform: 'linux' }), null);
  assert.equal(shared.resolvePagerCommand({ PAGER: 'bin/hm.js' }, { platform: 'linux', cwd: REPO_ROOT }), null);
  assert.equal(
    shared.resolvePagerCommand(
      { PAGER: `"${path.join(REPO_ROOT, 'bin', 'hm.js')}"` },
      { platform: 'linux', cwd: REPO_ROOT, repoRoot: REPO_ROOT }
    ),
    null,
    'Absolute path inside checkout must be rejected'
  );

  // Finding 1: enclosing Git checkout root blocks <git-root>/bin/less when cwd is a nested subdirectory
  const fakeRepoTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-233-gitroot-'));
  try {
    fs.mkdirSync(path.join(fakeRepoTmp, '.git'), { recursive: true });
    const nestedCwd = path.join(fakeRepoTmp, 'packages', 'subpkg');
    const repoBinDir = path.join(fakeRepoTmp, 'node_modules', '.bin');
    fs.mkdirSync(nestedCwd, { recursive: true });
    fs.mkdirSync(repoBinDir, { recursive: true });
    const fakeLessName = process.platform === 'win32' ? 'less.exe' : 'less';
    const fakeLessPath = path.join(repoBinDir, fakeLessName);
    fs.writeFileSync(fakeLessPath, 'fake-pager', { mode: 0o755 });

    const blockedFromSubdir = shared.resolvePagerCommand(
      { PAGER: 'less', PATH: repoBinDir },
      { cwd: nestedCwd, repoRoot: REPO_ROOT }
    );
    assert.equal(blockedFromSubdir, null, 'Enclosing git checkout bin on PATH must be rejected from subdirectory');

    const blockedAbsFromSubdir = shared.resolvePagerCommand(
      { PAGER: `"${fakeLessPath}"` },
      { cwd: nestedCwd, repoRoot: REPO_ROOT }
    );
    assert.equal(blockedAbsFromSubdir, null, 'Absolute executable inside enclosing git checkout must be rejected');

    // Round 2 Finding 1: submodule inside a parent Git checkout blocks parent checkout's bin/less too
    const submoduleDir = path.join(fakeRepoTmp, 'submodules', 'child');
    const submoduleSrc = path.join(submoduleDir, 'src');
    fs.mkdirSync(submoduleSrc, { recursive: true });
    fs.writeFileSync(path.join(submoduleDir, '.git'), 'gitdir: ../../.git/modules/child\n', 'utf8');
    const blockedParentFromSubmodule = shared.resolvePagerCommand(
      { PAGER: 'less', PATH: repoBinDir },
      { cwd: submoduleSrc, repoRoot: REPO_ROOT }
    );
    assert.equal(blockedParentFromSubmodule, null, 'Parent Git checkout bin must be blocked even from inside a submodule');

    // Round 3 Finding 1: (dev, ino) identity check catches case-variant checkout path even under platform='linux' (WSL /mnt/c)
    if (process.platform === 'win32' || process.platform === 'darwin') {
      const upperVariantBin = fakeLessPath.toUpperCase();
      const blockedByIdentity = shared.resolvePagerCommand(
        { PAGER: `"${upperVariantBin}"` },
        {
          platform: 'linux',
          cwd: nestedCwd,
          repoRoot: REPO_ROOT,
          resolveBinary: () => upperVariantBin,
        }
      );
      assert.equal(blockedByIdentity, null, 'Filesystem (dev, ino) identity must block case-variant checkout paths on WSL/case-insensitive mounts');
    }

    // Round 3 Finding 2: incomplete Git-root walk fails closed (returns null)
    const incompleteRes = shared.resolvePagerCommand(
      { PAGER: `"${outsideExe}"` },
      { cwd: nestedCwd, repoRoot: REPO_ROOT, maxGitDepth: 1 }
    );
    assert.equal(incompleteRes, null, 'Incomplete Git-root walk must fail closed and disable paging');
  } finally {
    fs.rmSync(fakeRepoTmp, { recursive: true, force: true });
  }

  // Valid quoted executable + args parsed safely without shell interpolation
  const resolvedNode = shared.resolvePagerCommand(
    { PAGER: `"${outsideExe}" -e "console.log('hi there')"` },
    { cwd: REPO_ROOT, repoRoot: REPO_ROOT }
  );
  assert.ok(resolvedNode, 'Valid external executable with quoted args must resolve');
  assert.equal(resolvedNode.command, outsideExe);
  assert.deepEqual(resolvedNode.args, ['-e', "console.log('hi there')"]);

  // Default POSIX `less -FIRX` when PAGER unset and less available
  const posixDefault = shared.resolvePagerCommand(
    {},
    {
      platform: 'linux',
      resolveBinary: (name) => (name === 'less' ? '/usr/bin/less' : null),
    }
  );
  assert.deepEqual(posixDefault, { command: '/usr/bin/less', args: ['-FIRX'] });

  // Default POSIX returns null when less missing
  const posixMissing = shared.resolvePagerCommand(
    {},
    {
      platform: 'linux',
      resolveBinary: () => null,
    }
  );
  assert.equal(posixMissing, null);

  // Default Windows returns null when PAGER unset
  const winDefault = shared.resolvePagerCommand({}, { platform: 'win32' });
  assert.equal(winDefault, null);
});

test('#233: async writePagedOutput gates on TTY/wrapped-rows, scrubs child PATH & cwd, handles early quit & AbortSignal, and falls back only on launch failure', async () => {
  assert.equal(typeof shared.writePagedOutput, 'function', 'shared.writePagedOutput must be exported');

  const longText = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  const shortText = Array.from({ length: 8 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  const baseCtx = { jsonMode: false, noPager: false, flags: new Set() };

  const makeMockOut = ({ isTTY = true, rows = 10, columns = 80 } = {}) => {
    let buf = '';
    return {
      isTTY,
      rows,
      columns,
      write(chunk) {
        buf += String(chunk);
        return true;
      },
      get text() {
        return buf;
      },
    };
  };

  const fakeResolver = () => ({ command: '/usr/bin/less', args: ['-FIRX'] });
  const spawnCalls = [];
  const okSpawn = (cmd, args, opts) => {
    const child = createFakeChildProcess({ closeCode: 0 });
    spawnCalls.push({ cmd, args, opts, child });
    return child;
  };

  // 1. Activates when TTY, !jsonMode, !--no-pager, !dumb, PAGER!=='', displayedRows > rows - 2
  //    AND Finding 2: scrubs PATH of relative & checkout-local dirs, runs from trusted non-checkout cwd
  const pathDelim = process.platform === 'win32' ? ';' : ':';
  const trustedBin = path.dirname(process.execPath);
  const dirtyPath = ['.', 'relative/bin', path.join(REPO_ROOT, 'bin'), trustedBin].join(pathDelim);
  const ttyOut = makeMockOut({ isTTY: true, rows: 10, columns: 80 });
  const pagedRes = await shared.writePagedOutput(longText, baseCtx, {
    env: { TERM: 'xterm-256color', PATH: dirtyPath },
    stdout: ttyOut,
    cwd: REPO_ROOT,
    repoRoot: REPO_ROOT,
    resolvePagerFn: fakeResolver,
    spawnFn: okSpawn,
  });
  assert.equal(pagedRes.paged, true);
  assert.equal(ttyOut.text, '', 'Paged output should go to pager, not directly to stdout');
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].cmd, '/usr/bin/less');
  assert.deepEqual(spawnCalls[0].args, ['-FIRX']);
  assert.equal(spawnCalls[0].opts.shell, false, 'Pager MUST spawn with shell: false');
  assert.equal(spawnCalls[0].child.stdin.written, longText);
  const childPathEntries = String(spawnCalls[0].opts.env.PATH || '').split(pathDelim).filter(Boolean);
  assert.equal(childPathEntries.includes('.'), false, 'Child PATH must scrub "."');
  assert.equal(childPathEntries.includes('relative/bin'), false, 'Child PATH must scrub relative entries');
  assert.equal(
    childPathEntries.includes(path.join(REPO_ROOT, 'bin')),
    false,
    'Child PATH must scrub checkout-local entries'
  );
  assert.ok(childPathEntries.includes(trustedBin), 'Child PATH must preserve trusted absolute system entries');
  assert.notEqual(path.resolve(spawnCalls[0].opts.cwd), path.resolve(REPO_ROOT), 'Child cwd must not be checkout root');

  // 2. Finding 2: fail closed to stdout when no safe non-checkout cwd exists
  const noCwdOut = makeMockOut({ isTTY: true, rows: 10 });
  const noCwdRes = await shared.writePagedOutput(longText, baseCtx, {
    env: { TERM: 'xterm-256color' },
    stdout: noCwdOut,
    cwd: REPO_ROOT,
    repoRoot: REPO_ROOT,
    safeCwdCandidates: [REPO_ROOT],
    resolvePagerFn: fakeResolver,
    spawnFn: okSpawn,
  });
  assert.equal(noCwdRes.paged, false);
  assert.equal(noCwdRes.fallback, true);
  assert.equal(noCwdOut.text, longText);

  // 3. Finding 12: wrapped lines counted with stdout.columns & ANSI-aware visibleLength
  const wrappedText = `${'x'.repeat(200)}\n${'y'.repeat(200)}\n${'z'.repeat(200)}\n`; // 3 lines -> 9 wrapped rows @ 80 cols > 8
  const wrapOut = makeMockOut({ isTTY: true, rows: 10, columns: 80 });
  const wrapRes = await shared.writePagedOutput(wrappedText, baseCtx, {
    env: { TERM: 'xterm-256color' },
    stdout: wrapOut,
    resolvePagerFn: fakeResolver,
    spawnFn: okSpawn,
  });
  assert.equal(wrapRes.paged, true, 'Long lines wrapping past terminal height must activate pager');

  const ansiShortLines = Array.from({ length: 8 }, (_, i) => `\x1b[38;2;200;100;50mline ${i + 1}\x1b[39m`).join('\n') + '\n';
  const ansiShortOut = makeMockOut({ isTTY: true, rows: 10, columns: 20 });
  const ansiShortRes = await shared.writePagedOutput(ansiShortLines, baseCtx, {
    env: { TERM: 'xterm-256color' },
    stdout: ansiShortOut,
    resolvePagerFn: fakeResolver,
    spawnFn: okSpawn,
  });
  assert.equal(ansiShortRes.paged, false, 'ANSI escape codes must not falsely trigger wrapping/paging');
  assert.equal(ansiShortOut.text, ansiShortLines);

  // 4. Does NOT page when lines <= rows - 2 (8 <= 10 - 2), DOES page with trailing blank line (8 lines + \n\n = 9 > 8)
  const shortOut = makeMockOut({ isTTY: true, rows: 10 });
  const shortRes = await shared.writePagedOutput(shortText, baseCtx, {
    env: { TERM: 'xterm-256color' },
    stdout: shortOut,
    resolvePagerFn: fakeResolver,
    spawnFn: okSpawn,
  });
  assert.equal(shortRes.paged, false);
  assert.equal(shortOut.text, shortText);

  // Round 3 Finding 10: trailing blank line counted accurately (8 lines + \n\n -> 9 rows > 8)
  const trailingBlankOut = makeMockOut({ isTTY: true, rows: 10 });
  const trailingBlankRes = await shared.writePagedOutput(`${shortText}\n`, baseCtx, {
    env: { TERM: 'xterm-256color' },
    stdout: trailingBlankOut,
    resolvePagerFn: fakeResolver,
    spawnFn: okSpawn,
  });
  assert.equal(trailingBlankRes.paged, true, 'Trailing blank line pushing displayed rows above threshold must trigger paging');

  // 5. Does NOT page when any gate is false
  const gatedCases = [
    { label: 'non-TTY', ctx: baseCtx, env: {}, out: makeMockOut({ isTTY: false, rows: 10 }) },
    { label: 'jsonMode', ctx: { jsonMode: true, flags: new Set(['--json']) }, env: {}, out: makeMockOut({ isTTY: true, rows: 10 }) },
    { label: '--no-pager', ctx: { jsonMode: false, noPager: true, flags: new Set(['--no-pager']) }, env: {}, out: makeMockOut({ isTTY: true, rows: 10 }) },
    { label: 'TERM=dumb', ctx: baseCtx, env: { TERM: 'dumb' }, out: makeMockOut({ isTTY: true, rows: 10 }) },
    { label: 'PAGER=""', ctx: baseCtx, env: { PAGER: '' }, out: makeMockOut({ isTTY: true, rows: 10 }) },
  ];
  for (const tc of gatedCases) {
    const beforeCount = spawnCalls.length;
    const r = await shared.writePagedOutput(longText, tc.ctx, {
      env: tc.env,
      stdout: tc.out,
      resolvePagerFn: fakeResolver,
      spawnFn: okSpawn,
    });
    assert.equal(r.paged, false, `${tc.label}: must NOT page`);
    assert.equal(spawnCalls.length, beforeCount, `${tc.label}: must NOT spawn pager`);
    assert.equal(tc.out.text, longText, `${tc.label}: must write full text directly to stdout`);
  }

  // 6. Finding 4: Early pager quit (EPIPE on stdin + exit 0) NEVER replays output to stdout
  const earlyQuitOut = makeMockOut({ isTTY: true, rows: 10 });
  const earlyQuitRes = await shared.writePagedOutput(longText, baseCtx, {
    env: { TERM: 'xterm-256color' },
    stdout: earlyQuitOut,
    resolvePagerFn: fakeResolver,
    spawnFn: () => createFakeChildProcess({ closeCode: 0, emitEpipe: true }),
  });
  assert.equal(earlyQuitRes.paged, true, 'Early quit with EPIPE + exit 0 must count as paged');
  assert.equal(earlyQuitOut.text, '', 'Early quit must NEVER replay full output to stdout');

  // 7. Finding 3: AbortSignal terminates active pager and rejects with AbortError without replaying stdout
  const ac = new AbortController();
  let abortedChild = null;
  const abortOut = makeMockOut({ isTTY: true, rows: 10 });
  const abortPromise = shared.writePagedOutput(
    longText,
    { ...baseCtx, signal: ac.signal },
    {
      env: { TERM: 'xterm-256color' },
      stdout: abortOut,
      resolvePagerFn: fakeResolver,
      spawnFn: () => {
        abortedChild = createFakeChildProcess({ deferClose: true });
        return abortedChild;
      },
    }
  );
  setImmediate(() => ac.abort(shared.createAbortError('Interrupted')));
  await assert.rejects(abortPromise, (err) => shared.isAbortError(err));
  assert.equal(abortedChild?.killed, true, 'AbortSignal must kill running pager child');
  assert.equal(abortOut.text, '', 'Aborted pager must NOT dump output to stdout');

  // 8. Falls back to direct stdout.write on spawn ENOENT error
  const fallbackOut = makeMockOut({ isTTY: true, rows: 10 });
  const enoentRes = await shared.writePagedOutput(longText, baseCtx, {
    env: { TERM: 'xterm-256color' },
    stdout: fallbackOut,
    resolvePagerFn: fakeResolver,
    spawnFn: () =>
      createFakeChildProcess({
        emitSpawn: false,
        emitError: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }),
      }),
  });
  assert.equal(enoentRes.paged, false);
  assert.equal(enoentRes.fallback, true);
  assert.equal(fallbackOut.text, longText, 'Must gracefully fall back to direct stdout.write on spawn failure');

  // 9. Falls back to direct stdout.write when pager binary is unavailable
  const missingOut = makeMockOut({ isTTY: true, rows: 10 });
  const missingRes = await shared.writePagedOutput(longText, baseCtx, {
    env: { TERM: 'xterm-256color' },
    stdout: missingOut,
    resolvePagerFn: () => null,
    spawnFn: okSpawn,
  });
  assert.equal(missingRes.paged, false);
  assert.equal(missingRes.fallback, true);
  assert.equal(missingOut.text, longText);

  // 10. Round 2 Finding 2: default pager cwd is never os.tmpdir() (and POSIX rejects world-writable dirs)
  assert.notEqual(
    path.resolve(spawnCalls[0].opts.cwd),
    path.resolve(os.tmpdir()),
    'Pager cwd must NEVER default to shared os.tmpdir()'
  );
  if (process.platform !== 'win32') {
    const wwDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-233-ww-'));
    try {
      fs.chmodSync(wwDir, 0o777);
      const wwOut = makeMockOut({ isTTY: true, rows: 10 });
      const wwRes = await shared.writePagedOutput(longText, baseCtx, {
        env: { TERM: 'xterm-256color' },
        stdout: wwOut,
        safeCwdCandidates: [wwDir],
        resolvePagerFn: fakeResolver,
        spawnFn: okSpawn,
      });
      assert.equal(wwRes.paged, false, 'World-writable dir must be rejected on POSIX');
      assert.equal(wwRes.fallback, true);
      assert.equal(wwOut.text, longText);
    } finally {
      fs.rmSync(wwDir, { recursive: true, force: true });
    }
  }

  // 11. Round 2 Finding 5: error + close emits fallback AT MOST ONCE, and spawned + nonzero exit NEVER replays
  let dupWriteCount = 0;
  const dupOut = {
    isTTY: true,
    rows: 10,
    columns: 80,
    write() {
      dupWriteCount += 1;
      return true;
    },
  };
  const errThenCloseRes = await shared.writePagedOutput(longText, baseCtx, {
    env: { TERM: 'xterm-256color' },
    stdout: dupOut,
    resolvePagerFn: fakeResolver,
    spawnFn: () => {
      const ch = new EventEmitter();
      ch.killed = false;
      ch.kill = () => true;
      ch.stdin = Object.assign(new EventEmitter(), {
        end() {
          setImmediate(() => {
            ch.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
            ch.emit('close', 127, null);
          });
        },
      });
      return ch;
    },
  });
  assert.equal(errThenCloseRes.fallback, true);
  assert.equal(dupWriteCount, 1, 'error + close must write fallback output AT MOST ONCE');

  // Round 3 Finding 8: spawned pager exiting unexpectedly non-zero rejects with CliError and NEVER replays stdout
  const spawnedNonZeroOut = makeMockOut({ isTTY: true, rows: 10 });
  await assert.rejects(
    () =>
      shared.writePagedOutput(longText, baseCtx, {
        env: { TERM: 'xterm-256color' },
        stdout: spawnedNonZeroOut,
        resolvePagerFn: fakeResolver,
        spawnFn: () => createFakeChildProcess({ emitSpawn: true, closeCode: 1 }),
      }),
    (err) => err instanceof shared.CliError && err.exitCode === 1 && err.code === 'PAGER_FAILED'
  );
  assert.equal(spawnedNonZeroOut.text, '', 'Spawned pager exiting non-zero must NEVER replay full output');

  // 12. Round 2 Finding 6 & Round 3 Finding 7: temporary SIGINT (130) & SIGTERM (143) forwarding when ctx.signal is null
  for (const [sigName, expectedExit] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ]) {
    const fakeSignalTarget = new EventEmitter();
    let localSigChild = null;
    const localSigOut = makeMockOut({ isTTY: true, rows: 10 });
    const localSigPromise = shared.writePagedOutput(
      longText,
      { ...baseCtx, signal: null },
      {
        env: { TERM: 'xterm-256color' },
        stdout: localSigOut,
        signalTarget: fakeSignalTarget,
        resolvePagerFn: fakeResolver,
        spawnFn: () => {
          localSigChild = createFakeChildProcess({ deferClose: true });
          return localSigChild;
        },
      }
    );
    setImmediate(() => fakeSignalTarget.emit(sigName));
    await assert.rejects(
      localSigPromise,
      (err) => shared.isAbortError(err) && err.exitCode === expectedExit
    );
    assert.equal(localSigChild?.killed, true, `Temporary ${sigName} handler must terminate pager when ctx.signal is null`);
    assert.equal(fakeSignalTarget.listenerCount('SIGINT'), 0, 'Temporary SIGINT listener must be removed on close');
    assert.equal(fakeSignalTarget.listenerCount('SIGTERM'), 0, 'Temporary SIGTERM listener must be removed on close');
  }

  // 13. Round 2 Finding 7 & Round 3 Findings 5+6: force-exit escalates with SIGKILL + killTreeFn even AFTER SIGTERM set child.killed=true
  let stubbornChild = null;
  const treeKilledPids = [];
  const stubbornOut = makeMockOut({ isTTY: true, rows: 10 });
  const stubbornAc = new AbortController();
  const stubbornPromise = shared.writePagedOutput(
    longText,
    { ...baseCtx, signal: stubbornAc.signal },
    {
      env: { TERM: 'xterm-256color' },
      stdout: stubbornOut,
      signalTarget: new EventEmitter(),
      resolvePagerFn: fakeResolver,
      killTreeFn: (pid) => treeKilledPids.push(pid),
      spawnFn: () => {
        const ch = new EventEmitter();
        ch.pid = 42424;
        ch.killed = false;
        ch.killSignals = [];
        ch.kill = (sig = 'SIGTERM') => {
          ch.killed = true;
          ch.killSignals.push(sig);
          // Ignore SIGTERM (stay alive); only exit on SIGKILL
          if (sig === 'SIGKILL') {
            setImmediate(() => {
              ch.emit('exit', null, 'SIGKILL');
              ch.emit('close', null, 'SIGKILL');
            });
          }
          return true;
        };
        ch.stdin = Object.assign(new EventEmitter(), {
          end() {
            setImmediate(() => ch.emit('spawn'));
          },
        });
        stubbornChild = ch;
        return ch;
      },
    }
  );
  setImmediate(() => {
    stubbornAc.abort(shared.createAbortError('1st Ctrl+C'));
    setImmediate(() => {
      assert.ok(stubbornChild?.killSignals.includes('SIGTERM'), '1st abort should send SIGTERM');
      assert.equal(stubbornChild?.killed, true, 'child.killed is already true after SIGTERM');
      // 2nd Ctrl+C invokes force-exit hook -> MUST still escalate with SIGKILL!
      shared.runForceExitHooks();
    });
  });
  await assert.rejects(stubbornPromise, (err) => shared.isAbortError(err));
  assert.ok(
    stubbornChild?.killSignals.includes('SIGKILL'),
    'Force-exit hook must escalate to SIGKILL even after child.killed became true from SIGTERM'
  );
  assert.ok(treeKilledPids.includes(42424), 'Process-tree killer must be invoked for active pager PID');

  // 14. Real async child-process execution via PAGER with shell: false outside checkout
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pager-e2e-'));
  try {
    const captureFile = path.join(tmpDir, 'paged.txt');
    const pagerScript = path.join(tmpDir, 'pager.mjs');
    fs.writeFileSync(
      pagerScript,
      "import fs from 'node:fs'; fs.writeFileSync(process.argv[2], fs.readFileSync(0, 'utf8'), 'utf8');\n",
      'utf8'
    );
    const e2eOut = makeMockOut({ isTTY: true, rows: 10 });
    const e2eRes = await shared.writePagedOutput(longText, baseCtx, {
      env: {
        TERM: 'xterm-256color',
        PAGER: `"${process.execPath}" "${pagerScript}" "${captureFile}"`,
      },
      stdout: e2eOut,
      cwd: REPO_ROOT,
      repoRoot: REPO_ROOT,
    });
    assert.equal(e2eRes.paged, true, 'Real external pager command must succeed');
    assert.equal(e2eOut.text, '', 'Direct stdout must remain empty when pager succeeds');
    assert.equal(fs.readFileSync(captureFile, 'utf8'), longText, 'Pager child must receive full text on stdin');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#233: long-output commands accept --no-pager cleanly (offline) and validateFlagsForSpec throws CliError', () => {
  assert.throws(
    () => shared.validateFlagsForSpec(shared.findCommandSpec('status'), new Set(['--unknown-flag-233'])),
    (err) => err instanceof shared.CliError && err.exitCode === 2 && err.code === 'UNKNOWN_OPTION'
  );

  const sb = createSandbox('hm-233-nopager-cli-');
  try {
    const docReport = runHm(['doctor', '--report', '--no-pager'], sb);
    assert.equal(docReport.status, 0, docReport.stderr);
    assert.ok(docReport.stdout.includes('#'), 'doctor --report --no-pager should emit Markdown report');

    const discoverRes = runHm(['discover', 'lsp', '--limit', '2', '--no-desktop', '--no-pager'], sb);
    assert.equal(discoverRes.status, 0, discoverRes.stderr);
    assert.ok(discoverRes.stdout.includes('Discover'), 'discover --no-pager should emit human table');
  } finally {
    sb.cleanup();
  }
});

// ── #234: Exit 2 with concise subcommand help on missing required arguments ─

test('#234: throwMissingArgumentError throws structured CliError with exitCode 2 and concise help', () => {
  assert.equal(typeof shared.throwMissingArgumentError, 'function', 'shared.throwMissingArgumentError must be exported');

  const installSpec = shared.findCommandSpec('install');
  assert.throws(
    () => shared.throwMissingArgumentError(installSpec, 'Missing required item <id>.'),
    (err) => {
      assert.ok(err instanceof shared.CliError);
      assert.equal(err.exitCode, 2);
      assert.equal(err.code, 'MISSING_ARG');
      assert.equal(err.usage, installSpec.usage);
      assert.ok(Array.isArray(err.examples) && err.examples.length >= 1 && err.examples.length <= 2);
      assert.equal(err.hint, "Run 'hm install --help' for details.");
      return true;
    }
  );
});

test('#234: all required-arg subcommands exit 2 with concise stderr help and empty stdout', () => {
  const sb = createSandbox('hm-234-missing-args-');
  try {
    const missingArgCases = [
      { args: ['install'], helpCmd: 'install' },
      { args: ['update'], helpCmd: 'update' },
      { args: ['changelog'], helpCmd: 'changelog' },
      { args: ['completion'], helpCmd: 'completion' },
      { args: ['registry'], helpCmd: 'registry' },
      { args: ['backup'], helpCmd: 'backup' },
      { args: ['backup', 'show'], helpCmd: 'backup' },
      { args: ['backup', 'diff'], helpCmd: 'backup' },
      { args: ['backup', 'restore'], helpCmd: 'backup' },
      { args: ['backup', 'export'], helpCmd: 'backup' },
      { args: ['backup', 'export', '20260101T000000Z-deadbeef'], helpCmd: 'backup' },
      { args: ['backup', 'delete'], helpCmd: 'backup' },
      { args: ['config', 'view'], helpCmd: 'config' },
      { args: ['config', 'density'], helpCmd: 'config' },
      { args: ['config', 'desktop'], helpCmd: 'config' },
      { args: ['config', 'icons'], helpCmd: 'config' },
      { args: ['config', 'pin'], helpCmd: 'config' },
      { args: ['config', 'ignore'], helpCmd: 'config' },
      { args: ['config', 'discover-limit'], helpCmd: 'config' },
    ];

    for (const tc of missingArgCases) {
      const label = `hm ${tc.args.join(' ')}`;
      const res = runHm(tc.args, sb);
      assert.equal(res.error, undefined, `${label}: spawn error`);
      assert.equal(res.signal, null, `${label}: unexpected signal ${res.signal}`);
      assert.equal(res.status, 2, `${label}: expected exit 2, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
      assert.equal(res.stdout, '', `${label}: stdout MUST be empty on missing-arg error`);
      assert.ok(res.stderr.includes('Error:'), `${label}: stderr must include Error:\n${res.stderr}`);
      assert.ok(res.stderr.includes('Usage:'), `${label}: stderr must include Usage:\n${res.stderr}`);
      assert.ok(res.stderr.includes('Examples:'), `${label}: stderr must include Examples:\n${res.stderr}`);
      assert.ok(
        res.stderr.includes(`Run 'hm ${tc.helpCmd} --help' for details.`),
        `${label}: stderr must include help hint for hm ${tc.helpCmd}\n${res.stderr}`
      );
      assert.equal(res.stderr.includes('issues/new'), false, `${label}: must NOT print crash bug-report URL`);
    }
  } finally {
    sb.cleanup();
  }
});
