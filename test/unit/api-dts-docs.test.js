import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as api from '../../src/api.js';
import * as contracts from '../../src/json-contracts.js';
import { API_DTS_FILES, emitApiTypes } from '../../scripts/generate-api-types.mjs';
import { parseExports, parseReexports, renderApiDocs, START_MARKER, END_MARKER } from '../../scripts/generate-api-docs.mjs';
import { resolveTscCommand } from '../../scripts/typecheck.mjs';
import { buildExternalEnv } from '../../scripts/external-tool.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8').replace(/\r\n/g, '\n');
const PKG = JSON.parse(read('package.json'));
const DOCS = read('docs', 'api.md');
const REFERENCE = DOCS.slice(DOCS.indexOf(START_MARKER), DOCS.indexOf(END_MARKER));
const tsc = resolveTscCommand(ROOT);
const skipTsc = tsc.found ? false : 'tsc not on PATH';

test('#284: package.json exports and files point at existing declarations', () => {
  for (const entry of Object.values(PKG.exports)) {
    assert.deepEqual(Object.keys(entry), ['types', 'default'], '"types" must come first');
    assert.ok(fs.existsSync(path.join(ROOT, entry.types)), entry.types);
    assert.ok(fs.existsSync(path.join(ROOT, entry.default)), entry.default);
  }
  assert.ok(PKG.files.includes('types'));
  assert.deepEqual(PKG.dependencies, {});
});

test('#284: declarations declare every runtime export', () => {
  for (const [mod, file] of [[api, 'api.d.ts'], [contracts, 'json-contracts.d.ts']]) {
    const dts = read('types', file);
    for (const name of Object.keys(mod)) assert.match(dts, new RegExp(`\\b${name}\\b`), `${file}: ${name}`);
  }
});

test('#284: committed declarations match a fresh tsc emit', { skip: skipTsc }, () => {
  const emitted = emitApiTypes(tsc);
  for (const name of API_DTS_FILES) assert.equal(read('types', name), emitted[name], `types/${name} is stale`);
});

test('#284: a TypeScript consumer gets real types from the package exports', { skip: skipTsc }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-api-consumer-'));
  try {
    const pkgDir = path.join(dir, 'node_modules', 'harness-mgr');
    fs.cpSync(path.join(ROOT, 'types'), path.join(pkgDir, 'types'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(pkgDir, 'package.json'));
    fs.writeFileSync(
      path.join(dir, 'main.mts'),
      [
        "import { scanStatus } from 'harness-mgr';",
        "import { validateCliJsonPayload } from 'harness-mgr/contracts';",
        'const res = await scanStatus({ timeoutMs: 1 });',
        'if (res.ok) res.data.harnesses.length; else res.error.code.toUpperCase();',
        '// @ts-expect-error timeoutMs is a number',
        "await scanStatus({ timeoutMs: 'soon' });",
        "const ok: boolean = validateCliJsonPayload('status', {}).ok;",
        'export { ok };',
      ].join('\n')
    );
    const res = spawnSync(
      tsc.command,
      [...tsc.prefixArgs, '--noEmit', '--strict', '--module', 'nodenext', '--target', 'es2023', '--types', '', 'main.mts'],
      { cwd: dir, env: buildExternalEnv(ROOT), encoding: 'utf8', timeout: 120_000 }
    );
    assert.equal(res.status, 0, res.stdout || res.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#284: docs/api.md is in sync with the JSDoc', () => {
  assert.equal(renderApiDocs(DOCS), DOCS);
});

test('#284: the reference covers exactly the public exports', () => {
  const documented = [...REFERENCE.matchAll(/^#### `(\w+)/gm)].map((m) => m[1]).sort();
  const expected = [...Object.keys(contracts), ...Object.keys(api).filter((n) => !(n in contracts))].sort();
  assert.deepEqual(documented, expected);
  const source = read('src', 'api.js');
  assert.deepEqual(
    [...parseExports(source).map((e) => e.name), ...parseReexports(source)].sort(),
    Object.keys(api).sort()
  );
});

test('#284: internal helpers are excluded', () => {
  for (const name of ['withApiOperation', 'cloneSnapshot', 'loadInternalModule', 'ApiOperationError', 'validateStatusPayload']) {
    assert.ok(!REFERENCE.includes(name), `${name} leaked into docs/api.md`);
  }
});

test('#284: --check passes on a synced copy and fails on stale docs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-api-docs-'));
  try {
    for (const file of ['README.md', 'src/api.js', 'src/json-contracts.js', 'src/types.js', 'docs/api.md']) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, file), path.join(dir, file));
    }
    const run = () =>
      spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'generate-api-docs.mjs'), '--check', '--root', dir], {
        encoding: 'utf8',
        timeout: 15_000,
      });
    assert.equal(run().status, 0);
    fs.appendFileSync(path.join(dir, 'src', 'api.js'), '\n/** New. */\nexport function added() {}\n');
    const stale = run();
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /stale/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#284: CI runs the drift check and README links the API docs', () => {
  assert.match(read('.github', 'workflows', 'ci.yml'), /npm run docs:check/);
  const docsCheck = read('scripts', 'docs-check.mjs');
  assert.match(docsCheck, /scripts\/generate-api-types\.mjs/);
  assert.match(docsCheck, /scripts\/generate-api-docs\.mjs/);
  assert.match(read('README.md'), /\]\(\.\/docs\/api\.md\)/);
});
