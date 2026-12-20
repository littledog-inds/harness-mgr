import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { expandTsconfigPattern, listFilesRecursive, typecheckedFiles } from '../helpers/typecheck-coverage.js';
import { measureSource } from '../../scripts/lib/size-ratchet.mjs';
import { EMPTY_CATCH_AUDITED_FILES } from '../../scripts/lib/empty-catch.mjs';

import * as dotfiles from '../../src/dotfiles.js';
import * as dotfilesIndex from '../../src/dotfiles/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

// Public surface of src/dotfiles.js before the #866 split (23 exports).
const EXPECTED_DOTFILES_EXPORTS = [
  'buildWslDotfilesProbeScript',
  'buildWslDotfilesWriterScript',
  'classifyDotfilePathExclusion',
  'collectProposedHostContents',
  'compareWslDotfiles',
  'detectPlaintextSecrets',
  'discoverHostDotfiles',
  'discoverSourceDotfiles',
  'exportDotfiles',
  'getDotfilesStatus',
  'inspectAndHashDirectory',
  'isExcludedDotfilePath',
  'linkDotfiles',
  'loadDotfilesState',
  'protectDotfilesSource',
  'readDotfilesState',
  'redactDotfileContent',
  'resolveAllowlistedSourceRelPath',
  'resolveDotfilesEnv',
  'runWithDotfilesLock',
  'saveDotfilesState',
  'syncWslDotfiles',
  'unlinkDotfiles',
];

const DOTFILES_SUBMODULE_HOME = {
  classifyDotfilePathExclusion: 'paths.js',
  isExcludedDotfilePath: 'paths.js',
  loadDotfilesState: 'state.js',
  readDotfilesState: 'state.js',
  resolveDotfilesEnv: 'state.js',
  runWithDotfilesLock: 'state.js',
  saveDotfilesState: 'state.js',
  detectPlaintextSecrets: 'redact.js',
  redactDotfileContent: 'redact.js',
  inspectAndHashDirectory: 'fs-inspect.js',
  discoverHostDotfiles: 'discovery.js',
  discoverSourceDotfiles: 'discovery.js',
  resolveAllowlistedSourceRelPath: 'discovery.js',
  buildWslDotfilesProbeScript: 'wsl-transport.js',
  buildWslDotfilesWriterScript: 'wsl-transport.js',
  exportDotfiles: 'export.js',
  linkDotfiles: 'link.js',
  unlinkDotfiles: 'link.js',
  collectProposedHostContents: 'wsl.js',
  compareWslDotfiles: 'wsl.js',
  syncWslDotfiles: 'wsl.js',
  getDotfilesStatus: 'status.js',
  protectDotfilesSource: 'protect.js',
};

const submodules = listFilesRecursive(REPO_ROOT, 'src/dotfiles').filter((rel) => rel.endsWith('.js'));
const allFiles = ['src/dotfiles.js', ...submodules];

function readRel(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

function findImportCycles(files) {
  const fileSet = new Set(files);
  const graph = new Map();
  for (const rel of files) {
    const abs = path.join(REPO_ROOT, rel);
    const deps = new Set();
    const src = readRel(rel);
    const fromRe = /(?:import|export)\s+[^'"]*?from\s+['"](\.[^'"]+)['"]/g;
    const sideEffectRe = /^\s*import\s+['"](\.[^'"]+)['"]/gm;
    for (const re of [fromRe, sideEffectRe]) {
      let m;
      while ((m = re.exec(src)) !== null) {
        const target = path.relative(REPO_ROOT, path.resolve(path.dirname(abs), m[1])).replace(/\\/g, '/');
        if (fileSet.has(target)) deps.add(target);
      }
    }
    graph.set(rel, [...deps]);
  }
  const visiting = new Set();
  const visited = new Set();
  const cycles = [];
  const dfs = (node, stack) => {
    visiting.add(node);
    for (const dep of graph.get(node) || []) {
      if (visiting.has(dep)) cycles.push([...stack, dep].join(' -> '));
      else if (!visited.has(dep)) dfs(dep, [...stack, dep]);
    }
    visiting.delete(node);
    visited.add(node);
  };
  for (const rel of files) if (!visited.has(rel)) dfs(rel, [rel]);
  return cycles;
}

test('#866: src/dotfiles.js is a thin facade preserving the exact 23-export surface', async () => {
  assert.deepEqual(Object.keys(dotfiles).sort(), [...EXPECTED_DOTFILES_EXPORTS].sort());
  assert.deepEqual(Object.keys(dotfilesIndex).sort(), [...EXPECTED_DOTFILES_EXPORTS].sort());

  const facadeSrc = readRel('src/dotfiles.js');
  for (const name of ['DotfileCategory', 'DotfileLinkMethod', 'DotfileEntryKind', 'DotfileEnv']) {
    assert.ok(facadeSrc.includes(`@typedef {import('./dotfiles/constants.js').${name}} ${name}`), `missing facade type ${name}`);
  }
  assert.doesNotMatch(facadeSrc, /^(?:export\s+)?(?:async\s+)?function\s/m, 'facade must not define functions');
  assert.doesNotMatch(facadeSrc, /^(?:export\s+)?(?:const|let|var)\s/m, 'facade must not define bindings');
  assert.ok(measureSource(facadeSrc).lines <= 100, 'facade stays thin');

  for (const [name, file] of Object.entries(DOTFILES_SUBMODULE_HOME)) {
    const mod = await import(`../../src/dotfiles/${file}`);
    assert.ok(name in mod, `src/dotfiles/${file} must export ${name}`);
    assert.strictEqual(dotfiles[name], mod[name], `dotfiles.${name} must be the src/dotfiles/${file} implementation`);
  }
});

test('#866: every src/dotfiles/ module and src/dotfiles.js stays <= 1000 LOC (functions <= 200 LOC) with zero circular imports', () => {
  assert.ok(submodules.length >= 10, 'dotfiles logic is split into focused submodules');

  for (const rel of allFiles) {
    const metrics = measureSource(readRel(rel));
    assert.ok(metrics.lines <= 1000, `${rel} has ${metrics.lines} lines (cap 1000)`);
    for (const fn of metrics.functions) {
      assert.ok(fn.lines <= 200, `${rel}::${fn.name} has ${fn.lines} lines (cap 200)`);
    }
  }

  assert.deepEqual(findImportCycles(allFiles), []);
});

test('#866: module URLs resolve, typecheck covers all submodules, empty-catch audits all, and size ratchet has zero dotfiles offenders', () => {

  // URL imports in src/dotfiles/deps.js resolve to existing files on disk.
  const depsBase = pathToFileURL(path.join(REPO_ROOT, 'src', 'dotfiles', 'deps.js'));
  const depsSrc = readRel('src/dotfiles/deps.js');
  const urlSpecs = [...depsSrc.matchAll(/new URL\('([^']+)', import\.meta\.url\)/g)].map((m) => m[1]);
  assert.equal(urlSpecs.length, 3, 'deps.js should retain the 3 backup/scanner URLs');
  for (const spec of urlSpecs) {
    const target = fileURLToPath(new URL(spec, depsBase));
    assert.ok(fs.existsSync(target), `deps.js: ${spec} -> ${target} does not exist`);
  }

  const tcConfig = JSON.parse(readRel('jsconfig.typecheck.json'));
  const checked = typecheckedFiles(REPO_ROOT, tcConfig);
  for (const rel of allFiles) {
    assert.ok(checked.has(rel), `jsconfig.typecheck.json must include ${rel}`);
    assert.ok(EMPTY_CATCH_AUDITED_FILES.includes(rel), `EMPTY_CATCH_AUDITED_FILES must include ${rel}`);
  }
  for (const rel of tcConfig.include) {
    assert.ok(expandTsconfigPattern(REPO_ROOT, rel).length > 0, `jsconfig.typecheck.json includes missing file ${rel}`);
  }

  const ratchet = JSON.parse(readRel('.size-ratchet.json'));
  const dotfileEntries = Object.keys(ratchet.files).filter((k) => k === 'src/dotfiles.js' || k.startsWith('src/dotfiles/'));
  const dotfileFnEntries = Object.keys(ratchet.functions).filter(
    (k) => k.startsWith('src/dotfiles.js::') || k.startsWith('src/dotfiles/')
  );
  assert.deepEqual(dotfileEntries, [], 'no dotfiles file should exceed the 1000-LOC size ratchet');
  assert.deepEqual(dotfileFnEntries, [], 'no dotfiles function should exceed the 200-LOC size ratchet');
});

test('#866: cross-platform source path resolution, exclusions, redaction, and WSL script generation stay intact', () => {
  const posixHome = path.posix.join('/', 'var', 'empty', 'hm-866-home');
  const posixEnv = dotfiles.resolveDotfilesEnv({ homeDir: posixHome, platform: 'linux' });
  const winHome = path.win32.join('C:\\', 'Users', 'dev-866');
  const winEnv = dotfiles.resolveDotfilesEnv({
    homeDir: winHome,
    appData: path.win32.join(winHome, 'AppData', 'Roaming'),
    localAppData: path.win32.join(winHome, 'AppData', 'Local'),
    platform: 'win32',
  });

  // Allowlisted portable, mirror, and shorthand skill resolution
  const claudeRule = dotfiles.resolveAllowlistedSourceRelPath('rules/claude/CLAUDE.md', posixEnv);
  assert.equal(claudeRule?.repoKey, 'rules/claude/CLAUDE.md');
  assert.equal(claudeRule?.kind, 'file');
  const mirrorClaude = dotfiles.resolveAllowlistedSourceRelPath('.claude/CLAUDE.md', posixEnv);
  assert.equal(mirrorClaude?.repoKey, 'rules/claude/CLAUDE.md');
  const flatSkill = dotfiles.resolveAllowlistedSourceRelPath('skills/my-skill', posixEnv);
  assert.equal(flatSkill?.repoKey, 'skills/agents/my-skill');
  assert.equal(flatSkill?.kind, 'dir');

  // Traversal, NUL, and backslash on POSIX are rejected; backslash normalization works on Windows
  assert.equal(dotfiles.resolveAllowlistedSourceRelPath('../etc/passwd', posixEnv), null);
  assert.equal(dotfiles.resolveAllowlistedSourceRelPath('rules\\claude\\CLAUDE.md', posixEnv), null);
  assert.equal(dotfiles.resolveAllowlistedSourceRelPath('rules/claude/\0bad', winEnv), null);
  assert.equal(dotfiles.resolveAllowlistedSourceRelPath('rules\\claude\\CLAUDE.md', winEnv)?.repoKey, 'rules/claude/CLAUDE.md');

  // Exclusions
  assert.equal(dotfiles.isExcludedDotfilePath('hm-dotfiles.json'), true);
  assert.equal(dotfiles.isExcludedDotfilePath('.env.production'), true);
  assert.equal(dotfiles.isExcludedDotfilePath('.claude/auth.json'), true);
  assert.equal(dotfiles.isExcludedDotfilePath('sessions/state.sqlite'), true);
  assert.equal(dotfiles.classifyDotfilePathExclusion('.claude/CLAUDE.md'), null);

  // JSON redaction preserves token counts & placeholders while scrubbing headers/env/home paths
  const jsonIn = JSON.stringify({
    max_tokens: 4096,
    home: path.posix.join(posixHome, 'workspace'),
    headers: { 'X-Functions-Key': 'secret-func-val', Authorization: 'Bearer tok1234567890' },
    args: ['-H', 'X-Api-Key: secret-hdr-val', '--token', '${API_TOKEN}'],
  });
  const jsonOut = dotfiles.redactDotfileContent(jsonIn, 'configs/claude/settings.json', { homeDir: posixHome });
  assert.equal(jsonOut.refused, null);
  assert.equal(jsonOut.redacted, true);
  const parsedJson = JSON.parse(jsonOut.content);
  assert.equal(parsedJson.max_tokens, 4096);
  assert.equal(parsedJson.home, '~/workspace');
  assert.equal(parsedJson.headers['X-Functions-Key'], '[REDACTED]');
  assert.equal(parsedJson.args[1], 'X-Api-Key: [REDACTED]');
  assert.equal(parsedJson.args[3], '${API_TOKEN}');
  assert.equal(dotfiles.detectPlaintextSecrets(jsonOut.content, 'configs/claude/settings.json'), false);
  assert.equal(dotfiles.redactDotfileContent('{bad json', 'configs/claude/settings.json').refused, 'redaction-invalid-json');

  // TOML redaction handles tables, inline tables, token counts, and invalid TOML fail-closed
  const tomlIn = [
    `[projects."${posixHome}/repo"]`,
    'trust_level = "trusted"',
    'model_max_output_tokens = 8192',
    '[mcp_servers.demo]',
    'args = ["-H", "X-Functions-Key: secret-toml-val"]',
    'http_headers = { "X-Api-Key" = "tok-secret-value-1234" }',
  ].join('\n');
  const tomlOut = dotfiles.redactDotfileContent(tomlIn, 'configs/codex/config.toml', { homeDir: posixHome });
  assert.equal(tomlOut.refused, null);
  assert.equal(tomlOut.redacted, true);
  assert.match(tomlOut.content, /\[projects\."~\/repo"\]/);
  assert.match(tomlOut.content, /model_max_output_tokens = 8192/);
  assert.doesNotMatch(tomlOut.content, /secret-toml-val|tok-secret-value-1234/);
  assert.equal(dotfiles.detectPlaintextSecrets(tomlOut.content, 'configs/codex/config.toml'), false);
  assert.equal(dotfiles.redactDotfileContent('broken = [', 'configs/codex/config.toml').refused, 'redaction-invalid-toml');

  // YAML & shell hook home-token replacement
  const yamlIn = 'mcp:\n  headers:\n    X-Functions-Key: real-yaml-secret\n  max_tokens: 1024\n';
  const yamlOut = dotfiles.redactDotfileContent(yamlIn, 'configs/hermes/config.yaml', { homeDir: posixHome });
  assert.equal(yamlOut.refused, null);
  assert.equal(dotfiles.detectPlaintextSecrets(yamlOut.content, 'configs/hermes/config.yaml'), false);

  const shOut = dotfiles.redactDotfileContent(`"${posixHome}/bin/run" --token sk-ant-1234567890abcdef`, 'hooks/claude/pre.sh', {
    homeDir: posixHome,
  });
  assert.match(shOut.content, /"\$HOME\/bin\/run"/);
  assert.doesNotMatch(shOut.content, /sk-ant-1234567890abcdef/);

  const batOut = dotfiles.redactDotfileContent(`"${posixHome}\\bin\\run.cmd"`, 'hooks/claude/pre.bat', {
    homeDir: posixHome,
  });
  assert.match(batOut.content, /%USERPROFILE%/);

  // WSL probe/writer script framing
  const probeScript = dotfiles.buildWslDotfilesProbeScript();
  const writerScript = dotfiles.buildWslDotfilesWriterScript();
  assert.match(probeScript, /^node -e '/);
  assert.match(probeScript, /\.claude\/skills\/synced/);
  assert.match(probeScript, /hm-dotfiles\.json/);
  assert.match(writerScript, /^node -e '/);
});

test('#866: end-to-end export -> protect -> link -> status -> unlink round-trip works through facade', async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-866-dotfiles-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  const envOpts = {
    homeDir,
    configDir: path.join(root, 'config', 'harness-mgr'),
    backupDir: path.join(root, 'backups'),
    xdgConfigHome: path.join(homeDir, '.config'),
    appData: path.join(root, 'appdata'),
    localAppData: path.join(root, 'localappdata'),
  };
  for (const d of [homeDir, envOpts.configDir, envOpts.backupDir, envOpts.xdgConfigHome, envOpts.appData, envOpts.localAppData]) {
    fs.mkdirSync(d, { recursive: true });
  }

  // Seed a host rule file and export it
  const hostClaudeDir = path.join(homeDir, '.claude');
  fs.mkdirSync(hostClaudeDir, { recursive: true });
  const hostClaudeMd = path.join(hostClaudeDir, 'CLAUDE.md');
  fs.writeFileSync(hostClaudeMd, '# Global rules\nUse clean modules.\n');

  const exp = dotfiles.exportDotfiles(repoDir, envOpts);
  assert.equal(exp.ok, true);
  assert.ok(exp.exported.some((e) => e.repoKey === 'rules/claude/CLAUDE.md'));

  // Protect repo .gitignore
  const prot = dotfiles.protectDotfilesSource(repoDir, envOpts);
  assert.equal(prot.ok, true);
  assert.equal(fs.existsSync(path.join(repoDir, '.gitignore')), true);

  // Link back (preferCopy works identically on all OSes without symlink privileges)
  const linked = dotfiles.linkDotfiles(repoDir, { ...envOpts, preferCopy: true });
  assert.equal(linked.ok, true);
  assert.equal(linked.linked.length, 1);

  const status = await dotfiles.getDotfilesStatus({ ...envOpts, sourceDir: repoDir });
  assert.equal(status.ok, true);
  assert.equal(status.summary.linked, 1);

  const unlinked = dotfiles.unlinkDotfiles({ ...envOpts, sourceDir: repoDir });
  assert.equal(unlinked.ok, true);
  assert.equal(unlinked.unlinked.length, 1);
  assert.equal(fs.existsSync(hostClaudeMd), false);
});
