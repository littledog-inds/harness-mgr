// Seeded Fuzz Monkey lifecycle QA runner (#630): determinism, coverage, shims, oracle, and the CLI.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { createRng, createStream, createStreams, deriveSeed, hashLabel, parseSeed } from '../../scripts/lib/rng.mjs';
import {
  ACTIONS,
  CONFIG_FAULTS,
  ENV_AXES,
  STRATA,
  allPairs,
  buildPlan,
  canonicalJson,
  envForSeed,
  initialModel,
  pairwiseCoveringArray,
  planHash,
  rowPairs,
  snapshotFromSources,
  stratifiedSample,
  validActions,
} from '../../scripts/lib/fuzz-monkey-plan.mjs';
import {
  FAULT_ORACLE,
  KNOWN_GAPS,
  assertInsideSandbox,
  checkCommandInvariants,
  doctorFindingKeys,
  doctorItemsFor,
  fixOutcomes,
  fixableFindings,
  matchKnownGap,
  treeDiff,
  treeFingerprint,
} from '../../scripts/lib/fuzz-monkey-oracle.mjs';
import { classifyCommand, parseShellScript, splitWords, stripVersion } from '../../scripts/lib/fuzz-monkey-shim-runtime.mjs';
import { buildShimPackages, createFuzzMonkeySandbox, hostManifest, installArgv, kindOfId, setShimFaults, writeShimConfig } from '../../scripts/lib/fuzz-monkey-sandbox.mjs';
import { buildTape, loadCatalog, parseFuzzMonkeyArgs, readReplay, runFuzzMonkey, shrinkPlan, TAPE_KIND } from '../../scripts/fuzz-monkey-lifecycle-qa.mjs';
import { mcpHandshake } from '../../scripts/e2e-lifecycle-smoke.mjs';

const execFileP = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RUNNER = path.join(ROOT, 'scripts', 'fuzz-monkey-lifecycle-qa.mjs');
const SHIM = path.join(ROOT, 'scripts', 'lib', 'fuzz-monkey-shim-runtime.mjs');
const IS_WIN = process.platform === 'win32';

const tempDir = (t, prefix = 'hm-630-') => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// ---------------------------------------------------------------------------------------------
// rng.mjs

test('#630 rng: mulberry32 is stable across runs and matches the #444 fuzzer stream', () => {
  const a = createRng(42);
  const b = createRng(42);
  const xs = Array.from({ length: 5 }, () => a());
  assert.deepEqual(xs, Array.from({ length: 5 }, () => b()));
  assert.ok(xs.every((x) => x >= 0 && x < 1));
  // Pinned values: a change here would silently re-map every recorded seed and replay tape.
  assert.deepEqual(
    Array.from({ length: 3 }, createRng(1)).map((f) => f.toFixed(10)),
    ['0.6270739406', '0.0027357212', '0.5274470400']
  );
});

test('#630 rng: sub-streams are independent, so a new dimension does not perturb existing seeds', () => {
  const small = createStreams(7, ['walk']);
  const big = createStreams(7, ['env', 'items', 'faults', 'walk', 'brand-new-dimension']);
  const draw = (s) => Array.from({ length: 8 }, () => s.int(0, 1000));
  assert.deepEqual(draw(small.walk), draw(big.walk));
  assert.notDeepEqual(draw(createStream(7, 'env')), draw(createStream(7, 'walk')));
  assert.notEqual(deriveSeed(7, 'env'), deriveSeed(8, 'env'));
  assert.equal(hashLabel('walk'), hashLabel('walk'));
  const s = createStream(3, 'x');
  assert.deepEqual(s.shuffle([1, 2, 3, 4]).sort(), [1, 2, 3, 4]);
  assert.equal(typeof s.chance(0.5), 'boolean');
});

test('#630 rng: parseSeed accepts 32-bit unsigned integers only', () => {
  assert.equal(parseSeed('0'), 0);
  assert.equal(parseSeed(' 4294967295 '), 4294967295);
  for (const bad of ['4294967296', '-1', '1.5', '0x10', '', 'abc', '12345678901', null, undefined]) assert.equal(parseSeed(bad), null, String(bad));
});

// ---------------------------------------------------------------------------------------------
// fuzz-monkey-plan.mjs

const catalog = loadCatalog();

test('#630 plan: the catalog snapshot is sorted, stratified, and hashed by content', () => {
  for (const kind of STRATA) {
    const list = catalog.strata[kind];
    assert.ok(list.length > 0, kind);
    assert.deepEqual(list, [...list].sort(), kind);
  }
  const again = snapshotFromSources([{ id: 'b' }, { id: 'a' }, { id: 'a' }, null], { mcps: [{ id: 'mcp-z' }] });
  assert.deepEqual(again.strata.harness, ['a', 'b']);
  assert.equal(again.hash, snapshotFromSources([{ id: 'a' }, { id: 'b' }], { mcps: [{ id: 'mcp-z' }] }).hash);
  assert.notEqual(again.hash, snapshotFromSources([{ id: 'a' }], { mcps: [{ id: 'mcp-z' }] }).hash);
});

test('#630 plan: N consecutive seeds cover 100% of every catalog stratum', () => {
  const longest = Math.max(...STRATA.map((k) => catalog.strata[k].length));
  for (const start of [0, 1000]) {
    const seen = new Set();
    for (let s = start; s < start + longest; s++) for (const it of stratifiedSample(catalog.strata, s)) seen.add(it.id);
    for (const kind of STRATA) for (const id of catalog.strata[kind]) assert.ok(seen.has(id), `${id} not covered from seed ${start}`);
  }
  // Every sample draws from every stratum, with no duplicates.
  const one = stratifiedSample(catalog.strata, 5);
  assert.deepEqual([...new Set(one.map((x) => x.kind))].sort(), [...STRATA].sort());
  assert.equal(new Set(one.map((x) => x.id)).size, one.length);
  assert.deepEqual(stratifiedSample({ harness: ['only'] }, 9, { perStratum: 3 }), [{ id: 'only', kind: 'harness' }]);
});

test('#630 plan: the pairwise covering array covers every value pair of every axis pair', () => {
  const rows = pairwiseCoveringArray(ENV_AXES);
  const covered = new Set(rows.flatMap(rowPairs));
  for (const pair of allPairs(ENV_AXES)) assert.ok(covered.has(pair), pair);
  // Far smaller than the full cartesian product.
  const full = Object.values(ENV_AXES).reduce((n, v) => n * v.length, 1);
  assert.ok(rows.length < full / 50, `${rows.length} rows`);
  for (const row of rows) for (const [axis, value] of Object.entries(row)) assert.ok(ENV_AXES[axis].includes(value));
  // Consecutive seeds walk the rows in order and wrap.
  assert.equal(envForSeed(0).row, 0);
  assert.equal(envForSeed(rows.length).row, 0);
  assert.equal(envForSeed(rows.length + 3).row, 3);
  assert.deepEqual(pairwiseCoveringArray({ a: ['1'], b: ['x', 'y'] }), [{ a: '1', b: 'x' }, { a: '1', b: 'y' }]);
});

test('#630 plan: the same seed gives an identical plan and plan hash; a shorter walk is a prefix', () => {
  for (const seed of [0, 1, 2, 3, 630, 4294967295]) {
    const a = buildPlan({ seed, steps: 30, catalog, hmVersion: '1.0.0' });
    const b = buildPlan({ seed, steps: 30, catalog, hmVersion: '1.0.0' });
    assert.equal(canonicalJson(a), canonicalJson(b));
    assert.equal(planHash(a), planHash(b));
    assert.match(planHash(a), /^[0-9a-f]{64}$/);
    const short = buildPlan({ seed, steps: 10, catalog, hmVersion: '1.0.0' });
    assert.deepEqual(short.walk, a.walk.slice(0, 10));
    assert.equal(a.catalogHash, catalog.hash);
  }
  assert.notEqual(planHash(buildPlan({ seed: 1, catalog })), planHash(buildPlan({ seed: 2, catalog })));
  assert.notEqual(planHash(buildPlan({ seed: 1, catalog, hmVersion: 'a' })), planHash(buildPlan({ seed: 1, catalog, hmVersion: 'b' })));
  // The `hash` field itself is never part of the hash.
  const p = buildPlan({ seed: 9, catalog });
  assert.equal(planHash({ ...p, hash: 'x' }), planHash(p));
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }), canonicalJson({ a: [2, { c: 2, d: 1 }], b: 1 }));
});

test('#630 plan: every walk step is valid for the planned model and uses known actions and faults', () => {
  const kinds = new Set();
  for (let seed = 0; seed < 60; seed++) {
    const plan = buildPlan({ seed, steps: 40, catalog });
    assert.equal(plan.walk[0].action, 'install', 'the first step always installs');
    let model = initialModel();
    const installed = new Set();
    for (const step of plan.walk) {
      assert.ok(ACTIONS.includes(step.action));
      assert.ok(validActions(model, plan.items).includes(step.action), `seed ${seed} step ${step.i} ${step.action}`);
      kinds.add(step.action);
      if (step.fault) assert.ok(CONFIG_FAULTS.includes(step.fault));
      if (step.action === 'uninstall') assert.ok(installed.has(step.item));
      if (step.action === 'install' && !step.shimFault) installed.add(step.item);
      if (step.action === 'uninstall') installed.delete(step.item);
      model = {
        installed: [...installed],
        faults: step.action === 'fault' ? [...model.faults, step.fault] : step.action === 'fix' ? [] : model.faults,
        backups: model.backups + (step.action === 'backup' ? 1 : 0),
      };
    }
  }
  assert.deepEqual([...kinds].sort(), [...ACTIONS].sort(), 'every action appears across 60 seeds');
});

// ---------------------------------------------------------------------------------------------
// fuzz-monkey-oracle.mjs

function oracleSandbox(t) {
  const root = tempDir(t, 'hm-630-oracle-');
  const home = path.join(root, 'home');
  const configs = {
    claude: path.join(home, '.claude.json'),
    claudeSettings: path.join(home, '.claude', 'settings.json'),
    codex: path.join(home, '.codex', 'config.toml'),
    gemini: path.join(home, '.gemini', 'settings.json'),
  };
  for (const f of Object.values(configs)) fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(configs.claude, '{"mcpServers":{}}\n');
  fs.writeFileSync(configs.claudeSettings, '{\n  "hooks": {}\n}\n');
  fs.writeFileSync(configs.codex, 'model = "x"\n[mcp_servers.a]\ncommand = "node"\n');
  fs.writeFileSync(configs.gemini, '{"theme":"Default"}\n');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const launcher = path.join(bin, 'tool');
  fs.writeFileSync(launcher, '#!/bin/sh\n');
  return { root, configs, skillsDir: path.join(home, '.claude', 'skills'), offPathDir: path.join(root, 'offpath'), backupDir: path.join(root, 'backups'), launchers: [launcher] };
}

test('#630 oracle: every fault injects real damage inside the sandbox', (t) => {
  assert.deepEqual(Object.keys(FAULT_ORACLE).sort(), [...CONFIG_FAULTS].sort());
  for (const fault of CONFIG_FAULTS) {
    const ctx = oracleSandbox(t);
    const before = treeFingerprint(ctx.configs);
    const target = FAULT_ORACLE[fault].inject(ctx);
    assert.ok(target, `${fault} injected nothing`);
    assert.ok(!path.relative(ctx.root, target).startsWith('..'), fault);
    assert.equal(FAULT_ORACLE[fault].expect.tolerated, true);
    assert.equal(FAULT_ORACLE[fault].present(target), true, `${fault} is not present right after injection`);
    const after = treeFingerprint(ctx.configs);
    if (['truncated-json', 'trailing-comma', 'bom', 'crlf', 'toml-backslash', 'duplicate-hook'].includes(fault)) {
      assert.ok(treeDiff(before, after).length === 1, `${fault} changed ${treeDiff(before, after)}`);
    }
    if (fault === 'read-only-config') {
      assert.equal(fs.statSync(target).mode & 0o200, 0);
      fs.chmodSync(target, 0o600);
    }
    if (fault === 'deleted-binary') assert.equal(fs.existsSync(ctx.launchers[0]), false);
    if (fault === 'offpath-binary') assert.ok(fs.existsSync(path.join(ctx.offPathDir, 'tool')));
    if (fault === 'dangling-skill-link') assert.equal(fs.existsSync(target), false, 'the link must dangle');
    if (fault === 'stale-lock') assert.ok(Date.now() - fs.statSync(target).mtimeMs > 30 * 60_000);
    if (fault === 'duplicate-hook') {
      const hooks = JSON.parse(fs.readFileSync(ctx.configs.claudeSettings, 'utf8')).hooks.PreToolUse;
      assert.equal(hooks.length, 2);
      assert.deepEqual(hooks[0], hooks[1]);
    }
    if (fault === 'bom') assert.equal(fs.readFileSync(target, 'utf8').charCodeAt(0), 0xfeff);
    if (fault === 'crlf') assert.match(fs.readFileSync(target, 'utf8'), /\r\n/);
    if (fault === 'toml-backslash') assert.match(fs.readFileSync(target, 'utf8'), /"C:\\Users/);
  }
});

test('#630 oracle: faults that need a target report nothing when there is none', (t) => {
  const ctx = { ...oracleSandbox(t), launchers: [] };
  assert.equal(FAULT_ORACLE['deleted-binary'].inject(ctx), null);
  assert.equal(FAULT_ORACLE['offpath-binary'].inject(ctx), null);
  fs.writeFileSync(ctx.configs.claudeSettings, 'not json');
  assert.equal(FAULT_ORACLE['duplicate-hook'].inject(ctx), null);
});

test('#630 oracle: assertInsideSandbox refuses outside, traversal, and symlinked paths', (t) => {
  const root = tempDir(t);
  fs.mkdirSync(path.join(root, 'a'));
  assert.equal(assertInsideSandbox(root, path.join(root, 'a', 'f.json')), path.join(root, 'a', 'f.json'));
  assert.throws(() => assertInsideSandbox(root, root), /outside/);
  assert.throws(() => assertInsideSandbox(root, path.join(root, '..', 'x')), /outside/);
  assert.throws(() => assertInsideSandbox(root, path.join(os.tmpdir(), 'x')), /outside/);
  const outside = tempDir(t, 'hm-630-out-');
  try {
    fs.symlinkSync(outside, path.join(root, 'link'), IS_WIN ? 'junction' : 'dir');
  } catch {
    return;
  }
  assert.throws(() => assertInsideSandbox(root, path.join(root, 'link', 'f.json')), /symlink/);
});

test('#630 oracle: command invariants catch bad exit codes, invalid JSON, stack traces, and programming errors', () => {
  const ok = { args: ['status', '--json'], code: 0, stdout: '{"a":1}', stderr: '' };
  assert.deepEqual(checkCommandInvariants(ok), []);
  assert.deepEqual(checkCommandInvariants({ ...ok, code: 2 }), []);
  const ids = (r) => checkCommandInvariants({ ...ok, ...r }).map((v) => v.id);
  assert.deepEqual(ids({ code: 3 }), ['exit-code']);
  assert.deepEqual(ids({ code: null }), ['exit-code']);
  assert.deepEqual(ids({ timedOut: true, code: null }), ['timeout']);
  assert.deepEqual(ids({ stdout: '' }), ['invalid-json']);
  assert.deepEqual(ids({ stdout: 'Done.\n{"a":1}' }), ['invalid-json']);
  assert.deepEqual(ids({ args: ['status'], stdout: 'plain text' }), []);
  assert.deepEqual(ids({ stderr: 'Error: boom\n    at run (/app/src/x.js:10:5)\n' }), ['stack-trace']);
  assert.deepEqual(ids({ stderr: 'Error\n    at file:///C:/app/x.mjs:1:2\n' }), ['stack-trace']);
  assert.deepEqual(ids({ stderr: "TypeError: Cannot read properties of undefined (reading 'x')" }), ['programming-error']);
  // A config parse error reported to the user is not a programming error.
  assert.deepEqual(ids({ stdout: '{"error":"SyntaxError: Unexpected token } in settings.json"}' }), []);
});

test('#630 oracle: doctor keys, fixable findings, trees, and known gaps', (t) => {
  const item = (kind, fixTier, key, extra = {}) => ({ kind, fixTier, severity: 'error', key, title: key, ...extra });
  const a = { items: [item('toolchain', 'confirm-with-diff', 'toolchain:uvx'), item('config-syntax', 'manual-guided', 'config-syntax:claude:/x/settings.json', { path: '/x/settings.json' })] };
  const b = { items: [...a.items].reverse() };
  assert.deepEqual(doctorFindingKeys(a), doctorFindingKeys(b));
  assert.deepEqual(doctorFindingKeys(null), []);
  assert.deepEqual(fixableFindings(a).map((f) => f.key), ['toolchain:uvx']);
  assert.deepEqual(fixableFindings({ items: [item('x', 'safe-auto', 'k')] }).map((f) => f.key), ['k']);
  assert.equal(doctorItemsFor(a, 'config-syntax', '/x/settings.json').length, 1);
  assert.equal(doctorItemsFor(a, 'config-syntax', '/y/other.json').length, 0);
  assert.equal(doctorItemsFor(a, 'toolchain', '/x/settings.json').length, 0);
  const outcomes = fixOutcomes({ applied: [{ key: 'a' }], skipped: [{ key: 'b', status: 'skipped', reason: 'Manual-guided diagnostic' }], failed: [{ key: 'c', error: 'Disabled in a sandbox session.' }] });
  assert.deepEqual(outcomes.get('a'), { status: 'applied', reason: '' });
  assert.deepEqual(outcomes.get('c'), { status: 'failed', reason: 'Disabled in a sandbox session.' });
  assert.equal(fixOutcomes(null).size, 0);
  const dir = tempDir(t);
  const f = path.join(dir, 'x.json');
  fs.writeFileSync(f, '{}');
  const t1 = treeFingerprint({ x: f, missing: path.join(dir, 'nope') });
  assert.equal(t1.missing, 'absent');
  fs.writeFileSync(f, '{"a":1}');
  assert.deepEqual(treeDiff(t1, treeFingerprint({ x: f, missing: path.join(dir, 'nope') })), ['x']);
  for (const gap of KNOWN_GAPS) assert.match(gap.issue, /^#\d+$/, 'every known gap names its tracking issue');
  // #698 removed install-false-success from KNOWN_GAPS so MCP/skill false-success fails the runner.
  assert.equal(matchKnownGap({ id: 'install-false-success' }, { kind: 'mcp' }), null);
  assert.equal(matchKnownGap({ id: 'install-false-success' }, { kind: 'skill' }), null);
  assert.equal(matchKnownGap({ id: 'install-false-success' }, { kind: 'utility' }), null);
  assert.equal(matchKnownGap({ id: 'leak' }, { kind: 'mcp' }), null);
});

// ---------------------------------------------------------------------------------------------
// fuzz-monkey-shim-runtime.mjs

test('#630 shims: the bash shim accepts only simple package-manager commands', () => {
  assert.deepEqual(parseShellScript('set -o pipefail; npm install -g @google/gemini-cli@latest'), [['npm', 'install', '-g', '@google/gemini-cli@latest']]);
  assert.deepEqual(parseShellScript('curl -fsSL https://example.invalid/install.sh | bash'), [['curl', 'https://example.invalid/install.sh']]);
  assert.deepEqual(parseShellScript('uv tool install x && npm i -g y'), [['uv', 'tool', 'install', 'x'], ['npm', 'i', '-g', 'y']]);
  for (const bad of ['npm i $(whoami)', 'npm i `id`', 'echo hi > /tmp/x', 'cat < /etc/passwd', 'a | b | c', 'wget x | sh', 'curl x | python', 'npm i "unterminated', 'npm i x\\ y', '']) {
    assert.equal(parseShellScript(bad), null, bad);
  }
  assert.deepEqual(splitWords(`npm "a b" 'c $d'`), ['npm', 'a b', 'c $d']);
  assert.equal(splitWords('a $b'), null);
});

test('#630 shims: package-manager command lines map to catalog keys', () => {
  assert.deepEqual(classifyCommand('npm', ['install', '-g', 'typescript', 'typescript-language-server']), { op: 'install', keys: ['npm:typescript', 'npm:typescript-language-server'] });
  assert.deepEqual(classifyCommand('npm', ['uninstall', '-g', '@scope/pkg@1.2.3']), { op: 'uninstall', keys: ['npm:@scope/pkg'] });
  assert.equal(classifyCommand('npm', ['root', '-g']).query, 'root');
  assert.deepEqual(classifyCommand('npx', ['--yes', '--package=skills', 'skills', 'add', 'https://github.com/o/r', '--all', '-g', '-y']), { op: 'install', keys: ['skills:o/r'] });
  assert.deepEqual(classifyCommand('uv', ['tool', 'install', 'mcp-server-fetch']), { op: 'install', keys: ['uv:mcp-server-fetch'] });
  assert.deepEqual(classifyCommand('pipx', ['install', 'pkg[extra]==1.0']), { op: 'install', keys: ['pipx:pkg'] });
  assert.deepEqual(classifyCommand('cargo', ['install', 'taplo-cli', '--locked']), { op: 'install', keys: ['cargo:taplo-cli'] });
  assert.deepEqual(classifyCommand('go', ['install', 'golang.org/x/tools/gopls@latest']), { op: 'install', keys: ['go:golang.org/x/tools/gopls'] });
  assert.deepEqual(classifyCommand('brew', ['install', '--cask', 'zed']), { op: 'install', keys: ['brew:zed'] });
  assert.deepEqual(classifyCommand('winget', ['install', '--id', 'BurntSushi.ripgrep.MSVC', '-e']), { op: 'install', keys: ['winget:BurntSushi.ripgrep.MSVC'] });
  assert.deepEqual(classifyCommand('rustup', ['component', 'add', 'rust-analyzer']), { op: 'install', keys: ['rustup:rust-analyzer'] });
  assert.deepEqual(classifyCommand('curl', ['-fsSL', 'https://x.invalid/i.sh']), { op: 'install', keys: ['curl:https://x.invalid/i.sh'] });
  assert.equal(classifyCommand('rm', ['-rf', '/']), null);
  assert.equal(classifyCommand('npm', ['exec', 'x']), null);
  assert.equal(stripVersion('@a/b@1'), '@a/b');
  assert.equal(stripVersion('@a/b'), '@a/b');
});

/** A minimal shim sandbox: config, fault file, npm prefix, and bin dirs. */
function shimSandbox(t, packages) {
  const root = tempDir(t, 'hm-630-shim-');
  const prefix = path.join(root, 'npm prefix');
  const npmBin = IS_WIN ? prefix : path.join(prefix, 'bin');
  const local = path.join(root, 'home', '.local', 'bin');
  const fuzzMonkey = path.join(root, 'fuzz-monkey');
  for (const d of [npmBin, local, fuzzMonkey]) fs.mkdirSync(d, { recursive: true });
  const sb = { fuzzMonkey, shimConfig: path.join(fuzzMonkey, 'shim-config.json'), shimFaults: path.join(fuzzMonkey, 'shim-faults.json'), offPath: path.join(root, 'offpath'), slowMs: 50, binDirByPm: { npm: npmBin, uv: local, default: local } };
  writeShimConfig(sb, packages);
  setShimFaults(sb, {});
  const env = { ...process.env, HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), npm_config_prefix: prefix, HM_FUZZ_MONKEY_SHIM_CONFIG: sb.shimConfig, HM_FUZZ_MONKEY_SHIM_FAULTS: sb.shimFaults };
  const pm = (name, args) => execFileP(process.execPath, [SHIM, 'pm', name, ...args], { env }).then((r) => ({ code: 0, ...r }), (e) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }));
  return { root, sb, prefix, npmBin, local, env, pm };
}

const PACKAGES = {
  'npm:demo-cli': { id: 'util-demo', kind: 'utility', bins: ['demo'] },
  'npm:demo-mcp': { id: 'mcp-demo', kind: 'mcp', bins: ['demo-mcp'] },
  'uv:demo-lsp': { id: 'lsp-demo', kind: 'lsp', bins: ['demo-lsp'] },
  'skills:o/r': { id: 'skill-demo', kind: 'skill', bins: [], skills: ['one', 'two'], repo: 'o/r' },
};

const binPath = (dir, name) => path.join(dir, IS_WIN ? `${name}.cmd` : name);
const npmRootOf = (prefix) => (IS_WIN ? path.join(prefix, 'node_modules') : path.join(prefix, 'lib', 'node_modules'));
/** Run an npm-installed fixture program: through its bin link on POSIX, with Node on Windows (no cmd.exe quoting). */
const runNpmBin = (s, pkg, name, args) =>
  IS_WIN
    ? execFileP(process.execPath, [path.join(npmRootOf(s.prefix), pkg, 'bin', `${name}.js`), ...args], { env: s.env })
    : execFileP(binPath(s.npmBin, name), args, { env: s.env });

test('#630 shims: npm install lays the package out like npm and the program runs; uninstall removes it', async (t) => {
  const s = shimSandbox(t, PACKAGES);
  const r = await s.pm('npm', ['install', '-g', 'demo-cli@latest']);
  assert.equal(r.code, 0, r.stderr);
  const launcher = binPath(s.npmBin, 'demo');
  assert.ok(fs.existsSync(launcher));
  if (!IS_WIN) assert.ok(fs.lstatSync(launcher).isSymbolicLink(), 'npm bins are links into node_modules');
  const pkgRoot = IS_WIN ? path.join(s.prefix, 'node_modules') : path.join(s.prefix, 'lib', 'node_modules');
  assert.equal(JSON.parse(fs.readFileSync(path.join(pkgRoot, 'demo-cli', 'package.json'), 'utf8')).version, '9.8.7');
  assert.equal((await runNpmBin(s, 'demo-cli', 'demo', ['--version'])).stdout.trim(), '9.8.7');
  const ls = await s.pm('npm', ['ls', '-g', '--json']);
  assert.deepEqual(Object.keys(JSON.parse(ls.stdout).dependencies), ['demo-cli']);
  assert.equal((await s.pm('npm', ['root', '-g'])).stdout.trim(), pkgRoot);
  assert.equal((await s.pm('npm', ['uninstall', '-g', 'demo-cli'])).code, 0);
  assert.equal(fs.existsSync(launcher), false);
  assert.equal(fs.existsSync(path.join(pkgRoot, 'demo-cli')), false);
  const log = fs.readFileSync(path.join(s.sb.fuzzMonkey, 'shim-calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(log.map((e) => [e.pm, e.args[0], e.outcome]), [['npm', 'install', 0], ['npm', 'uninstall', 0]]);
});

test('#630 shims: npm bin aliases use identical code and report their own names', async (t) => {
  const s = shimSandbox(t, { 'npm:demo-cli': { id: 'util-demo', kind: 'utility', bins: ['first', 'second'] } });
  const install = await s.pm('npm', ['install', '-g', 'demo-cli']);
  assert.equal(install.code, 0, install.stderr);
  const binDir = path.join(npmRootOf(s.prefix), 'demo-cli', 'bin');
  assert.deepEqual(fs.readFileSync(path.join(binDir, 'first.js')), fs.readFileSync(path.join(binDir, 'second.js')));
  for (const name of ['first', 'second']) {
    assert.equal((await runNpmBin(s, 'demo-cli', name, [])).stdout.trim(), `${name} 9.8.7 (fuzz-monkey fixture)`);
  }
});

test('#630 shims: seeded faults (noop, exit1, offpath, partial, slow) change the install', async (t) => {
  const s = shimSandbox(t, PACKAGES);
  const launcher = binPath(s.npmBin, 'demo');
  setShimFaults(s.sb, { 'util-demo': 'noop' });
  assert.equal((await s.pm('npm', ['i', '-g', 'demo-cli'])).code, 0);
  assert.equal(fs.existsSync(launcher), false, 'noop: exit 0, nothing installed');
  setShimFaults(s.sb, { 'util-demo': 'exit1' });
  const failed = await s.pm('npm', ['i', '-g', 'demo-cli']);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /fuzz-monkey fault/);
  setShimFaults(s.sb, { 'util-demo': 'offpath' });
  assert.equal((await s.pm('npm', ['i', '-g', 'demo-cli'])).code, 0);
  assert.equal(fs.existsSync(launcher), false);
  assert.ok(fs.existsSync(binPath(s.sb.offPath, 'demo')), 'offpath: installed where PATH does not look');
  setShimFaults(s.sb, { 'util-demo': 'partial' });
  assert.equal((await s.pm('npm', ['i', '-g', 'demo-cli'])).code, 0);
  const pkgRoot = IS_WIN ? path.join(s.prefix, 'node_modules') : path.join(s.prefix, 'lib', 'node_modules');
  assert.equal(fs.readFileSync(path.join(pkgRoot, 'demo-cli', 'package.json'), 'utf8'), '{"name":', 'partial: truncated manifest');
  if (!IS_WIN) assert.equal(fs.existsSync(launcher), false, 'partial: the link dangles');
  setShimFaults(s.sb, { 'lsp-demo': 'slow' });
  const started = Date.now();
  assert.equal((await s.pm('uv', ['tool', 'install', 'demo-lsp'])).code, 0);
  assert.ok(Date.now() - started >= 50, 'slow: waits before installing');
  assert.ok(fs.existsSync(binPath(s.local, 'demo-lsp')));
  setShimFaults(s.sb, { 'lsp-demo': 'partial' });
  await s.pm('uv', ['tool', 'install', 'demo-lsp']);
  assert.equal(fs.statSync(binPath(s.local, 'demo-lsp')).size, 0, 'partial: empty launcher');
});

test('#630 shims: unknown packages, unsupported commands, and shell injection are refused', async (t) => {
  const s = shimSandbox(t, PACKAGES);
  assert.equal((await s.pm('cargo', ['install', 'not-in-catalog'])).code, 1);
  assert.equal((await s.pm('npm', ['exec', 'x'])).code, 127);
  const canary = path.join(s.root, 'pwned');
  const inj = await s.pm('bash', ['-lc', `npm i -g demo-cli; touch ${canary}`]);
  assert.equal(inj.code, 127, 'the second command is not a package manager');
  assert.equal(fs.existsSync(canary), false);
  assert.equal((await s.pm('bash', ['-lc', 'npm i -g $(touch x)'])).code, 127);
  assert.equal((await s.pm('bash', ['-lc', 'set -o pipefail; npm install -g demo-cli@latest'])).code, 0);
  assert.ok(fs.existsSync(binPath(s.npmBin, 'demo')));
  const noConfig = await execFileP(process.execPath, [SHIM, 'pm', 'npm', 'i'], { env: { PATH: process.env.PATH } }).catch((e) => e);
  assert.equal(noConfig.code, 127);
});

test('#630 shims: skills install writes the skill folders and lock entries', async (t) => {
  const s = shimSandbox(t, PACKAGES);
  assert.equal((await s.pm('npx', ['--yes', '--package=skills', 'skills', 'add', 'https://github.com/o/r', '--all', '-g', '-y'])).code, 0);
  const agents = path.join(s.root, 'home', '.agents');
  for (const name of ['one', 'two']) assert.match(fs.readFileSync(path.join(agents, 'skills', name, 'SKILL.md'), 'utf8'), new RegExp(`name: ${name}`));
  const lock = JSON.parse(fs.readFileSync(path.join(agents, '.skill-lock.json'), 'utf8'));
  assert.deepEqual(Object.keys(lock.skills).sort(), ['one', 'two']);
});

test('#630 shims: an installed MCP server answers initialize/tools/list and a language server answers LSP initialize', async (t) => {
  const s = shimSandbox(t, PACKAGES);
  await s.pm('npm', ['i', '-g', 'demo-mcp']);
  const launcher = binPath(s.npmBin, 'demo-mcp');
  assert.ok(fs.existsSync(launcher));
  const [cmd, args] = IS_WIN ? [process.execPath, [path.join(npmRootOf(s.prefix), 'demo-mcp', 'bin', 'demo-mcp.js')]] : [launcher, []];
  const h = await mcpHandshake(cmd, args, { env: s.env, cwd: s.root, timeoutMs: 20_000 });
  assert.equal(h.ok, true, h.error);
  assert.deepEqual(h.tools, ['fuzz_monkey_ping']);
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const exit = JSON.stringify({ jsonrpc: '2.0', method: 'exit' });
  const frame = (b) => `Content-Length: ${Buffer.byteLength(b)}\r\n\r\n${b}`;
  const lsp = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [SHIM, 'bin', 'lsp', 'demo-lsp', '9.8.7', '--stdio'], { env: s.env }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
    child.stdin.end(frame(body) + frame(exit));
  });
  assert.match(lsp, /^Content-Length: \d+\r\n\r\n/);
  assert.equal(JSON.parse(lsp.slice(lsp.indexOf('{'))).result.serverInfo.name, 'demo-lsp');
});

// ---------------------------------------------------------------------------------------------
// fuzz-monkey-sandbox.mjs

test('#630 sandbox: install specs unwrap one simple bash -lc level and map to shim packages', () => {
  assert.deepEqual(installArgv({ cmd: 'bash', args: ['-lc', 'npm install -g a@latest'] }), ['npm', 'install', '-g', 'a@latest']);
  assert.deepEqual(installArgv({ cmd: 'bash', args: ['-lc', 'curl -fsSL https://x.invalid/i | sh'] }), ['curl', 'https://x.invalid/i']);
  assert.equal(installArgv({ cmd: 'bash', args: ['-lc', 'npm i $(x)'] }), null);
  assert.equal(installArgv(null), null);
  assert.deepEqual(installArgv({ cmd: 'npm', args: ['i', '-g', 'x'] }), ['npm', 'i', '-g', 'x']);
  const { packages, runnable } = buildShimPackages(
    [
      { id: 'util-a', checkCmd: 'a', defaultInstall: { cmd: 'npm', args: ['install', '-g', 'a-cli'] } },
      { id: 'mcp-b', mcpConfig: { command: 'b-mcp' }, defaultInstall: { cmd: 'uv', args: ['tool', 'install', 'b'] } },
      { id: 'mcp-npx', mcpConfig: { command: 'npx' }, defaultInstall: { cmd: 'npm', args: ['install', '-g', 'c'] } },
      { id: 'gem', commands: ['gem'], defaultInstall: { cmd: 'bash', args: ['-lc', 'npm install -g @g/cli@latest'] } },
      { id: 'app-x', category: 'Desktop App', defaultInstall: { cmd: 'brew', args: ['install', '--cask', 'x'] } },
      { id: 'util-bad', checkCmd: '../evil', defaultInstall: { cmd: 'cargo', args: ['install', 'bad'] } },
      { id: 'util-none', checkCmd: 'n', defaultInstall: null },
    ],
    classifyCommand
  );
  assert.deepEqual(packages['npm:a-cli'], { id: 'util-a', kind: 'utility', pm: 'npm', bins: ['a'], skills: [], repo: '' });
  assert.deepEqual(packages['uv:b'].bins, ['b-mcp']);
  assert.deepEqual(packages['npm:c'].bins, [], 'npx-launched servers have no command of their own');
  assert.deepEqual(packages['npm:@g/cli'].bins, ['gem']);
  assert.deepEqual(packages['cargo:bad'].bins, [], 'unsafe command names are dropped');
  assert.deepEqual([...runnable].sort(), ['gem', 'mcp-b', 'mcp-npx', 'util-a', 'util-bad']);
  assert.equal(runnable.has('app-x'), false, 'brew/winget installs only run as --dry-run');
  assert.equal(kindOfId('lsp-x'), 'lsp');
  assert.equal(kindOfId('claude'), 'harness');
  assert.equal(kindOfId('x', { category: 'Desktop App' }), 'app');
});

test('#630 sandbox: each environment row shapes the sandbox and its allowlisted env', (t) => {
  const sb = createFuzzMonkeySandbox({ sandboxPath: 'unicode', npmPrefix: 'custom', codexHome: 'custom', xdg: 'custom', offline: 'offline', color: 'NO_COLOR', term: 'dumb', lang: 'C', shims: 'slow', targets: 'codex+gemini' });
  t.after(() => fs.rmSync(sb.top, { recursive: true, force: true }));
  assert.match(sb.root, /sändbox-沙箱$/);
  assert.match(sb.npmPrefix, /custom npm prefix$/);
  assert.equal(sb.env.CODEX_HOME, sb.codexHome);
  assert.ok(fs.existsSync(path.join(sb.codexHome, 'config.toml')));
  assert.ok(sb.env.XDG_CONFIG_HOME.startsWith(path.join(sb.root, 'xdg')));
  assert.equal(sb.env.HM_OFFLINE, '1');
  assert.equal(sb.env.NO_COLOR, '1');
  assert.equal(sb.env.TERM, 'dumb');
  assert.equal(sb.env.LANG, 'C');
  assert.equal(sb.slowMs, 1500);
  assert.equal(sb.env.HM_SANDBOX_ROOT, sb.root);
  assert.equal(sb.env.HM_SANDBOX_PROBES, '1');
  assert.equal(sb.env.HM_NO_AUTO_BACKUP, '1');
  assert.equal(sb.env.PATH.split(path.delimiter)[0], sb.shims, 'shims come first on PATH');
  assert.deepEqual(sb.targets, ['codex', 'gemini']);
  assert.equal(sb.launchers.length, 2);
  for (const [k, v] of Object.entries(sb.env)) {
    if (['PATH', 'SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'SystemDrive', 'ProgramFiles', 'ProgramData'].includes(k)) continue;
    assert.ok(!String(v).includes(os.homedir()) || String(v).startsWith(sb.top), `${k} leaks the host home`);
  }
  const plain = createFuzzMonkeySandbox({ sandboxPath: 'spaces', targets: 'all' });
  t.after(() => fs.rmSync(plain.top, { recursive: true, force: true }));
  assert.match(plain.root, / /);
  assert.equal(plain.env.HM_OFFLINE, undefined);
  assert.equal(plain.env.CODEX_HOME, undefined);
  assert.equal(plain.codexHome, path.join(plain.home, '.codex'));
});

test('#630 sandbox: the host manifest is stable and never contains host paths', () => {
  const a = hostManifest();
  const b = hostManifest();
  assert.deepEqual(a, b);
  for (const [k, v] of Object.entries(a)) {
    assert.ok(k.startsWith('~/') || k === 'npm-global/', k);
    assert.ok(!v.includes(os.homedir()), k);
  }
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-630-home-'));
  try {
    fs.mkdirSync(path.join(fake, '.codex'));
    const before = hostManifest({ home: fake });
    fs.writeFileSync(path.join(fake, '.codex', 'config.toml'), 'x = 1\n');
    const after = hostManifest({ home: fake });
    assert.deepEqual(Object.keys(after).filter((k) => after[k] !== before[k]), ['~/.codex/config.toml']);
  } finally {
    fs.rmSync(fake, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// fuzz-monkey-lifecycle-qa.mjs

test('#630 cli: argument parsing', () => {
  assert.deepEqual(parseFuzzMonkeyArgs([]).seeds, [1]);
  const p = parseFuzzMonkeyArgs(['--seed', '3', '--seed=4', '--seed-range', '10:12', '--steps', '5', '--json', '--no-shrink', '--out', 'x', '--keep']);
  assert.equal(p.ok, true);
  assert.deepEqual(p.seeds, [3, 4, 10, 11, 12]);
  assert.equal(p.steps, 5);
  assert.equal(p.json, true);
  assert.equal(p.shrink, false);
  assert.equal(p.out, 'x');
  assert.equal(parseFuzzMonkeyArgs(['--replay', 't.json']).replay, 't.json');
  assert.equal(parseFuzzMonkeyArgs(['--plan-only']).planOnly, true);
  assert.equal(parseFuzzMonkeyArgs(['-h']).help, true);
  for (const bad of [['--seed'], ['--seed', 'x'], ['--seed', '-1'], ['--steps', '0'], ['--steps', '201'], ['--seed-range', '5:4'], ['--seed-range', '0:5000'], ['--seed-range', '1-2'], ['--bogus'], ['--json=1'], ['--replay', 'a', '--seed', '1'], ['--out']]) {
    assert.equal(parseFuzzMonkeyArgs(bad).ok, false, bad.join(' '));
  }
});

test('#630 cli: --plan-only writes identical plan.json hashes on repeat runs', async (t) => {
  const out1 = tempDir(t);
  const out2 = tempDir(t);
  const run = (out) => execFileP(process.execPath, [RUNNER, '--seed', '5', '--seed', '6', '--steps', '25', '--plan-only', '--json', '--out', out]);
  const [r1, r2] = await Promise.all([run(out1), run(out2)]);
  const s1 = JSON.parse(r1.stdout);
  const s2 = JSON.parse(r2.stdout);
  assert.deepEqual(s1.seeds.map((s) => s.planHash), s2.seeds.map((s) => s.planHash));
  for (const seed of [5, 6]) {
    const a = fs.readFileSync(path.join(out1, `seed-${seed}`, 'plan.json'), 'utf8');
    assert.equal(a, fs.readFileSync(path.join(out2, `seed-${seed}`, 'plan.json'), 'utf8'));
    const plan = JSON.parse(a);
    assert.equal(plan.hash, s1.seeds.find((s) => s.seed === seed).planHash);
    assert.equal(plan.walk.length, 25);
    if (!IS_WIN) assert.equal(fs.statSync(path.join(out1, `seed-${seed}`, 'plan.json')).mode & 0o777, 0o600);
  }
  const usage = await execFileP(process.execPath, [RUNNER, '--steps', 'zero']).catch((e) => e);
  assert.equal(usage.code, 2);
  assert.match(usage.stderr, /--steps must be/);
  const help = await execFileP(process.execPath, [RUNNER, '--help']);
  assert.match(help.stdout, /--seed-range/);
});

test('#630 cli: replay tapes are validated before they run', (t) => {
  const dir = tempDir(t);
  const plan = buildPlan({ seed: 3, steps: 4, catalog });
  const write = (name, value) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, JSON.stringify(value));
    return f;
  };
  assert.deepEqual(readReplay(write('plan.json', plan)).walk, plan.walk);
  const tape = buildTape({ plan, shrunk: { ...plan, walk: plan.walk.slice(0, 1) }, violation: { id: 'x' } });
  assert.equal(tape.kind, TAPE_KIND);
  assert.equal(tape.originalSteps, 4);
  assert.equal(readReplay(write('tape.json', tape)).walk.length, 1);
  // Legacy tapes written before the Fuzz Monkey rename (#840) still replay cleanly.
  assert.equal(readReplay(write('legacy-tape.json', { ...tape, kind: 'hm-chaos-lifecycle-tape' })).walk.length, 1);
  assert.throws(() => readReplay(write('a.json', { ...plan, schema: 99 })), /schema/);
  assert.throws(() => readReplay(write('b.json', { ...plan, walk: [{ action: 'rm-rf' }] })), /unknown action/);
  assert.throws(() => readReplay(write('c.json', { ...plan, walk: [{ action: 'install', item: '../../etc' }] })), /bad item/);
  assert.throws(() => readReplay(write('d.json', { ...plan, walk: [{ action: 'fault', fault: 'nope' }] })), /unknown fault/);
});

test('#630 cli: a failing walk is shrunk to the minimal tape that still fails', async (t) => {
  const plan = buildPlan({ seed: 11, steps: 40, catalog });
  // A synthetic bug: it fires once a `fault` step has happened and a later `doctor` step runs.
  const fakeRun = async (p) => {
    let faulted = false;
    for (const s of p.walk) {
      if (s.action === 'fault') faulted = true;
      if (s.action === 'doctor' && faulted) return { ok: false, violations: [{ step: s.i, action: 'doctor', id: 'synthetic', detail: '' }], known: [], steps: p.walk.slice(0, s.i + 1).map((x) => ({ i: x.i })) };
    }
    return { ok: true, violations: [], known: [], steps: p.walk.map((x) => ({ i: x.i })) };
  };
  const shrunk = await shrinkPlan(plan, 'synthetic', { run: fakeRun, maxTrials: 200 });
  assert.deepEqual(shrunk.walk.map((s) => s.action), ['fault', 'doctor']);
  assert.deepEqual(shrunk.walk.map((s) => s.i), [0, 1]);

  const out = tempDir(t);
  const lines = [];
  const summary = await runFuzzMonkey({ ...parseFuzzMonkeyArgs(['--seed', '11', '--steps', '40', '--out', out]) }, { log: (l) => lines.push(l), run: fakeRun });
  assert.equal(summary[0].ok, false);
  assert.equal(summary[0].shrunkSteps, 2);
  const written = JSON.parse(fs.readFileSync(summary[0].tape, 'utf8'));
  assert.equal(written.kind, TAPE_KIND);
  assert.equal(written.violation.id, 'synthetic');
  assert.deepEqual(readReplay(summary[0].tape).walk.map((s) => s.action), ['fault', 'doctor']);
  assert.ok(lines.some((l) => /shrunk to 2 of/.test(l)));
});

// Windows runs the same walk in the nightly workflow (fuzz-monkey-nightly.yml); the npm `.cmd` layout is
// not modelled closely enough yet to gate every Windows unit-test run on it.
test('#630 e2e: a real seeded walk passes in the sandbox and leaves the host unchanged', { timeout: 240_000, skip: IS_WIN && 'covered by fuzz-monkey-nightly.yml on windows-latest' }, async (t) => {
  const out = tempDir(t);
  const before = hostManifest();
  const r = await execFileP(process.execPath, [RUNNER, '--seed', '2', '--steps', '8', '--json', '--out', out], { maxBuffer: 8 << 20, timeout: 230_000 }).catch((e) => e);
  const summary = JSON.parse(r.stdout);
  assert.equal(summary.ok, true, JSON.stringify(summary.seeds[0].violations));
  assert.equal(summary.seeds[0].steps, 8);
  const report = JSON.parse(fs.readFileSync(path.join(out, 'seed-2', 'report.json'), 'utf8'));
  assert.ok(report.stepsDetail.every((s) => s.commands.every((c) => [0, 1, 2].includes(c.code))));
  assert.deepEqual(hostManifest(), before);
  // Replaying the written plan reproduces the same plan hash.
  const replay = await execFileP(process.execPath, [RUNNER, '--replay', path.join(out, 'seed-2', 'plan.json'), '--plan-only', '--json']);
  assert.equal(JSON.parse(replay.stdout).seeds[0].planHash, summary.seeds[0].planHash);
});

const scripted = (walk, env = envForSeed(0)) => ({
  schema: 1,
  seed: 0,
  steps: walk.length,
  hmVersion: 'test',
  catalogHash: catalog.hash,
  env,
  items: [{ id: 'util-ccusage', kind: 'utility' }],
  walk: walk.map((s, i) => ({ i, ...s })),
});

test('#630 e2e: a scripted walk exercises detection, Tier 2 fix, backup, and restore', { timeout: 240_000, skip: IS_WIN && 'covered by fuzz-monkey-nightly.yml on windows-latest' }, async () => {
  const { runPlan } = await import('../../scripts/fuzz-monkey-lifecycle-qa.mjs');
  const res = await runPlan(
    scripted([
      { action: 'install', item: 'util-ccusage', kind: 'utility' },
      { action: 'fault', fault: 'truncated-json' },
      { action: 'doctor' },
      { action: 'fault', fault: 'toml-backslash' },
      { action: 'fix' },
      { action: 'backup' },
      { action: 'fault', fault: 'crlf' },
      { action: 'doctor' },
      { action: 'restore' },
      { action: 'verify' },
      { action: 'uninstall', item: 'util-ccusage', kind: 'utility' },
    ])
  );
  assert.equal(res.ok, true, JSON.stringify(res.violations));
  assert.equal(res.steps.length, 11);
  assert.ok(res.steps.every((s) => s.violations.length === 0));
});

test('#630 e2e: the fault oracle fails a walk when hm stops matching it', { timeout: 120_000, skip: IS_WIN && 'covered by fuzz-monkey-nightly.yml on windows-latest' }, async () => {
  const { runPlan } = await import('../../scripts/fuzz-monkey-lifecycle-qa.mjs');
  const crlf = FAULT_ORACLE.crlf.expect;
  const saved = { ...crlf };
  // Pretend doctor should flag CRLF: it does not, so the oracle must report the gap.
  crlf.detect = 'config-syntax';
  delete crlf.quiet;
  try {
    const res = await runPlan(scripted([{ action: 'fault', fault: 'crlf' }, { action: 'doctor' }]));
    assert.equal(res.ok, false);
    assert.deepEqual(res.violations.map((v) => [v.step, v.id]), [[1, 'fault-undetected']]);
  } finally {
    Object.assign(crlf, saved);
    if (!('detect' in saved)) delete crlf.detect;
  }
});

test('#630 cli: a seed whose run throws is reported and the next seeds still run', async () => {
  const seen = [];
  const run = async (p) => {
    seen.push(p.seed);
    if (p.seed === 4) throw new Error('sandbox could not be created');
    return { ok: true, violations: [], known: [], steps: [] };
  };
  const summary = await runFuzzMonkey(parseFuzzMonkeyArgs(['--seed-range', '3:5', '--steps', '2']), { log: () => {}, run });
  assert.deepEqual(seen, [3, 4, 5]);
  assert.deepEqual(summary.map((s) => [s.seed, s.ok]), [[3, true], [4, false], [5, true]]);
  assert.equal(summary[1].violations[0].id, 'runner-error');
});

test('#630 cli: a crash while shrinking keeps the failing prefix as the tape', async (t) => {
  const out = tempDir(t);
  let calls = 0;
  const run = async (p) => {
    calls++;
    if (calls > 1) throw new Error('sandbox could not be created');
    return { ok: false, violations: [{ step: 1, action: p.walk[1].action, id: 'synthetic', detail: '' }], known: [], steps: [] };
  };
  const lines = [];
  const summary = await runFuzzMonkey(parseFuzzMonkeyArgs(['--seed', '8', '--steps', '6', '--out', out]), { log: (l) => lines.push(l), run });
  assert.equal(summary[0].ok, false);
  assert.equal(summary[0].shrunkSteps, 2, 'the walk up to the failing step is kept');
  assert.ok(lines.some((l) => /shrink stopped: sandbox could not be created/.test(l)));
  assert.equal(JSON.parse(fs.readFileSync(summary[0].tape, 'utf8')).violation.id, 'synthetic');
});
