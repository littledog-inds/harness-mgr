import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandTsconfigPattern, typecheckedFiles } from '../helpers/typecheck-coverage.js';
import { measureSource } from '../../scripts/lib/size-ratchet.mjs';

import * as doctorCli from '../../src/cli/doctor.js';
import { buildDoctorJsonPayload } from '../../src/cli/doctor-json.js';
import { detailVerbatim, planTextVerbatim, recordTextVerbatim } from '../../src/cli/doctor/verbatim.js';
import { createCliContext, parseCliArgs } from '../../src/cli/shared.js';
import { asciiFold, setAsciiMode } from '../../src/ansi.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

// Exact public surface of src/cli/doctor.js before the #874 modularization.
const EXPECTED_CLI_DOCTOR_EXPORTS = [
  'cmdClean',
  'cmdDedupe',
  'cmdDoctor',
  'cmdRepair',
  'getDedupeActiveCopyUnsafeReason',
  'printDoctorText',
  'projectNpmAllowScriptsForJson',
  'runDoctorFixCli',
];

const CLI_DOCTOR_SUBMODULE_HOME = {
  cmdDoctor: 'doctor/doctor.js',
  runDoctorFixCli: 'doctor/fix.js',
  cmdRepair: 'repair.js',
  getDedupeActiveCopyUnsafeReason: 'doctor/dedupe.js',
  cmdDedupe: 'doctor/dedupe.js',
  cmdClean: 'doctor/clean.js',
  printDoctorText: 'doctor/render.js',
  projectNpmAllowScriptsForJson: 'doctor-json.js',
};

const MAX_MODULE_LOC = 1000;
const MAX_FUNCTION_LOC = 200;

function listJs(relDir) {
  return fs
    .readdirSync(path.join(REPO_ROOT, relDir))
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => `${relDir}/${name}`);
}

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
    const re = /(?:(?:import|export)\s+[^'"]*?from\s+|import\s*\(\s*)['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      const target = path.relative(REPO_ROOT, path.resolve(path.dirname(abs), m[1])).replace(/\\/g, '/');
      if (fileSet.has(target)) deps.add(target);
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

test('#874: src/cli/doctor.js is a thin barrel preserving all 8 exports and exact references', async () => {
  assert.deepEqual(Object.keys(doctorCli).sort(), [...EXPECTED_CLI_DOCTOR_EXPORTS].sort());

  const barrelSrc = readRel('src/cli/doctor.js');
  assert.doesNotMatch(barrelSrc, /^(?:export\s+)?(?:async\s+)?function\s/m, 'facade must not define functions');
  assert.doesNotMatch(barrelSrc, /^(?:export\s+)?(?:const|let|var)\s/m, 'facade must not define bindings');
  assert.ok(measureSource(barrelSrc).lines <= 50, 'facade stays thin');

  for (const [name, file] of Object.entries(CLI_DOCTOR_SUBMODULE_HOME)) {
    const mod = await import(`../../src/cli/${file}`);
    assert.ok(name in mod, `src/cli/${file} must export ${name}`);
    assert.strictEqual(doctorCli[name], mod[name], `doctorCli.${name} must re-export src/cli/${file}`);
  }
});

test('#874: every src/cli/doctor/ submodule and facade is <= 1000 LOC (functions <= 200 LOC) with zero circular imports', () => {
  const submodules = listJs('src/cli/doctor');
  assert.ok(submodules.length >= 5, 'src/cli/doctor/ is split into focused submodules');

  const allFiles = ['src/cli/doctor.js', ...submodules];
  for (const rel of allFiles) {
    const src = readRel(rel);
    const measured = measureSource(src);
    assert.ok(
      measured.lines <= MAX_MODULE_LOC,
      `${rel} has ${measured.lines} LOC (cap ${MAX_MODULE_LOC})`
    );
    for (const fn of measured.functions) {
      assert.ok(
        fn.lines <= MAX_FUNCTION_LOC,
        `${rel}::${fn.name} has ${fn.lines} LOC (cap ${MAX_FUNCTION_LOC})`
      );
    }
  }

  assert.deepEqual(findImportCycles(allFiles), [], 'module graph under src/cli/doctor must be acyclic');
});

test('#874: jsconfig.typecheck.json includes src/cli/doctor.js and every src/cli/doctor/ submodule', () => {
  const tcConfig = JSON.parse(readRel('jsconfig.typecheck.json'));
  const checked = typecheckedFiles(REPO_ROOT, tcConfig);
  const expected = ['src/cli/doctor.js', ...listJs('src/cli/doctor')];
  for (const rel of expected) {
    assert.ok(checked.has(rel), `jsconfig.typecheck.json must typecheck ${rel}`);
  }
  for (const pattern of tcConfig.include) {
    assert.ok(expandTsconfigPattern(REPO_ROOT, pattern).length > 0, `jsconfig.typecheck.json includes missing pattern ${pattern}`);
  }
});

test('#874: .size-ratchet.json has no entries for src/cli/doctor.js or src/cli/doctor/', () => {
  const ratchet = JSON.parse(readRel('.size-ratchet.json'));
  for (const key of Object.keys(ratchet.files || {})) {
    assert.equal(key === 'src/cli/doctor.js' || key.startsWith('src/cli/doctor/'), false, `unexpected file ratchet entry: ${key}`);
  }
  for (const key of Object.keys(ratchet.functions || {})) {
    assert.equal(
      key.startsWith('src/cli/doctor.js::') || key.startsWith('src/cli/doctor/'),
      false,
      `unexpected function ratchet entry: ${key}`
    );
  }
});

test('#874: projectNpmAllowScriptsForJson & buildDoctorJsonPayload omit raw harness objects and script commands', () => {
  const projected = doctorCli.projectNpmAllowScriptsForJson({
    packageName: 'example-cli',
    version: '1.2.3',
    prefixDir: '/opt/npm',
    scriptsSummary: 'postinstall: curl https://secret.invalid',
    scripts: [
      { event: 'postinstall', command: 'echo TOKEN=supersecret' },
      { event: null, command: 'node setup.js' },
    ],
  });
  assert.equal('scriptsSummary' in projected, false);
  assert.deepEqual(projected.scripts, [{ event: 'postinstall' }, { event: null }]);
  assert.equal(projected.packageName, 'example-cli');
  assert.deepEqual(doctorCli.projectNpmAllowScriptsForJson(null), { scripts: [] });

  const payload = buildDoctorJsonPayload({
    summary: { errors: 0, warnings: 1, info: 0 },
    items: [
      {
        key: 'scripts:1',
        kind: 'npm-allow-scripts',
        severity: 'warn',
        title: 'Blocked install script',
        harness: { id: 'codex', name: 'Codex CLI', internalSecret: 'should-not-leak' },
        npmAllowScripts: {
          packageName: 'pkg',
          scriptsSummary: 'postinstall: secret',
          scripts: [{ event: 'postinstall', command: 'secret-cmd' }],
        },
      },
    ],
    configSyntax: [],
    pathHygiene: { totalEntries: 0, validDirs: [], deadDirs: [], duplicates: [] },
    hmInstall: { active: null, shadowed: [], isShadowed: false, cleanupCommands: [], cloudSync: null },
    toolchains: [],
    authPresence: { harnesses: [], envVars: [], conflicts: [], overrides: [], items: [] },
    nativeDoctorTargets: [{ id: 'codex', name: 'Codex CLI', doctorAction: { label: 'codex doctor' } }],
    nodeRuntime: null,
  });

  assert.equal(payload.items.length, 1);
  assert.equal(payload.items[0].harnessId, 'codex');
  assert.equal(payload.items[0].harnessName, 'Codex CLI');
  assert.equal('harness' in payload.items[0], false);
  assert.equal('scriptsSummary' in payload.items[0].npmAllowScripts, false);
  assert.deepEqual(payload.items[0].npmAllowScripts.scripts, [{ event: 'postinstall' }]);
  assert.deepEqual(payload.nativeDoctorTargets, [{ id: 'codex', name: 'Codex CLI', command: 'codex doctor' }]);
});

test('#874: verbatim helpers keep POSIX and Windows paths with non-ASCII punctuation verbatim', () => {
  setAsciiMode(true);
  try {
    const posixPath = '/opt/tools—old/bin/claude';
    const winPath = 'C:\\Users\\demo—dir\\AppData\\Local\\tool.exe';
    assert.ok(asciiFold(detailVerbatim({ detail: `Check — ${posixPath}`, path: posixPath })).includes(posixPath));
    assert.ok(asciiFold(recordTextVerbatim(`Removed — ${winPath}`, { targetPath: winPath })).includes(winPath));
    assert.ok(
      asciiFold(
        planTextVerbatim(`Delete — ${posixPath}`, { targetPath: posixPath, item: { path: posixPath } })
      ).includes(posixPath)
    );
  } finally {
    setAsciiMode(false);
  }
});

test('#874: getDedupeActiveCopyUnsafeReason detects unsafe active copies and overlapping removals across platforms', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-874-dedupe-'));
  try {
    const binPath = path.join(tmpDir, 'tool-bin');
    fs.writeFileSync(binPath, '#!/bin/sh\n', 'utf8');
    const healthyTarget = { health: 'ok', versionSource: 'binary' };
    const activeCopy = { role: 'ACTIVE', source: 'native', version: '1.2.3', path: binPath };

    assert.equal(doctorCli.getDedupeActiveCopyUnsafeReason(healthyTarget, activeCopy, []), null);
    assert.match(
      doctorCli.getDedupeActiveCopyUnsafeReason(
        { ...healthyTarget, needsLiveProbe: true },
        activeCopy,
        []
      ) || '',
      /live probe/
    );
    assert.match(
      doctorCli.getDedupeActiveCopyUnsafeReason(
        { ...healthyTarget, probeFailed: true },
        activeCopy,
        []
      ) || '',
      /directly probed/
    );
    assert.match(
      doctorCli.getDedupeActiveCopyUnsafeReason(healthyTarget, { ...activeCopy, path: path.join(tmpDir, 'missing') }, []) || '',
      /does not exist/
    );
    // Overlap detection: removal targeting parent directory of active copy must be rejected.
    assert.match(
      doctorCli.getDedupeActiveCopyUnsafeReason(healthyTarget, activeCopy, [
        { path: tmpDir, removeAction: { label: `rm -rf ${tmpDir}`, targetPath: tmpDir } },
      ]) || '',
      /overlaps the kept installation/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#874: cmdDoctor option validation and --fix-path conflict checks stay intact', async () => {
  const makeCtx = (argv) => createCliContext(parseCliArgs(argv), { appVersion: '2.14.1' });

  await assert.rejects(() => doctorCli.cmdDoctor(makeCtx(['doctor', '--format', 'xml'])), {
    code: 'INVALID_OPTION',
    exitCode: 2,
  });
  await assert.rejects(() => doctorCli.cmdDoctor(makeCtx(['doctor', '--json', '--format', 'text'])), {
    code: 'CONFLICTING_OPTIONS',
    exitCode: 2,
  });
  await assert.rejects(() => doctorCli.cmdDoctor(makeCtx(['doctor', '--fix-path', '--project'])), {
    code: 'CONFLICTING_OPTIONS',
    exitCode: 2,
  });
  await assert.rejects(() => doctorCli.cmdDoctor(makeCtx(['doctor', '--fix-path', '--format', 'github'])), {
    code: 'CONFLICTING_OPTIONS',
    exitCode: 2,
  });
  await assert.rejects(() => doctorCli.cmdDoctor(makeCtx(['doctor', '--safe-only'])), {
    code: 'INVALID_OPTION',
    exitCode: 2,
  });
  await assert.rejects(() => doctorCli.cmdDoctor(makeCtx(['doctor', '--dry-run'])), {
    code: 'INVALID_OPTION',
    exitCode: 2,
  });
  await assert.rejects(() => doctorCli.cmdDoctor(makeCtx(['doctor', '--cwd', '\\\\wsl$\\Ubuntu\\repo'])), {
    code: 'INVALID_OPTION',
    exitCode: 2,
  });
});
