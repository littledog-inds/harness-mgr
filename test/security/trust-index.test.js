import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  ALLOWED_TRUST_DOMAINS,
  DEFAULT_TRUST_INDEX_PATH,
  REQUIRED_ACTIVE_DOMAINS,
  TRUST_DOMAINS,
  checkTrustIndex,
  generateTrustIndex,
  parseTrustAnnotationsFromSource,
  renderTrustIndexMarkdown,
  runGenerateTrustIndexCli,
  scanTrustIndex,
} from '../../scripts/generate-trust-index.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const GEN_SCRIPT = path.join(REPO_ROOT, 'scripts', 'generate-trust-index.mjs');

function makeTempDir(prefix = 'hm-trust-index-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeTempFile(root, relPosix, content) {
  const abs = path.join(root, ...relPosix.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

test('#306: parseTrustAnnotationsFromSource extracts @feature, @boundary, symbol names, exact 1-based line numbers, and multi-tag blocks', () => {
  const sample = [
    '#!/usr/bin/env node',
    '// Line 2 comment',
    '/**',
    ' * Fetch remote JSON.',
    ' * @feature network',
    ' * @boundary Fetches remote JSON over HTTPS',
    ' *   with timeout enforcement and header stripping.',
    ' */',
    'export async function fetchRemoteData(url) {',
    '  const fake = `/** @feature network @boundary ignored inside template ${1 + 2} */`;',
    '  const fakeStr = "/** @feature subprocess @boundary ignored inside string */";',
    '  const re = /\\/\\*\\* @feature wsl-probe @boundary ignored inside regex \\*\\//;',
    '  return { url, fake, fakeStr, re };',
    '}',
    '',
    '/**',
    ' * @feature subprocess',
    ' * @feature wsl-probe',
    ' * @boundary Runs wsl.exe with explicit argv and shell: false.',
    ' */',
    '// comment between JSDoc and declaration',
    'export function runWslProbe() {}',
    '',
    '/**',
    ' * @feature config-writes',
    ' * @boundary Persists atomic state | mode 0600.',
    ' */',
    'const persistAtomically = () => {};',
    '',
    '/**',
    ' * @feature telemetry',
    ' * @boundary Opt-in diagnostic event dispatcher.',
    ' */',
    'export class TelemetryClient {}',
    '',
    '/**',
    ' * @feature remote-control',
    ' * @boundary Default handler for remote requests.',
    ' */',
    'export default function handleRemoteDefault() {}',
    '',
    '/*',
    ' * @feature network',
    ' * @boundary Non-JSDoc block comment should be ignored.',
    ' */',
    'function ignoredPlainComment() {}',
  ].join('\r\n');

  const parsed = parseTrustAnnotationsFromSource(sample, 'src/sample.js');
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.entries.length, 6);

  assert.deepEqual(parsed.entries[0], {
    domain: 'network',
    boundary: 'Fetches remote JSON over HTTPS with timeout enforcement and header stripping.',
    symbol: 'fetchRemoteData',
    kind: 'function',
    exported: true,
    file: 'src/sample.js',
    line: 9,
  });

  assert.deepEqual(parsed.entries[1], {
    domain: 'subprocess',
    boundary: 'Runs wsl.exe with explicit argv and shell: false.',
    symbol: 'runWslProbe',
    kind: 'function',
    exported: true,
    file: 'src/sample.js',
    line: 22,
  });

  assert.deepEqual(parsed.entries[2], {
    domain: 'wsl-probe',
    boundary: 'Runs wsl.exe with explicit argv and shell: false.',
    symbol: 'runWslProbe',
    kind: 'function',
    exported: true,
    file: 'src/sample.js',
    line: 22,
  });

  assert.deepEqual(parsed.entries[3], {
    domain: 'config-writes',
    boundary: 'Persists atomic state | mode 0600.',
    symbol: 'persistAtomically',
    kind: 'const',
    exported: false,
    file: 'src/sample.js',
    line: 28,
  });

  assert.deepEqual(parsed.entries[4], {
    domain: 'telemetry',
    boundary: 'Opt-in diagnostic event dispatcher.',
    symbol: 'TelemetryClient',
    kind: 'class',
    exported: true,
    file: 'src/sample.js',
    line: 34,
  });

  assert.deepEqual(parsed.entries[5], {
    domain: 'remote-control',
    boundary: 'Default handler for remote requests.',
    symbol: 'handleRemoteDefault',
    kind: 'function',
    exported: true,
    file: 'src/sample.js',
    line: 40,
  });
});

test('#306: parseTrustAnnotationsFromSource fails loudly on invalid domains, malformed tags, orphaned tags, and detached JSDoc', () => {
  const cases = [
    {
      name: 'unknown domain',
      src: '/**\n * @feature unknown-domain\n * @boundary Does stuff.\n */\nexport function f() {}\n',
      re: /unknown @feature domain "unknown-domain"/,
    },
    {
      name: 'orphaned @feature',
      src: '/**\n * @feature network\n */\nexport function f() {}\n',
      re: /orphaned @feature "network" without matching @boundary/,
    },
    {
      name: 'orphaned @boundary',
      src: '/**\n * @boundary Writes disk.\n */\nexport function f() {}\n',
      re: /orphaned @boundary without matching @feature/,
    },
    {
      name: 'empty @feature',
      src: '/**\n * @feature\n * @boundary Writes disk.\n */\nexport function f() {}\n',
      re: /malformed @feature tag \(missing domain/,
    },
    {
      name: 'multi-token @feature',
      src: '/**\n * @feature network subprocess\n * @boundary Both.\n */\nexport function f() {}\n',
      re: /expected a single domain token/,
    },
    {
      name: 'malformed @feature delimiter',
      src: '/**\n * @feature:network\n * @boundary Sends HTTP.\n */\nexport function f() {}\n',
      re: /malformed @feature tag/,
    },
    {
      name: 'duplicate @feature in same block',
      src: '/**\n * @feature network\n * @feature network\n * @boundary Sends HTTP.\n */\nexport function f() {}\n',
      re: /duplicate @feature domain "network"/,
    },
    {
      name: 'empty @boundary',
      src: '/**\n * @feature network\n * @boundary   \n */\nexport function f() {}\n',
      re: /malformed @boundary tag \(description is empty\)/,
    },
    {
      name: 'detached trust JSDoc at EOF',
      src: '/**\n * @feature network\n * @boundary Sends HTTP.\n */\n',
      re: /could not attach to a declaration/,
    },
    {
      name: 'detached trust JSDoc before non-declaration statement',
      src: '/**\n * @feature network\n * @boundary Sends HTTP.\n */\nconsole.log("hi");\n',
      re: /could not attach to a declaration/,
    },
  ];

  for (const tc of cases) {
    const parsed = parseTrustAnnotationsFromSource(tc.src, 'src/bad.js');
    assert.ok(parsed.errors.length > 0, `Expected error for case: ${tc.name}`);
    assert.match(parsed.errors.join('\n'), tc.re, `Unexpected error text for case: ${tc.name}`);
  }
});

test('#306: generator is deterministic (byte-identical, LF-only, POSIX paths) and --check detects missing/drifted/CRLF index', () => {
  const tmpRoot = makeTempDir();
  try {
    writeTempFile(
      tmpRoot,
      'bin/app.js',
      [
        '#!/usr/bin/env node',
        '/**',
        ' * @feature remote-control',
        ' * @boundary Starts CLI entrypoint.',
        ' */',
        'function startCli() {}',
        'startCli();',
      ].join('\n')
    );

    writeTempFile(
      tmpRoot,
      'src/sub/net-helper.js',
      [
        '/**',
        ' * @feature network',
        ' * @boundary Calls HTTPS endpoint | redacts creds.',
        ' */',
        'export async function fetchApi() {}',
      ].join('\n')
    );

    const outPath = path.join(tmpRoot, 'docs', 'trust-index.md');

    // Missing file fails --check with actionable guidance
    const missingRes = runGenerateTrustIndexCli(['--check'], { repoRoot: tmpRoot, outputPath: outPath });
    assert.equal(missingRes.exitCode, 1);
    assert.match(missingRes.stderr, /is missing/);
    assert.match(missingRes.stderr, /Run npm run trust:generate/);

    // Generate twice and confirm byte-identical LF output with POSIX paths and escaped pipe
    const gen1 = runGenerateTrustIndexCli([], { repoRoot: tmpRoot, outputPath: outPath });
    assert.equal(gen1.exitCode, 0, gen1.stderr);
    const content1 = fs.readFileSync(outPath, 'utf8');
    assert.ok(!content1.includes('\r'), 'Generated docs/trust-index.md must use LF-only line endings');
    assert.ok(!content1.includes('\\bin\\'), 'Generated links must use POSIX slashes');
    assert.ok(!content1.includes('\\src\\'), 'Generated links must use POSIX slashes');
    assert.ok(content1.includes('[`bin/app.js`](../bin/app.js)'));
    assert.ok(content1.includes('[`src/sub/net-helper.js`](../src/sub/net-helper.js)'));
    assert.ok(content1.includes('Calls HTTPS endpoint \\| redacts creds.'));

    const gen2 = runGenerateTrustIndexCli([], { repoRoot: tmpRoot, outputPath: outPath });
    assert.equal(gen2.exitCode, 0, gen2.stderr);
    const content2 = fs.readFileSync(outPath, 'utf8');
    assert.equal(content2, content1, 'Repeated generation must be byte-identical');

    // Fresh --check exits 0
    const freshCheck = runGenerateTrustIndexCli(['--check'], { repoRoot: tmpRoot, outputPath: outPath });
    assert.equal(freshCheck.exitCode, 0, freshCheck.stderr);
    assert.match(freshCheck.stdout, /is up to date/);

    // CRLF drift fails --check
    fs.writeFileSync(outPath, content1.replace(/\n/g, '\r\n'), 'utf8');
    const crlfCheck = runGenerateTrustIndexCli(['--check'], { repoRoot: tmpRoot, outputPath: outPath });
    assert.equal(crlfCheck.exitCode, 1);
    assert.match(crlfCheck.stderr, /CRLF/);
    assert.match(crlfCheck.stderr, /Run npm run trust:generate/);

    // Moving the declaration or changing source line endings leaves the index untouched.
    fs.writeFileSync(outPath, content1, 'utf8');
    writeTempFile(
      tmpRoot,
      'src/sub/net-helper.js',
      [
        '// Moved down one line.',
        '/**',
        ' * @feature network',
        ' * @boundary Calls HTTPS endpoint | redacts creds.',
        ' */',
        'export async function fetchApi() {}',
      ].join('\r\n')
    );

    const shifted = runGenerateTrustIndexCli(['--check'], { repoRoot: tmpRoot, outputPath: outPath });
    assert.equal(shifted.exitCode, 0, shifted.stderr);
    assert.doesNotMatch(content1, /#L\d+|Annotated entrypoints:|Schema domains:/);

    const source = path.join(tmpRoot, 'src', 'sub', 'net-helper.js');
    fs.writeFileSync(source, fs.readFileSync(source, 'utf8').replace('fetchApi', 'fetchRemoteApi'));
    const driftedCheck = runGenerateTrustIndexCli(['--check'], { repoRoot: tmpRoot, outputPath: outPath });
    assert.equal(driftedCheck.exitCode, 1);
    assert.match(driftedCheck.stderr, /out of date/);
    assert.match(driftedCheck.stderr, /Run npm run trust:generate/);

    // CLI help and unknown option handling
    const helpRes = runGenerateTrustIndexCli(['--help'], { repoRoot: tmpRoot, outputPath: outPath });
    assert.equal(helpRes.exitCode, 0);
    assert.match(helpRes.stdout, /--check/);

    const badOpt = runGenerateTrustIndexCli(['--unknown'], { repoRoot: tmpRoot, outputPath: outPath });
    assert.equal(badOpt.exitCode, 2);
    assert.match(badOpt.stderr, /Unknown option/);
  } finally {
    rmTemp(tmpRoot);
  }
});

test('#788 sorts symbols independently of declaration order and links to paths with URL punctuation', () => {
  const file = 'src/a #1(x).js';
  const declaration = (name) => `/**\n * @feature network\n * @boundary Reads ${name}.\n */\nfunction ${name}() {}`;
  function render(names) {
    const parsed = parseTrustAnnotationsFromSource(names.map(declaration).join('\r\n'), file);
    assert.deepEqual(parsed.errors, []);
    return renderTrustIndexMarkdown(parsed.entries);
  }
  const page = render(['zeta', 'alpha']);
  assert.equal(page, render(['alpha', 'zeta']));
  assert.ok(page.includes('### [`src/a #1(x).js`](../src/a%20%231%28x%29.js)'));
  assert.ok(page.indexOf('| `alpha` |') < page.indexOf('| `zeta` |'));
});

test('#306: real repository docs/trust-index.md matches codebase, covers all required domains, and has accurate links', () => {
  assert.ok(ALLOWED_TRUST_DOMAINS.has('telemetry'), 'telemetry domain must be supported in schema for future #302');
  for (const domain of REQUIRED_ACTIVE_DOMAINS) {
    assert.ok(ALLOWED_TRUST_DOMAINS.has(domain), `Required domain "${domain}" missing from ALLOWED_TRUST_DOMAINS`);
    assert.ok(TRUST_DOMAINS.some((d) => d.id === domain), `Required domain "${domain}" missing from TRUST_DOMAINS`);
  }

  const scan = scanTrustIndex(REPO_ROOT);
  assert.equal(scan.ok, true, `Trust index scan errors:\n${scan.errors.join('\n')}`);
  assert.ok(scan.entries.length >= REQUIRED_ACTIVE_DOMAINS.length);

  const presentDomains = new Set(scan.entries.map((e) => e.domain));
  for (const domain of REQUIRED_ACTIVE_DOMAINS) {
    assert.ok(presentDomains.has(domain), `Expected at least one annotated entrypoint for domain "${domain}"`);
  }

  // Verify determinism and byte-exact match on disk
  const gen1 = generateTrustIndex({ repoRoot: REPO_ROOT });
  const gen2 = generateTrustIndex({ repoRoot: REPO_ROOT });
  assert.equal(gen1.ok, true);
  assert.equal(gen2.ok, true);
  assert.equal(gen1.markdown, gen2.markdown, 'generateTrustIndex must be deterministic');
  assert.equal(
    renderTrustIndexMarkdown(scan.entries, { repoRoot: REPO_ROOT }),
    gen1.markdown,
    'renderTrustIndexMarkdown output must match generateTrustIndex'
  );

  const onDisk = fs.readFileSync(DEFAULT_TRUST_INDEX_PATH, 'utf8');
  assert.equal(onDisk, gen1.markdown, 'docs/trust-index.md is out of date — run npm run trust:generate');
  assert.ok(!onDisk.includes('\r'), 'docs/trust-index.md must use LF line endings');

  const check = checkTrustIndex({ repoRoot: REPO_ROOT });
  assert.equal(check.ok, true, check.errors.join('\n'));

  // Run the CLI script directly with shell: false
  const cliRes = spawnSync(process.execPath, [GEN_SCRIPT, '--check'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  assert.equal(cliRes.status, 0, cliRes.stderr || cliRes.stdout);
  assert.match(cliRes.stdout, /docs\/trust-index\.md is up to date/);

  // Compare every emitted domain/file/symbol with the scanner, including repeated symbols.
  const rows = [];
  let domain, file;
  for (const line of onDisk.split('\n')) {
    const heading = /^<a id="([^"]+)"><\/a>$/.exec(line);
    const link = /^### \[`([^`]+)`\]\(\.\.\/(.+)\)$/.exec(line);
    const row = /^\| `([^`]+)` \|/.exec(line);
    if (heading) domain = heading[1];
    if (link) {
      file = link[1];
      assert.equal(decodeURIComponent(link[2]), file);
    }
    if (row) rows.push([domain, file, row[1]]);
  }
  assert.deepEqual(rows.sort(), scan.entries.map((e) => [e.domain, e.file, e.symbol]).sort());

  // Verify wiring in package.json, SECURITY.md, README.md, check-release.mjs, and ci.yml
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts?.['trust:generate'], 'node ./scripts/generate-trust-index.mjs');
  assert.equal(pkg.scripts?.['trust:check'], 'node ./scripts/generate-trust-index.mjs --check');

  const securityMd = fs.readFileSync(path.join(REPO_ROOT, 'SECURITY.md'), 'utf8');
  assert.ok(securityMd.includes('./docs/trust-index.md'), 'SECURITY.md must link docs/trust-index.md');

  const readmeMd = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  assert.ok(readmeMd.includes('./docs/trust-index.md'), 'README.md must link docs/trust-index.md');

  const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.ok(ciYml.includes('npm run docs:check'), '.github/workflows/ci.yml must run npm run docs:check');
  const docsCheckSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'docs-check.mjs'), 'utf8');
  assert.ok(docsCheckSrc.includes('scripts/generate-trust-index.mjs'), 'scripts/docs-check.mjs must run trust:check');

  const checkReleaseSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'check-release.mjs'), 'utf8');
  assert.ok(checkReleaseSrc.includes('checkTrustIndex'), 'scripts/check-release.mjs must run checkTrustIndex');
});
