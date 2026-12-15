#!/usr/bin/env node
// Seeded Fuzz Monkey lifecycle QA runner (#630), inspired by Netflix's Chaos Monkey
// (https://netflix.github.io/chaosmonkey/).
//
// One seed fixes everything: the environment row (a pairwise covering array over NO_COLOR, TERM,
// LANG, sandbox path shape, npm prefix, CODEX_HOME, XDG dirs, HM_OFFLINE, slow shims, and target
// harnesses), a stratified catalog sample, and a walk over the mutation graph (install, configure,
// verify, fault, doctor, fix, update, sync, uninstall, backup, restore). The whole plan is written to
// plan.json before the first step, with its hash.
//
// Each step runs the real `hm` CLI in a throwaway sandbox (`HM_SANDBOX_ROOT` + `HM_SANDBOX_PROBES=1`)
// whose package managers are shims that install working fixture binaries, MCP servers, and language
// servers, or fail on purpose. After every step the runner checks: exit codes in {0,1,2}, valid
// --json, no stack traces, the host manifest unchanged, no canary/home/user/host in any output, the
// step's model expectation (install/uninstall outcome, PATH agreement with `hm discover`, binary
// handshakes, Tier 1/2 cleanliness after fix, fix idempotency, restore tree equivalence), and the
// FAULT_ORACLE contract. A failing walk is shrunk with delta debugging into a replay tape.
// Zero runtime dependencies; every child process runs with `shell: false`.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { writeFileAtomic } from '../src/fs-safe.js';
import { HARNESS_CATALOG } from '../src/catalog.js';
import { findIdentityLeaks, mcpHandshake } from './e2e-lifecycle-smoke.mjs';
import { CONFIG_FAULTS, DEFAULT_STEPS, MAX_STEPS, PLAN_SCHEMA_VERSION, buildPlan, planHash, snapshotFromSources } from './lib/fuzz-monkey-plan.mjs';
import { FAULT_ORACLE, checkCommandInvariants, checkSeededDownlevelActionability, doctorFindingKeys, doctorItemsFor, fixOutcomes, fixableFindings, matchKnownGap, treeDiff, treeFingerprint } from './lib/fuzz-monkey-oracle.mjs';
import { CANARY, FIXTURE_VERSION, NODE_LTS_TARGET, buildShimPackages, callHmMcpTool, createFuzzMonkeySandbox, hasNpmRecord, hostManifest, kindOfId, runHm, runIn, sandboxCommandAvailable, setShimFaults, stopAllChildren, writeShimConfig } from './lib/fuzz-monkey-sandbox.mjs';
import { classifyCommand } from './lib/fuzz-monkey-shim-runtime.mjs';
import { shrinkActions } from './lib/fuzz-remote-core.mjs';
import { LEDGER_SUITES, appendJsonlFile, buildLedgerRecord, normalizeInstallLayout } from './lib/fuzz-monkey-ledger.mjs';
import { parseSeed } from './lib/rng.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IS_WIN = process.platform === 'win32';
export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;
export const TAPE_KIND = 'hm-fuzz-monkey-lifecycle-tape';
const LEGACY_TAPE_KIND = 'hm-chaos-lifecycle-tape';
const MAX_SEEDS = 1000;

export const HELP = `Usage: node scripts/fuzz-monkey-lifecycle-qa.mjs [options]

Runs a seeded walk of hm install, configure, verify, fault, doctor, fix, update, sync, uninstall,
backup, and restore in a throwaway sandbox with fake package managers, and checks invariants after
every step. The host is never changed; the network is never used.

Options:
  --seed <n>          Seed to run (repeatable). Default: 1.
  --seed-range <a:b>  Run every seed from a to b inclusive (at most ${MAX_SEEDS}).
  --steps <n>         Steps per walk (1-${MAX_STEPS}). Default: ${DEFAULT_STEPS}.
  --replay <file>     Run the plan in a replay tape (or plan.json) exactly.
  --plan-only         Write plan.json and print its hash; run nothing.
  --out <dir>         Write plan.json, report.json, ledger.jsonl, and failing tapes here.
  --ledger-out <file> Append redacted schema v1 JSONL ledger records to <file>.
  --suite <name>      Ledger suite label (${LEDGER_SUITES.join(', ')}). Default: lifecycle.
  --no-shrink         Do not shrink a failing walk.
  --keep              Keep each sandbox and print its path.
  --json              Print one JSON summary on stdout.
  -h, --help          Show this help.

Exit codes: 0 every seed passed, 1 a seed failed, 2 usage error.
`;

/**
 * @param {string[]} argv
 */
export function parseFuzzMonkeyArgs(argv) {
  const opts = { help: false, seeds: [], steps: DEFAULT_STEPS, replay: null, out: null, ledgerOut: null, suite: 'lifecycle', shrink: true, keep: false, json: false, planOnly: false };
  const value = (i, flag) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  try {
    for (let i = 0; i < argv.length; i++) {
      const arg = String(argv[i]);
      const [flag, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
      const take = () => (inline !== undefined ? inline : value(i++, flag));
      if (flag === '-h' || flag === '--help') opts.help = true;
      else if (flag === '--seed') {
        const s = parseSeed(take());
        if (s === null) throw new Error('--seed must be an integer from 0 to 4294967295');
        opts.seeds.push(s);
      } else if (flag === '--seed-range') {
        const m = /^(\d{1,10}):(\d{1,10})$/.exec(take());
        const a = m && parseSeed(m[1]);
        const b = m && parseSeed(m[2]);
        if (a === null || b === null || !m || b < a || b - a + 1 > MAX_SEEDS) throw new Error(`--seed-range must be <a:b> with a <= b and at most ${MAX_SEEDS} seeds`);
        for (let s = a; s <= b; s++) opts.seeds.push(s);
      } else if (flag === '--steps') {
        const n = Number(take());
        if (!Number.isInteger(n) || n < 1 || n > MAX_STEPS) throw new Error(`--steps must be an integer from 1 to ${MAX_STEPS}`);
        opts.steps = n;
      } else if (flag === '--replay') opts.replay = take();
      else if (flag === '--out') opts.out = take();
      else if (flag === '--ledger-out') opts.ledgerOut = take();
      else if (flag === '--suite') {
        const s = take();
        if (!['lifecycle', 'distro'].includes(s)) throw new Error('--suite must be lifecycle or distro');
        opts.suite = s;
      }
      else if (flag === '--no-shrink' && inline === undefined) opts.shrink = false;
      else if (flag === '--keep' && inline === undefined) opts.keep = true;
      else if (flag === '--json' && inline === undefined) opts.json = true;
      else if (flag === '--plan-only' && inline === undefined) opts.planOnly = true;
      else throw new Error(`Unknown option: ${arg.slice(0, 60)}`);
    }
  } catch (err) {
    return { ok: false, error: String(err.message) };
  }
  if (opts.replay && opts.seeds.length) return { ok: false, error: '--replay and --seed cannot be combined' };
  if (opts.seeds.length === 0) opts.seeds.push(1);
  return { ok: true, ...opts };
}

/** The catalog snapshot the planner samples from. */
export function loadCatalog() {
  const registry = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'registry.json'), 'utf8'));
  return snapshotFromSources(HARNESS_CATALOG, registry);
}

const hmVersion = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

/**
 * Read a replay tape or a plan.json. Only the fields a plan needs are kept.
 *
 * @param {string} file
 */
export function readReplay(file) {
  const raw = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  const plan = raw?.kind === TAPE_KIND || raw?.kind === LEGACY_TAPE_KIND ? raw.plan : raw;
  if (!plan || plan.schema !== PLAN_SCHEMA_VERSION || !Array.isArray(plan.walk) || !Array.isArray(plan.items) || !plan.env) {
    throw new Error('not a Fuzz Monkey plan or tape (schema mismatch)');
  }
  const known = new Set(['install', 'configure', 'verify', 'fault', 'doctor', 'fix', 'update', 'sync', 'uninstall', 'backup', 'restore']);
  for (const step of plan.walk) {
    if (!known.has(step?.action)) throw new Error('tape has an unknown action');
    if (step.fault !== undefined && !CONFIG_FAULTS.includes(step.fault)) throw new Error('tape has an unknown fault');
    if (step.item !== undefined && !/^[\w.-]{1,80}$/.test(String(step.item))) throw new Error('tape has a bad item id');
  }
  return { ...plan, walk: plan.walk.slice(0, MAX_STEPS) };
}

// ---------------------------------------------------------------------------------------------
// Running one plan

const isOnPath = (sb, name) => sandboxCommandAvailable(sb)(name);

const probeVersion = async (sb, binName) => {
  if (!binName || !isOnPath(sb, binName)) return null;
  const [cmd, args] = IS_WIN
    ? [path.join(sb.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'), ['/d', '/s', '/c', `${binName}.cmd`, '--version']]
    : [binName, ['--version']];
  const r = await runIn(sb, cmd, args, { timeoutMs: 10_000 });
  const m = /\b(\d+\.\d+\.\d+)\b/.exec(`${r.stdout}\n${r.stderr}`);
  return m ? m[1] : null;
};

const installedFlag = (item) => Boolean(item?.installed || item?.alreadyInstalled || item?.inPath);

/** Spawn a fixture language server and run LSP `initialize` -> `shutdown`. */
function lspInitialize(sb, command) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { processId: null, rootUri: null, capabilities: {} } });
  const exit = JSON.stringify({ jsonrpc: '2.0', method: 'exit' });
  const frame = (b) => `Content-Length: ${Buffer.byteLength(b)}\r\n\r\n${b}`;
  const [cmd, args] = IS_WIN ? [path.join(sb.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'), ['/d', '/s', '/c', `${command}.cmd`, '--stdio']] : [command, ['--stdio']];
  return runIn(sb, cmd, args, { timeoutMs: 20_000, input: frame(body) + frame(exit) }).then((r) => ({ ok: /"serverInfo"/.test(r.stdout) && /"capabilities"/.test(r.stdout), detail: r.stderr.slice(-200) }));
}

/**
 * Execute a plan and check every invariant after every step. Stops at the first failing step.
 *
 * @param {any} plan
 * @param {{ keep?: boolean, log?: (line: string) => void }} [opts]
 */
export async function runPlan(plan, { keep = false, log = () => {} } = {}) {
  const runStarted = Date.now();
  const sb = createFuzzMonkeySandbox(plan.env);
  const hostBefore = hostManifest();
  const transcript = [];
  /** @type {{ step: number, action: string, id: string, detail: string }[]} */
  const violations = [];
  const steps = [];
  const installedMeta = [];
  const upgraded = [];
  let observedPkgManagers = [];
  const model = { installed: new Set(), faults: [], backups: [], mutatedForeign: new Set() };
  const offline = plan.env.offline === 'offline';
  const expectedDirs = [path.dirname(process.execPath), path.dirname(fs.realpathSync(process.execPath)), ROOT, sb.top];
  // Reports and tapes are CI artifacts: sandbox, home paths, and canaries never reach them.
  const redact = (text) => String(text).replaceAll(CANARY, '<canary>').replaceAll(sb.top, '<sandbox>').replaceAll(os.homedir(), '~');
  const foreignIds = new Set((Array.isArray(sb.foreignSeeded) ? sb.foreignSeeded : []).map((f) => f.id));
  const foreignFaulted = (f) =>
    model.faults.some((flt) => {
      if (!FAULT_ORACLE[flt.fault]?.present(flt.target)) return false;
      const base = path.basename(String(flt.target || '')).toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
      return Boolean(f.bin && base === String(f.bin).toLowerCase());
    });
  try {
    const disc = await runHm(sb, ['discover', '--limit', 'all', '--json']);
    const discovered = Array.isArray(disc.json) ? disc.json : [];
    const { packages, runnable } = buildShimPackages(discovered, classifyCommand);
    writeShimConfig(sb, packages);
    const specs = new Map(Object.values(packages).filter((p) => !p.companion).map((p) => [p.id, p]));
    const bins = (id) => specs.get(id)?.bins || [];

    const KNOWN_SANDBOX_PMS = ['npm', 'npx', 'brew', 'winget', 'uv', 'pipx', 'cargo', 'rustup', 'go', 'apt-get', 'dnf', 'yum', 'pacman', 'apk', 'zypper'];
    const isAvail = sandboxCommandAvailable(sb);
    observedPkgManagers = KNOWN_SANDBOX_PMS.filter((pm) => isAvail(pm));

    for (const h of Array.isArray(sb.targets) ? sb.targets : []) {
      installedMeta.push({ id: String(h), kind: 'harness', version: FIXTURE_VERSION, layout: 'shim' });
    }
    for (const f of Array.isArray(sb.foreignSeeded) ? sb.foreignSeeded : []) {
      installedMeta.push({
        id: f.id,
        kind: f.kind || 'utility',
        version: f.from || 'unknown',
        layout: normalizeInstallLayout({ layout: f.manager || f.layout, pm: f.pm, runtimeProfile: plan.env.runtimeProfile }),
      });
    }

    // Check seeded foreign-runtime actionability at baseline before any walk step mutates or faults them.
    if (!offline && Array.isArray(sb.foreignSeeded) && sb.foreignSeeded.length > 0) {
      const baselineSt = await runHm(sb, ['status', '--json']);
      transcript.push(`$ hm ${baselineSt.args.join(' ')}\n${baselineSt.stdout}\n${baselineSt.stderr}`);
      for (const v of checkCommandInvariants(baselineSt)) {
        violations.push({ step: -1, action: 'seed', id: v.id, detail: redact(v.detail) });
      }
      const baselineLeaks = findIdentityLeaks(`${baselineSt.stdout}\n${baselineSt.stderr}`, { expectedDirs, secret: CANARY });
      if (baselineLeaks.length) {
        violations.push({ step: -1, action: 'seed', id: 'leak', detail: `output names the ${baselineLeaks.join(', ')}` });
      }
      if (baselineSt.code !== 0 || !baselineSt.json) {
        violations.push({
          step: -1,
          action: 'seed',
          id: 'baseline-status-failed',
          detail: redact(`baseline hm status --json exited ${baselineSt.code}: ${String(baselineSt.stderr || '').slice(0, 200)}`),
        });
      } else {
        const baselineViolations = checkSeededDownlevelActionability({
          seeded: sb.foreignSeeded,
          statusJson: baselineSt.json,
          target: FIXTURE_VERSION,
          nodeLtsTarget: NODE_LTS_TARGET,
          isCommandAvailable: sandboxCommandAvailable(sb),
          command: 'hm status',
        });
        for (const v of baselineViolations) {
          violations.push({ step: -1, action: 'seed', id: v.id, detail: redact(v.detail) });
        }
      }
    }

    for (const step of plan.walk) {
      if (violations.length) break;
      const started = Date.now();
      /** @type {any[]} */
      const results = [];
      /** @type {{ id: string, detail: string }[]} */
      const found = [];
      const hm = async (args, o) => {
        const r = await runHm(sb, args, o);
        results.push(r);
        return r;
      };
      /** @type {{ id: string, detail: string, issue: string }[]} */
      const known = [];
      const item = step.item;
      const kind = step.kind || (item ? kindOfId(item) : null);
      const expect = (ok, id, rawDetail) => {
        if (ok) return true;
        const detail = redact(rawDetail);
        const gap = matchKnownGap({ id }, { kind });
        if (gap) known.push({ id, detail, issue: gap.issue });
        else found.push({ id, detail });
        return false;
      };

      if (step.action === 'install') {
        if (!runnable.has(item) || model.installed.has(item)) {
          await hm(['install', item, '--dry-run', '--json']);
        } else {
          setShimFaults(sb, step.shimFault ? { [item]: step.shimFault } : {});
          const r = await hm(['install', item, '--yes', '--json']);
          setShimFaults(sb, {});
          const shouldWork = !offline && (!step.shimFault || step.shimFault === 'slow');
          if (shouldWork) {
            if (expect(r.code === 0 && r.json?.ok === true, 'install-failed', `hm install ${item} exited ${r.code}: ${String(r.json?.error || r.stderr).slice(0, 200)}`)) {
              model.installed.add(item);
              const skippedInstall = Boolean(r.json?.skipped || r.json?.alreadyInstalled);
              if (!skippedInstall) {
                installedMeta.push({ id: item, kind: kind || 'item', version: String(r.json?.version || FIXTURE_VERSION), layout: normalizeInstallLayout({ pm: specs.get(item)?.pm || 'npm' }) });
              }
              if (foreignIds.has(item) && !skippedInstall) model.mutatedForeign.add(item);
              for (const b of bins(item)) {
                expect(isOnPath(sb, b), 'install-not-on-path', `${b} is not on PATH after hm install ${item}`);
              }
            }
          } else {
            expect(r.code !== 0 && r.json?.ok !== true, 'install-false-success', `hm install ${item} reported success under ${offline ? 'HM_OFFLINE=1' : `shim fault ${step.shimFault}`}`);
          }
        }
      } else if (step.action === 'uninstall') {
        const r = await hm(['uninstall', item, '--yes', '--json']);
        // hm refuses, by design, to remove a command another tool owns (`go install`, brew, ...) and
        // names that tool instead: an honest exit 1 that leaves the item installed.
        const manual = r.json?.code === 'MANUAL_UNINSTALL' || r.json?.package?.status === 'manual';
        // A binary fault (deleted / moved off PATH) already took the command away: hm may say so.
        const stillOnPath = bins(item).length === 0 || bins(item).some((b) => isOnPath(sb, b));
        if (model.installed.has(item) && !stillOnPath) {
          model.installed.delete(item);
          if (foreignIds.has(item)) model.mutatedForeign.add(item);
        } else if (model.installed.has(item) && manual) {
          const why = String(r.json?.error || r.json?.package?.reason || '');
          expect(r.code === 1 && r.json?.ok === false && /remove it with that tool/.test(why), 'uninstall-manual-unclear', `hm uninstall ${item} refused without naming the owning tool`);
        } else if (model.installed.has(item)) {
          if (expect(r.code === 0, 'uninstall-failed', `hm uninstall ${item} exited ${r.code}: ${String(r.json?.error || r.stderr).slice(0, 200)}`)) {
            model.installed.delete(item);
            if (foreignIds.has(item)) model.mutatedForeign.add(item);
            for (const b of bins(item)) expect(!isOnPath(sb, b), 'uninstall-left-binary', `${b} is still on PATH after hm uninstall ${item}`);
          }
        }
      } else if (step.action === 'verify') {
        const st = await hm(['status', '--json']);
        if (!offline && st.code === 0 && st.json && Array.isArray(sb.foreignSeeded) && sb.foreignSeeded.length > 0) {
          const intactForeign = sb.foreignSeeded.filter((f) => !model.mutatedForeign.has(f.id) && !foreignFaulted(f));
          if (intactForeign.length > 0) {
            for (const v of checkSeededDownlevelActionability({
              seeded: intactForeign,
              statusJson: st.json,
              target: FIXTURE_VERSION,
              nodeLtsTarget: NODE_LTS_TARGET,
              isCommandAvailable: sandboxCommandAvailable(sb),
              command: 'hm status',
            })) {
              expect(false, v.id, v.detail);
            }
          }
        }
        const d = await hm(['discover', '--limit', 'all', '--json']);
        const byId = new Map((Array.isArray(d.json) ? d.json : []).map((x) => [x.id, x]));
        // The same question through the MCP server (`hm_discover`) must get the same answer.
        const viaMcp = await callHmMcpTool(sb, 'hm_discover', { limit: 0 });
        results.push(viaMcp);
        const mcpById = new Map((Array.isArray(viaMcp.payload?.items) ? viaMcp.payload.items : []).map((x) => [x.id, x]));
        expect(mcpById.size > 0, 'mcp-discover-failed', 'hm mcp-server hm_discover returned no items');
        for (const it of plan.items) {
          if (!byId.has(it.id)) continue;
          const cli = installedFlag(byId.get(it.id));
          if (mcpById.has(it.id)) expect(installedFlag(mcpById.get(it.id)) === cli, 'mcp-discover-disagrees', `hm discover and hm_discover disagree on ${it.id}`);
          if (!['utility', 'lsp'].includes(it.kind) || bins(it.id).length === 0) continue;
          // Ground truth from the filesystem: a command on PATH, or (for npm items, by design in
          // discover) a package record under the npm prefix.
          const onPath = bins(it.id).some((b) => isOnPath(sb, b));
          const record = hasNpmRecord(sb, byId.get(it.id)?.npmPkg || byId.get(it.id)?.npmPackage);
          const ok = cli ? onPath || record : !onPath;
          expect(ok, 'discover-disagrees', `hm discover says ${it.id} is ${cli ? '' : 'not '}installed; PATH says ${onPath ? '' : 'not '}installed`);
        }
        for (const id of model.installed) {
          for (const b of bins(id)) {
            if (!isOnPath(sb, b)) continue;
            const k = specs.get(id)?.kind;
            if (k === 'mcp') {
              const [cmd, args] = IS_WIN ? [path.join(sb.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'), ['/d', '/s', '/c', `${b}.cmd`]] : [b, []];
              const h = await mcpHandshake(cmd, args, { env: sb.env, cwd: sb.work, timeoutMs: 20_000 });
              expect(h.ok, 'mcp-handshake', `${b}: ${String(h.error).slice(0, 200)}`);
            } else if (k === 'lsp') {
              const h = await lspInitialize(sb, b);
              expect(h.ok, 'lsp-initialize', `${b}: ${h.detail}`);
            }
          }
        }
      } else if (step.action === 'fault') {
        const launchers = [...[...model.installed].flatMap((id) => bins(id)).flatMap((b) => sb.env.PATH.split(path.delimiter).map((d) => path.join(d, IS_WIN ? `${b}.cmd` : b))), ...sb.launchers];
        const target = FAULT_ORACLE[step.fault]?.inject({ root: sb.root, configs: sb.configs, skillsDir: path.join(sb.home, '.claude', 'skills'), offPathDir: sb.offPath, backupDir: sb.hmBackups, launchers });
        if (target) model.faults.push({ fault: step.fault, target });
      } else if (step.action === 'doctor') {
        const a = await hm(['doctor', '--json']);
        const b = await hm(['doctor', '--json']);
        if (a.json && b.json) {
          expect(JSON.stringify(doctorFindingKeys(a.json)) === JSON.stringify(doctorFindingKeys(b.json)), 'doctor-not-idempotent', 'two hm doctor --json runs in a row disagree');
        }
        // FAULT_ORACLE: what doctor must (and must not) say about damage still on disk.
        for (const f of model.faults) {
          const { expect: want, present } = FAULT_ORACLE[f.fault];
          if (!a.json || !present(f.target)) continue;
          if (want.detect) expect(doctorItemsFor(a.json, want.detect, f.target).length > 0, 'fault-undetected', `hm doctor did not report ${f.fault} (${want.detect})`);
          if (want.quiet) expect(doctorItemsFor(a.json, want.quiet, f.target).length === 0, 'fault-false-alarm', `hm doctor reported ${want.quiet} for tolerated ${f.fault}`);
        }
      } else if (step.action === 'fix') {
        const before = model.faults.filter((f) => FAULT_ORACLE[f.fault].present(f.target));
        const fix = await hm(['doctor', '--fix', '--yes', '--json']);
        const after = await hm(['doctor', '--json']);
        // Tier 1/2 cleanliness: every auto-fixable item left must be one the fix reported, with a reason.
        const outcomes = fixOutcomes(fix.json);
        const unexplained = fixableFindings(after.json).filter((f) => !(outcomes.get(f.key)?.status !== 'applied' && outcomes.get(f.key)?.reason));
        expect(unexplained.length === 0, 'fix-left-fixable', `Tier 1/2 items remain after hm doctor --fix with no reason: ${unexplained.map((f) => f.kind).slice(0, 5).join(', ')}`);
        for (const f of before) {
          if (FAULT_ORACLE[f.fault].expect.fixClears) expect(!FAULT_ORACLE[f.fault].present(f.target), 'fix-did-not-clear', `hm doctor --fix left ${f.fault} in place`);
        }
        const again = await hm(['doctor', '--fix', '--yes', '--json']);
        const applied = Number(again.json?.summary?.applied ?? (Array.isArray(again.json?.applied) ? again.json.applied.length : 0));
        expect(applied === 0, 'fix-not-idempotent', `a second hm doctor --fix applied ${applied} fixes`);
      } else if (step.action === 'update') {
        const primaryBin = bins(item)[0] || null;
        const beforeVer = await probeVersion(sb, primaryBin);
        const r = await hm(['update', item, '--yes', '--json']);
        const afterVer = await probeVersion(sb, primaryBin);
        const changed = r.code === 0 && r.json?.ok === true && !r.json?.skipped && !r.json?.upToDate && r.json?.status !== 'up-to-date';
        if (changed && foreignIds.has(item)) model.mutatedForeign.add(item);
        const updateOk = r.code === 0 && r.json?.ok === true;
        const versionChanged = Boolean(beforeVer && afterVer && beforeVer !== afterVer);
        if (versionChanged || !updateOk) {
          upgraded.push({
            id: item,
            kind: kind || 'item',
            from: beforeVer || 'unknown',
            to: afterVer || 'unknown',
            ok: updateOk && versionChanged,
          });
        }
      } else if (step.action === 'sync') {
        await hm(['skills', 'sync', '--all', '--yes', '--json']);
        await hm(['refresh', '--local', '--json']);
      } else if (step.action === 'configure') {
        await hm(['mcp', 'sync', '--yes', '--json']);
      } else if (step.action === 'backup') {
        const tree = treeFingerprint(sb.configs);
        const r = await hm(['backup', 'create', '--note', 'fuzz-monkey', '--json']);
        const id = r.json?.snapshot?.id || r.json?.id || r.json?.backupId || null;
        const mustWork = model.faults.every((f) => FAULT_ORACLE[f.fault].expect.backupWorks);
        if (expect((r.code === 0 && typeof id === 'string') || !mustWork, 'backup-failed', `hm backup create exited ${r.code}: ${String(r.json?.error || r.stderr).slice(0, 200)}`)) {
          if (id) model.backups.push({ id, tree });
        }
      } else if (step.action === 'restore') {
        const last = model.backups.at(-1);
        if (last) {
          const r = await hm(['backup', 'restore', last.id, '--yes', '--json']);
          if (expect(r.code === 0, 'restore-failed', `hm backup restore exited ${r.code}: ${String(r.json?.error || r.stderr).slice(0, 200)}`)) {
            const diff = treeDiff(last.tree, treeFingerprint(sb.configs));
            expect(diff.length === 0, 'restore-tree-mismatch', `restored configs differ from the backup: ${diff.join(', ')}`);
          }
        } else {
          await hm(['backup', 'list', '--json']);
        }
      }

      // Damage a restore, sync, or fix undid is no longer part of the model.
      model.faults = model.faults.filter((f) => FAULT_ORACLE[f.fault].present(f.target));
      for (const r of results) {
        found.push(...checkCommandInvariants(r).map((v) => ({ ...v, detail: redact(v.detail) })));
        transcript.push(`$ hm ${r.args.join(' ')}\n${r.stdout}\n${r.stderr}`);
      }
      const stepText = results.map((r) => `${r.stdout}\n${r.stderr}`).join('\n');
      const leaks = findIdentityLeaks(stepText, { expectedDirs, secret: CANARY });
      if (leaks.length) found.push({ id: 'leak', detail: `output names the ${leaks.join(', ')}` });
      const hostNow = hostManifest();
      const changed = Object.keys(hostBefore).filter((k) => hostBefore[k] !== hostNow[k]);
      if (changed.length) found.push({ id: 'host-mutation', detail: `host changed: ${changed.join(', ')}` });

      const label = [step.action, item, step.fault, step.shimFault].filter(Boolean).join(' ');
      steps.push({ i: step.i, label, ms: Date.now() - started, commands: results.map((r) => ({ args: r.args, code: r.code, ms: r.ms })), violations: found, known });
      const status = found.length ? 'FAIL' : known.length ? 'gap ' : 'ok  ';
      const notes = [...found.map((f) => `${f.id}: ${f.detail}`), ...known.map((k) => `known ${k.id} (${k.issue}): ${k.detail}`)];
      log(`${status} #${step.i} ${label} (${((Date.now() - started) / 1000).toFixed(1)}s)${notes.length ? ` -- ${notes.join('; ')}` : ''}`);
      for (const f of found) violations.push({ step: step.i, action: step.action, ...f });
      if (found.length) break;
    }
  } finally {
    stopAllChildren();
    if (keep) log(`sandbox kept: ${sb.root}`);
    else fs.rmSync(sb.top, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  return {
    ok: violations.length === 0,
    violations,
    known: steps.flatMap((st) => st.known.map((k) => ({ step: st.i, ...k }))),
    steps,
    transcript,
    installed: installedMeta,
    upgraded,
    pkgManagers: observedPkgManagers,
    durationMs: Date.now() - runStarted,
  };
}

/**
 * Shrink a failing walk to the shortest one that still produces the same violation id.
 *
 * @param {any} plan
 * @param {string} violationId
 */
export async function shrinkPlan(plan, violationId, { maxTrials = 24, run = runPlan } = {}) {
  const stillFails = async (walk) => {
    const res = await run({ ...plan, walk: walk.map((s, i) => ({ ...s, i })), steps: walk.length });
    return res.violations.some((v) => v.id === violationId);
  };
  const walk = await shrinkActions(plan.walk, stillFails, { maxTrials });
  return { ...plan, walk: walk.map((s, i) => ({ ...s, i })), steps: walk.length };
}

/** A replay tape: the (shrunk) plan, the violation, and the original walk length. */
export function buildTape({ plan, shrunk, violation }) {
  const body = shrunk || plan;
  return { kind: TAPE_KIND, schema: PLAN_SCHEMA_VERSION, seed: plan.seed, planHash: planHash(plan), originalSteps: plan.walk.length, violation, plan: { ...body, hash: planHash(body) } };
}

const writeJson = (dir, name, value) => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, name);
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  return file;
};

/**
 * Build a schema v1 ledger record for a completed lifecycle seed run (passing or failing).
 *
 * @param {{ plan: any, res?: any, entry: any, durationMs: number, suite?: string, replayFile?: string | null }} info
 */
export function buildLifecycleLedgerRecord({ plan, res, entry, durationMs, suite = 'lifecycle', replayFile = null }) {
  const env = plan.env || {};
  const envProfile = env.runtimeProfile && env.runtimeProfile !== 'default'
    ? `${env.runtimeProfile}/row-${env.row ?? 0}`
    : `row-${env.row ?? 0}/${env.rows ?? 1}`;
  const actions = Array.isArray(res?.steps)
    ? res.steps.flatMap((st) => (Array.isArray(st.commands) && st.commands.length
      ? st.commands.map((c) => `hm ${Array.isArray(c.args) ? c.args.join(' ') : ''}`.trim())
      : [st.label].filter(Boolean)))
    : [];
  const installed = Array.isArray(res?.installed) ? res.installed : [];
  const pkgManagers = Array.isArray(res?.pkgManagers) ? res.pkgManagers : [];
  const errors = (Array.isArray(entry.violations) ? entry.violations : []).map((v) => ({
    step: Number.isInteger(v.step) ? v.step : -1,
    oracle: v.id || 'unknown',
    summary: v.detail || '',
    issue: null,
  }));
  return buildLedgerRecord(
    {
      runner: 'lifecycle',
      suite,
      seed: plan.seed,
      planHash: entry?.planHash || planHash(plan),
      steps: plan.walk.length,
      replayFile: replayFile ? path.basename(replayFile) : null,
      machine: {
        os: process.platform,
        arch: process.arch,
        pkgManagers,
        envProfile,
        pathShape: env.sandboxPath || 'plain',
      },
      installed,
      actions,
      upgraded: Array.isArray(res?.upgraded) ? res.upgraded : [],
      outcome: entry.ok ? 'pass' : 'fail',
      errors,
      durationMs,
    },
    { secrets: [CANARY] }
  );
}

/**
 * Run every requested seed (or the replay) and write the artifacts.
 *
 * @param {ReturnType<typeof parseFuzzMonkeyArgs> & { ok: true }} opts
 */
export async function runFuzzMonkey(opts, { log = (line) => process.stdout.write(`${line}\n`), run = runPlan } = {}) {
  const catalog = loadCatalog();
  const version = hmVersion();
  const plans = opts.replay ? [readReplay(opts.replay)] : opts.seeds.map((seed) => buildPlan({ seed, steps: opts.steps, catalog, hmVersion: version }));
  const summary = [];
  const ledgerTargets = [];
  if (opts.ledgerOut) ledgerTargets.push(path.resolve(opts.ledgerOut));
  if (opts.out) {
    const outLedger = path.join(path.resolve(opts.out), 'ledger.jsonl');
    if (!ledgerTargets.includes(outLedger)) ledgerTargets.push(outLedger);
  }
  if (opts.replay && ledgerTargets.length > 0) {
    const replayReal = fs.realpathSync(path.resolve(opts.replay));
    for (const target of ledgerTargets) {
      let targetReal = target;
      try { targetReal = fs.realpathSync(target); } catch { /* target may not exist yet */ }
      if (targetReal === replayReal) {
        throw new Error('--ledger-out cannot point to the --replay input file');
      }
    }
  }
  const emitLedger = (record) => {
    for (const target of ledgerTargets) appendJsonlFile(target, [record], { secrets: [CANARY], dedupe: false });
  };
  for (const plan of plans) {
    const hash = planHash(plan);
    const dir = opts.out ? path.join(path.resolve(opts.out), `seed-${plan.seed}`) : null;
    if (dir) writeJson(dir, 'plan.json', { ...plan, hash });
    log(`seed ${plan.seed}: plan ${hash.slice(0, 16)} (${plan.walk.length} steps, env row ${plan.env.row}/${plan.env.rows})`);
    if (opts.planOnly) {
      summary.push({ seed: plan.seed, planHash: hash, ok: true, steps: 0 });
      continue;
    }
    const seedStarted = Date.now();
    let res;
    try {
      res = await run(plan, { keep: opts.keep, log: (l) => log(`  ${l}`) });
    } catch (err) {
      // One broken seed (a sandbox that cannot be built, a crashed runner) must not hide the rest.
      const entry = { seed: plan.seed, planHash: hash, ok: false, steps: 0, violations: [{ step: -1, action: 'runner', id: 'runner-error', detail: String(err?.message || err).slice(0, 300) }], known: [] };
      log(`  FAIL runner error: ${entry.violations[0].detail}`);
      if (dir) writeJson(dir, 'report.json', entry);
      emitLedger(buildLifecycleLedgerRecord({ plan, res: null, entry, durationMs: Date.now() - seedStarted, suite: opts.suite || 'lifecycle', replayFile: opts.replay }));
      summary.push(entry);
      continue;
    }
    const entry = { seed: plan.seed, planHash: hash, ok: res.ok, steps: res.steps.length, violations: res.violations, known: res.known || [] };
    if (!res.ok) {
      const violation = res.violations[0];
      let shrunk = null;
      if (opts.shrink && violation.step >= 0 && plan.walk.length > 1) {
        const failingPrefix = { ...plan, walk: plan.walk.slice(0, violation.step + 1), steps: violation.step + 1 };
        try {
          shrunk = await shrinkPlan(failingPrefix, violation.id, { run: (p) => run(p, { keep: false }) });
        } catch (err) {
          // Keep the failing prefix: the violation matters more than its minimal form.
          shrunk = failingPrefix;
          log(`  shrink stopped: ${String(err?.message || err).slice(0, 200)}`);
        }
        log(`  shrunk to ${shrunk.walk.length} of ${plan.walk.length} steps`);
      }
      const tape = buildTape({ plan, shrunk, violation });
      if (dir) entry.tape = writeJson(dir, 'tape.json', tape);
      entry.shrunkSteps = tape.plan.walk.length;
    }
    if (dir) writeJson(dir, 'report.json', { ...entry, stepsDetail: res.steps });
    emitLedger(buildLifecycleLedgerRecord({ plan, res, entry, durationMs: res.durationMs ?? (Date.now() - seedStarted), suite: opts.suite || 'lifecycle', replayFile: opts.replay }));
    summary.push(entry);
  }
  return summary;
}

export async function main(argv = process.argv.slice(2)) {
  const parsed = parseFuzzMonkeyArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error}\n\n${HELP}`);
    return EXIT_USAGE;
  }
  if (parsed.help) {
    process.stdout.write(HELP);
    return EXIT_OK;
  }
  let summary;
  try {
    summary = await runFuzzMonkey(parsed, { log: parsed.json ? () => {} : (line) => process.stdout.write(`${line}\n`) });
  } catch (err) {
    process.stderr.write(`fuzz-monkey-lifecycle-qa: ${err?.message || err}\n`);
    return parsed.replay ? EXIT_USAGE : EXIT_FAIL;
  }
  const failed = summary.filter((s) => !s.ok);
  if (parsed.json) process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, platform: process.platform, seeds: summary }, null, 2)}\n`);
  else process.stdout.write(`\n${summary.length - failed.length}/${summary.length} seeds passed${failed.length ? `; failing: ${failed.map((s) => s.seed).join(', ')}` : ''}\n`);
  return failed.length === 0 ? EXIT_OK : EXIT_FAIL;
}

const onSignal = (signal) => {
  stopAllChildren();
  process.exit(signal === 'SIGINT' ? 130 : 143);
};

if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`fuzz-monkey-lifecycle-qa crashed: ${err?.stack || err}\n`);
      process.exitCode = EXIT_FAIL;
    }
  );
}

