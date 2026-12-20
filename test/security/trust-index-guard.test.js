import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkTrustIndex,
  generateTrustIndex,
  runGenerateTrustIndexCli,
} from '../../scripts/generate-trust-index.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

/** Build a temp repo with one src file and an in-sync trust index. */
function fixture(t, source) {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-trust-466-'));
  t.after(() => rmTemp(repoRoot));
  fs.mkdirSync(path.join(repoRoot, 'src'));
  fs.mkdirSync(path.join(repoRoot, 'docs'));
  fs.writeFileSync(path.join(repoRoot, 'src', 'mod.js'), source);
  const generated = generateTrustIndex({ repoRoot });
  fs.writeFileSync(path.join(repoRoot, 'docs', 'trust-index.md'), generated.markdown);
  return repoRoot;
}

const annotate = (domain, code) =>
  `/**\n * @feature ${domain}\n * @boundary Fixture boundary.\n */\n${code}`;

const CASES = [
  ['child_process import', 'subprocess', "import { spawn } from 'node:child_process';\n", 'export function run() { return spawn; }\n'],
  ['injected spawn call', 'subprocess', '', "export function run(spawn) { return spawn('x', []); }\n"],
  ['sync write', 'config-writes', "import fs from 'node:fs';\n", "export function run() { fs.writeFileSync('x', ''); }\n"],
  ['sync delete', 'config-writes', "import fs from 'node:fs';\n", "export function run() { fs.rmSync('x'); }\n"],
  ['atomic write', 'config-writes', '', "export function run(writeFileAtomic) { writeFileAtomic('x', ''); }\n"],
  ['promise write', 'config-writes', "import fs from 'node:fs';\n", "export async function run() { await fs.promises.unlink('x'); }\n"],
];

for (const [name, domain, head, body] of CASES) {
  test(`trust:check rejects an unannotated file: ${name} (#466)`, (t) => {
    const repoRoot = fixture(t, head + body);
    const res = checkTrustIndex({ repoRoot });
    assert.equal(res.ok, false);
    assert.match(res.errors.join('\n'), /src\/mod\.js: uses .+ but has no @feature/);
    assert.equal(runGenerateTrustIndexCli(['--check'], { repoRoot }).exitCode, 1);
  });

  test(`trust:check accepts an annotated file: ${name} (#466)`, (t) => {
    const repoRoot = fixture(t, head + annotate(domain, body));
    assert.deepEqual(checkTrustIndex({ repoRoot }).errors, []);
  });
}

test('trust:check ignores comments, prose, and read-only code (#466)', (t) => {
  const repoRoot = fixture(
    t,
    "// spawn('x') and fs.rmSync('x')\n/**\n * writeFileSync(path)\n */\nexport const hint = 'Dangling symlink(s)';\n",
  );
  assert.deepEqual(checkTrustIndex({ repoRoot }).errors, []);
});
