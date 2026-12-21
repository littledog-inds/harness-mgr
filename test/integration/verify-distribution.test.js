// #764: distribution install checks (npm, Homebrew, WinGet, Windows portable zip).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';
import {
  VerifyError,
  assertHmReport,
  assertHmVersion,
  brewStableVersion,
  normalizeVersionInput,
  npmPackFilename,
  parseCliArgs,
  parseHmVersion,
  parseJsonOutput,
  parseSha256Sums,
  runCommand,
  verifyAssetChecksum,
} from '../../scripts/verify-distribution.mjs';
import {
  assertValidFileTarballUrl,
  buildLocalTarballUrl,
  generateHomebrewFormula,
  parseCliArgs as parseFormulaCliArgs,
} from '../../scripts/generate-homebrew-formula.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPTS = path.join(REPO_ROOT, 'scripts');
const HELPER = path.join(SCRIPTS, 'verify-distribution.mjs');
const FORMULA_SCRIPT = path.join(SCRIPTS, 'generate-homebrew-formula.mjs');
const read = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8');
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const IS_WINDOWS = process.platform === 'win32';
const HAS_BASH = !IS_WINDOWS && spawnSync('bash', ['-c', 'exit 0']).status === 0;
const HAS_PWSH = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0'], { windowsHide: true }).status === 0;

function makeTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runHelper(args, opts = {}) {
  return spawnSync(process.execPath, [HELPER, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    ...opts,
  });
}

// ---------------------------------------------------------------------------
// scripts/verify-distribution.mjs: pure checks
// ---------------------------------------------------------------------------

test('#764: normalizeVersionInput accepts latest or strict semver and rejects anything else', () => {
  for (const raw of [undefined, null, '', '   ', 'latest', ' latest ']) {
    assert.equal(normalizeVersionInput(raw), 'latest', String(raw));
  }
  assert.equal(normalizeVersionInput('2.13.0'), '2.13.0');
  assert.equal(normalizeVersionInput('v2.13.0'), '2.13.0');
  assert.equal(normalizeVersionInput(' v2.14.0-rc.1 '), '2.14.0-rc.1');
  for (const bad of ['next', '2.13', '^2.13.0', '~2', '2.13.0 || 3', 'vv2.13.0', '2.13.0; rm -rf /', '$(id)', '01.2.3', 'V2.13.0']) {
    assert.throws(() => normalizeVersionInput(bad), VerifyError, bad);
  }
  assert.throws(() => normalizeVersionInput(/** @type {any} */ (2)), VerifyError);
});

test('#764: parseHmVersion and assertHmVersion handle BOM, CRLF, blank lines, prerelease, and mismatches', () => {
  assert.equal(parseHmVersion('hm v2.13.0\n'), '2.13.0');
  assert.equal(parseHmVersion('\uFEFFhm v2.13.0\r\n'), '2.13.0');
  assert.equal(parseHmVersion('\r\n  hm v2.14.0-rc.1  \r\n\r\n'), '2.14.0-rc.1');
  for (const bad of ['', 'hm 2.13.0', 'hm v2.13', 'harness v2.13.0', 'hm v2.13.0\nextra', 'warning\nhm v2.13.0', null, undefined]) {
    assert.equal(parseHmVersion(/** @type {any} */ (bad)), null, String(bad));
  }
  assert.equal(assertHmVersion('hm v2.13.0', '2.13.0'), '2.13.0');
  assert.equal(assertHmVersion('hm v2.13.0'), '2.13.0');
  assert.throws(() => assertHmVersion('hm v2.13.0', '2.12.0'), /expected "hm v2\.12\.0"/);
  assert.throws(() => assertHmVersion('command not found', '2.13.0'), /expected "hm v<semver>"/);
  assert.throws(() => assertHmVersion('hm v2.13.0', 'latest'), /Invalid expected version/);
  // Long output is cut in the message.
  assert.throws(() => assertHmVersion('y'.repeat(5000)), (err) => err instanceof VerifyError && err.message.length < 400);
});

test('#764: parseJsonOutput and assertHmReport check doctor and list reports', () => {
  const doctor = parseJsonOutput('\uFEFF{"schemaVersion":1,"summary":{"total":12}}\r\n', 'hm doctor --json');
  assertHmReport(doctor, 'doctor');
  assertHmReport({ schemaVersion: 1, harnesses: [{ id: 'claude' }] }, 'list');
  assert.throws(() => parseJsonOutput('', 'x'), /printed no output/);
  assert.throws(() => parseJsonOutput('  \n', 'x'), /printed no output/);
  assert.throws(() => parseJsonOutput('{"a":', 'hm doctor --json'), /invalid JSON/);
  const cases = [
    [[], 'doctor', /JSON object/],
    [null, 'doctor', /JSON object/],
    [{ summary: { total: 1 } }, 'doctor', /schemaVersion/],
    [{ schemaVersion: 0, summary: { total: 1 } }, 'doctor', /schemaVersion/],
    [{ schemaVersion: '1', summary: { total: 1 } }, 'doctor', /schemaVersion/],
    [{ schemaVersion: 1 }, 'doctor', /summary\.total/],
    [{ schemaVersion: 1, summary: { total: '3' } }, 'doctor', /summary\.total/],
    [{ schemaVersion: 1, harnesses: [] }, 'list', /harnesses/],
    [{ schemaVersion: 1, harnesses: {} }, 'list', /harnesses/],
    [{ schemaVersion: 1 }, /** @type {any} */ ('status'), /Unknown report kind/],
  ];
  for (const [report, kind, re] of cases) {
    assert.throws(() => assertHmReport(report, /** @type {any} */ (kind)), re, JSON.stringify(report));
  }
});

test('#764: parseSha256Sums reads sha256sum output and rejects malformed, unsafe, and conflicting lines', () => {
  const sums = parseSha256Sums(
    `\uFEFF${SHA_A.toUpperCase()}  harness-mgr-2.13.0.tgz\r\n${SHA_B} *harness-mgr-v2.13.0-win-x64.zip\n\n${SHA_A}  harness-mgr-2.13.0.tgz\n`
  );
  assert.equal(sums.get('harness-mgr-2.13.0.tgz'), SHA_A);
  assert.equal(sums.get('harness-mgr-v2.13.0-win-x64.zip'), SHA_B);
  assert.equal(sums.size, 2);
  assert.throws(() => parseSha256Sums(''), /no entries/);
  assert.throws(() => parseSha256Sums(`${SHA_A}  a.zip\n${SHA_B}  a.zip\n`), /conflicting/);
  assert.throws(() => parseSha256Sums(`${SHA_A.slice(1)}  a.zip`), /line 1/);
  assert.throws(() => parseSha256Sums(`${SHA_A}\ta.zip`), /line 1/);
  assert.throws(() => parseSha256Sums(`ok\n${SHA_A}a.zip`), /line 1/);
  for (const name of ['../a.zip', 'dir/a.zip', 'dir\\a.zip', '.hidden', 'a..zip', 'a b.zip', '-rf']) {
    assert.throws(() => parseSha256Sums(`${SHA_A}  ${name}`), /unsafe file|not "<sha256>/, name);
  }
});

test('#764: verifyAssetChecksum hashes the asset and matches it by basename, including hostile directory names', async () => {
  const dir = makeTemp('hm-764-sha-');
  try {
    const hostile = path.join(dir, "it's $HOME #1 ü");
    fs.mkdirSync(hostile);
    const asset = path.join(hostile, 'harness-mgr-v2.13.0-win-x64.zip');
    fs.writeFileSync(asset, 'portable zip bytes');
    const digest = crypto.createHash('sha256').update('portable zip bytes').digest('hex');
    assert.equal(await verifyAssetChecksum({ file: asset, sumsText: `${digest}  harness-mgr-v2.13.0-win-x64.zip\n` }), digest);
    await assert.rejects(verifyAssetChecksum({ file: asset, sumsText: `${SHA_A}  harness-mgr-v2.13.0-win-x64.zip\n` }), /SHA-256 mismatch/);
    await assert.rejects(verifyAssetChecksum({ file: asset, sumsText: `${digest}  other.zip\n` }), /no entry/);
    await assert.rejects(verifyAssetChecksum({ file: path.join(hostile, 'missing.zip'), sumsText: `${digest}  missing.zip\n` }), /ENOENT/);
  } finally {
    rmTemp(dir);
  }
});

test('#764: brewStableVersion and npmPackFilename read package manager JSON strictly', () => {
  assert.equal(brewStableVersion({ formulae: [{ name: 'harness-mgr', versions: { stable: '2.13.0' } }], casks: [] }), '2.13.0');
  for (const bad of [null, {}, { formulae: [] }, { formulae: [{}, {}] }, { formulae: [{ versions: {} }] }, { formulae: [{ versions: { stable: 'HEAD' } }] }]) {
    assert.throws(() => brewStableVersion(bad), VerifyError, JSON.stringify(bad));
  }
  assert.equal(npmPackFilename([{ filename: 'harness-mgr-2.13.0.tgz', files: [] }]), 'harness-mgr-2.13.0.tgz');
  for (const bad of [null, [], [{}], [{ filename: '../x.tgz' }], [{ filename: 'x.zip' }], [{ filename: 'a/b.tgz' }], [{ filename: 'a.tgz' }, { filename: 'b.tgz' }]]) {
    assert.throws(() => npmPackFilename(bad), VerifyError, JSON.stringify(bad));
  }
});

test('#764: parseCliArgs validates commands, options, and required values', () => {
  assert.equal(parseCliArgs([]).help, true);
  assert.equal(parseCliArgs(['--help']).help, true);
  assert.equal(parseCliArgs(['check-json', '--help']).help, true);
  assert.match(parseCliArgs(['nope']).error, /Unknown command/);
  for (const inherited of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.match(parseCliArgs([inherited]).error, /Unknown command/, inherited);
  }
  assert.match(parseCliArgs(['check-json', '--kind', 'doctor']).error, /--file/);
  assert.match(parseCliArgs(['check-json', '--kind', 'doctor', '--file']).error, /requires a value/);
  assert.match(parseCliArgs(['check-json', '--sums', 'x']).error, /Unknown option "--sums"/);
  assert.match(parseCliArgs(['check-sha256', '--file=', '--sums', 's']).error, /--file/);
  assert.deepEqual(parseCliArgs(['check-version', '--actual', '-not-a-flag']).options, { actual: '-not-a-flag' });
  assert.deepEqual(parseCliArgs(['check-version', '--actual=']).options, { actual: '' });
  assert.deepEqual(parseCliArgs(['resolve-version']).options, {});
});

test('#764: runCommand covers every subcommand', async () => {
  assert.equal(await runCommand('resolve-version', {}), 'latest');
  assert.equal(await runCommand('resolve-version', { input: 'v2.13.0' }), '2.13.0');
  assert.equal(await runCommand('check-version', { actual: 'hm v2.13.0', expected: 'v2.13.0' }), 'ok: hm v2.13.0');
  await assert.rejects(runCommand('check-version', { actual: 'hm v2.13.0', expected: 'latest' }), /not "latest"/);
  assert.equal(await runCommand('win-zip-name', { version: '2.13.0' }), 'harness-mgr-v2.13.0-win-x64.zip');
  assert.equal(await runCommand('win-zip-name', { version: 'v2.13.0', arch: 'arm64' }), 'harness-mgr-v2.13.0-win-arm64.zip');
  await assert.rejects(runCommand('win-zip-name', { version: '2.13.0', arch: 'ia32' }), VerifyError);
  await assert.rejects(runCommand('win-zip-name', { version: 'latest' }), /not "latest"/);
  await assert.rejects(runCommand('check-json', { kind: 'status', file: 'x' }), /--kind/);
  await assert.rejects(runCommand('check-json', { kind: 'doctor', file: path.join(os.tmpdir(), 'hm-764-missing.json') }), /Cannot read/);
  await assert.rejects(runCommand('bogus', {}), /Unknown command/);
});

test('#764: verify-distribution CLI exit codes are 0 pass, 1 check failed, 2 usage', () => {
  const dir = makeTemp('hm-764-cli-');
  try {
    const doctor = path.join(dir, 'doctor.json');
    fs.writeFileSync(doctor, '{"schemaVersion":1,"summary":{"total":0}}');
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '[]');
    const asset = path.join(dir, 'harness-mgr-2.13.0.tgz');
    fs.writeFileSync(asset, 'tgz');
    const sums = path.join(dir, 'SHA256SUMS.txt');
    fs.writeFileSync(sums, `${crypto.createHash('sha256').update('tgz').digest('hex')}  harness-mgr-2.13.0.tgz\n`);
    const info = path.join(dir, 'info.json');
    fs.writeFileSync(info, JSON.stringify({ formulae: [{ versions: { stable: '2.13.0' } }] }));
    const pack = path.join(dir, 'pack.json');
    fs.writeFileSync(pack, JSON.stringify([{ filename: 'harness-mgr-2.13.0.tgz' }]));

    const ok = [
      [['resolve-version', '--input', 'v2.13.0'], '2.13.0'],
      [['resolve-version', '--input='], 'latest'],
      [['check-version', '--expected', '2.13.0', '--actual=hm v2.13.0\r\n'], 'ok: hm v2.13.0'],
      [['check-json', '--kind', 'doctor', '--file', doctor], 'ok: hm doctor --json'],
      [['check-sha256', '--file', asset, '--sums', sums], 'ok: harness-mgr-2.13.0.tgz sha256'],
      [['brew-version', '--file', info], '2.13.0'],
      [['pack-filename', '--file', pack], 'harness-mgr-2.13.0.tgz'],
      [['win-zip-name', '--version', '2.13.0'], 'harness-mgr-v2.13.0-win-x64.zip'],
    ];
    for (const [args, out] of ok) {
      const res = runHelper(args);
      assert.equal(res.status, 0, `${args.join(' ')}: ${res.stderr}`);
      assert.ok(res.stdout.startsWith(out), `${args.join(' ')} -> ${res.stdout}`);
    }

    const failing = [
      ['resolve-version', '--input', 'next'],
      ['check-version', '--expected', '2.12.0', '--actual', 'hm v2.13.0'],
      ['check-version', '--actual='],
      ['check-json', '--kind', 'doctor', '--file', bad],
      ['check-json', '--kind', 'list', '--file', doctor],
      ['check-sha256', '--file', path.join(dir, 'harness-mgr-9.9.9.tgz'), '--sums', sums],
    ];
    for (const args of failing) {
      const res = runHelper(args);
      assert.equal(res.status, 1, `${args.join(' ')}: ${res.stdout}`);
      assert.match(res.stderr, /\[verify-distribution\] (Check failed|Error):/);
    }

    for (const args of [['nope'], ['check-json'], ['check-json', '--kind', 'doctor', '--file', doctor, '--extra', 'x']]) {
      const res = runHelper(args);
      assert.equal(res.status, 2, args.join(' '));
      assert.match(res.stderr, /Usage:/);
    }
    const help = runHelper(['--help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /check-sha256/);
  } finally {
    rmTemp(dir);
  }
});

// ---------------------------------------------------------------------------
// scripts/generate-homebrew-formula.mjs --local-tarball
// ---------------------------------------------------------------------------

test('#764: assertValidFileTarballUrl accepts only normalized, host-less file:// .tgz URLs', () => {
  for (const ok of [
    'file:///tmp/work/harness-mgr-2.13.0.tgz',
    'file:///C:/Users/runner/AppData/Local/Temp/harness-mgr-2.13.0.tgz',
    'file:///tmp/it%27s%20%24x%20%231/harness-mgr-2.13.0.tgz',
  ]) {
    assert.equal(assertValidFileTarballUrl(ok), ok);
  }
  for (const bad of [
    'https://github.com/littledog-inds/harness-mgr/releases/download/v2.13.0/harness-mgr-2.13.0.tgz',
    'file://evil.example/share/harness-mgr-2.13.0.tgz',
    'file:///tmp/harness-mgr-2.13.0.tgz?x=1',
    'file:///tmp/harness-mgr-2.13.0.tgz#frag',
    'file:///tmp/harness-mgr-2.13.0.zip',
    'file:///tmp/../etc/harness-mgr-2.13.0.tgz',
    'file:///tmp/"#{system("id")}"/harness-mgr-2.13.0.tgz',
    "file:///tmp/it's/harness-mgr-2.13.0.tgz",
    'file:///tmp/$HOME/harness-mgr-2.13.0.tgz',
    'file:///tmp/a b/harness-mgr-2.13.0.tgz',
    ' file:///tmp/harness-mgr-2.13.0.tgz',
    'file:///tmp/harness-mgr-2.13.0.tgz\n',
    42,
  ]) {
    assert.throws(() => assertValidFileTarballUrl(bad), /localTarballUrl/, String(bad));
  }
});

test('#764: buildLocalTarballUrl encodes hostile path characters so Ruby never sees them', () => {
  const dir = path.join(os.tmpdir(), "it's $x #1 `q` \"d\" ü");
  const url = buildLocalTarballUrl(path.join(dir, 'harness-mgr-2.13.0.tgz'));
  assert.ok(url.startsWith('file:///'));
  assert.ok(!/["'\\#`$\s]/.test(url), url);
  assert.equal(fileURLToPath(url), path.resolve(dir, 'harness-mgr-2.13.0.tgz'));
  assert.equal(new URL(url).href, url);
  assert.throws(() => buildLocalTarballUrl(path.join(dir, 'harness-mgr.zip')), /tarballName/);
  assert.throws(() => buildLocalTarballUrl(''), /localTarball/);
  // Relative paths resolve against the working directory.
  assert.equal(buildLocalTarballUrl('harness-mgr-2.13.0.tgz'), pathToFileURL(path.resolve('harness-mgr-2.13.0.tgz')).href);
});

test('#764: generateHomebrewFormula with localTarballUrl pins the version and keeps release formulas unchanged', () => {
  const url = 'file:///tmp/work/harness-mgr-2.14.0-rc.1.tgz';
  const formula = generateHomebrewFormula({ version: '2.14.0-rc.1', sha256: SHA_A, localTarballUrl: url });
  const lines = formula.split('\n');
  assert.equal(lines[3], `  url "${url}"`);
  assert.equal(lines[4], '  version "2.14.0-rc.1"');
  assert.equal(lines[5], `  sha256 "${SHA_A}"`);
  assert.ok(formula.includes('assert_match "hm v#{version}"'));
  assert.ok(!generateHomebrewFormula({ version: '2.13.0', sha256: SHA_A }).includes('  version "'));
  assert.throws(
    () => generateHomebrewFormula({ version: '2.13.0', sha256: SHA_A, localTarballUrl: url, tarballName: 'harness-mgr-2.13.0.tgz' }),
    /cannot be combined/
  );
  assert.throws(
    () =>
      generateHomebrewFormula({
        version: '2.13.0',
        sha256: SHA_A,
        localTarballUrl: url,
        tarballUrl: 'https://github.com/littledog-inds/harness-mgr/releases/download/v2.13.0/harness-mgr-2.13.0.tgz',
      }),
    /cannot be combined/
  );
  assert.throws(() => generateHomebrewFormula({ version: '2.13.0', sha256: SHA_A, localTarballUrl: 'http://x/a.tgz' }), /localTarballUrl/);
});

test('#764: generate-homebrew-formula --local-tarball computes the SHA-256 and rejects conflicts', () => {
  const dir = makeTemp('hm-764-formula-');
  try {
    const hostile = path.join(dir, "pack dir's $1");
    fs.mkdirSync(hostile);
    const tgz = path.join(hostile, 'harness-mgr-2.13.0.tgz');
    fs.writeFileSync(tgz, 'fake tarball');
    const digest = crypto.createHash('sha256').update('fake tarball').digest('hex');
    const out = path.join(dir, 'harness-mgr.rb');
    const run = (args) => spawnSync(process.execPath, [FORMULA_SCRIPT, ...args], { cwd: REPO_ROOT, encoding: 'utf8', shell: false, windowsHide: true });

    const ok = run(['--version', '2.13.0', '--local-tarball', tgz, '--out', out]);
    assert.equal(ok.status, 0, ok.stderr);
    const formula = fs.readFileSync(out, 'utf8');
    assert.ok(formula.includes(`  sha256 "${digest}"`));
    assert.ok(formula.includes(`  url "${buildLocalTarballUrl(tgz)}"`));
    assert.ok(formula.includes('  version "2.13.0"'));

    const same = run(['--version', '2.13.0', '--local-tarball', tgz, '--sha256', digest.toUpperCase()]);
    assert.equal(same.status, 0, same.stderr);
    assert.equal(same.stdout, formula);

    const mismatch = run(['--version', '2.13.0', '--local-tarball', tgz, '--sha256', SHA_B]);
    assert.equal(mismatch.status, 1);
    assert.match(mismatch.stderr, /does not match/);

    const missing = run(['--version', '2.13.0', '--local-tarball', path.join(dir, 'harness-mgr-0.0.0.tgz')]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /ENOENT/);

    assert.match(parseFormulaCliArgs(['--local-tarball', tgz, '--url', 'https://github.com/x']).error, /Conflicting/);
    assert.match(parseFormulaCliArgs(['--local-tarball', tgz, '--tarball', 'a.tgz']).error, /Conflicting/);
    assert.equal(parseFormulaCliArgs(['--local-tarball', tgz, '--help']).error, null);
    const help = run(['--help']);
    assert.match(help.stdout, /--local-tarball <path>/);
  } finally {
    rmTemp(dir);
  }
});

// ---------------------------------------------------------------------------
// Shared install scripts, driven with fake package managers on PATH (POSIX).
// ---------------------------------------------------------------------------

/**
 * @param {string} dir
 * @param {string} name
 * @param {string} body
 */
function writeExe(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/usr/bin/env bash\n${body}`, { mode: 0o755 });
  return file;
}

// A fake `hm` that prints a version and the two JSON reports.
const FAKE_HM = (version) => `#!/usr/bin/env bash
case "$1" in
  --version) echo "hm v${version}" ;;
  doctor) echo '{"schemaVersion":1,"summary":{"total":3}}' ;;
  list) echo '{"schemaVersion":1,"harnesses":[{"id":"claude"}]}' ;;
  *) exit 9 ;;
esac
`;

function fakeEnv(binDir, extra = {}) {
  return { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, NO_COLOR: '1', ...extra };
}

function makeFakeBrew(root) {
  const bin = path.join(root, 'bin');
  const state = path.join(root, 'state');
  fs.mkdirSync(bin);
  fs.mkdirSync(state);
  writeExe(
    bin,
    'brew',
    `state=${JSON.stringify(state)}
echo "brew $*" >> "$state/log"
case "$1" in
  list) [ -e "$state/installed" ] ;;
  info) printf '{"formulae":[{"versions":{"stable":"%s"}}],"casks":[]}' "$FAKE_TAP_VERSION" ;;
  install)
    mkdir -p "$state/prefix/bin" "$state/root/bin"
    cat > "$state/prefix/bin/hm" <<'EOF'
#!/usr/bin/env bash
case "$1" in
  --version) echo "hm v$FAKE_HM_VERSION" ;;
  doctor) [ -n "$HOME" ] && echo "$HOME" > "$FAKE_STATE/doctor-home"; echo '{"schemaVersion":1,"summary":{"total":3}}' ;;
esac
EOF
    chmod +x "$state/prefix/bin/hm"
    [ "\${FAKE_BREW_NO_LINK:-0}" = 1 ] || ln -sf "$state/prefix/bin/hm" "$state/root/bin/hm"
    touch "$state/installed" ;;
  test) exit "\${FAKE_BREW_TEST_RC:-0}" ;;
  --prefix) echo "$state/root" ;;
  uninstall)
    [ "\${FAKE_BREW_KEEP:-0}" = 1 ] && exit 0
    rm -rf "$state/prefix/bin/hm" "$state/installed"
    [ "\${FAKE_BREW_DANGLING:-0}" = 1 ] || rm -f "$state/root/bin/hm" ;;
  *) exit 64 ;;
esac
`
  );
  return { bin, state };
}

test('#764: verify-brew-install.sh installs, tests, checks hm, and uninstalls', { skip: !HAS_BASH && 'needs bash (POSIX)' }, () => {
  const root = makeTemp('hm-764-brew-');
  try {
    const { bin, state } = makeFakeBrew(root);
    const script = path.join(SCRIPTS, 'verify-brew-install.sh');
    const run = (args, extra = {}) =>
      spawnSync('bash', [script, ...args], {
        encoding: 'utf8',
        env: fakeEnv(bin, { FAKE_HM_VERSION: '2.13.0', FAKE_TAP_VERSION: '2.13.0', FAKE_STATE: state, ...extra }),
      });
    const log = () => fs.readFileSync(path.join(state, 'log'), 'utf8');

    const ok = run(['littledog-inds/tap/harness-mgr', '2.13.0']);
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);
    assert.match(ok.stdout, /Homebrew install verified: littledog-inds\/tap\/harness-mgr v2\.13\.0/);
    const order = log().split('\n').filter(Boolean).map((l) => l.split(' ')[1]);
    assert.deepEqual(order, ['list', 'install', 'test', '--prefix', 'uninstall', 'list']);
    assert.match(log(), /brew install --formula littledog-inds\/tap\/harness-mgr/);
    assert.match(log(), /brew uninstall --formula harness-mgr/);
    // hm doctor ran under a throwaway HOME, not the caller's.
    assert.notEqual(fs.readFileSync(path.join(state, 'doctor-home'), 'utf8').trim(), os.homedir());
    assert.equal(fs.existsSync(path.join(state, 'installed')), false);

    // No expected version: read it from brew info.
    fs.rmSync(path.join(state, 'log'));
    const fromInfo = run(['hm-verify/local/harness-mgr'], { FAKE_TAP_VERSION: '2.13.0' });
    assert.equal(fromInfo.status, 0, fromInfo.stderr);
    assert.match(log(), /^brew info --json=v2 hm-verify\/local\/harness-mgr$/m);

    // Version mismatch fails and the EXIT trap still uninstalls.
    const mismatch = run(['littledog-inds/tap/harness-mgr', '2.12.0']);
    assert.equal(mismatch.status, 1);
    assert.match(mismatch.stderr, /expected "hm v2\.12\.0"/);
    assert.match(log(), /brew uninstall --formula --force harness-mgr/);
    assert.equal(fs.existsSync(path.join(state, 'installed')), false);

    // brew test failure fails the check.
    assert.notEqual(run(['littledog-inds/tap/harness-mgr', '2.13.0'], { FAKE_BREW_TEST_RC: '1' }).status, 0);
    assert.equal(fs.existsSync(path.join(state, 'installed')), false);

    // An uninstall that leaves hm behind fails.
    const keep = run(['littledog-inds/tap/harness-mgr', '2.13.0'], { FAKE_BREW_KEEP: '1' });
    assert.equal(keep.status, 1);
    assert.match(keep.stderr, /left .* behind/);

    // Still installed from the previous run: refuse to start.
    const already = run(['littledog-inds/tap/harness-mgr', '2.13.0']);
    assert.equal(already.status, 1);
    assert.match(already.stderr, /already installed/);
    fs.rmSync(path.join(state, 'installed'));
    fs.rmSync(path.join(state, 'root', 'bin', 'hm'));

    // A keg that Homebrew did not link into $(brew --prefix)/bin fails, and cleanup still uninstalls.
    const unlinked = run(['littledog-inds/tap/harness-mgr', '2.13.0'], { FAKE_BREW_NO_LINK: '1' });
    assert.equal(unlinked.status, 1);
    assert.match(unlinked.stderr, /did not link/);
    assert.equal(fs.existsSync(path.join(state, 'installed')), false);

    // A dangling public link after uninstall fails.
    const dangling = run(['littledog-inds/tap/harness-mgr', '2.13.0'], { FAKE_BREW_DANGLING: '1' });
    assert.equal(dangling.status, 1);
    assert.match(dangling.stderr, /left .* behind/);
    fs.rmSync(path.join(state, 'root', 'bin', 'hm'));

    const unqualified = run(['harness-mgr', '2.13.0']);
    assert.equal(unqualified.status, 2);
    assert.match(unqualified.stderr, /fully qualified/);
  } finally {
    rmTemp(root);
  }
});

test('#764: verify-npm-install.ps1 installs into a throwaway prefix, checks hm, and uninstalls', { skip: (IS_WINDOWS || !HAS_PWSH) && 'needs pwsh (POSIX)' }, () => {
  const root = makeTemp('hm-764-npm-');
  try {
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const log = path.join(root, 'npm.log');
    writeExe(
      bin,
      'npm',
      `echo "npm $* cache=$npm_config_cache" >> ${JSON.stringify(log)}
case "$1" in
  view) echo "$FAKE_VIEW_VERSION" ;;
  install)
    prefix="$4"
    mkdir -p "$prefix/bin" "$prefix/lib/node_modules/harness-mgr"
    cat > "$prefix/bin/hm" <<'EOF'
${FAKE_HM('${FAKE_HM_VERSION}')}EOF
    chmod +x "$prefix/bin/hm" ;;
  uninstall)
    prefix="$4"
    [ "\${FAKE_NPM_KEEP:-0}" = 1 ] || rm -rf "$prefix/bin/hm" "$prefix/lib/node_modules/harness-mgr" ;;
esac
`
    );
    const script = path.join(SCRIPTS, 'verify-npm-install.ps1');
    const run = (args, extra = {}) =>
      spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', script, ...args], {
        encoding: 'utf8',
        env: fakeEnv(bin, { FAKE_HM_VERSION: '2.13.0', FAKE_VIEW_VERSION: '2.13.0', ...extra }),
      });

    const published = run(['-Package', 'harness-mgr@latest']);
    assert.equal(published.status, 0, published.stderr + published.stdout);
    assert.match(published.stdout, /ok: hm v2\.13\.0/);
    assert.match(published.stdout, /ok: hm list --json/);
    assert.match(published.stdout, /ok: hm doctor --json/);
    assert.match(published.stdout, /npm install verified: harness-mgr@latest v2\.13\.0/);
    const calls = fs.readFileSync(log, 'utf8');
    assert.match(calls, /^npm view harness-mgr@latest version /m);
    assert.match(calls, /^npm install --global --prefix \S*hm-npm-verify-\S+ --no-audit --no-fund harness-mgr@latest cache=\S*hm-npm-verify-/m);
    assert.match(calls, /^npm uninstall --global --prefix \S+ harness-mgr cache=/m);
    const prefix = /^npm install --global --prefix (\S+) /m.exec(calls)[1];
    assert.equal(fs.existsSync(path.dirname(prefix)), false, 'the throwaway prefix must be removed');

    const packed = run(['-Package', path.join(root, 'harness-mgr-2.13.0.tgz'), '-ExpectedVersion', 'v2.13.0']);
    assert.equal(packed.status, 0, packed.stderr);

    const mismatch = run(['-Package', 'harness-mgr@latest', '-ExpectedVersion', '2.12.0']);
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stdout + mismatch.stderr, /expected "hm v2\.12\.0"/);

    const badView = run(['-Package', 'harness-mgr@latest'], { FAKE_VIEW_VERSION: 'not-a-version' });
    assert.notEqual(badView.status, 0);

    const keep = run(['-Package', 'harness-mgr@latest'], { FAKE_NPM_KEEP: '1' });
    assert.notEqual(keep.status, 0);
    assert.match(keep.stdout + keep.stderr, /npm uninstall left/);
  } finally {
    rmTemp(root);
  }
});

test('#764: verify-winget-install.ps1 installs from a manifest or the catalog, checks hm, and uninstalls', { skip: (IS_WINDOWS || !HAS_PWSH) && 'needs pwsh (POSIX)' }, () => {
  const root = makeTemp('hm-764-winget-');
  try {
    const bin = path.join(root, 'bin');
    const local = path.join(root, 'LocalAppData');
    const manifests = path.join(root, 'manifest files');
    fs.mkdirSync(bin);
    fs.mkdirSync(manifests);
    const log = path.join(root, 'winget.log');
    const links = path.join(local, 'Microsoft', 'WinGet', 'Links');
    writeExe(
      bin,
      'winget-stub',
      `echo "winget $*" >> ${JSON.stringify(log)}
links=${JSON.stringify(links)}
case "$1" in
  --version) echo v1.11.0 ;;
  validate) [ -d "$3" ] ;;
  settings)
    flag=${JSON.stringify(path.join(root, 'local-enabled'))}
    case "$2" in
      export) if [ -e "$flag" ]; then echo '{"adminSettings":{"LocalManifestFiles":true}}'; else echo '{"adminSettings":{"LocalManifestFiles":false}}'; fi ;;
      --enable) touch "$flag" ;;
      --disable) [ -z "$FAKE_DISABLE_EXIT" ] || exit "$FAKE_DISABLE_EXIT"; rm -f "$flag" ;;
    esac ;;
  install)
    if [ "$2" = "--manifest" ] && [ ! -e ${JSON.stringify(path.join(root, 'local-enabled'))} ]; then exit 3; fi
    mkdir -p "$links"
    cat > "$links/hm.exe" <<'EOF'
${FAKE_HM('${FAKE_HM_VERSION}')}EOF
    chmod +x "$links/hm.exe" ;;
  uninstall)
    case "$2" in
      --manifest) [ -d "$3" ] || exit 64
                  if [ -n "$FAKE_MANIFEST_EXIT" ]; then exit "$FAKE_MANIFEST_EXIT"; fi ;;
      --product-code) [ "$3" = 'LittleDogInds.HarnessManager__DefaultSource' ] || exit 64 ;;
      --id) [ "$3" = 'LittleDogInds.HarnessManager' ] || exit 64 ;;
      *) exit 64 ;;
    esac
    [ "\${FAKE_WINGET_KEEP:-0}" = 1 ] || rm -f "$links/hm.exe" ;;
  *) exit 64 ;;
esac
`
    );
    // POSIX truncates native exit codes. Return WinGet's full HRESULT inside PowerShell.
    fs.writeFileSync(path.join(bin, 'winget.ps1'), [
      '& winget-stub @args',
      'if ($LASTEXITCODE -eq 20) { exit -1978335212 }',
      'exit $LASTEXITCODE',
    ].join('\n'));
    const script = path.join(SCRIPTS, 'verify-winget-install.ps1');
    const temp = path.join(root, 'temp');
    fs.mkdirSync(temp);
    const run = (args, extra = {}) =>
      spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', script, ...args], {
        encoding: 'utf8',
        env: fakeEnv(`${bin}${path.delimiter}${links}`, { TMPDIR: temp, LOCALAPPDATA: local, FAKE_HM_VERSION: '2.13.0', ...extra }),
      });
    const calls = () => fs.readFileSync(log, 'utf8');

    const manifest = run(['-Source', 'manifest', '-ManifestDir', manifests, '-ExpectedVersion', '2.13.0']);
    assert.equal(manifest.status, 0, manifest.stderr + manifest.stdout);
    assert.match(manifest.stdout, /WinGet manifest install verified: LittleDogInds\.HarnessManager hm v2\.13\.0/);
    const seq = calls().split('\n').filter(Boolean);
    assert.deepEqual(seq.map((l) => l.split(' ').slice(1, 3).join(' ')), [
      '--version',
      'validate --manifest',
      'settings export',
      'settings --enable',
      'install --manifest',
      'uninstall --manifest',
      'settings --disable',
    ]);
    assert.match(calls(), /^winget settings --enable LocalManifestFiles$/m);
    assert.equal(fs.existsSync(path.join(root, 'local-enabled')), false, 'LocalManifestFiles must be turned back off');

    // Already enabled on the host: leave it enabled.
    fs.writeFileSync(path.join(root, 'local-enabled'), '');
    fs.rmSync(log);
    assert.equal(run(['-Source', 'manifest', '-ManifestDir', manifests, '-ExpectedVersion', '2.13.0']).status, 0);
    assert.doesNotMatch(calls(), /settings --(enable|disable)/);
    assert.equal(fs.existsSync(path.join(root, 'local-enabled')), true);
    fs.rmSync(path.join(root, 'local-enabled'));
    const uninstallOptions = '--silent --accept-source-agreements --disable-interactivity';
    assert.ok(calls().split('\n').includes(`winget install --manifest ${manifests} --silent --accept-package-agreements --accept-source-agreements --disable-interactivity`));
    assert.ok(calls().split('\n').includes(`winget uninstall --manifest ${manifests} ${uninstallOptions}`));
    assert.doesNotMatch(calls(), /uninstall --(id|product-code)/);
    assert.equal(fs.existsSync(path.join(links, 'hm.exe')), false);

    fs.rmSync(log);
    const catalog = run(['-Source', 'catalog']);
    assert.equal(catalog.status, 0, catalog.stderr + catalog.stdout);
    assert.match(calls(), /^winget install --id LittleDogInds\.HarnessManager --exact --source winget --silent /m);
    assert.ok(calls().split('\n').includes(`winget uninstall --id LittleDogInds.HarnessManager --exact ${uninstallOptions}`));
    assert.doesNotMatch(calls(), /--version 2/);

    fs.rmSync(log);
    const pinned = run(['-Source', 'catalog', '-ExpectedVersion', 'v2.13.0']);
    assert.equal(pinned.status, 0, pinned.stderr);
    assert.match(calls(), /--version 2\.13\.0$/m);

    const manifestArgs = ['-Source', 'manifest', '-ManifestDir', manifests, '-ExpectedVersion', '2.13.0'];
    fs.rmSync(log);
    const fallback = run(manifestArgs, { FAKE_MANIFEST_EXIT: '20' });
    assert.equal(fallback.status, 0, fallback.stderr + fallback.stdout);
    assert.deepEqual(calls().split('\n').filter((l) => l.startsWith('winget uninstall')), [
      `winget uninstall --manifest ${manifests} ${uninstallOptions}`,
      `winget uninstall --product-code LittleDogInds.HarnessManager__DefaultSource --exact ${uninstallOptions}`,
    ]);
    assert.equal(fs.existsSync(path.join(links, 'hm.exe')), false);

    fs.rmSync(log);
    const failed = run(manifestArgs, { FAKE_MANIFEST_EXIT: '5' });
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /exited with code 5/);
    assert.doesNotMatch(calls(), /uninstall --(id|product-code)/);
    assert.equal(fs.existsSync(path.join(root, 'local-enabled')), false);
    fs.unlinkSync(path.join(links, 'hm.exe'));

    fs.rmSync(log);
    const mismatch = run(['-Source', 'manifest', '-ManifestDir', manifests, '-ExpectedVersion', '2.12.0']);
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stdout + mismatch.stderr, /expected "hm v2\.12\.0"/);
    assert.ok(calls().split('\n').includes(`winget uninstall --manifest ${manifests} ${uninstallOptions}`));
    assert.equal(fs.existsSync(path.join(links, 'hm.exe')), false, 'cleanup must uninstall after a failed check');

    assert.notEqual(run(['-Source', 'manifest', '-ExpectedVersion', '2.13.0']).status, 0);
    assert.notEqual(run(['-Source', 'manifest', '-ManifestDir', manifests]).status, 0);
    assert.notEqual(run(['-Source', 'nope']).status, 0);

    // hm.exe exists but its folder is not on any PATH: users cannot run hm.
    const offPath = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', script, '-Source', 'catalog'], {
      encoding: 'utf8',
      env: fakeEnv(bin, { LOCALAPPDATA: local, FAKE_HM_VERSION: '2.13.0' }),
    });
    assert.notEqual(offPath.status, 0);
    assert.match(offPath.stdout + offPath.stderr, /does not resolve to the WinGet hm\.exe on PATH/);
    assert.equal(fs.existsSync(path.join(links, 'hm.exe')), false, 'cleanup must uninstall');

    const shadow = writeExe(bin, 'hm.exe', 'exit 99');
    const shadowed = run(manifestArgs);
    assert.notEqual(shadowed.status, 0);
    assert.match(shadowed.stderr, /does not resolve to the WinGet hm\.exe on PATH/);
    assert.equal(fs.existsSync(path.join(links, 'hm.exe')), false);
    fs.unlinkSync(shadow);

    const restore = run(manifestArgs, { FAKE_DISABLE_EXIT: '7' });
    assert.notEqual(restore.status, 0);
    assert.match(restore.stderr, /settings --disable LocalManifestFiles exited with code 7/);
    assert.doesNotMatch(restore.stdout, /install verified/);
    assert.equal(fs.existsSync(path.join(root, 'local-enabled')), true);
    assert.equal(fs.existsSync(path.join(links, 'hm.exe')), false);
    assert.deepEqual(fs.readdirSync(temp).filter((name) => name.startsWith('hm-winget-verify-')), []);
    fs.unlinkSync(path.join(root, 'local-enabled'));

    const bothFailed = run(manifestArgs, { FAKE_HM_VERSION: '2.12.0', FAKE_DISABLE_EXIT: '7' });
    assert.notEqual(bothFailed.status, 0);
    assert.match(bothFailed.stderr, /expected "hm v2\.13\.0"/);
    assert.match(bothFailed.stderr, /settings --disable LocalManifestFiles exited with code 7/);
    assert.deepEqual(fs.readdirSync(temp).filter((name) => name.startsWith('hm-winget-verify-')), []);
    fs.unlinkSync(path.join(root, 'local-enabled'));

    const keep = run(manifestArgs, { FAKE_WINGET_KEEP: '1' });
    assert.notEqual(keep.status, 0);
    assert.match(keep.stdout + keep.stderr, /left hm\.exe behind/);
    const already = run(['-Source', 'catalog']);
    assert.notEqual(already.status, 0);
    assert.match(already.stdout + already.stderr, /already installed/);
  } finally {
    rmTemp(root);
  }
});

// ---------------------------------------------------------------------------
// Workflow wiring
// ---------------------------------------------------------------------------

/**
 * @param {string} yml
 * @returns {string[]} the bodies of every `run:` step
 */
function runBlocks(yml) {
  const blocks = [];
  const lines = yml.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(?:- )?run: ?(.*)$/.exec(lines[i]);
    if (!m) continue;
    if (!/^[|>]/.test(m[2])) {
      blocks.push(m[2]);
      continue;
    }
    const body = [];
    for (i++; i < lines.length && (lines[i].trim() === '' || lines[i].search(/\S/) > m[1].length); i++) body.push(lines[i]);
    i--;
    blocks.push(body.join('\n'));
  }
  return blocks;
}

/**
 * @param {string} yml
 * @param {string} job
 */
function jobBlock(yml, job) {
  const start = yml.indexOf(`\n  ${job}:\n`);
  assert.notEqual(start, -1, `missing job ${job}`);
  const next = yml.slice(start + 1).search(/\n  [a-z][a-z0-9-]*:\n/);
  return next === -1 ? yml.slice(start) : yml.slice(start, start + 1 + next);
}

// Run the workflow's actual catalog probe with a fake WinGet. The stand-in for
// the next step records whether the probe requested an install, and which version.
test('#770: only catalog absence skips the live install', { skip: !HAS_PWSH && 'needs pwsh' }, () => {
  const root = makeTemp('hm-770-catalog-');
  try {
    const scripts = path.join(root, 'scripts');
    fs.mkdirSync(scripts);
    fs.writeFileSync(path.join(root, 'winget.ps1'), [
      "Set-Content -LiteralPath $env:SHOW_ARGS -Value ($args -join ' ')",
      'exit ([int]$env:SHOW_EXIT)',
    ].join('\n'));
    fs.writeFileSync(path.join(scripts, 'verify-winget-install.ps1'),
      'param($Source, $ExpectedVersion)\nWrite-Output "install [$Source] [$ExpectedVersion]"');
    const step = runBlocks(read('.github', 'workflows', 'verify-distribution.yml'))
      .find((body) => body.includes('& $winget @showArgs'));
    assert.ok(step);
    const probe = path.join(root, 'probe.ps1');
    fs.writeFileSync(probe, step);
    const log = path.join(root, 'args');
    for (const [version, code, outcome] of [
      ['latest', -1978335212, 'notice'],
      ['2.13.0', -1978335209, 'notice'],
      ['latest', -1978335209, 'error'],
      ['2.13.0', -1978335217, 'error'], // APPINSTALLER_CLI_ERROR_SOURCE_DATA_MISSING
      ['2.13.0', 0, 'install'],
      ['latest', 0, 'install'],
    ]) {
      const res = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', probe], {
        cwd: root, encoding: 'utf8', shell: false,
        env: fakeEnv(root, { EXPECT_VERSION: version, SHOW_EXIT: String(code), SHOW_ARGS: log }),
      });
      assert.equal(fs.readFileSync(log, 'utf8').trim(),
        'show --id LittleDogInds.HarnessManager --exact --source winget --accept-source-agreements --disable-interactivity'
        + (version === 'latest' ? '' : ` --version ${version}`));
      fs.unlinkSync(log);
      if (outcome === 'error') {
        assert.equal(res.status, 1, res.stderr);
        assert.ok(res.stderr.includes(`winget show exited with code ${code}`));
      } else {
        assert.equal(res.status, 0, res.stderr);
      }
      assert.equal(res.stdout.includes('::notice::'), outcome === 'notice');
      assert.equal(res.stdout.includes(`install [catalog] [${version === 'latest' ? '' : version}]`), outcome === 'install');
    }
  } finally {
    rmTemp(root);
  }
});

test('#770: unknown local manifest policy stops before any policy change or install', { skip: !HAS_PWSH && 'needs pwsh' }, () => {
  const root = makeTemp('hm-770-policy-');
  try {
    fs.writeFileSync(path.join(root, 'winget.ps1'), [
      "Add-Content -LiteralPath $env:WINGET_LOG -Value ($args -join ' ')",
      "if ($args[0] -eq 'settings' -and $args[1] -eq 'export') {",
      '  Write-Output $env:SETTINGS_JSON',
      '  exit ([int]$env:SETTINGS_EXIT)',
      '}',
      'exit 0',
    ].join('\n'));
    const log = path.join(root, 'calls');
    for (const [json, code] of [
      ['{', 0], ['{}', 0], ['{"adminSettings":{}}', 0],
      ['{"adminSettings":{"LocalManifestFiles":null}}', 0],
      ['{"adminSettings":{"LocalManifestFiles":"false"}}', 0],
      ['[{"adminSettings":{"LocalManifestFiles":true}}]', 0],
      ['{"adminSettings":{"LocalManifestFiles":false}}', 5],
    ]) {
      const res = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', path.join(SCRIPTS, 'verify-winget-install.ps1'),
        '-Source', 'manifest', '-ManifestDir', root, '-ExpectedVersion', '2.13.0'], {
        encoding: 'utf8', shell: false,
        env: fakeEnv(root, { LOCALAPPDATA: root, WINGET_LOG: log, SETTINGS_JSON: json, SETTINGS_EXIT: String(code) }),
      });
      assert.equal(res.status, 1, res.stderr);
      assert.match(res.stderr, /winget settings export/);
      assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split(/\r?\n/), ['--version', `validate --manifest ${root}`, 'settings export']);
      fs.unlinkSync(log);
    }
  } finally {
    rmTemp(root);
  }
});

test('#770: fresh Windows PATH honors machine precedence, expands user entries, and ignores process-only entries',
  { skip: (!IS_WINDOWS || !HAS_PWSH) && 'needs Windows PowerShell Core' }, () => {
    const root = makeTemp('hm-770-path-');
    try {
      const links = path.join(root, 'WinGet Links');
      fs.mkdirSync(links);
      fs.writeFileSync(path.join(links, 'hm.exe'), '');
      fs.writeFileSync(path.join(root, 'hm.cmd'), '@exit /b 1');
      const probe = path.join(root, 'probe.ps1');
      fs.writeFileSync(probe, [
        'param($Helper, $Root, $Links)',
        '. $Helper',
        '$original = $env:PATH',
        '$env:WINGET_TEST_LINKS = $Links',
        "$exe = Join-Path $Links 'hm.exe'",
        "if (Test-HmOnPath $exe $Root $Links) { throw 'machine hm.cmd shadows user hm.exe' }",
        "if (-not (Test-HmOnPath $exe '%WINGET_TEST_LINKS%' $Root)) { throw 'first hm.exe must win' }",
        "if (-not (Test-HmOnPath $exe '' '%WINGET_TEST_LINKS%')) { throw 'missing user hm.exe' }",
        "if (Test-HmOnPath $exe '' '') { throw 'process PATH must not leak into fresh PATH' }",
        "if ($original -cne $env:PATH) { throw 'process PATH changed' }",
      ].join('\n'));
      const res = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', probe,
        path.join(SCRIPTS, 'winget-path.ps1'), root, links], { encoding: 'utf8', shell: false, env: fakeEnv(links) });
      assert.equal(res.status, 0, res.stderr);
    } finally {
      rmTemp(root);
    }
  });

test('#789: both Homebrew jobs trust each tap before loading its formula', () => {
  for (const [workflow, job, local] of [
    ['verify-distribution.yml', 'homebrew', 'hm-verify/local'],
    ['release.yml', 'homebrew-verify', 'hm-verify/release'],
  ]) {
    const steps = runBlocks(jobBlock(read('.github', 'workflows', workflow), job));
    for (const tap of ['littledog-inds/tap', local]) {
      const live = tap === 'littledog-inds/tap';
      const create = live ? `brew tap ${tap}` : `brew tap-new --no-git ${tap}`;
      const lines = steps.map((step) => step.split('\n').map((line) => line.trim()))
        .find((step) => step.includes(create));
      assert.ok(lines, `${workflow}: missing ${create}`);
      const guard = lines.indexOf('if brew command trust >/dev/null 2>&1; then');
      assert.ok(guard > lines.indexOf(create));
      assert.equal(lines[guard + 1], `brew trust ${tap}`);
      assert.equal(lines[guard + 2], 'fi');
      const firstUse = live ? `brew info --json=v2 ${tap}/` : `bash scripts/verify-brew-install.sh ${tap}/`;
      assert.ok(lines.findIndex((line) => line.startsWith(firstUse)) > guard + 2);
    }
  }
});

test('#764: verify-distribution.yml triggers, inputs, permissions, and pinned actions', () => {
  const yml = read('.github', 'workflows', 'verify-distribution.yml');
  assert.match(yml, /^on:\n {2}workflow_dispatch:\n {4}inputs:\n {6}version:/m);
  assert.match(yml, / {6}mode:\n[\s\S]*?type: choice\n {8}options:\n {10}- both\n {10}- published\n {10}- packed\n/);
  assert.match(yml, /schedule:\n {4}- cron: '\d+ \d+ \* \* [0-6]'/);
  assert.match(yml, /^permissions:\n {2}contents: read\n\n/m);
  assert.doesNotMatch(yml, /: write\b/);
  assert.doesNotMatch(yml, /secrets\./);
  assert.doesNotMatch(yml, /pull_request|workflow_run/);
  for (const line of yml.split('\n').filter((l) => /^\s*(?:- )?uses:/.test(l))) {
    assert.match(line, /uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\S+$/, line);
  }
  for (const body of runBlocks(yml)) {
    assert.ok(!body.includes('${{'), `run: block must not interpolate expressions:\n${body}`);
  }
});

test('#764: verify-distribution.yml covers npm, Homebrew, portable zip, and WinGet on the right runners', () => {
  const yml = read('.github', 'workflows', 'verify-distribution.yml');
  const npm = jobBlock(yml, 'npm');
  assert.match(npm, /os: \[ubuntu-latest, macos-latest, windows-latest\]/);
  assert.ok(npm.includes('./scripts/verify-npm-install.ps1 -Package "harness-mgr@$env:NPM_VERSION"'));
  assert.ok(npm.includes('npm pack --json --pack-destination $dest'));
  assert.ok(npm.includes("node -p \"require('./package.json').version\""));
  assert.ok(npm.includes('-ExpectedVersion $version'));

  const brew = jobBlock(yml, 'homebrew');
  assert.ok(brew.includes('runs-on: macos-latest'));
  assert.ok(brew.includes('brew tap littledog-inds/tap'));
  assert.ok(brew.includes('bash scripts/verify-brew-install.sh littledog-inds/tap/harness-mgr'));
  assert.ok(brew.includes('node scripts/generate-homebrew-formula.mjs --version "$version" --local-tarball "$tarball"'));
  assert.ok(brew.includes('ruby -c "${work}/harness-mgr.rb"'));
  assert.ok(brew.includes('brew tap-new --no-git hm-verify/local'));
  assert.ok(brew.includes('bash scripts/verify-brew-install.sh hm-verify/local/harness-mgr "$version"'));

  const win = jobBlock(yml, 'windows');
  assert.ok(win.includes('runs-on: windows-latest'));
  assert.ok(win.includes('--pattern $zipName --pattern SHA256SUMS.txt'));
  assert.ok(win.includes('check-sha256 --file $zip --sums $sums'));
  assert.ok(win.includes("Join-Path $portable 'hm.exe'"));
  assert.ok(win.includes('doctor --json'));
  assert.ok(win.includes('node scripts/update-winget-manifests.mjs'));
  assert.ok(win.includes('./scripts/verify-winget-install.ps1 -Source manifest'));
  assert.ok(win.includes("@('show', '--id', 'LittleDogInds.HarnessManager', '--exact'"));
  assert.ok(win.includes('::notice::'));
  assert.ok(win.includes('./scripts/verify-winget-install.ps1 -Source catalog'));

  // Every job respects the mode input.
  assert.ok(npm.includes("needs.resolve.outputs.published == 'true'") && npm.includes("needs.resolve.outputs.packed == 'true'"));
  assert.ok(brew.includes("needs.resolve.outputs.published == 'true'") && brew.includes("needs.resolve.outputs.packed == 'true'"));
  assert.ok(win.includes("if: needs.resolve.outputs.published == 'true'"));
});

test('#764: verify-winget-install.ps1 runs the real winget commands the issue names', () => {
  const ps1 = read('scripts', 'verify-winget-install.ps1');
  assert.ok(ps1.includes("@('validate', '--manifest', $ManifestDir)"));
  assert.ok(ps1.includes("@('settings', '--enable', 'LocalManifestFiles')"));
  assert.ok(ps1.includes("@('settings', '--disable', 'LocalManifestFiles')"));
  assert.ok(ps1.includes("@('install', '--manifest', $ManifestDir, '--silent') + $agree"));
  assert.ok(ps1.includes("'--accept-package-agreements', '--accept-source-agreements'"));
  assert.ok(ps1.includes('uninstall --manifest $ManifestDir'));
  assert.ok(ps1.includes("@('uninstall', '--id', $PackageId, '--exact')"));
  assert.ok(ps1.includes("[string]$PackageId = 'LittleDogInds.HarnessManager'"));
});

test('#1415: WinGet submission waits only for release and dedicated Windows verification', () => {
  const yml = read('.github', 'workflows', 'release.yml');
  const matrix = jobBlock(yml, 'post-release-verify');
  assert.ok(matrix.includes('os: [ubuntu-latest, macos-latest, windows-latest]'));
  assert.ok(matrix.includes('Verify fresh install and upgrade (POSIX)'));
  assert.ok(matrix.includes('Verify fresh install and upgrade (Windows)'));
  assert.ok(!matrix.includes('verify-winget-install.ps1'));

  const verify = jobBlock(yml, 'winget-verify');
  assert.match(verify, /^    needs: release$/m);
  assert.match(verify, /^    runs-on: windows-latest$/m);
  assert.match(verify, /^      contents: read$/m);
  assert.ok(verify.includes('persist-credentials: false'));
  assert.ok(verify.includes('ref: ${{ github.sha }}'));
  assert.ok(verify.includes('package-manager-cache: false'));
  assert.ok(verify.includes('gh release download'));
  assert.ok(verify.includes('Get-FileHash -Algorithm SHA256 -LiteralPath $zipPath'));
  assert.ok(verify.includes('validate --manifest $manifestDir'));
  assert.doesNotMatch(verify, /matrix:|continue-on-error:|secrets\.|scripts[\\/]install\.(?:ps1|sh)\b/);
  assert.match(jobBlock(yml, 'winget-publish'), /^    needs: \[release, winget-verify\]$/m);
});

test('#1415: both upgrade guides refresh WinGet before the exact package upgrade', () => {
  for (const doc of [read('README.md'), read('packaging', 'winget', 'README.md')]) {
    assert.match(doc, /^winget source update\r?\nwinget upgrade --id LittleDogInds\.HarnessManager --exact$/m);
  }
});

test('#764: release.yml installs the release with real winget and brew before and after publishing', () => {
  const yml = read('.github', 'workflows', 'release.yml');
  const verify = jobBlock(yml, 'winget-verify');
  assert.ok(verify.includes('& .\\scripts\\verify-winget-install.ps1 -Source manifest -ManifestDir $manifestDir -ExpectedVersion $env:PKG_VERSION'));
  assert.ok(verify.includes("throw 'winget CLI is required to validate and install the WinGet manifests.'"));

  const brew = jobBlock(yml, 'homebrew-verify');
  assert.ok(brew.includes('needs: [release, homebrew-bump]'));
  assert.ok(brew.includes("if: needs.release.outputs.prerelease != 'true'"));
  assert.ok(brew.includes('runs-on: macos-latest'));
  assert.ok(brew.includes('persist-credentials: false'));
  assert.ok(brew.includes('package-manager-cache: false'));
  assert.ok(brew.includes('--tarball "$TARBALL_NAME"'));
  assert.ok(brew.includes('--sha256 "$TARBALL_SHA256"'));
  assert.ok(brew.includes('bash scripts/verify-brew-install.sh hm-verify/release/harness-mgr "$PKG_VERSION"'));
  assert.ok(brew.includes('brew tap littledog-inds/tap'));
  assert.ok(brew.includes('bash scripts/verify-brew-install.sh littledog-inds/tap/harness-mgr "$PKG_VERSION"'));
  assert.doesNotMatch(brew, /secrets\./);
  for (const body of [...runBlocks(verify), ...runBlocks(brew)]) {
    assert.ok(!body.includes('${{'), `run: block must not interpolate expressions:\n${body}`);
  }
});

test('#764: docs/ci.md documents verify-distribution.yml and the release install checks', () => {
  const doc = read('docs', 'ci.md');
  assert.ok(doc.includes('[`verify-distribution.yml`](../.github/workflows/verify-distribution.yml)'));
  assert.ok(doc.includes('## Distribution install checks'));
  assert.ok(doc.includes('`homebrew-verify`'));
  assert.ok(doc.includes('winget install --manifest'));
  for (const script of ['verify-npm-install.ps1', 'verify-brew-install.sh', 'verify-winget-install.ps1', 'verify-distribution.mjs']) {
    assert.ok(doc.includes(script), script);
    assert.ok(fs.existsSync(path.join(SCRIPTS, script)), script);
  }
});
