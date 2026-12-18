// #485: src/doctor-fixers.js is split into per-domain modules under src/doctor/fixers/.
// Guardrails: every module stays <= 1,000 lines, the old path stays a thin re-export facade with the
// same public surface, the modules form no import cycle, and lazy module URLs still resolve.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as facade from '../../src/doctor-fixers.js';
import * as fixersIndex from '../../src/doctor/fixers/index.js';
import { planHmShadowedFix } from '../../src/doctor/fixers/hm-shadowed.js';
import { EMPTY_CATCH_AUDITED_FILES } from '../../scripts/lib/empty-catch.mjs';
import { measureSource } from '../../scripts/lib/size-ratchet.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FIXERS_DIR = path.join(REPO_ROOT, 'src', 'doctor', 'fixers');
const MODULE_LINE_CAP = 1000;
const FUNCTION_LINE_CAP = 200;

// Public surface of src/doctor-fixers.js before the #485 split (v2.16.0). The facade must keep it.
const EXPECTED_EXPORTS = [
  'FIXABLE_DOCTOR_KINDS', 'FIX_TIERS', 'FIX_TIER_BY_KIND', 'KNOWN_DOCTOR_KINDS', 'POST_FIX_VERIFICATION_STATUS',
  'TIER3_FILE_BACKED_PREVIEW_KINDS', 'TIER3_STANDARDIZED_KINDS', 'WIN_WRITE_USER_PATH_PS',
  'applyDoctorFix', 'applyDuplicateWithBackup', 'applySkillDriftResolutions',
  'buildRedactedDoctorHandoffPrompt', 'buildRedactedDoctorPreview', 'buildRedactedUnifiedDiff',
  'buildTier3RemediationSteps', 'computeCleanedUserPath', 'createDoctorFixBatches',
  'createSkillHarnessLink', 'detectBrewUninstallIdentityDrift', 'doesHmRemovalOverlapKeep',
  'escapeUnescapedWindowsBackslashesInToml', 'executeHmShadowedFix', 'finalizeDoctorFixBatch', 'getFixTierBadge', 'getFixTierForKind',
  'getFixTierLabel', 'getItemFixTier', 'getTier3RemediationContract', 'isFixableWinTomlBackslashItem',
  'isItemAutoFixable', 'isValidDoctorKind', 'parseNpmShimEntry', 'planDoctorFix', 'planDoctorFixes',
  'planHmShadowedFix', 'planSkillDriftResolution', 'promotedTier', 'readWindowsUserPath', 'redactDoctorHomePath',
  'redactDoctorText', 'removeEmptiedParentDirs', 'rewriteBareWinMcpInJsonText', 'rewriteBareWinMcpInTomlText',
  'rollbackDoctorFixBatch', 'runInstallerStep', 'stripCrlfBuffer', 'summarizeFixTiers', 'verifyDoctorFixBatch',
  'verifyNoSymlinkedAncestors', 'windowsUserPathEntries',
];

// Modules named in the #485 scope; extra modules (helpers split out to honor the cap) are allowed.
const REQUIRED_MODULES = [
  'auth-perms', 'hook-crlf', 'path-hygiene', 'cleanup', 'mcp-windows', 'skill-duplicate', 'state-bloat',
  'hm-shadowed', 'npm-allow-scripts', 'dup-paragraph', 'index',
];

function fixerModules() {
  return fs.readdirSync(FIXERS_DIR, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.js'))
    .map((e) => e.name)
    .sort();
}

function readFixer(name) {
  return fs.readFileSync(path.join(FIXERS_DIR, name), 'utf8');
}

/** Relative static specifiers: `import ... from`, `export ... from`, and side-effect `import '...'`. */
function relativeStaticSpecifiers(src) {
  return [...src.matchAll(/^\s*(?:import|export)\b[^;]*?(['"])(\.{1,2}\/[^'"]+)\1\s*;/gm)].map((m) => m[2]);
}

test('#485: the import scan sees from-clauses, re-exports, and side-effect imports in either quote style', () => {
  const src = [
    "import fs from 'node:fs';",
    "import { a,\n  b } from './a.js';",
    'export { c } from "../b.js";',
    "import '../../doctor-fixers.js';",
    "const lazy = new URL('./not-static.js', import.meta.url);",
  ].join('\n');
  assert.deepEqual(relativeStaticSpecifiers(src), ['./a.js', '../b.js', '../../doctor-fixers.js']);
});

test('#485: every module under src/doctor/fixers/ is <= 1,000 lines', () => {
  const mods = fixerModules();
  assert.ok(mods.length >= REQUIRED_MODULES.length, `expected the split modules, found ${mods.join(', ')}`);
  for (const name of mods) {
    const lines = readFixer(name).split('\n').length;
    assert.ok(lines <= MODULE_LINE_CAP, `src/doctor/fixers/${name} has ${lines} lines (cap ${MODULE_LINE_CAP})`);
  }
});

test('#485: every function in src/doctor/fixers/ is within the 200-line ratchet cap (none baselined)', () => {
  const baseline = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.size-ratchet.json'), 'utf8'));
  const keys = [...Object.keys(baseline.files), ...Object.keys(baseline.functions)];
  assert.deepEqual(keys.filter((k) => k.startsWith('src/doctor-fixers.js') || k.startsWith('src/doctor/fixers/')), []);
  for (const name of fixerModules()) {
    for (const fn of measureSource(readFixer(name)).functions) {
      assert.ok(fn.lines <= FUNCTION_LINE_CAP, `src/doctor/fixers/${name}::${fn.name} is ${fn.lines} lines`);
    }
  }
});

test('#485: the per-domain modules named in the issue exist', () => {
  const mods = new Set(fixerModules());
  for (const name of REQUIRED_MODULES) assert.ok(mods.has(`${name}.js`), `missing src/doctor/fixers/${name}.js`);
});

test('#485: src/doctor-fixers.js is a thin re-export facade', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'src', 'doctor-fixers.js'), 'utf8');
  assert.ok(src.split('\n').length <= 80, 'facade stays small');
  const code = src.replace(/^\s*\/\/.*$/gm, '').trim();
  // Only `export { ... } from '...';` statements: no declarations, imports, or logic.
  const stripped = code.replace(/export\s*\{[^}]*\}\s*from\s*'[^']+';/g, '').trim();
  assert.equal(stripped, '', `facade holds non-re-export code:\n${stripped}`);
  assert.doesNotMatch(code, /\b(?:function|class|const|let|var|import)\b/);
});

test('#485: the facade keeps the exact pre-split public surface, bound to the same objects', () => {
  assert.deepEqual(Object.keys(facade).sort(), [...EXPECTED_EXPORTS].sort());
  for (const name of EXPECTED_EXPORTS) {
    assert.ok(facade[name] !== undefined, `${name} is undefined`);
    assert.equal(facade[name], fixersIndex[name], `${name} differs between facade and fixers/index.js`);
  }
});

test('#485: fixer modules form no static import cycle and never import the facade', () => {
  const graph = new Map();
  for (const name of fixerModules()) {
    const deps = [];
    for (const spec of relativeStaticSpecifiers(readFixer(name))) {
      assert.notEqual(path.resolve(FIXERS_DIR, spec), path.join(REPO_ROOT, 'src', 'doctor-fixers.js'), `${name} imports the facade`);
      if (spec.startsWith('./')) deps.push(spec.slice(2));
    }
    graph.set(name, deps);
  }
  assert.ok(graph.get('index.js').length >= REQUIRED_MODULES.length - 1, 'index.js wires every fixer module');
  const state = new Map(); // 1 = visiting, 2 = done
  const visit = (node, trail) => {
    if (state.get(node) === 2) return;
    assert.notEqual(state.get(node), 1, `import cycle: ${[...trail, node].join(' -> ')}`);
    state.set(node, 1);
    for (const dep of graph.get(node) || []) {
      assert.ok(graph.has(dep), `${node} imports missing ./${dep}`);
      visit(dep, [...trail, node]);
    }
    state.set(node, 2);
  };
  for (const node of graph.keys()) visit(node, []);
});

test('#485: lazy module URLs and dynamic imports in fixer modules resolve to existing files', () => {
  let checked = 0;
  for (const name of fixerModules()) {
    const src = readFixer(name);
    const base = pathToFileURL(path.join(FIXERS_DIR, name));
    const specs = [
      ...[...src.matchAll(/new URL\('([^']+)', import\.meta\.url\)/g)].map((m) => m[1]),
      ...[...src.matchAll(/\bimport\('([^']+)'\)/g)].map((m) => m[1]),
    ];
    for (const spec of specs) {
      const target = fileURLToPath(new URL(spec, base));
      assert.ok(fs.existsSync(target), `${name}: ${spec} -> ${target} does not exist`);
      checked++;
    }
  }
  assert.ok(checked >= 10, `expected the lazy backup/doctor/updater/... URLs, checked ${checked}`);
});

test('#485: every fixer module is an audited empty-catch mutation module', () => {
  for (const name of fixerModules()) {
    assert.ok(EMPTY_CATCH_AUDITED_FILES.includes(`src/doctor/fixers/${name}`), `${name} not audited`);
  }
});

test('#485: upstream acceptance workflow still triggers on fixer module changes', () => {
  const yml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'upstream-harness-acceptance.yml'), 'utf8');
  assert.match(yml, /- 'src\/doctor\/fixers\/\*\*'/);
});

// Behavior checks for the keep-selection and --yes gate helpers split out of planHmShadowedFix.
// No install exists on disk, so nothing is classified removable and nothing is mutated.
function makeShadowedItem(root, installs) {
  const [activeInstall, ...shadowedInstalls] = installs.map((inst, i) => ({
    execPath: path.join(root, `bin${i}`, 'hm'),
    binDir: path.join(root, `bin${i}`),
    installDir: path.join(root, `install${i}`),
    entryPath: path.join(root, `install${i}`, 'bin', 'hm.js'),
    commands: ['hm'],
    ...inst,
  }));
  return { kind: 'hm-shadowed', key: 'hm-shadowed:path', activeInstall, shadowedInstalls };
}

for (const platform of ['linux', 'darwin', 'win32']) {
  test(`#485: planHmShadowedFix keep selection reports each invalid selector (${platform})`, async () => {
    const root = path.join(REPO_ROOT, '.hm-485-missing-installs');
    const item = makeShadowedItem(root, [
      { installType: 'git', version: '2.9.0' },
      { installType: 'git', version: '2.8.0' },
    ]);
    const base = { platform, currentEntryPath: path.join(root, 'elsewhere.js') };

    const badIndex = await planHmShadowedFix(item, { ...base, keepIndex: 7 });
    assert.equal(badIndex.status, 'failed');
    assert.equal(badIndex.error, 'Invalid keepIndex 7; expected 1-2');
    assert.equal(badIndex.recommendedKeepIndex, 1);
    assert.equal(badIndex.installs.length, 2);

    const badPath = await planHmShadowedFix(item, { ...base, keepPath: path.join(root, 'nope', 'hm') });
    assert.equal(badPath.status, 'failed');
    assert.match(badPath.error, /^No detected hm installation matches keepPath "/);

    const badType = await planHmShadowedFix(item, { ...base, keepType: 'homebrew' });
    assert.equal(badType.status, 'failed');
    assert.equal(badType.error, 'No detected hm installation matches keepType "homebrew"');

    const byIndex = await planHmShadowedFix(item, { ...base, keepIndex: 2 });
    assert.equal(byIndex.status, 'skipped');
    assert.equal(byIndex.kept.index, 2);
    assert.equal(byIndex.unambiguousAutoSafe, false);
    assert.match(byIndex.autoYesUnsafeReason, /^Refusing unattended removal because 1 shadowed installation\(s\) \(git\)/);
  });

  test(`#485: planHmShadowedFix --yes gate flags an ambiguous default keep (${platform})`, async () => {
    const root = path.join(REPO_ROOT, '.hm-485-missing-installs');
    const item = makeShadowedItem(root, [
      { installType: 'git', version: '2.9.0' },
      { installType: 'git', version: '2.9.0' },
    ]);
    const plan = await planHmShadowedFix(item, { platform, currentEntryPath: path.join(root, 'elsewhere.js') });
    assert.equal(plan.status, 'skipped');
    assert.equal(plan.unambiguousAutoSafe, false);
    assert.match(plan.autoYesUnsafeReason, /^Multiple hm installations have equal version and install type/);

    const explicit = await planHmShadowedFix(item, { platform, currentEntryPath: path.join(root, 'x.js'), keepIndex: 1 });
    assert.match(explicit.autoYesUnsafeReason, /^Refusing unattended removal because 1 shadowed installation\(s\)/);
  });

  test(`#485: planHmShadowedFix refuses to keep a stale install (${platform})`, async () => {
    const root = path.join(REPO_ROOT, '.hm-485-missing-installs');
    const item = makeShadowedItem(root, [
      { installType: 'git', version: '2.9.0' },
      { installType: 'git', version: '2.8.0', stale: true },
    ]);
    const plan = await planHmShadowedFix(item, { platform, currentEntryPath: path.join(root, 'x.js'), keepIndex: 2 });
    assert.equal(plan.status, 'failed');
    assert.match(plan.error, /^Refusing to keep stale\/broken hm installation/);
    assert.equal(plan.autoYesUnsafeReason, plan.error);
  });
}
