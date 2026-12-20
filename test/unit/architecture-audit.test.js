import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { REPO_ROOT } from '../helpers/cli-runner.js';
import { tokenizeJs } from '../../scripts/lib/js-tokenize.mjs';
import { measureSource } from '../../scripts/lib/size-ratchet.mjs';
import { formatPathRemediation } from '../../src/path-remediation.js';
import { formatPathRemediation as installVerifyFormatPathRemediation } from '../../src/cli/install-verify.js';
import { sha256Hex } from '../../src/hash.js';
import { sha256Hex as shellProfileSha256Hex } from '../../src/shell-profiles/scan.js';
import { pad2 } from '../../src/backup-time.js';
import { getEnvCaseInsensitive } from '../../src/win-system-exe.js';
import * as tuiEcosystem from '../../src/tui/ecosystem.js';
import * as tuiEcoMeta from '../../src/tui/ecosystem/meta.js';
import * as tuiEcoRows from '../../src/tui/ecosystem/rows.js';
import * as tuiEcoMaster from '../../src/tui/ecosystem/master.js';
import * as tuiEcoInspector from '../../src/tui/ecosystem/inspector.js';
import * as tuiEcoActions from '../../src/tui/ecosystem/actions.js';
import * as ecoRules from '../../src/ecosystem/rules.js';
import * as ecoRulesFrontmatter from '../../src/ecosystem/rules/frontmatter.js';
import * as ecoRulesScan from '../../src/ecosystem/rules/scan.js';
import * as ecoRulesBudget from '../../src/ecosystem/rules/budget.js';
import * as tuiDoctor from '../../src/tui/doctor.js';
import * as tuiDoctorShared from '../../src/tui/doctor-shared.js';
import * as tuiDoctorInspector from '../../src/tui/doctor-inspector.js';

function collectProdFiles() {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.(?:m?js)$/.test(entry.name)) files.push(full);
    }
  };
  walk(path.join(REPO_ROOT, 'bin'));
  walk(path.join(REPO_ROOT, 'src'));
  return files.sort();
}

function parseStaticRelativeImports(absPath, relSet) {
  const toks = tokenizeJs(fs.readFileSync(absPath, 'utf8'));
  const targets = new Set();
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.type !== 'ident' || (t.value !== 'import' && t.value !== 'export')) continue;
    const prev = toks[i - 1];
    const next = toks[i + 1];
    if (prev?.type === 'punct' && prev.value === '.') continue;
    if (!next || (next.type === 'punct' && next.value === ':')) continue;
    let spec = null;
    if (t.value === 'import') {
      if (next.type === 'punct' && (next.value === '.' || next.value === '(')) continue;
      if (next.type === 'string') spec = next.value;
      else {
        for (let j = i + 1; j < toks.length; j++) {
          if (toks[j].type === 'ident' && toks[j].value === 'from' && toks[j + 1]?.type === 'string') {
            spec = toks[j + 1].value;
            break;
          }
          if (toks[j].type === 'punct' && toks[j].value === ';') break;
        }
      }
    } else if (next.type === 'punct' && (next.value === '*' || next.value === '{')) {
      for (let j = i + 1; j < toks.length; j++) {
        if (toks[j].type === 'ident' && toks[j].value === 'from' && toks[j + 1]?.type === 'string') {
          spec = toks[j + 1].value;
          break;
        }
        if (toks[j].type === 'punct' && toks[j].value === ';') break;
      }
    }
    if (spec && (spec.startsWith('./') || spec.startsWith('../'))) {
      const url = new URL(spec, pathToFileURL(absPath));
      url.search = '';
      url.hash = '';
      const rel = path.relative(REPO_ROOT, fileURLToPath(url)).split(path.sep).join('/');
      if (relSet.has(rel)) targets.add(rel);
    }
  }
  return targets;
}

test('#1098: zero static ESM circular dependencies across bin/ and src/', () => {
  const files = collectProdFiles();
  const rels = files.map((f) => path.relative(REPO_ROOT, f).split(path.sep).join('/'));
  const relSet = new Set(rels);
  const graph = new Map(files.map((f, idx) => [rels[idx], parseStaticRelativeImports(f, relSet)]));

  let index = 0;
  const stack = [];
  const onStack = new Set();
  const indices = new Map();
  const lowlink = new Map();
  const cycles = [];

  function strongconnect(v) {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);
    for (const w of graph.get(v) || []) {
      if (!indices.has(w)) {
        strongconnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }
    if (lowlink.get(v) === indices.get(v)) {
      const scc = [];
      while (true) {
        const w = stack.pop();
        onStack.delete(w);
        scc.push(w);
        if (w === v) break;
      }
      if (scc.length > 1 || (scc.length === 1 && graph.get(scc[0])?.has(scc[0]))) {
        cycles.push(scc.sort());
      }
    }
  }

  for (const r of rels) {
    if (!indices.has(r)) strongconnect(r);
  }
  assert.deepEqual(cycles, [], `Static ESM circular dependencies found: ${JSON.stringify(cycles)}`);
});

test('#1098: cross-layer boundary guard prevents new core/doctor -> cli/tui static imports', () => {
  const files = collectProdFiles();
  const rels = files.map((f) => path.relative(REPO_ROOT, f).split(path.sep).join('/'));
  const relSet = new Set(rels);

  const layerOf = (rel) => {
    if (rel.startsWith('bin/')) return 'bin';
    if (rel.startsWith('src/cli/')) return 'cli';
    if (rel === 'src/tui.js' || rel.startsWith('src/tui/')) return 'tui';
    if (rel.startsWith('src/remote/')) return 'remote';
    if (rel.startsWith('src/doctor/')) return 'doctor';
    if (rel.startsWith('src/ecosystem/')) return 'ecosystem';
    if (rel.startsWith('src/sync/')) return 'sync';
    return 'core';
  };

  const crossLayerEdges = [];
  for (let i = 0; i < files.length; i++) {
    const from = rels[i];
    const fromLayer = layerOf(from);
    if (fromLayer !== 'core' && fromLayer !== 'doctor' && fromLayer !== 'ecosystem' && fromLayer !== 'sync') continue;
    for (const to of parseStaticRelativeImports(files[i], relSet)) {
      const toLayer = layerOf(to);
      if (toLayer === 'cli' || toLayer === 'tui') {
        crossLayerEdges.push(`${from} -> ${to}`);
      }
    }
  }
  crossLayerEdges.sort();

  // src/install-plan.js -> src/cli/install-verify.js was removed in #1098; only legacy tracked follow-ups remain.
  assert.ok(!crossLayerEdges.includes('src/install-plan.js -> src/cli/install-verify.js'));
  assert.deepEqual(crossLayerEdges, [
    'src/diagnostics.js -> src/tui/state.js',
    'src/doctor/cli-fix-report.js -> src/cli/bug-report.js',
    'src/doctor/cli-fix-report.js -> src/cli/layout.js',
    'src/doctor/cli-fix-report.js -> src/cli/shared.js',
    'src/doctor/cli-fix-verify.js -> src/cli/layout.js',
    'src/doctor/cli-fix-verify.js -> src/cli/shared.js',
    'src/doctor/fix-audit.js -> src/cli/layout.js',
    'src/doctor/fix-audit.js -> src/cli/plain.js',
    'src/doctor/fix-audit.js -> src/cli/shared.js',
    'src/node-runtime.js -> src/cli/node-deprecation.js',
    'src/project-audit/format.js -> src/cli/layout.js',
    'src/repro/sandbox.js -> src/cli/shared.js',
  ]);
});

test('#1098: modularized barrels preserve exact export identities and obey <=1000 file / <=200 function caps', () => {
  assert.deepEqual(
    Object.keys(tuiEcosystem).sort(),
    [
      'ECOSYSTEM_SECTIONS',
      'ECOSYSTEM_SORTS',
      'buildEcosystemActionMenu',
      'buildEcosystemInspectorPanel',
      'buildEcosystemMasterPanel',
      'buildEcosystemSectionRail',
      'formatCompactScopes',
      'formatHookDuplicateNote',
      'formatSkillVersionTag',
      'getEcosystemHarnesses',
      'getEcosystemItems',
      'pushSkillProvenanceFields',
      'resolveSkillDuplicateStatus',
    ].sort()
  );
  assert.strictEqual(tuiEcosystem.ECOSYSTEM_SECTIONS, tuiEcoMeta.ECOSYSTEM_SECTIONS);
  assert.strictEqual(tuiEcosystem.getEcosystemItems, tuiEcoRows.getEcosystemItems);
  assert.strictEqual(tuiEcosystem.buildEcosystemMasterPanel, tuiEcoMaster.buildEcosystemMasterPanel);
  assert.strictEqual(tuiEcosystem.buildEcosystemInspectorPanel, tuiEcoInspector.buildEcosystemInspectorPanel);
  assert.strictEqual(tuiEcosystem.buildEcosystemActionMenu, tuiEcoActions.buildEcosystemActionMenu);

  assert.deepEqual(
    Object.keys(ecoRules).sort(),
    [
      'DEFAULT_STARTUP_TOKEN_ERROR',
      'DEFAULT_STARTUP_TOKEN_WARN',
      'MAX_BUDGET_IMPORT_HOPS',
      'MAX_BUDGET_IMPORT_VISITS',
      'auditRulesBudget',
      'collectBoundedRuleDirFiles',
      'countRuleLines',
      'estimateRuleTokens',
      'extractMarkdownAtImports',
      'extractSignificantParagraphs',
      'hasPathScopedClaudeFrontmatter',
      'parseMdcFrontmatter',
      'resolveBudgetImportTarget',
      'scanRulesFiles',
    ].sort()
  );
  assert.strictEqual(ecoRules.parseMdcFrontmatter, ecoRulesFrontmatter.parseMdcFrontmatter);
  assert.strictEqual(ecoRules.scanRulesFiles, ecoRulesScan.scanRulesFiles);
  assert.strictEqual(ecoRules.auditRulesBudget, ecoRulesBudget.auditRulesBudget);

  assert.deepEqual(
    Object.keys(tuiDoctor).sort(),
    [
      'DOCTOR_FILTERS',
      'DOCTOR_SORTS',
      'buildDoctorInspectorPanel',
      'buildDoctorMasterPanel',
      'filterDoctorItemsByCategory',
      'getDoctorDisplayItems',
    ].sort()
  );
  assert.strictEqual(tuiDoctor.DOCTOR_FILTERS, tuiDoctorShared.DOCTOR_FILTERS);
  assert.strictEqual(tuiDoctor.getDoctorDisplayItems, tuiDoctorShared.getDoctorDisplayItems);
  assert.strictEqual(tuiDoctor.buildDoctorInspectorPanel, tuiDoctorInspector.buildDoctorInspectorPanel);

  const modularFiles = [
    'src/tui/ecosystem.js',
    ...fs.readdirSync(path.join(REPO_ROOT, 'src/tui/ecosystem')).map((f) => `src/tui/ecosystem/${f}`),
    'src/ecosystem/rules.js',
    ...fs.readdirSync(path.join(REPO_ROOT, 'src/ecosystem/rules')).map((f) => `src/ecosystem/rules/${f}`),
    'src/tui/doctor.js',
    'src/tui/doctor-shared.js',
    'src/tui/doctor-inspector.js',
  ];
  for (const rel of modularFiles) {
    const m = measureSource(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'));
    assert.ok(m.lines <= 1000, `${rel} exceeded 1000 lines (${m.lines})`);
    for (const fn of m.functions) {
      assert.ok(fn.lines <= 200, `${rel}::${fn.name} exceeded 200 lines (${fn.lines})`);
    }
  }
});

test('#1098: shared primitives work identically across Windows and POSIX inputs', () => {
  assert.strictEqual(formatPathRemediation, installVerifyFormatPathRemediation);
  assert.equal(
    formatPathRemediation('C:\\Users\\demo\\.local\\bin', true),
    'Add C:\\Users\\demo\\.local\\bin to your user PATH (System Settings > Environment Variables), then open a new terminal.'
  );
  assert.equal(
    formatPathRemediation("/opt/it's my/bin", false),
    `Add it to your shell profile: export PATH='/opt/it'\\''s my/bin':"$PATH"`
  );

  assert.strictEqual(sha256Hex, shellProfileSha256Hex);
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(
    sha256Hex(Buffer.from('harness-mgr', 'utf8')),
    'b5ed8693b10230e045f7b4b0296eaea7dcd0e9943cabf5da8423e862f53e606f'
  );

  assert.equal(pad2(0), '00');
  assert.equal(pad2(7), '07');
  assert.equal(pad2(12), '12');

  assert.equal(getEnvCaseInsensitive({ path: '/usr/bin' }, 'PATH'), '/usr/bin');
  assert.equal(getEnvCaseInsensitive({ HM_SANDBOX_ROOT: '/tmp/sb' }, 'hm_sandbox_root'), '/tmp/sb');
  assert.equal(getEnvCaseInsensitive({}, 'MISSING'), '');
});

test('#1098: architecture audit doc and strictly lowered baselines are consistent', () => {
  const doc = fs.readFileSync(path.join(REPO_ROOT, 'docs/architecture.md'), 'utf8');
  assert.match(doc, /\.\.\/README\.md/);
  assert.match(doc, /```mermaid/);
  assert.match(doc, /Merge-First Sequence/);

  const ratchet = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.size-ratchet.json'), 'utf8'));
  assert.equal(ratchet.files['src/tui/ecosystem.js'], undefined);
  assert.equal(ratchet.files['src/ecosystem/rules.js'], undefined);
  assert.equal(ratchet.files['src/tui/doctor.js'], undefined);
  assert.equal(ratchet.files['src/ecosystem/skills.js'], undefined);
  assert.equal(ratchet.files['src/skill-drift.js'], undefined);

  const emptyCatch = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'scripts/empty-catch-baseline.json'), 'utf8'));
  for (const cleaned of [
    'src/app-version.js',
    'src/diff.js',
    'src/inventory-cache.js',
    'src/ecosystem.js',
    'src/ecosystem/lsps.js',
    'src/fonts.js',
    'src/local-data.js',
    'src/activity-log.js',
    'src/wsl.js',
  ]) {
    assert.equal(emptyCatch.files[cleaned], undefined, `${cleaned} should be removed from empty-catch baseline`);
  }
});
