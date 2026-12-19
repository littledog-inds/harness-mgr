import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { listFilesRecursive } from '../helpers/typecheck-coverage.js';

import {
  GUIDANCE_BASES,
  GUIDANCE_VERIFIED_DATE,
  isValidGuidanceDate,
  isValidGuidanceUrl,
  validateGuidance,
  assertValidGuidance,
  createGuidance,
  cloneGuidance,
  shouldEmitGuidanceOsc8,
  formatGuidanceSource,
  formatGuidanceCliLine,
} from '../../src/guidance.js';
import {
  DOCTOR_RULE_GUIDANCE,
  DOCTOR_SUBRULE_GUIDANCE,
  resolveDoctorSubruleId,
  resolveDoctorItemGuidance,
  attachDoctorGuidance,
} from '../../src/doctor-guidance.js';
import {
  ADVISOR_GUIDANCE_CATALOG,
  resolveAdvisorGuidance,
  assertAdvisorRecommendationGuidance,
  requireAdvisorGuidance,
  validateAdvisorCatalogGuidance,
  serializeAdvisorGuidanceForJson,
  formatAdvisorGuidanceCliLine,
  buildAdvisorGuidanceTuiLines,
} from '../../src/advisor-guidance.js';
import { DOCTOR_KIND_META } from '../../src/doctor-kinds.js';
import { runDoctorDiagnostics } from '../../src/doctor/diagnostics.js';
import { computeInMemoryDoctorDiagnostics } from '../../src/doctor-worker.js';
import {
  runProjectDoctorAudit,
  formatProjectAuditJson,
  formatProjectAuditText,
} from '../../src/project-audit.js';
import { buildDoctorJsonPayload, formatDoctorGuidanceCliLine } from '../../src/cli/doctor-json.js';
import { buildDoctorInspectorPanel } from '../../src/tui/doctor.js';
import { validateCliJsonPayload } from '../../src/json-contracts.js';
import { stripAnsi, visibleLength } from '../../src/ansi.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN_HM = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempDir(prefix = 'hm-guidance-922-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTemp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors on locked temp files
  }
}

test('#922 guidance schema validator accepts valid entries and rejects malformed inputs', () => {
  assert.deepEqual([...GUIDANCE_BASES], ['vendor-doc', 'spec', 'security-advisory', 'hm-heuristic']);
  assert.equal(isValidGuidanceDate(GUIDANCE_VERIFIED_DATE), true);
  assert.equal(isValidGuidanceDate('2026-02-28'), true);
  assert.equal(isValidGuidanceDate('2024-02-29'), true); // leap year
  assert.equal(isValidGuidanceDate('2026-02-29'), false); // non-leap year
  assert.equal(isValidGuidanceDate('2026-02-30'), false);
  assert.equal(isValidGuidanceDate('2026-13-01'), false);
  assert.equal(isValidGuidanceDate('2026/12/13'), false);
  assert.equal(isValidGuidanceDate('2019-12-31'), false);

  assert.equal(isValidGuidanceUrl('https://nodejs.org/en/blog/vulnerability/april-2024-security-releases-2'), true);
  assert.equal(isValidGuidanceUrl('http://nodejs.org/insecure'), false);
  assert.equal(isValidGuidanceUrl('javascript:alert(1)'), false);
  assert.equal(isValidGuidanceUrl('file:///etc/passwd'), false);
  assert.equal(isValidGuidanceUrl('https://user:pass@example.com/doc'), false);
  assert.equal(isValidGuidanceUrl('https://example.com/doc with space'), false);
  assert.equal(isValidGuidanceUrl('https://example.com/doc\x07'), false);

  const validWithUrl = createGuidance({
    basis: 'security-advisory',
    source: 'Node.js Security Release (CVE-2024-27980)',
    url: 'https://nodejs.org/en/blog/vulnerability/april-2024-security-releases-2',
    verifiedAt: '2026-12-13',
  });
  assert.equal(Object.isFrozen(validWithUrl), true);
  assert.equal(validateGuidance(validWithUrl).ok, true);
  assert.deepEqual(cloneGuidance(validWithUrl), {
    basis: 'security-advisory',
    source: 'Node.js Security Release (CVE-2024-27980)',
    url: 'https://nodejs.org/en/blog/vulnerability/april-2024-security-releases-2',
    verifiedAt: '2026-12-13',
  });

  const validHeuristic = createGuidance({
    basis: 'hm-heuristic',
    source: 'hm reclaimable cache threshold',
  });
  assert.equal('url' in validHeuristic, false);
  assert.equal(validateGuidance(validHeuristic).ok, true);

  // Rejections
  assert.equal(validateGuidance(null).ok, false);
  assert.equal(validateGuidance([]).ok, false);
  assert.equal(validateGuidance({ basis: 'blog', source: 'x', verifiedAt: '2026-12-13' }).ok, false);
  assert.equal(validateGuidance({ basis: 'spec', source: '   ', verifiedAt: '2026-12-13' }).ok, false);
  assert.equal(validateGuidance({ basis: 'spec', source: 'bad\x1b[31m', verifiedAt: '2026-12-13' }).ok, false);
  assert.equal(validateGuidance({ basis: 'spec', source: 'ok', url: 'http://example.com', verifiedAt: '2026-12-13' }).ok, false);
  assert.equal(validateGuidance({ basis: 'spec', source: 'ok', verifiedAt: 'bad-date' }).ok, false);
  assert.throws(() => assertValidGuidance(/** @type {any} */ ({ basis: 'invalid' }), 'test'), /Invalid test/);
  assert.equal(cloneGuidance({ basis: 'invalid' }), null);
});

test('#922 CI completeness tripwire: 100% of DOCTOR_KIND_META, sub-rules, emitted Doctor kinds, and advisor catalogs carry valid guidance', async () => {
  const metaKinds = Object.keys(DOCTOR_KIND_META);
  assert.ok(metaKinds.length >= 50, 'expected full DOCTOR_KIND_META table');

  // 1. Every registered Doctor kind in DOCTOR_KIND_META has a valid provenance entry
  for (const kind of metaKinds) {
    assert.ok(
      Object.hasOwn(DOCTOR_RULE_GUIDANCE, kind),
      `DOCTOR_RULE_GUIDANCE is missing entry for registered Doctor kind "${kind}"`
    );
    const res = validateGuidance(DOCTOR_RULE_GUIDANCE[kind]);
    assert.equal(res.ok, true, `Invalid guidance for Doctor kind "${kind}": ${res.errors.join('; ')}`);
  }

  // 2. Every sub-rule provenance entry is valid
  for (const [subId, entry] of Object.entries(DOCTOR_SUBRULE_GUIDANCE)) {
    const res = validateGuidance(entry);
    assert.equal(res.ok, true, `Invalid guidance for Doctor sub-rule "${subId}": ${res.errors.join('; ')}`);
  }

  // 3. Static tripwire: every diagnostic `kind: '...'` emitted by Doctor modules is covered in DOCTOR_RULE_GUIDANCE
  const doctorFiles = [
    ...fs
      .readdirSync(path.join(REPO_ROOT, 'src', 'doctor'))
      .filter((f) => f.endsWith('.js') && f !== 'constants.js' && f !== 'yaml.js' && f !== 'mcp.js')
      .map((f) => path.join(REPO_ROOT, 'src', 'doctor', f)),
    path.join(REPO_ROOT, 'src', 'doctor', 'mcp.js'),
    path.join(REPO_ROOT, 'src', 'project-audit.js'),
    ...listFilesRecursive(REPO_ROOT, 'src/project-audit')
      .filter((rel) => rel.endsWith('.js'))
      .map((rel) => path.join(REPO_ROOT, rel)),
    path.join(REPO_ROOT, 'src', 'project-manifest.js'),
    path.join(REPO_ROOT, 'src', 'doctor-worker.js'),
    path.join(REPO_ROOT, 'src', 'live-probes.js'),
    ...fs
      .readdirSync(path.join(REPO_ROOT, 'src', 'probes'))
      .filter((f) => f.endsWith('.js'))
      .map((f) => path.join(REPO_ROOT, 'src', 'probes', f)),
    path.join(REPO_ROOT, 'src', 'desktop-cli-companions.js'),
    path.join(REPO_ROOT, 'src', 'statusline', 'doctor.js'),
    path.join(REPO_ROOT, 'src', 'ecosystem', 'skill-budget.js'),
  ];
  const nonDoctorKinds = new Set([
    'cli',
    'native',
    'batch',
    'other',
    'unresolved',
    'worker-crash',
    'ExpandString',
    'skill-description',
    'skill-body',
  ]);
  const kindRe = /\bkind:\s*['"]([a-z0-9-]+)['"]/g;
  for (const file of doctorFiles) {
    const src = fs.readFileSync(file, 'utf8');
    let m;
    while ((m = kindRe.exec(src)) !== null) {
      const kind = m[1];
      if (nonDoctorKinds.has(kind)) continue;
      assert.ok(
        Object.hasOwn(DOCTOR_RULE_GUIDANCE, kind),
        `Unregistered Doctor finding kind "${kind}" in ${path.relative(REPO_ROOT, file)} has no DOCTOR_RULE_GUIDANCE entry`
      );
    }
  }

  // 4. Every Advisor guidance catalog entry is valid
  const advisorIds = Object.keys(ADVISOR_GUIDANCE_CATALOG);
  assert.ok(advisorIds.length >= 16, 'expected full advisor guidance catalog');
  for (const id of advisorIds) {
    const res = validateGuidance(ADVISOR_GUIDANCE_CATALOG[id]);
    assert.equal(res.ok, true, `Invalid guidance for advisor id "${id}": ${res.errors.join('; ')}`);
  }

  // 5. Dynamic tripwire: if src/advisor.js (#894/#895) exists in the repo, 100% of its recommendations must carry valid guidance
  const advisorPath = path.join(REPO_ROOT, 'src', 'advisor.js');
  if (fs.existsSync(advisorPath)) {
    const advisorMod = await import(pathToFileURL(advisorPath).href);
    for (const exportName of ['ADVISOR_CATALOG', 'HARNESS_ADVISOR_CATALOG']) {
      if (Array.isArray(advisorMod[exportName])) {
        const check = validateAdvisorCatalogGuidance(advisorMod[exportName]);
        assert.equal(check.ok, true, `${exportName} failed guidance tripwire: ${check.errors.join('; ')}`);
      }
    }
  }

  // 6. Verify honest classification: CVE/specs/vendor-docs vs hm-heuristics
  assert.equal(DOCTOR_RULE_GUIDANCE['mcp-windows'].basis, 'security-advisory');
  assert.match(DOCTOR_RULE_GUIDANCE['mcp-windows'].source, /CVE-2024-27980/);
  assert.equal(DOCTOR_RULE_GUIDANCE['config-secret'].basis, 'security-advisory');
  assert.equal(DOCTOR_RULE_GUIDANCE['auth-perms'].basis, 'security-advisory');
  assert.equal(DOCTOR_RULE_GUIDANCE['hook-crlf'].basis, 'spec');
  assert.equal(DOCTOR_RULE_GUIDANCE['node-eol'].basis, 'vendor-doc');
  assert.equal(DOCTOR_RULE_GUIDANCE['npm-allow-scripts'].basis, 'vendor-doc');
  assert.equal(DOCTOR_RULE_GUIDANCE['cache-bloat'].basis, 'hm-heuristic');
  assert.equal(DOCTOR_RULE_GUIDANCE['state-bloat'].basis, 'hm-heuristic');
  assert.equal(DOCTOR_RULE_GUIDANCE['path-hygiene'].basis, 'hm-heuristic');
  assert.equal(DOCTOR_RULE_GUIDANCE['hm-shadowed'].basis, 'hm-heuristic');
});

test('#922 sub-rule provenance resolution distinguishes formats, harnesses, and heuristics', () => {
  assert.equal(resolveDoctorSubruleId({ kind: 'config-syntax', configResult: { format: 'toml' } }), 'config-syntax:toml');
  assert.equal(
    resolveDoctorSubruleId({ kind: 'config-syntax', configResult: { format: 'toml' }, winTomlBackslash: true }),
    'config-syntax:toml-win-backslash'
  );
  assert.equal(resolveDoctorSubruleId({ kind: 'config-syntax', configResult: { format: 'yaml' } }), 'config-syntax:yaml');
  assert.equal(resolveDoctorSubruleId({ kind: 'config-syntax', configResult: { status: 'skipped' } }), 'config-syntax:skipped');
  assert.equal(
    resolveDoctorSubruleId({ kind: 'instruction-size', key: 'instruction-size:codex-chain:/repo/AGENTS.md' }),
    'instruction-size:codex-chain'
  );
  assert.equal(
    resolveDoctorItemGuidance({ kind: 'instruction-size', key: 'instruction-size:codex-chain:/repo/AGENTS.md' })?.basis,
    'vendor-doc'
  );
  assert.equal(
    resolveDoctorItemGuidance({ kind: 'instruction-size', key: 'instruction-size:startup-budget:claude' })?.basis,
    'hm-heuristic'
  );
  assert.equal(
    resolveDoctorItemGuidance({ kind: 'hook-hygiene', hygieneKind: 'missing-timeout', harness: 'claude' })?.basis,
    'vendor-doc'
  );
  assert.equal(
    resolveDoctorItemGuidance({ kind: 'hook-hygiene', hygieneKind: 'missing-timeout', harness: 'codex' })?.basis,
    'hm-heuristic'
  );
  assert.equal(
    resolveDoctorItemGuidance({ kind: 'arch', severity: 'info' })?.basis,
    'hm-heuristic'
  );
  assert.equal(
    resolveDoctorItemGuidance({ kind: 'arch', severity: 'warn' })?.basis,
    'vendor-doc'
  );
  assert.equal(
    resolveDoctorItemGuidance({ kind: 'auth-conflict', harness: 'gemini', key: 'auth-conflict:gemini' })?.url,
    'https://google-gemini.github.io/gemini-cli/docs/get-started/authentication.html'
  );
});

test('#922 OSC-8 hyperlink formatting works when supported and strips cleanly under NO_COLOR, TERM=dumb, plain, and non-TTY', () => {
  const advisory = DOCTOR_RULE_GUIDANCE['mcp-windows'];
  const heuristic = DOCTOR_RULE_GUIDANCE['cache-bloat'];

  const linked = formatGuidanceSource(advisory, { osc8: true, env: {} });
  assert.ok(linked.includes(`\x1b]8;;${advisory.url}\x07`), 'expected OSC-8 hyperlink open sequence');
  assert.ok(linked.endsWith('\x1b]8;;\x07'), 'expected OSC-8 hyperlink close sequence');
  assert.equal(stripAnsi(linked), advisory.source);

  // NO_COLOR, HM_NO_COLOR, TERM=dumb, plain, noColor, non-TTY all strip OSC-8
  for (const opts of [
    { env: { NO_COLOR: '1' }, osc8: true },
    { env: { HM_NO_COLOR: '1' }, osc8: true },
    { env: { TERM: 'dumb' }, osc8: true },
    { plain: true, osc8: true, env: {} },
    { noColor: true, osc8: true, env: {} },
    { stdout: { isTTY: false }, env: {} },
  ]) {
    assert.equal(shouldEmitGuidanceOsc8(opts), false);
    const stripped = formatGuidanceSource(advisory, opts);
    assert.equal(stripped.includes('\x1b]8;'), false, `OSC-8 must be stripped for ${JSON.stringify(opts)}`);
    assert.equal(stripped, advisory.source);
  }

  // Heuristic without URL never emits OSC-8 even when osc8: true
  const heurOut = formatGuidanceSource(heuristic, { osc8: true, env: {} });
  assert.equal(heurOut.includes('\x1b]8;'), false);
  assert.equal(heurOut, heuristic.source);

  const cliLinePlain = formatGuidanceCliLine(advisory, { plain: true, env: {} });
  assert.equal(cliLinePlain, `Basis: security-advisory · Source: ${advisory.source}`);
  assert.equal(cliLinePlain.includes('\x1b'), false);
});

test('#922 Doctor diagnostics, worker, JSON payload, contract validation, and TUI Inspector surface valid guidance', () => {
  const tmp = makeTempDir('hm-doc-922-');
  try {
    const badJsonPath = path.join(tmp, 'settings.json');
    fs.writeFileSync(badJsonPath, '{ invalid json', 'utf8');

    const diag = runDoctorDiagnostics({
      harnesses: [
        {
          id: 'claude',
          name: 'Claude Code',
          installed: true,
          inPath: false,
          activePath: path.join(tmp, 'bin', 'claude'),
          activeDir: path.join(tmp, 'bin'),
          addToPathAction: { dir: path.join(tmp, 'bin') },
          health: 'needs-repair',
          healthNote: 'Broken binary',
        },
      ],
      configFiles: [{ harness: 'claude', format: 'json', filePath: badJsonPath }],
      homeDir: tmp,
      cwd: tmp,
      pathEnv: path.join(tmp, 'missing-dir'),
      env: {},
    });

    assert.ok(diag.items.length >= 2, 'expected diagnostic findings');
    for (const item of diag.items) {
      const check = validateGuidance(item.guidance);
      assert.equal(check.ok, true, `Doctor item ${item.kind} missing/invalid guidance: ${check.errors.join('; ')}`);
    }

    const syntaxItem = diag.items.find((it) => it.kind === 'config-syntax');
    assert.ok(syntaxItem);
    assert.equal(syntaxItem.guidance.basis, 'spec');
    assert.match(syntaxItem.guidance.source, /RFC 8259/);

    // In-memory worker diagnostics also attach valid guidance
    const memDiag = computeInMemoryDoctorDiagnostics({
      harnesses: [
        {
          id: 'codex',
          name: 'Codex CLI',
          installed: true,
          inPath: false,
          activePath: path.join(tmp, 'codex'),
          activeDir: tmp,
          addToPathAction: { dir: tmp },
        },
      ],
    });
    assert.ok(memDiag.items.length >= 1);
    for (const item of memDiag.items) {
      assert.equal(validateGuidance(item.guidance).ok, true);
    }

    // `hm doctor --json` payload includes guidance on every item and passes JSON contract validator
    const jsonPayload = buildDoctorJsonPayload(diag);
    for (const item of jsonPayload.items) {
      assert.equal(validateGuidance(item.guidance).ok, true, `JSON item ${item.kind} missing valid guidance`);
    }
    const contractOk = validateCliJsonPayload('doctor', jsonPayload);
    assert.equal(contractOk.ok, true, contractOk.errors.join('; '));

    // Contract validator rejects malformed guidance
    const badPayload = structuredClone(jsonPayload);
    badPayload.items[0].guidance = { basis: 'made-up', source: '', url: 'http://bad', verifiedAt: 'nope' };
    const contractBad = validateCliJsonPayload('doctor', badPayload);
    assert.equal(contractBad.ok, false);
    assert.ok(contractBad.errors.some((e) => e.includes('guidance.basis')));

    // Doctor TUI Inspector renders Basis + Source (with OSC-8 when enabled, stripped under NO_COLOR)
    const mcpWinItem = {
      key: 'mcp-win-runner:claude:demo',
      kind: 'mcp-windows',
      severity: 'warn',
      title: 'MCP demo (claude) — direct .cmd runner on Windows',
      subtitle: 'CVE-2024-27980',
      detail: 'Direct .cmd execution without shell wrapper fails under Node.js security patch.',
      harness: 'claude',
      path: badJsonPath,
    };
    attachDoctorGuidance(mcpWinItem);
    const state = { doctorDiagnostics: { items: [mcpWinItem], summary: { errors: 0, warnings: 1, info: 0 } } };

    const inspOsc8 = buildDoctorInspectorPanel(state, mcpWinItem, 76, 24, null, { osc8: true, env: {} }).join('\n');
    const inspPlain = stripAnsi(inspOsc8);
    assert.ok(inspPlain.includes('Basis'), 'Inspector must render Basis row');
    assert.ok(inspPlain.includes('security-advisory'), 'Inspector must render guidance basis');
    assert.ok(inspPlain.includes('Source'), 'Inspector must render Source row');
    assert.ok(inspPlain.includes('CVE-2024-27980'), 'Inspector must render guidance source');
    assert.ok(
      inspOsc8.includes('\x1b]8;;https://nodejs.org/en/blog/vulnerability/april-2024-security-releases-2\x07'),
      'Inspector must emit OSC-8 clickable link when supported'
    );

    const inspNoColor = buildDoctorInspectorPanel(state, mcpWinItem, 76, 24, null, {
      osc8: true,
      env: { NO_COLOR: '1' },
    }).join('\n');
    assert.equal(inspNoColor.includes('\x1b]8;'), false, 'Inspector must strip OSC-8 under NO_COLOR');
    assert.ok(stripAnsi(inspNoColor).includes('CVE-2024-27980'));

    // Narrow inspector width keeps lines within bounds and closes any truncated OSC-8 cleanly
    const inspNarrow = buildDoctorInspectorPanel(state, mcpWinItem, 36, 22, null, { osc8: true, env: {} });
    for (const row of inspNarrow) {
      assert.ok(visibleLength(row) <= 36, `Narrow inspector row exceeded width 36: ${visibleLength(row)}`);
      const opens = (row.match(/\x1b\]8;;https:[^\x07]+\x07/g) || []).length;
      const closes = (row.match(/\x1b\]8;;\x07/g) || []).length;
      assert.equal(opens, closes, 'Truncated OSC-8 hyperlink in narrow inspector must be closed');
    }

    // CLI text helper formats Basis + Source
    const cliGuidance = formatDoctorGuidanceCliLine(mcpWinItem, { plain: true, env: {} });
    assert.ok(cliGuidance.includes('Basis: security-advisory'));
    assert.ok(cliGuidance.includes('CVE-2024-27980'));
  } finally {
    rmTemp(tmp);
  }
});

test('#922 project audit JSON & CLI text surface valid guidance provenance across platforms', async () => {
  const tmp = makeTempDir('hm-proj-922-');
  try {
    fs.writeFileSync(path.join(tmp, '.cursorrules'), 'Always use TypeScript.\n', 'utf8');
    fs.writeFileSync(path.join(tmp, '.mcp.json'), '{ invalid json', 'utf8');

    const audit = await runProjectDoctorAudit({ cwd: tmp });
    assert.ok(audit.items.length >= 2, 'expected project audit findings');
    for (const item of audit.items) {
      assert.equal(validateGuidance(item.guidance).ok, true, `Project item ${item.kind} missing valid guidance`);
    }

    const depItem = audit.items.find((it) => String(it.key).includes('deprecated-cursorrules'));
    assert.ok(depItem);
    assert.equal(depItem.guidance.basis, 'vendor-doc');
    assert.equal(depItem.guidance.url, 'https://docs.cursor.com/context/rules');

    const jsonStr = formatProjectAuditJson(audit);
    const parsed = JSON.parse(jsonStr);
    assert.equal(validateCliJsonPayload('doctor', parsed).ok, true);
    for (const item of parsed.items) {
      assert.equal(validateGuidance(item.guidance).ok, true);
    }

    const textOut = stripAnsi(formatProjectAuditText(audit, { cols: 100 }));
    assert.ok(textOut.includes('Basis: vendor-doc'), 'Project text output must show Basis');
    assert.ok(textOut.includes('Source: Cursor Rules Documentation'), 'Project text output must show Source');

    // End-to-end CLI invocation with NO_COLOR=1 and --no-color (no OSC-8 escapes)
    const cliJsonRes = spawnSync(process.execPath, [BIN_HM, 'doctor', '--project', '--cwd', tmp, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1' },
      shell: false,
    });
    assert.ok(cliJsonRes.status === 0 || cliJsonRes.status === 1, `unexpected exit ${cliJsonRes.status}: ${cliJsonRes.stderr}`);
    const cliParsed = JSON.parse(cliJsonRes.stdout);
    assert.equal(validateCliJsonPayload('doctor', cliParsed).ok, true);
    assert.ok(cliParsed.items.length >= 2);
    for (const it of cliParsed.items) {
      assert.equal(validateGuidance(it.guidance).ok, true);
    }

    const cliTextRes = spawnSync(process.execPath, [BIN_HM, 'doctor', '--project', '--cwd', tmp, '--no-color'], {
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1' },
      shell: false,
    });
    assert.ok(cliTextRes.status === 0 || cliTextRes.status === 1, `unexpected exit ${cliTextRes.status}: ${cliTextRes.stderr}`);
    assert.equal(cliTextRes.stdout.includes('\x1b]8;'), false, '--no-color + NO_COLOR CLI output must not contain OSC-8 escapes');
    assert.equal(cliTextRes.stdout.includes('\x1b['), false, '--no-color + NO_COLOR CLI output must not contain ANSI SGR escapes');
    assert.ok(cliTextRes.stdout.includes('Basis:'), 'CLI text output must render Basis');
    assert.ok(cliTextRes.stdout.includes('Source:'), 'CLI text output must render Source');
  } finally {
    rmTemp(tmp);
  }
});

test('#922 Guided Settings Advisor (#894/#895) guidance contract, enforcement, and CLI/TUI UI renderers', () => {
  const sampleCatalog = Object.entries(ADVISOR_GUIDANCE_CATALOG).map(([id, guidance]) => ({
    id,
    title: `Recommendation ${id}`,
    guidance,
  }));

  // Strict catalog validation passes when every item carries valid guidance
  const okRes = validateAdvisorCatalogGuidance(sampleCatalog);
  assert.equal(okRes.ok, true, okRes.errors.join('; '));
  assert.equal(okRes.checked, sampleCatalog.length);

  // Strict validation fails closed if any recommendation omits or corrupts guidance
  const missingRes = validateAdvisorCatalogGuidance([{ id: 'ungrounded-setting', title: 'No provenance' }]);
  assert.equal(missingRes.ok, false);
  assert.ok(missingRes.errors[0].includes('ungrounded-setting'));
  assert.throws(() => assertAdvisorRecommendationGuidance({ id: 'ungrounded-setting' }), /Invalid advisor recommendation/);
  assert.throws(() => requireAdvisorGuidance({ id: 'ungrounded-setting' }), /missing required guidance provenance/);

  // Known catalog ID can be enriched & serialized cleanly
  const enriched = requireAdvisorGuidance({ id: 'use-github-token', title: 'Use GitHub token' });
  assert.equal(enriched.guidance.basis, 'vendor-doc');
  assert.equal(enriched.guidance.url, 'https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api');
  assert.deepEqual(serializeAdvisorGuidanceForJson(enriched), enriched.guidance);
  assert.equal(resolveAdvisorGuidance('claude-memory-budget')?.basis, 'vendor-doc');

  // CLI renderer emits OSC-8 when enabled, strips under NO_COLOR/plain
  const cliOsc8 = formatAdvisorGuidanceCliLine(enriched, { osc8: true, env: {} });
  assert.ok(cliOsc8.includes(`\x1b]8;;${enriched.guidance.url}\x07`));
  assert.ok(stripAnsi(cliOsc8).includes('Basis: vendor-doc'));
  assert.ok(stripAnsi(cliOsc8).includes('GitHub REST API Rate Limits Documentation'));

  const cliNoColor = formatAdvisorGuidanceCliLine(enriched, { osc8: true, env: { NO_COLOR: '1' } });
  assert.equal(cliNoColor.includes('\x1b]8;'), false);
  assert.ok(cliNoColor.includes('Basis: vendor-doc'));

  // TUI renderer emits Basis + Source rows with OSC-8 when supported, stripped in NO_COLOR, and respects width
  const tuiOsc8 = buildAdvisorGuidanceTuiLines(enriched, 72, { osc8: true, env: {} });
  assert.equal(tuiOsc8.length, 2);
  assert.ok(stripAnsi(tuiOsc8[0]).includes('Basis:'));
  assert.ok(stripAnsi(tuiOsc8[0]).includes('vendor-doc'));
  assert.ok(tuiOsc8[1].includes(`\x1b]8;;${enriched.guidance.url}\x07`));
  for (const row of tuiOsc8) assert.ok(visibleLength(row) <= 72);

  const tuiPlain = buildAdvisorGuidanceTuiLines(enriched, 44, { plain: true, env: {} });
  for (const row of tuiPlain) {
    assert.equal(row.includes('\x1b]8;'), false);
    assert.ok(visibleLength(row) <= 44);
  }
});

test('#922 live Guided Settings Advisor (hm setup --json and TUI modal) surfaces valid guidance', async () => {
  const { ADVISOR_CATALOG } = await import('../../src/advisor.js');
  const { createAdvisorModalState, buildAdvisorModal } = await import('../../src/tui/advisor.js');

  const catalogCheck = validateAdvisorCatalogGuidance(ADVISOR_CATALOG);
  assert.equal(catalogCheck.ok, true, catalogCheck.errors.join('; '));

  const tmp = makeTempDir('hm-guidance-setup-');
  try {
    const cli = spawnSync(process.execPath, [BIN_HM, 'setup', '--all', '--json', '--no-color'], {
      cwd: tmp,
      env: { ...process.env, HOME: tmp, USERPROFILE: tmp, XDG_CONFIG_HOME: path.join(tmp, 'xdg'), NO_COLOR: '1' },
      encoding: 'utf8',
    });
    assert.equal(cli.status, 0, cli.stderr || cli.stdout);
    const parsed = JSON.parse(cli.stdout);
    assert.equal(validateCliJsonPayload('setup', parsed).ok, true);
    assert.ok(Array.isArray(parsed.recommendations) && parsed.recommendations.length > 0);
    for (const rec of parsed.recommendations) {
      assert.equal(validateGuidance(rec.guidance).ok, true, `setup --json rec ${rec.id} missing valid guidance`);
    }

    const badSetup = structuredClone(parsed);
    badSetup.recommendations[0].guidance = { basis: 'bogus', source: '', verifiedAt: 'bad' };
    const badCheck = validateCliJsonPayload('setup', badSetup);
    assert.equal(badCheck.ok, false);
    assert.ok(badCheck.errors.some((e) => e.includes('guidance.basis')));

    const modalState = createAdvisorModalState({
      config: { autoBackupEnabled: false, useGithubToken: false },
      env: { NO_COLOR: '1' },
    });
    const modal = buildAdvisorModal(modalState, 88, 28);
    const rendered = stripAnsi(modal.join('\n'));
    assert.ok(rendered.includes('Basis:'), 'Advisor modal must render guidance Basis');
    assert.ok(rendered.includes('Source:'), 'Advisor modal must render guidance Source');
  } finally {
    rmTemp(tmp);
  }
});
