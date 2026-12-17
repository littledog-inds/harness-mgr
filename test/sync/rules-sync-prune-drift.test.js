// #634: `hm rules sync` installed-only default, `--prune` for dropped targets, and Doctor reporting
// of managed rule drift and dangling top-level instruction symlinks.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  syncRules,
  resolveRulesSyncTargets,
  loadSyncBaselines,
  getBaselineEntry,
  updateSyncBaselines,
  detectInstalledRulesTargetIds,
  scanInstalledRulesTargetIds,
  renderRulesTargetContent,
  RULES_TARGET_SCAN_IDS,
} from '../../src/sync/index.js';
import { deleteOrphanedRulesTarget, detectInstalledRulesTargetState, hasLocalParentDir } from '../../src/sync/rules-managed.js';
import { assertSafeProjectPath, createSyncPreMutationBackup, normalizeBaselineKey } from '../../src/sync/drift-store.js';
import { createHash } from 'node:crypto';
import { checkInstructionAndRulesHygiene } from '../../src/doctor/instructions.js';
import { cmdRules } from '../../src/cli/ecosystem.js';
import { parseCliArgs, createCliContext } from '../../src/cli/shared.js';
import { getBackupSnapshot } from '../../src/backup.js';
import { stripAnsi } from '../../src/ansi.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '..', '..', 'bin', 'hm.js');

function makeSandbox(prefix = 'hm-rules-634-') {
  // Canonical long path: on Windows runners os.tmpdir() is an 8.3 short path.
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const projectDir = path.join(root, 'project');
  const configDir = path.join(root, 'hm-config');
  const homeDir = path.join(root, 'home');
  for (const d of [projectDir, configDir, homeDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'AGENTS.md'), '# Rules\n\n- Run the tests.\n', 'utf8');
  return { root, projectDir, configDir, homeDir };
}

/** Create a symlink, or return false where the platform refuses (Windows without Developer Mode). */
function trySymlink(target, linkPath) {
  try {
    fs.symlinkSync(target, linkPath, 'file');
    return true;
  } catch (err) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(err?.code)) return false;
    throw err;
  }
}

const exists = (...p) => fs.existsSync(path.join(...p));
const sync = (sb, extra = {}) => syncRules({ projectRoot: sb.projectDir, configDir: sb.configDir, ...extra });
const baselineFor = (sb, rel) => getBaselineEntry(loadSyncBaselines({ configDir: sb.configDir }), path.join(sb.projectDir, rel));

function runHm(args, sb) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: sb.projectDir,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    env: { ...process.env, HM_CONFIG_DIR: sb.configDir, NO_COLOR: '1' },
  });
}

// ── Installed-only default ────────────────────────────────────────────────────────────────

test('#634: resolveRulesSyncTargets narrows the default to installed targets; an explicit filter wins', () => {
  const sel = resolveRulesSyncTargets(null, { installedTargetIds: ['claude', 'opencode'] });
  assert.equal(sel.ok, true);
  assert.deepEqual(sel.targets.map((t) => t.relPath), ['CLAUDE.md', 'AGENTS.md']);
  assert.deepEqual(sel.targets[1].targetIds, ['opencode']);
  assert.deepEqual(sel.skipped.map((s) => s.targetId).sort(), ['codex', 'copilot', 'cursor', 'gemini']);
  assert.ok(sel.skipped.every((s) => s.reason === 'not-installed'));

  // `null` installed set keeps the historical "every target" default for API callers.
  assert.equal(resolveRulesSyncTargets(null, { installedTargetIds: null }).targets.length, 5);
  assert.equal(resolveRulesSyncTargets(undefined).targets.length, 5);
  // An explicit `--targets` / `all` ignores the installed set.
  assert.deepEqual(resolveRulesSyncTargets('gemini', { installedTargetIds: [] }).targets.map((t) => t.id), ['gemini']);
  assert.equal(resolveRulesSyncTargets('all', { installedTargetIds: [] }).targets.length, 5);
  // An empty installed set is not a usage error; syncRules warns and writes nothing.
  assert.deepEqual(resolveRulesSyncTargets(null, { installedTargetIds: [] }), {
    ok: true,
    targets: [],
    invalid: [],
    skipped: resolveRulesSyncTargets(null, { installedTargetIds: [] }).skipped,
  });
});

test('#634: detectInstalledRulesTargetIds uses scanner ids and home config markers', (t) => {
  const { root, homeDir } = makeSandbox();
  t.after(() => rmTemp(root));
  assert.deepEqual(detectInstalledRulesTargetIds({ homeDir, installedHarnessIds: [] }), []);
  // Antigravity reads GEMINI.md, so `agy` selects the gemini target; ids are case-insensitive.
  assert.deepEqual(detectInstalledRulesTargetIds({ homeDir, installedHarnessIds: ['AGY', 'codex'] }), ['gemini', 'codex']);

  // `~/.gemini` alone is shared with Antigravity: it needs settings.json.
  fs.mkdirSync(path.join(homeDir, '.gemini'));
  assert.deepEqual(detectInstalledRulesTargetIds({ homeDir }), []);
  fs.writeFileSync(path.join(homeDir, '.gemini', 'settings.json'), '{}');
  fs.mkdirSync(path.join(homeDir, '.cursor'));
  fs.mkdirSync(path.join(homeDir, '.config', 'opencode'), { recursive: true });
  assert.deepEqual(detectInstalledRulesTargetIds({ homeDir }), ['gemini', 'opencode', 'cursor']);
  // An injected `exists` keeps the check pure.
  assert.deepEqual(detectInstalledRulesTargetIds({ homeDir, exists: (p) => p.endsWith('.claude') }), ['claude']);
});

test('#634: scanInstalledRulesTargetIds scans only rules harnesses, cache-only, and falls back to home markers', async (t) => {
  const { root, homeDir } = makeSandbox();
  t.after(() => rmTemp(root));
  /** @type {any} */
  let seen = null;
  const ids = await scanInstalledRulesTargetIds({
    homeDir,
    config: {},
    scan: async (o) => {
      seen = o;
      return { harnesses: [{ id: 'claude', installed: true }, { id: 'copilot', installed: false }] };
    },
  });
  assert.deepEqual(ids, { targetIds: ['claude'], scanFailed: false });
  assert.equal(seen.useCachedInstalledOnly, true);
  assert.equal(seen.skipCacheWrite, true);
  assert.deepEqual([...seen.onlyIds].sort(), [...RULES_TARGET_SCAN_IDS].sort());

  fs.mkdirSync(path.join(homeDir, '.codex'));
  const fallback = await scanInstalledRulesTargetIds({
    homeDir,
    config: {},
    scan: async () => {
      throw new Error('scan failed');
    },
  });
  assert.deepEqual(fallback, { targetIds: ['codex'], scanFailed: true });

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    scanInstalledRulesTargetIds({
      homeDir,
      config: {},
      signal: ac.signal,
      scan: async () => {
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      },
    }),
    /aborted/
  );
});

test('#634: syncRules writes only installed targets by default and fails cleanly when none is installed', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));

  // Nothing installed is "nothing to do": exit 0, a warning, and no writes.
  const none = await sync(sb, { installedTargetIds: [] });
  assert.equal(none.ok, true);
  assert.equal(none.exitCode, 0);
  assert.deepEqual(none.operations, []);
  assert.match(none.warnings.join(' '), /No installed harness.*--targets <list>.*--all/);
  assert.equal(none.skippedTargets.length, 6);
  assert.equal(exists(sb.configDir, 'sync-baselines.json'), false);

  const res = await sync(sb, { installedTargetIds: ['claude', 'cursor'] });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.operations.map((o) => o.relPath), ['CLAUDE.md', '.cursor/rules/agents.mdc']);
  assert.ok(exists(sb.projectDir, 'CLAUDE.md'));
  assert.ok(exists(sb.projectDir, '.cursor', 'rules', 'agents.mdc'));
  assert.equal(exists(sb.projectDir, 'GEMINI.md'), false);
  assert.equal(exists(sb.projectDir, '.github', 'copilot-instructions.md'), false);
  assert.deepEqual(res.skippedTargets.map((s) => s.targetId).sort(), ['codex', 'copilot', 'gemini', 'opencode']);
  assert.deepEqual(res.orphans, []);
  assert.deepEqual(res.warnings, []);
});

// ── Pruning dropped targets ───────────────────────────────────────────────────────────────

test('#634: a dropped target is reported, then --prune backs it up, deletes it, and drops its baseline', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  assert.equal((await sync(sb, { targets: 'claude,gemini,cursor' })).ok, true);
  const geminiBody = fs.readFileSync(path.join(sb.projectDir, 'GEMINI.md'), 'utf8');

  // Without --prune: orphans are reported with a warning; nothing changes.
  const report = await sync(sb, { targets: 'claude' });
  assert.equal(report.ok, true);
  assert.deepEqual(report.orphans.map((o) => [o.relPath, o.reason, o.pruneAction, o.appliedAction]), [
    ['GEMINI.md', 'unmodified', 'delete', null],
    ['.cursor/rules/agents.mdc', 'unmodified', 'delete', null],
  ]);
  assert.equal(report.warnings.length, 1);
  assert.match(report.warnings[0], /Re-run this same command with `--prune --dry-run`/);
  assert.ok(exists(sb.projectDir, 'GEMINI.md'));
  assert.ok(baselineFor(sb, 'GEMINI.md'));

  // Dry-run --prune previews and writes nothing.
  const dry = await sync(sb, { targets: 'claude', prune: true, dryRun: true });
  assert.equal(dry.ok, true);
  assert.deepEqual(dry.orphans.map((o) => o.appliedAction), ['would-delete', 'would-delete']);
  assert.deepEqual(dry.warnings, []);
  assert.ok(exists(sb.projectDir, 'GEMINI.md'));
  assert.ok(baselineFor(sb, '.cursor/rules/agents.mdc'));

  // Real --prune: verified backup first, then delete + baseline cleanup.
  const pruned = await sync(sb, { targets: 'claude', prune: true });
  assert.equal(pruned.ok, true, pruned.error);
  assert.deepEqual(pruned.orphans.map((o) => o.appliedAction), ['deleted', 'deleted']);
  assert.equal(exists(sb.projectDir, 'GEMINI.md'), false);
  assert.equal(exists(sb.projectDir, '.cursor', 'rules', 'agents.mdc'), false);
  assert.ok(exists(sb.projectDir, 'CLAUDE.md'), 'the kept target stays');
  assert.equal(baselineFor(sb, 'GEMINI.md'), null);
  assert.equal(baselineFor(sb, '.cursor/rules/agents.mdc'), null);
  assert.ok(baselineFor(sb, 'CLAUDE.md'), 'the kept baseline stays');

  assert.ok(pruned.backup?.snapshotId, 'a #259 pre-mutation backup is required before deletion');
  const snap = getBackupSnapshot(pruned.backup.snapshotId, { configDir: sb.configDir });
  const names = (snap.snapshot || snap).entries.map((e) => path.basename(e.path)).sort();
  assert.ok(names.includes('GEMINI.md') && names.includes('agents.mdc'), names.join(','));

  // Nothing left to prune: the next run is clean and idempotent.
  const again = await sync(sb, { targets: 'claude', prune: true });
  assert.equal(again.ok, true);
  assert.deepEqual(again.orphans, []);
  assert.equal(again.backup, null);
  assert.ok(geminiBody.includes('Run the tests'));
});

test('#634: --prune refuses a locally edited orphan unless --on-drift keep-local or overwrite', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  assert.equal((await sync(sb, { targets: 'claude,gemini,copilot' })).ok, true);
  const gemini = path.join(sb.projectDir, 'GEMINI.md');
  const copilot = path.join(sb.projectDir, '.github', 'copilot-instructions.md');
  fs.appendFileSync(gemini, '\n- Local Gemini edit.\n');
  fs.appendFileSync(copilot, '\n- Local Copilot edit.\n');

  const blocked = await sync(sb, { targets: 'claude', prune: true });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'DRIFT_CONFLICT');
  assert.match(blocked.error, /GEMINI\.md.*copilot-instructions\.md/);
  assert.match(blocked.error, /--on-drift keep-local.*--on-drift overwrite/);
  assert.ok(fs.readFileSync(gemini, 'utf8').includes('Local Gemini edit'));
  assert.ok(baselineFor(sb, 'GEMINI.md'));

  // A dry-run shows the conflict without failing.
  const dry = await sync(sb, { targets: 'claude', prune: true, dryRun: true });
  assert.equal(dry.ok, true);
  assert.deepEqual(dry.orphans.map((o) => o.pruneAction), ['conflict', 'conflict']);

  // `pull` is not a prune resolution: it still conflicts.
  assert.equal((await sync(sb, { targets: 'claude', prune: true, onDrift: 'pull' })).code, 'DRIFT_CONFLICT');

  // keep-local keeps the edited file and stops managing it.
  const kept = await sync(sb, { targets: 'claude,copilot', prune: true, onDrift: 'keep-local' });
  assert.equal(kept.ok, true, kept.error);
  assert.deepEqual(kept.orphans.map((o) => [o.relPath, o.appliedAction]), [['GEMINI.md', 'dropped-baseline']]);
  assert.ok(fs.readFileSync(gemini, 'utf8').includes('Local Gemini edit'));
  assert.equal(baselineFor(sb, 'GEMINI.md'), null);

  // overwrite backs up the edited file, then deletes it.
  const over = await sync(sb, { targets: 'claude', prune: true, onDrift: 'overwrite' });
  assert.equal(over.ok, true, over.error);
  assert.deepEqual(over.orphans.map((o) => [o.relPath, o.reason, o.appliedAction]), [
    ['.github/copilot-instructions.md', 'drift', 'deleted'],
  ]);
  assert.equal(fs.existsSync(copilot), false);
  const snap = getBackupSnapshot(over.backup.snapshotId, { configDir: sb.configDir });
  assert.ok((snap.snapshot || snap).entries.some((e) => path.basename(e.path) === 'copilot-instructions.md'));
});

test('#634: a missing orphan only drops its baseline; a symlinked orphan is never touched', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  assert.equal((await sync(sb, { targets: 'claude,gemini,cursor' })).ok, true);
  fs.rmSync(path.join(sb.projectDir, 'GEMINI.md'));

  const cursorPath = path.join(sb.projectDir, '.cursor', 'rules', 'agents.mdc');
  const otherPath = path.join(sb.projectDir, 'other.md');
  fs.writeFileSync(otherPath, 'not managed\n');
  fs.rmSync(cursorPath);
  // Without symlink support the Cursor copy stays absent (a second missing orphan).
  const linked = trySymlink(otherPath, cursorPath);

  const res = await sync(sb, { targets: 'claude', prune: true });
  assert.equal(res.ok, true, res.error);
  const byPath = Object.fromEntries(res.orphans.map((o) => [o.relPath, o]));
  assert.equal(byPath['GEMINI.md'].reason, 'missing');
  assert.equal(byPath['GEMINI.md'].appliedAction, 'dropped-baseline');
  assert.equal(baselineFor(sb, 'GEMINI.md'), null);
  if (linked) {
    assert.equal(byPath['.cursor/rules/agents.mdc'].reason, 'unreadable');
    assert.equal(byPath['.cursor/rules/agents.mdc'].pruneAction, 'skip');
    assert.ok(fs.lstatSync(cursorPath).isSymbolicLink(), 'symlink kept');
    assert.equal(fs.readFileSync(otherPath, 'utf8'), 'not managed\n', 'link target kept');
    assert.ok(baselineFor(sb, '.cursor/rules/agents.mdc'), 'baseline kept for an untouched file');
  } else {
    assert.equal(byPath['.cursor/rules/agents.mdc'].appliedAction, 'dropped-baseline');
  }
});

test('#634: an orphan that aliases the canonical source (link or hardlink) is never pruned', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  assert.equal((await sync(sb, { targets: 'claude,gemini' })).ok, true);
  const gemini = path.join(sb.projectDir, 'GEMINI.md');
  fs.rmSync(gemini);
  try {
    fs.linkSync(path.join(sb.projectDir, 'AGENTS.md'), gemini);
  } catch {
    t.skip('hard links are not available on this filesystem');
    return;
  }
  const res = await sync(sb, { targets: 'claude', prune: true, onDrift: 'overwrite' });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.orphans.map((o) => [o.relPath, o.pruneAction]), [['GEMINI.md', 'skip']]);
  assert.match(res.orphans[0].error, /aliases the canonical source/);
  assert.ok(fs.existsSync(gemini));
  assert.ok(fs.readFileSync(path.join(sb.projectDir, 'AGENTS.md'), 'utf8').includes('Run the tests'));
});

test('#634: a shared AGENTS.md stays managed while any selected target writes it; the source is never pruned', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  fs.mkdirSync(path.join(sb.projectDir, 'docs'));
  fs.writeFileSync(path.join(sb.projectDir, 'docs', 'RULES.md'), '# Canonical\n', 'utf8');
  fs.rmSync(path.join(sb.projectDir, 'AGENTS.md'));

  assert.equal((await sync(sb, { sourcePath: 'docs/RULES.md', targets: 'codex,opencode,claude' })).ok, true);
  assert.ok(baselineFor(sb, 'AGENTS.md'));
  // Dropping codex alone keeps AGENTS.md: OpenCode still writes it.
  const one = await sync(sb, { sourcePath: 'docs/RULES.md', targets: 'opencode,claude', prune: true });
  assert.equal(one.ok, true);
  assert.deepEqual(one.orphans, []);
  // Switching the canonical source to AGENTS.md never prunes the source itself.
  const src = await sync(sb, { sourcePath: 'AGENTS.md', targets: 'claude', prune: true });
  assert.equal(src.ok, true, src.error);
  assert.deepEqual(src.orphans, []);
  assert.ok(exists(sb.projectDir, 'AGENTS.md'));
});

test('#634: a nested project baseline is never an orphan of its parent project', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const sub = path.join(sb.projectDir, 'packages', 'sub');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'AGENTS.md'), '# Sub\n', 'utf8');
  assert.equal((await syncRules({ projectRoot: sub, configDir: sb.configDir, targets: 'gemini' })).ok, true);
  const parent = await sync(sb, { targets: 'claude', prune: true });
  assert.equal(parent.ok, true);
  assert.deepEqual(parent.orphans, []);
  assert.ok(fs.existsSync(path.join(sub, 'GEMINI.md')));
});

const sha = (text) => createHash('sha256').update(text).digest('hex');
const bindParent = (dir, root) => {
  const st = fs.statSync(dir);
  return { parentReal: fs.realpathSync.native(dir), parentId: { dev: st.dev, ino: st.ino }, projectRealRoot: fs.realpathSync.native(root) };
};

test('#634: deleteOrphanedRulesTarget rechecks the hash and refuses symlinks before unlinking', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const file = path.join(sb.projectDir, 'GEMINI.md');
  fs.writeFileSync(file, 'managed\n');
  const bound = bindParent(sb.projectDir, sb.projectDir);

  // No recorded parent binding or hash: refused.
  assert.equal(deleteOrphanedRulesTarget({ absPath: file, expectedHash: sha('managed\n') }).code, 'UNSAFE_PATH');
  assert.equal(deleteOrphanedRulesTarget({ absPath: file, expectedHash: null, ...bound }).code, 'UNSAFE_PATH');
  const stale = deleteOrphanedRulesTarget({ absPath: file, expectedHash: 'a'.repeat(64), ...bound });
  assert.equal(stale.code, 'CONCURRENT_MODIFICATION');
  assert.ok(fs.existsSync(file));

  const link = path.join(sb.projectDir, 'link.md');
  if (trySymlink(file, link)) {
    const res = deleteOrphanedRulesTarget({ absPath: link, expectedHash: sha('managed\n'), ...bound });
    assert.equal(res.code, 'UNSAFE_PATH');
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    assert.ok(fs.existsSync(file), 'the link target survives');
  }

  const ok = deleteOrphanedRulesTarget({ absPath: file, expectedHash: sha('managed\n'), ...bound });
  assert.equal(ok.ok, true, ok.error);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readdirSync(sb.projectDir).filter((n) => n.startsWith('.hm-prune-')), [], 'no quarantine file left');
});

test('#634: a parent directory swapped for a symlink after planning never redirects the delete', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const rulesDir = path.join(sb.projectDir, '.cursor', 'rules');
  fs.mkdirSync(rulesDir, { recursive: true });
  const target = path.join(rulesDir, 'agents.mdc');
  fs.writeFileSync(target, 'managed\n');
  const orphan = { absPath: target, expectedHash: sha('managed\n'), ...bindParent(rulesDir, sb.projectDir) };
  // Swap the parent for a link to an outside directory that holds a file with the same name and bytes.
  const outside = path.join(sb.root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'agents.mdc'), 'managed\n');
  fs.rmSync(rulesDir, { recursive: true });
  try {
    fs.symlinkSync(outside, rulesDir, 'junction');
  } catch {
    t.skip('directory links are not available on this platform');
    return;
  }
  const res = deleteOrphanedRulesTarget(orphan);
  assert.equal(res.code, 'UNSAFE_PATH');
  assert.match(res.error, /parent directory changed/);
  assert.equal(fs.readFileSync(path.join(outside, 'agents.mdc'), 'utf8'), 'managed\n', 'the outside file survives');

  // A same-path parent recreated as a new directory (new identity) is refused too.
  fs.unlinkSync(rulesDir);
  fs.mkdirSync(rulesDir);
  fs.writeFileSync(target, 'managed\n');
  const st2 = fs.statSync(rulesDir);
  if (st2.ino !== orphan.parentId.ino || st2.dev !== orphan.parentId.dev) {
    assert.equal(deleteOrphanedRulesTarget(orphan).code, 'UNSAFE_PATH');
    assert.ok(fs.existsSync(target));
  }
});

test('#634: an unreadable home marker makes the install state unknown, so --prune is refused', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const exists = (p) => (p.endsWith('.cursor') ? null : p.endsWith('.claude'));
  assert.deepEqual(detectInstalledRulesTargetState({ homeDir: sb.homeDir, exists }), { targetIds: ['claude'], uncertain: true });
  // A detected target with an unreadable marker of its own is not uncertain.
  assert.equal(detectInstalledRulesTargetState({ homeDir: sb.homeDir, exists, installedHarnessIds: ['cursor'] }).uncertain, false);
  const scanned = await scanInstalledRulesTargetIds({ homeDir: sb.homeDir, config: {}, exists, scan: async () => ({ harnesses: [] }) });
  assert.deepEqual(scanned, { targetIds: ['claude'], scanFailed: true });
});

test('#634: --prune needs --targets or --all; the installed default never prunes', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  assert.equal((await sync(sb, { targets: 'claude,gemini' })).ok, true);
  // Refused whether or not the scan reported a failure: discovery can miss a harness silently.
  for (const extra of [{ installedScanFailed: true }, {}, { installedTargetIds: [] }]) {
    const refused = await sync(sb, { installedTargetIds: ['claude'], prune: true, ...extra });
    assert.equal(refused.ok, false);
    assert.equal(refused.exitCode, 2);
    assert.equal(refused.code, 'PRUNE_REFUSED');
    assert.match(refused.error, /--targets <list>.*--all/);
  }
  assert.ok(exists(sb.projectDir, 'GEMINI.md'));
  assert.ok(baselineFor(sb, 'GEMINI.md'));
  // Without --prune the installed default still syncs and only reports, with an explicit-selection hint.
  const report = await sync(sb, { installedTargetIds: ['claude'], installedScanFailed: true });
  assert.equal(report.ok, true);
  assert.deepEqual(report.orphans.map((o) => o.relPath), ['GEMINI.md']);
  assert.match(report.warnings.join(' '), /--targets <list>` naming the harnesses to keep and `--prune --dry-run`/);
  // An explicit selection never depends on the scan.
  const explicit = await sync(sb, { targets: 'claude', installedScanFailed: true, prune: true });
  assert.equal(explicit.ok, true, explicit.error);
  assert.equal(exists(sb.projectDir, 'GEMINI.md'), false);
});

test('#634: a dry-run with a prune conflict marks the other candidates blocked, not would-delete', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  assert.equal((await sync(sb, { targets: 'claude,gemini,copilot' })).ok, true);
  fs.appendFileSync(path.join(sb.projectDir, 'GEMINI.md'), '\n- Local edit\n');
  const dry = await sync(sb, { targets: 'claude', prune: true, dryRun: true });
  assert.equal(dry.ok, true, dry.error);
  assert.deepEqual(dry.orphans.map((o) => [o.relPath, o.pruneAction, o.appliedAction]), [
    ['GEMINI.md', 'conflict', null],
    ['.github/copilot-instructions.md', 'delete', 'blocked'],
  ]);
  assert.match(dry.warnings.join(' '), /stops before pruning anything: GEMINI\.md was edited/);
  // The real run agrees: it deletes nothing.
  assert.equal((await sync(sb, { targets: 'claude', prune: true })).code, 'DRIFT_CONFLICT');
  assert.ok(exists(sb.projectDir, '.github', 'copilot-instructions.md'));
});

test('#634: updateSyncBaselines removes pruned entries and adds updates in one atomic write', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const a = path.join(sb.projectDir, 'A.md');
  const b = path.join(sb.projectDir, 'B.md');
  const meta = { kind: 'rules', targetId: 'gemini', sourcePath: a, sha256: 'b'.repeat(64) };
  assert.equal(updateSyncBaselines([{ path: a, ...meta }], { configDir: sb.configDir }).ok, true);
  assert.equal(updateSyncBaselines([{ path: b, ...meta }], { configDir: sb.configDir, removePaths: [a] }).ok, true);
  const store = loadSyncBaselines({ configDir: sb.configDir });
  assert.equal(getBaselineEntry(store, a), null);
  assert.ok(getBaselineEntry(store, b));
  assert.equal(updateSyncBaselines([], { configDir: sb.configDir, removePaths: [b] }).ok, true);
  assert.equal(getBaselineEntry(loadSyncBaselines({ configDir: sb.configDir }), b), null);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(sb.configDir, 'sync-baselines.json')).mode & 0o777, 0o600);
  }
});

// ── Doctor ────────────────────────────────────────────────────────────────────────────────

function doctorItems(sb, extra = {}) {
  return checkInstructionAndRulesHygiene({
    cwd: sb.projectDir,
    processCwd: sb.projectDir,
    homeDir: sb.homeDir,
    harnesses: [],
    syncBaselinesPath: path.join(sb.configDir, 'sync-baselines.json'),
    env: {},
    ...extra,
  }).items;
}

test('#634: Doctor reports drifted, missing, and stale managed rule files with `hm rules sync` guidance', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  assert.equal((await sync(sb, { targets: 'claude,gemini,copilot,cursor' })).ok, true);
  const ruleKeys = () => doctorItems(sb).filter((i) => /rules-sync-/.test(i.key));
  assert.deepEqual(ruleKeys(), [], 'a fresh sync reports nothing');

  fs.appendFileSync(path.join(sb.projectDir, 'GEMINI.md'), '\n- Local edit.\n');
  fs.rmSync(path.join(sb.projectDir, '.cursor', 'rules', 'agents.mdc'));
  let items = ruleKeys();
  const drift = items.find((i) => i.key.includes('rules-sync-drift:'));
  assert.ok(drift, JSON.stringify(items));
  assert.equal(drift.kind, 'instruction-hygiene');
  assert.equal(drift.severity, 'warn');
  assert.equal(drift.harness, 'gemini');
  assert.match(drift.title, /drifted: GEMINI\.md/);
  assert.match(drift.detail, /`hm rules sync --targets gemini --dry-run`/);
  assert.match(drift.detail, /`hm rules sync --targets gemini --on-drift pull` to keep the edit in AGENTS\.md/);
  const missing = items.find((i) => i.key.includes('rules-sync-missing:'));
  assert.ok(missing);
  assert.match(missing.title, /\.cursor\/rules\/agents\.mdc/);
  assert.match(missing.detail, /`hm rules sync --targets cursor` to recreate it/);
  assert.match(missing.detail, /hm rules sync --prune --targets <list>/);

  // A source change makes untouched managed copies stale (info); CLAUDE.md is an import bridge, never stale.
  fs.appendFileSync(path.join(sb.projectDir, 'AGENTS.md'), '\n- New canonical rule.\n');
  items = ruleKeys();
  const stale = items.filter((i) => i.key.includes('rules-sync-stale:'));
  assert.deepEqual(stale.map((i) => path.basename(i.path)), ['copilot-instructions.md']);
  assert.equal(stale[0].severity, 'info');
  assert.match(stale[0].detail, /AGENTS\.md changed.*`hm rules sync --targets copilot`/);

  // A corrupt baseline store never breaks Doctor.
  fs.writeFileSync(path.join(sb.configDir, 'sync-baselines.json'), '{not json');
  assert.deepEqual(ruleKeys(), []);
});

test('#634: Doctor repair commands name the recorded --source and the exact target', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  fs.mkdirSync(path.join(sb.projectDir, 'docs', 'my rules'), { recursive: true });
  fs.writeFileSync(path.join(sb.projectDir, 'docs', 'my rules', 'R.md'), '# R\n');
  fs.writeFileSync(path.join(sb.projectDir, 'docs', 'RULES.md'), '# R2\n');
  assert.equal((await sync(sb, { sourcePath: 'docs/RULES.md', targets: 'gemini' })).ok, true);
  fs.appendFileSync(path.join(sb.projectDir, 'GEMINI.md'), '\n- edit\n');
  let drift = doctorItems(sb).find((i) => i.key.includes('rules-sync-drift:'));
  assert.match(drift.detail, /`hm rules sync --source docs\/RULES\.md --targets gemini --on-drift pull` to keep the edit in docs\/RULES\.md/);
  assert.doesNotMatch(drift.detail, /hm rules sync --on-drift pull/);

  // A source path with a space is quoted.
  assert.equal((await sync(sb, { sourcePath: 'docs/my rules/R.md', targets: 'cursor' })).ok, true);
  fs.appendFileSync(path.join(sb.projectDir, '.cursor', 'rules', 'agents.mdc'), '\n- edit\n');
  drift = doctorItems(sb).find((i) => i.key.includes('rules-sync-drift:') && i.harness === 'cursor');
  assert.match(drift.detail, /`hm rules sync --source <path> --targets cursor --dry-run`/);
  assert.match(drift.detail, /<path> is the recorded source file, shown unquoted; quote it for your shell: docs\/my rules\/R\.md$/);
  assert.doesNotMatch(drift.detail, /"docs\/my rules/, 'the path is data, never a pre-quoted argument');
});

test('#634: Doctor does not report drift for a copy that already matches the rendered source', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  assert.equal((await sync(sb, { targets: 'gemini' })).ok, true);
  // The same edit lands in the source and the copy: sync would record it as unchanged.
  fs.appendFileSync(path.join(sb.projectDir, 'AGENTS.md'), '- Same edit.\n');
  fs.writeFileSync(
    path.join(sb.projectDir, 'GEMINI.md'),
    renderRulesTargetContent({ format: 'managed-copy' }, fs.readFileSync(path.join(sb.projectDir, 'AGENTS.md'), 'utf8'), 'AGENTS.md')
  );
  assert.deepEqual(doctorItems(sb).filter((i) => /rules-sync-/.test(i.key)), []);
  const res = await sync(sb, { targets: 'gemini' });
  assert.equal(res.ok, true);
  assert.equal(res.operations[0].status, 'unchanged');
});

test('#634: Doctor reads a recorded source named `..rules.md`, and never through an escaping parent symlink', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  fs.writeFileSync(path.join(sb.projectDir, '..rules.md'), '# dotdot\n');
  assert.equal((await sync(sb, { sourcePath: '..rules.md', targets: 'copilot' })).ok, true);
  fs.appendFileSync(path.join(sb.projectDir, '..rules.md'), '- more\n');
  const stale = doctorItems(sb).find((i) => i.key.includes('rules-sync-stale:'));
  assert.ok(stale, 'a `..`-prefixed file name inside the project is a valid source');
  assert.match(stale.detail, /--source \.\.rules\.md --targets copilot/);

  // A recorded source whose parent becomes a symlink out of the project is never read.
  fs.mkdirSync(path.join(sb.projectDir, 'docs'));
  fs.writeFileSync(path.join(sb.projectDir, 'docs', 'R.md'), '# R\n');
  assert.equal((await sync(sb, { sourcePath: 'docs/R.md', targets: 'cursor' })).ok, true);
  const outside = path.join(sb.root, 'outside-docs');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'R.md'), '# totally different\n');
  fs.rmSync(path.join(sb.projectDir, 'docs'), { recursive: true });
  try {
    fs.symlinkSync(outside, path.join(sb.projectDir, 'docs'), 'junction');
  } catch {
    return;
  }
  assert.equal(doctorItems(sb).some((i) => i.key.includes('rules-sync-stale:') && i.harness === 'cursor'), false);
});

test('#634: a failed commit never reports a dropped baseline', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) {
    t.skip('needs POSIX permissions as a non-root user');
    return;
  }
  const sb = makeSandbox();
  t.after(() => {
    fs.chmodSync(sb.configDir, 0o755);
    rmTemp(sb.root);
  });
  assert.equal((await sync(sb, { targets: 'claude,gemini' })).ok, true);
  fs.rmSync(path.join(sb.projectDir, 'GEMINI.md'));
  fs.chmodSync(sb.configDir, 0o500);
  const res = await sync(sb, { targets: 'claude', prune: true });
  assert.equal(res.ok, false);
  assert.deepEqual(res.orphans.map((o) => o.appliedAction), [null]);
  fs.chmodSync(sb.configDir, 0o755);
  assert.ok(baselineFor(sb, 'GEMINI.md'), 'the baseline is still on disk');
});

test('#634: Doctor diverged-instruction guidance names `hm rules sync`', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  fs.writeFileSync(path.join(sb.projectDir, 'CLAUDE.md'), '# Claude rules\n\n- Claude only.\n');
  fs.writeFileSync(path.join(sb.projectDir, 'GEMINI.md'), '# Gemini rules\n\n- Gemini only.\n');
  const items = doctorItems(sb, {
    harnesses: ['claude', 'codex', 'gemini'].map((id) => ({ id, installed: true })),
  });
  const diverged = items.find((i) => i.key.startsWith('instruction-shadowing:diverged:'));
  assert.ok(diverged, JSON.stringify(items.map((i) => i.key)));
  assert.match(diverged.detail, /run `hm rules sync` to generate the other files from AGENTS\.md/);
  assert.match(diverged.detail, /hm rules sync --dry-run/);
});

test('#634: Doctor flags dangling top-level CLAUDE.md, AGENTS.md, and GEMINI.md symlinks (workspace and home)', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  fs.rmSync(path.join(sb.projectDir, 'AGENTS.md'));
  const gone = path.join(sb.root, 'gone.md');
  const links = [
    path.join(sb.projectDir, 'CLAUDE.md'),
    path.join(sb.projectDir, 'AGENTS.md'),
    path.join(sb.projectDir, 'GEMINI.md'),
  ];
  for (const l of links) {
    if (!trySymlink(gone, l)) {
      t.skip('symlinks are not available on this platform');
      return;
    }
  }
  fs.mkdirSync(path.join(sb.homeDir, '.gemini'));
  const homeLink = path.join(sb.homeDir, '.gemini', 'GEMINI.md');
  assert.ok(trySymlink(gone, homeLink));
  // A healthy symlink is not flagged.
  fs.mkdirSync(path.join(sb.homeDir, '.claude'));
  fs.writeFileSync(path.join(sb.root, 'real.md'), '# real\n');
  assert.ok(trySymlink(path.join(sb.root, 'real.md'), path.join(sb.homeDir, '.claude', 'CLAUDE.md')));

  const items = doctorItems(sb).filter((i) => i.title?.startsWith('Dangling instruction symlink'));
  const flagged = items.map((i) => i.path).sort();
  assert.deepEqual(flagged, [...links, homeLink].sort());
  for (const i of items) {
    assert.equal(i.kind, 'instruction-hygiene');
    assert.equal(i.severity, 'warn');
    assert.match(i.key, /^instruction-hygiene:dangling-symlink:/);
    assert.match(i.detail, /dangling symlink/);
  }
  assert.deepEqual(items.map((i) => i.harness).sort(), ['claude', 'codex', 'gemini', 'gemini']);

  // The link target is never created or followed.
  assert.equal(fs.existsSync(gone), false);
});

test('#634: Doctor flags a symlink loop at a top-level instruction file', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const a = path.join(sb.projectDir, 'CLAUDE.md');
  const b = path.join(sb.projectDir, 'loop.md');
  if (!trySymlink(b, a) || !trySymlink(a, b)) {
    t.skip('symlinks are not available on this platform');
    return;
  }
  assert.ok(doctorItems(sb).some((i) => i.title === 'Dangling instruction symlink: CLAUDE.md'));
});

test('#634: Doctor does not call a link to an unreadable (EACCES) target dangling', (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) {
    t.skip('POSIX permission semantics need a non-root POSIX user');
    return;
  }
  const sb = makeSandbox();
  t.after(() => {
    try { fs.chmodSync(path.join(sb.root, 'locked'), 0o755); } catch {}
    rmTemp(sb.root);
  });
  const locked = path.join(sb.root, 'locked');
  fs.mkdirSync(locked);
  fs.writeFileSync(path.join(locked, 'real.md'), '# real\n');
  if (!trySymlink(path.join(locked, 'real.md'), path.join(sb.projectDir, 'CLAUDE.md'))) {
    t.skip('symlinks are not available');
    return;
  }
  fs.chmodSync(locked, 0o000);
  assert.equal(doctorItems(sb).some((i) => i.title === 'Dangling instruction symlink: CLAUDE.md'), false);
});

// ── CLI ───────────────────────────────────────────────────────────────────────────────────

async function runCmdRules(args, sb, deps) {
  const prevCfg = process.env.HM_CONFIG_DIR;
  const prevExit = process.exitCode;
  const origLog = console.log;
  const out = [];
  process.env.HM_CONFIG_DIR = sb.configDir;
  console.log = (...a) => out.push(a.join(' '));
  try {
    await cmdRules(createCliContext(parseCliArgs(['rules', 'sync', '--cwd', sb.projectDir, '--no-input', ...args])), deps);
    return { json: args.includes('--json') ? JSON.parse(out.join('\n')) : null, text: stripAnsi(out.join('\n')), exitCode: process.exitCode };
  } finally {
    console.log = origLog;
    process.exitCode = prevExit;
    if (prevCfg === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = prevCfg;
  }
}

test('#634: `hm rules sync` defaults to installed harnesses; --all and --targets skip detection', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  let calls = 0;
  const deps = {
    scanInstalledRulesTargetIds: async () => {
      calls++;
      return { targetIds: ['gemini'], scanFailed: false };
    },
  };
  const def = await runCmdRules(['--json'], sb, deps);
  assert.equal(calls, 1);
  assert.equal(def.json.ok, true);
  assert.deepEqual(def.json.operations.map((o) => o.relPath), ['GEMINI.md']);
  assert.equal(exists(sb.projectDir, 'CLAUDE.md'), false);

  const human = await runCmdRules(['--dry-run'], sb, deps);
  assert.match(human.text, /Skipped \(harness not installed\): claude, codex, opencode, copilot, cursor/);
  assert.match(human.text, /--all or --targets/);

  const all = await runCmdRules(['--all', '--json'], sb, deps);
  assert.equal(calls, 2, '--all never scans');
  assert.equal(all.json.operations.length, 5);
  assert.deepEqual(all.json.skippedTargets, []);
  assert.ok(exists(sb.projectDir, 'CLAUDE.md'));

  // An edited, unselected target is `not-selected` without --prune, never a prune conflict.
  fs.appendFileSync(path.join(sb.projectDir, 'GEMINI.md'), '\n- edit\n');
  const plain = await runCmdRules(['--targets', 'claude,gemini,copilot,cursor', '--on-drift', 'overwrite'], sb, deps);
  assert.doesNotMatch(plain.text, /prune-conflict/);
  fs.appendFileSync(path.join(sb.projectDir, 'GEMINI.md'), '\n- edit again\n');
  const notSel = await runCmdRules(['--targets', 'claude,copilot,cursor', '--dry-run'], sb, deps);
  assert.match(notSel.text, /\[not-selected\] GEMINI\.md/);
  assert.doesNotMatch(notSel.text, /prune-conflict/);
  const conflict = await runCmdRules(['--targets', 'claude,copilot,cursor', '--prune', '--dry-run'], sb, deps);
  assert.match(conflict.text, /\[prune-conflict\] GEMINI\.md/);
  assert.equal((await runCmdRules(['--targets', 'gemini', '--on-drift', 'overwrite'], sb, deps)).exitCode, undefined);

  let pruneScans = 0;
  const pruneDeps = {
    scanInstalledRulesTargetIds: async () => {
      pruneScans++;
      return { targetIds: ['claude'], scanFailed: false };
    },
  };
  await assert.rejects(runCmdRules(['--prune', '--json'], sb, pruneDeps), (err) => {
    assert.equal(err.exitCode, 2);
    assert.equal(err.code, 'PRUNE_REFUSED');
    assert.match(err.hint, /--targets <list> --prune --dry-run/);
    return true;
  });
  assert.equal(pruneScans, 0, 'a refused --prune never scans');

  const tgt = await runCmdRules(['--targets', 'claude', '--json'], sb, deps);
  assert.equal(calls, 2, '--targets never scans');
  assert.equal(tgt.json.orphans.length, 3);
  assert.match(tgt.json.warnings.join(' '), /--prune/);

  const pruned = await runCmdRules(['--targets', 'claude', '--prune'], sb, deps);
  assert.match(pruned.text, /\[deleted\] GEMINI\.md/);
  assert.equal(exists(sb.projectDir, 'GEMINI.md'), false);

  await assert.rejects(runCmdRules(['--all', '--targets', 'claude'], sb, deps), (err) => {
    assert.equal(err.exitCode, 2);
    assert.equal(err.code, 'CONFLICTING_OPTIONS');
    return true;
  });

  const none = await runCmdRules([], sb, { scanInstalledRulesTargetIds: async () => ({ targetIds: [], scanFailed: false }) });
  assert.match(none.text, /\[WARN\] No installed harness found/);
  assert.equal(none.exitCode, undefined);
});

test('#634: CLI flag validation for --all/--prune and the end-to-end --prune flow', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  for (const flag of ['--prune', '--all']) {
    const r = runHm(['rules', flag], sb);
    assert.equal(r.status, 2, `${flag}: ${r.stderr}`);
    assert.match(r.stderr, new RegExp(`only valid with \`hm rules sync\``));
  }
  assert.equal(runHm(['mcp', 'sync', '--prune'], sb).status, 2);

  assert.equal(runHm(['rules', 'sync', '--targets', 'claude,gemini', '--json', '--no-input'], sb).status, 0);
  const pruned = runHm(['rules', 'sync', '--targets', 'claude', '--prune', '--json', '--no-input'], sb);
  assert.equal(pruned.status, 0, pruned.stderr);
  const json = JSON.parse(pruned.stdout);
  assert.deepEqual(json.orphans.map((o) => [o.relPath, o.appliedAction]), [['GEMINI.md', 'deleted']]);
  assert.equal(exists(sb.projectDir, 'GEMINI.md'), false);

  const help = runHm(['rules', '--help'], sb);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--prune/);
  assert.match(help.stdout, /--all/);
});

// ── Round-3 review fixes ──────────────────────────────────────────────────────────────────

/** Run `fn` with `fs[name]` wrapped; the original is always restored. */
function withFsPatch(name, wrap, fn) {
  const orig = fs[name];
  fs[name] = wrap(orig);
  try {
    return fn();
  } finally {
    fs[name] = orig;
  }
}
const quarantined = (dir) => fs.readdirSync(dir).filter((n) => n.startsWith('.hm-prune-'));

test('#634: an edit saved into the file during the prune rename is kept, not deleted', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const file = path.join(sb.projectDir, 'GEMINI.md');
  fs.writeFileSync(file, 'managed\n');
  const res = withFsPatch(
    'renameSync',
    (orig) => (from, to) => {
      orig(from, to);
      // Same inode, new bytes: an editor that saved through an open handle.
      if (String(to).includes('.hm-prune-')) fs.writeFileSync(to, 'managed\n- edit\n', { flag: 'r+' });
    },
    () => deleteOrphanedRulesTarget({ absPath: file, expectedHash: sha('managed\n'), ...bindParent(sb.projectDir, sb.projectDir) })
  );
  assert.equal(res.code, 'CONCURRENT_MODIFICATION');
  assert.equal(fs.readFileSync(file, 'utf8'), 'managed\n- edit\n', 'the edit is restored in place');
  assert.deepEqual(quarantined(sb.projectDir), []);
});

test('#634: a prune rollback never overwrites a file created at the original path; the kept path is reported', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const file = path.join(sb.projectDir, 'GEMINI.md');
  fs.writeFileSync(file, 'managed\n');
  const res = withFsPatch(
    'renameSync',
    (orig) => (from, to) => {
      orig(from, to);
      if (String(to).includes('.hm-prune-')) {
        fs.writeFileSync(to, 'managed\n- edit\n', { flag: 'r+' });
        fs.writeFileSync(file, 'brand new\n');
      }
    },
    () => deleteOrphanedRulesTarget({ absPath: file, expectedHash: sha('managed\n'), ...bindParent(sb.projectDir, sb.projectDir) })
  );
  assert.equal(res.code, 'CONCURRENT_MODIFICATION');
  assert.equal(fs.readFileSync(file, 'utf8'), 'brand new\n', 'the new file is not overwritten');
  const kept = quarantined(sb.projectDir);
  assert.equal(kept.length, 1);
  assert.equal(res.quarantinePath, path.join(fs.realpathSync.native(sb.projectDir), kept[0]));
  assert.ok(res.error.includes(`kept at ${res.quarantinePath}`), res.error);
  assert.equal(fs.readFileSync(res.quarantinePath, 'utf8'), 'managed\n- edit\n');
});

test('#634: a failed final delete names the quarantine file that still holds the content', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const file = path.join(sb.projectDir, 'GEMINI.md');
  fs.writeFileSync(file, 'managed\n');
  const res = withFsPatch(
    'unlinkSync',
    (orig) => (p) => {
      if (String(p).includes('.hm-prune-')) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      return orig(p);
    },
    () => deleteOrphanedRulesTarget({ absPath: file, expectedHash: sha('managed\n'), ...bindParent(sb.projectDir, sb.projectDir) })
  );
  assert.equal(res.ok, false);
  assert.equal(res.code, 'EPERM');
  assert.ok(res.quarantinePath && fs.existsSync(res.quarantinePath));
  assert.ok(res.error.includes(res.quarantinePath), res.error);
});

test('#634: the prune read refuses a FIFO without blocking and a file over the 2 MiB limit', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const bound = bindParent(sb.projectDir, sb.projectDir);
  const big = path.join(sb.projectDir, 'big.md');
  const body = 'x'.repeat(2 * 1024 * 1024 + 1);
  fs.writeFileSync(big, body);
  const res = deleteOrphanedRulesTarget({ absPath: big, expectedHash: sha(body), ...bound });
  assert.equal(res.code, 'UNSAFE_PATH');
  assert.match(res.error, /at most 2097152 bytes/);
  assert.ok(fs.existsSync(big));
  if (process.platform === 'win32') return;
  const fifo = path.join(sb.projectDir, 'fifo.md');
  if (spawnSync('mkfifo', [fifo]).status !== 0) return;
  assert.equal(deleteOrphanedRulesTarget({ absPath: fifo, expectedHash: sha(''), ...bound }).code, 'UNSAFE_PATH');
  assert.ok(fs.lstatSync(fifo).isFIFO());
});

test('#634: a baseline dropped by a concurrent sync before the commit lock stops the prune', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  assert.equal((await sync(sb, { targets: 'claude,gemini' })).ok, true);
  const bp = path.join(sb.configDir, 'sync-baselines.json');
  let opens = 0;
  const res = await (async () => {
    const orig = fs.openSync;
    fs.openSync = (p, ...rest) => {
      if (path.basename(String(p)) === 'sync-baselines.json' && ++opens === 2) {
        // Another `--prune --on-drift keep-local` committed first: GEMINI.md is no longer managed.
        const j = JSON.parse(fs.readFileSync(bp, 'utf8'));
        const key = normalizeBaselineKey(path.join(sb.projectDir, 'GEMINI.md'));
        assert.ok(Object.hasOwn(j.entries, key), 'the GEMINI.md baseline exists before the other run drops it');
        delete j.entries[key];
        fs.writeFileSync(bp, JSON.stringify(j));
      }
      return orig(p, ...rest);
    };
    try {
      return await sync(sb, { targets: 'claude', prune: true });
    } finally {
      fs.openSync = orig;
    }
  })();
  assert.ok(opens >= 2, 'the baseline store is reloaded under the lock');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'CONCURRENT_MODIFICATION');
  assert.match(res.error, /GEMINI\.md changed after the sync plan was computed/);
  assert.ok(exists(sb.projectDir, 'GEMINI.md'), 'the file the other run kept is not deleted');
});

test('#634: with no harness installed and no --prune, remaining managed copies are still reported', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  assert.equal((await sync(sb, { targets: 'claude,gemini' })).ok, true);
  const res = await sync(sb, { installedTargetIds: [] });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.operations, []);
  assert.deepEqual(res.orphans.map((o) => [o.relPath, o.reason, o.appliedAction]), [
    ['CLAUDE.md', 'unmodified', null],
    ['GEMINI.md', 'unmodified', null],
  ]);
  assert.match(res.warnings.join(' '), /2 previously synced target\(s\).*--prune --dry-run/);
  assert.ok(exists(sb.projectDir, 'GEMINI.md'), 'nothing is deleted without --prune');
});

test('#634: a former target that became a dangling link or sits under an escaping parent is still reported', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  assert.equal((await sync(sb, { targets: 'claude,gemini,cursor' })).ok, true);
  fs.rmSync(path.join(sb.projectDir, 'GEMINI.md'));
  if (!trySymlink(path.join(sb.root, 'gone.md'), path.join(sb.projectDir, 'GEMINI.md'))) {
    t.skip('symlinks are not available on this platform');
    return;
  }
  const outside = path.join(sb.root, 'outside-rules');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'agents.mdc'), 'outside\n');
  fs.rmSync(path.join(sb.projectDir, '.cursor', 'rules'), { recursive: true });
  try {
    fs.symlinkSync(outside, path.join(sb.projectDir, '.cursor', 'rules'), 'junction');
  } catch {
    t.skip('directory links are not available on this platform');
    return;
  }
  const res = await sync(sb, { targets: 'claude', prune: true });
  assert.equal(res.ok, true, res.error);
  const byPath = Object.fromEntries(res.orphans.map((o) => [o.relPath, o]));
  for (const rel of ['GEMINI.md', '.cursor/rules/agents.mdc']) {
    assert.ok(byPath[rel], `${rel} is reported: ${JSON.stringify(res.orphans)}`);
    assert.equal(byPath[rel].reason, 'unreadable');
    assert.equal(byPath[rel].pruneAction, 'skip');
    assert.ok(byPath[rel].error);
  }
  assert.equal(fs.readFileSync(path.join(outside, 'agents.mdc'), 'utf8'), 'outside\n', 'the outside file is never touched');
  assert.ok(fs.lstatSync(path.join(sb.projectDir, 'GEMINI.md')).isSymbolicLink());
});

test('#634: a link chain to a remote share is refused by readlink, never followed', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const remote = '//hm-unreachable-host/share/AGENTS.md';
  const hop = path.join(sb.projectDir, 'hop.md');
  if (!trySymlink(remote, hop) || !trySymlink(hop, path.join(sb.projectDir, 'GEMINI.md'))) {
    t.skip('symlinks are not available on this platform');
    return;
  }
  assert.ok(trySymlink(remote, path.join(sb.projectDir, 'CLAUDE.md')));
  for (const rel of ['GEMINI.md', 'CLAUDE.md']) {
    assert.equal(assertSafeProjectPath(sb.projectDir, rel, { allowLeafSymlinkInsideRoot: false }).reason, 'remote-unc');
  }
  // Doctor neither follows nor reports a link whose chain leads to a share.
  const items = doctorItems(sb).filter((i) => i.title?.startsWith('Dangling instruction symlink'));
  assert.deepEqual(items.map((i) => path.basename(i.path)), []);
});

test('#634: Doctor prune tip keeps the recorded --source', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  fs.mkdirSync(path.join(sb.projectDir, 'docs'));
  fs.writeFileSync(path.join(sb.projectDir, 'docs', 'RULES.md'), '# R\n');
  assert.equal((await sync(sb, { sourcePath: 'docs/RULES.md', targets: 'gemini' })).ok, true);
  fs.rmSync(path.join(sb.projectDir, 'GEMINI.md'));
  const missing = doctorItems(sb).find((i) => i.key.includes('rules-sync-missing:'));
  assert.ok(missing);
  assert.match(missing.detail, /`hm rules sync --source docs\/RULES\.md --prune --targets <list>`/);
});

test('#634: a synced GEMINI.md with its managed header is not a diverged sibling of AGENTS.md', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  assert.equal((await sync(sb, { targets: 'claude,gemini,codex' })).ok, true);
  const harnesses = ['claude', 'codex', 'gemini'].map((id) => ({ id, installed: true }));
  const diverged = () => doctorItems(sb, { harnesses }).find((i) => i.key.startsWith('instruction-shadowing:diverged:'));
  assert.equal(diverged(), undefined);
  // A real edit still diverges.
  fs.appendFileSync(path.join(sb.projectDir, 'GEMINI.md'), '\n- Gemini only.\n');
  assert.ok(diverged());
});

test('#634: the dangling-link check reads Codex AGENTS.md from CODEX_HOME', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const codexHome = path.join(sb.root, 'codex-home');
  fs.mkdirSync(codexHome);
  fs.mkdirSync(path.join(sb.homeDir, '.codex'));
  const viaEnv = path.join(codexHome, 'AGENTS.md');
  if (!trySymlink(path.join(sb.root, 'gone.md'), viaEnv)) {
    t.skip('symlinks are not available on this platform');
    return;
  }
  assert.ok(trySymlink(path.join(sb.root, 'gone2.md'), path.join(sb.homeDir, '.codex', 'AGENTS.md')));
  const flagged = (env) =>
    doctorItems(sb, { env }).filter((i) => i.title === 'Dangling instruction symlink: AGENTS.md').map((i) => i.path);
  assert.deepEqual(flagged({ CODEX_HOME: codexHome }), [viaEnv]);
  assert.deepEqual(flagged({}), [path.join(sb.homeDir, '.codex', 'AGENTS.md')]);
});

test('#634: the dangling-link tip never claims `hm rules sync` repairs the link', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  fs.mkdirSync(path.join(sb.homeDir, '.claude'));
  if (!trySymlink(path.join(sb.root, 'gone.md'), path.join(sb.projectDir, 'GEMINI.md'))) {
    t.skip('symlinks are not available on this platform');
    return;
  }
  assert.ok(trySymlink(path.join(sb.root, 'gone.md'), path.join(sb.homeDir, '.claude', 'CLAUDE.md')));
  const items = doctorItems(sb).filter((i) => i.title?.startsWith('Dangling instruction symlink'));
  const ws = items.find((i) => i.harness === 'gemini');
  const home = items.find((i) => i.harness === 'claude');
  assert.match(ws.detail, /Remove it or relink it.*remove the link first, then run `hm rules sync`/);
  assert.doesNotMatch(ws.detail, /or run `hm rules sync` to regenerate/);
  assert.doesNotMatch(home.detail, /hm rules sync/, 'rules sync never manages home files');
});

test('#634: without hard-link support a prune rollback keeps the quarantine file instead of renaming back', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const file = path.join(sb.projectDir, 'GEMINI.md');
  fs.writeFileSync(file, 'managed\n');
  const res = withFsPatch(
    'linkSync',
    () => () => {
      throw Object.assign(new Error('EPERM: hard links not supported'), { code: 'EPERM' });
    },
    () =>
      withFsPatch(
        'renameSync',
        (orig) => (from, to) => {
          orig(from, to);
          if (String(to).includes('.hm-prune-')) fs.writeFileSync(to, 'managed\n- edit\n', { flag: 'r+' });
        },
        () => deleteOrphanedRulesTarget({ absPath: file, expectedHash: sha('managed\n'), ...bindParent(sb.projectDir, sb.projectDir) })
      )
  );
  assert.equal(res.code, 'CONCURRENT_MODIFICATION');
  assert.equal(fs.existsSync(file), false, 'no replacing rename back');
  assert.ok(res.quarantinePath && fs.readFileSync(res.quarantinePath, 'utf8') === 'managed\n- edit\n');
  assert.ok(res.error.includes(res.quarantinePath));
});

test('#634: a home marker or Doctor parent that links to a remote share is unknown, never followed', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  if (!trySymlink('//hm-unreachable-host/share', path.join(sb.homeDir, '.claude'))) {
    t.skip('symlinks are not available on this platform');
    return;
  }
  // The remote marker can neither detect Claude nor let --prune treat it as absent.
  assert.deepEqual(detectInstalledRulesTargetState({ homeDir: sb.homeDir }), { targetIds: [], uncertain: true });
  assert.deepEqual(
    doctorItems(sb).filter((i) => i.title?.startsWith('Dangling instruction symlink')).map((i) => i.path),
    []
  );
});

test('#634: the prune backup must hold each deleted file with its planned hash, even if it was briefly absent', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const file = path.join(sb.projectDir, 'GEMINI.md');
  fs.writeFileSync(file, 'managed\n');
  const backup = (sha256, p = file) =>
    createSyncPreMutationBackup('rules-sync', [p], { projectRoot: sb.projectDir, configDir: sb.configDir, requiredHashes: [{ path: p, sha256 }] });
  const ok = await backup(sha('managed\n'));
  assert.equal(ok.ok, true, ok.error);
  const changed = await backup(sha('other\n'));
  assert.equal(changed.code, 'BACKUP_INCOMPLETE');
  assert.match(changed.error, /GEMINI\.md \(content changed\)/);
  const absent = await backup(sha('managed\n'), path.join(sb.projectDir, 'gone.md'));
  assert.equal(absent.ok, false, 'an absent file is never silently skipped');
});

test('#634: CODEX_HOME and XDG_CONFIG_HOME count as Codex and OpenCode install markers', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const codexHome = path.join(sb.root, 'codex-home');
  const xdg = path.join(sb.root, 'xdg');
  fs.mkdirSync(codexHome);
  fs.mkdirSync(path.join(xdg, 'opencode'), { recursive: true });
  const env = { CODEX_HOME: codexHome, XDG_CONFIG_HOME: xdg };
  assert.deepEqual(detectInstalledRulesTargetState({ homeDir: sb.homeDir, env }).targetIds, ['codex', 'opencode']);
  assert.deepEqual(detectInstalledRulesTargetState({ homeDir: sb.homeDir }).targetIds, [], 'an explicit homeDir ignores the ambient env');
});

test('#634: a prune parent redirected to a remote share is refused before realpath', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const rulesDir = path.join(sb.projectDir, '.cursor', 'rules');
  fs.mkdirSync(rulesDir, { recursive: true });
  const target = path.join(rulesDir, 'agents.mdc');
  fs.writeFileSync(target, 'managed\n');
  const orphan = { absPath: target, expectedHash: sha('managed\n'), ...bindParent(rulesDir, sb.projectDir) };
  assert.equal(hasLocalParentDir(target), true);
  fs.rmSync(rulesDir, { recursive: true });
  if (!trySymlink('//hm-unreachable-host/share', rulesDir)) {
    t.skip('symlinks are not available on this platform');
    return;
  }
  assert.equal(hasLocalParentDir(target), false);
  const res = deleteOrphanedRulesTarget(orphan);
  assert.equal(res.code, 'UNSAFE_PATH');
  assert.match(res.error, /no longer a local directory/);
});

test('#634: an isolated Doctor run never reads the ambient sync baseline store', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  assert.equal((await sync(sb, { targets: 'gemini' })).ok, true);
  fs.appendFileSync(path.join(sb.projectDir, 'GEMINI.md'), '\n- edit\n');
  const prev = process.env.HM_CONFIG_DIR;
  process.env.HM_CONFIG_DIR = sb.configDir;
  try {
    const items = checkInstructionAndRulesHygiene({ cwd: sb.projectDir, homeDir: sb.homeDir, harnesses: [], env: {} }).items;
    assert.deepEqual(items.filter((i) => /rules-sync-/.test(i.key)), []);
  } finally {
    if (prev === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = prev;
  }
  assert.ok(doctorItems(sb).some((i) => i.key.includes('rules-sync-drift:')), 'an explicit baseline path still works');
});

test('#634: incomplete harness discovery is reported without --prune', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const res = await sync(sb, { installedTargetIds: ['claude'], installedScanFailed: true });
  assert.equal(res.ok, true, res.error);
  assert.match(res.warnings.join(' '), /discovery was incomplete.*gemini.*--targets <list>/);
  assert.deepEqual((await sync(sb, { installedTargetIds: ['claude'] })).warnings, []);
});

test('#634: a synced GEMINI.md over the Doctor read limit is not reported diverged', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const big = `# Rules\n\n${'- Run the tests and keep this line.\n'.repeat(18000)}`;
  fs.writeFileSync(path.join(sb.projectDir, 'AGENTS.md'), big);
  assert.equal((await sync(sb, { targets: 'claude,gemini,codex' })).ok, true);
  const harnesses = ['claude', 'codex', 'gemini'].map((id) => ({ id, installed: true }));
  assert.equal(
    doctorItems(sb, { harnesses }).find((i) => i.key.startsWith('instruction-shadowing:diverged:')),
    undefined
  );
});

test('#634: CODEX_HOME with a leading ~/ resolves like Codex for install detection and Doctor', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const codexHome = path.join(sb.homeDir, 'codex-config');
  fs.mkdirSync(codexHome);
  const env = { CODEX_HOME: '~/codex-config' };
  assert.deepEqual(detectInstalledRulesTargetState({ homeDir: sb.homeDir, env }), { targetIds: ['codex'], uncertain: false });
  const link = path.join(codexHome, 'AGENTS.md');
  if (!trySymlink(path.join(sb.root, 'gone.md'), link)) {
    t.skip('symlinks are not available on this platform');
    return;
  }
  const flagged = doctorItems(sb, { env }).filter((i) => i.title === 'Dangling instruction symlink: AGENTS.md');
  assert.deepEqual(flagged.map((i) => i.path), [link]);
});

test('#634: Antigravity home config counts as installed for GEMINI.md; an empty ~/.gemini does not', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  fs.mkdirSync(path.join(sb.homeDir, '.gemini'));
  assert.deepEqual(detectInstalledRulesTargetState({ homeDir: sb.homeDir }).targetIds, []);
  fs.mkdirSync(path.join(sb.homeDir, '.gemini', 'antigravity'));
  assert.deepEqual(detectInstalledRulesTargetState({ homeDir: sb.homeDir }).targetIds, ['gemini']);
});

test('#634: a dangling workspace AGENTS.md gets restore advice, not a sync that cannot recreate it', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  fs.rmSync(path.join(sb.projectDir, 'AGENTS.md'));
  if (!trySymlink(path.join(sb.root, 'gone.md'), path.join(sb.projectDir, 'AGENTS.md'))) {
    t.skip('symlinks are not available on this platform');
    return;
  }
  const item = doctorItems(sb).find((i) => i.title === 'Dangling instruction symlink: AGENTS.md');
  assert.match(item.detail, /canonical rules source.*cannot recreate it: restore the file or relink it/);
  assert.match(item.detail, /hm rules sync --source <path>/);
  assert.doesNotMatch(item.detail, /then run `hm rules sync`\./);
});
