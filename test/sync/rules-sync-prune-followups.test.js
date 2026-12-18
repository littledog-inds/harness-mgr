// #747: Follow-up fixes from #634 review (rules sync prune parent checks, Doctor --cwd repair
// commands, source-switch baseline retirement, large managed copy divergence + CRLF, dry-run
// blocked prune candidates on selected-target conflicts, CLAUDE_CONFIG_DIR / OPENCODE_CONFIG_DIR).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  syncRules,
  loadSyncBaselines,
  getBaselineEntry,
  scanInstalledRulesTargetIds,
  renderRulesTargetContent,
} from '../../src/sync/index.js';
import {
  detectInstalledRulesTargetState,
  findOrphanedRulesTargets,
  verifyOrphanParent,
} from '../../src/sync/rules-managed.js';
import { RULES_SYNC_TARGETS } from '../../src/sync/rules-sync.js';
import { checkInstructionAndRulesHygiene } from '../../src/doctor/instructions.js';
import { cmdRules } from '../../src/cli/ecosystem.js';
import { parseCliArgs, createCliContext } from '../../src/cli/shared.js';
import { stripAnsi } from '../../src/ansi.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '..', '..', 'bin', 'hm.js');

function makeSandbox(prefix = 'hm-rules-747-') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const projectDir = path.join(root, 'project');
  const configDir = path.join(root, 'hm-config');
  const homeDir = path.join(root, 'home');
  for (const d of [projectDir, configDir, homeDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'AGENTS.md'), '# Rules\n\n- Run the tests.\n', 'utf8');
  return { root, projectDir, configDir, homeDir };
}

function trySymlink(target, linkPath, type = 'file') {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(err?.code)) return false;
    throw err;
  }
}

function removeLink(linkPath) {
  if (process.platform === 'win32') {
    try {
      fs.rmdirSync(linkPath);
      return;
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      if (err?.code !== 'ENOTDIR' && err?.code !== 'EINVAL') throw err;
    }
  }
  fs.unlinkSync(linkPath);
}

const sync = (sb, extra = {}) => syncRules({ projectRoot: sb.projectDir, configDir: sb.configDir, ...extra });
const baselineFor = (sb, rel, dir = sb.projectDir) =>
  getBaselineEntry(loadSyncBaselines({ configDir: sb.configDir }), path.join(dir, rel));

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

async function runCmdRules(args, sb, deps) {
  const prevCfg = process.env.HM_CONFIG_DIR;
  const prevExit = process.exitCode;
  const origLog = console.log;
  const out = [];
  process.env.HM_CONFIG_DIR = sb.configDir;
  console.log = (...a) => out.push(a.join(' '));
  try {
    await cmdRules(createCliContext(parseCliArgs(['rules', 'sync', '--cwd', sb.projectDir, '--no-input', ...args])), deps);
    return {
      json: args.includes('--json') ? JSON.parse(out.join('\n')) : null,
      text: stripAnsi(out.join('\n')),
      exitCode: process.exitCode,
    };
  } finally {
    console.log = origLog;
    process.exitCode = prevExit;
    if (prevCfg === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = prevCfg;
  }
}

// ── Finding 1: Check orphan parents before commit-time file read ──────────────────────────

test('#747 item 1: commit-time prune check refuses parent redirected to a remote share during backup before reading orphan', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  assert.equal((await sync(sb, { targets: 'claude,cursor' })).ok, true);

  const rulesDir = path.join(sb.projectDir, '.cursor', 'rules');
  const orphanPath = path.join(rulesDir, 'agents.mdc');
  // Probe symlink support in a throwaway spot before patching fs.
  // Use 'dir' (not 'junction'): Windows NTFS junctions do not support UNC targets.
  const probe = path.join(sb.root, 'probe-remote-link');
  if (!trySymlink('//hm-unreachable-host/share', probe, 'dir')) {
    t.skip('symlinks are not available on this platform');
    return;
  }
  removeLink(probe);

  let baselineOpens = 0;
  let swapping = false;
  let swapped = false;
  let leafTouchedAfterSwap = false;
  const origOpen = fs.openSync;
  const origLstat = fs.lstatSync;
  fs.openSync = (p, ...rest) => {
    const s = String(p);
    if (swapped && path.basename(s) === 'agents.mdc') leafTouchedAfterSwap = true;
    // The second open of sync-baselines.json happens inside commitFailure under the commit lock,
    // AFTER the pre-mutation backup has completed.
    if (path.basename(s) === 'sync-baselines.json' && ++baselineOpens === 2 && !swapped && !swapping) {
      swapping = true;
      try {
        fs.rmSync(rulesDir, { recursive: true });
        fs.symlinkSync('//hm-unreachable-host/share', rulesDir, 'dir');
        swapped = true;
      } finally {
        swapping = false;
      }
    }
    return origOpen(p, ...rest);
  };
  fs.lstatSync = (p, ...rest) => {
    if (swapped && path.basename(String(p)) === 'agents.mdc') leafTouchedAfterSwap = true;
    return origLstat(p, ...rest);
  };
  let res;
  try {
    res = await sync(sb, { targets: 'claude', prune: true });
  } finally {
    fs.openSync = origOpen;
    fs.lstatSync = origLstat;
  }

  assert.equal(swapped, true, 'parent swap ran right after backup inside commit');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'UNSAFE_PATH');
  assert.match(res.error, /no longer a local directory/);
  assert.equal(leafTouchedAfterSwap, false, 'orphan leaf must never be stat/opened after parent redirects to share');
  assert.ok(baselineFor(sb, '.cursor/rules/agents.mdc'), 'baseline stays intact on abort');
  assert.equal(orphanPath.endsWith('agents.mdc'), true);
});

test('#747 item 1: commit-time prune check refuses missing orphan whose parent redirects to a remote share before reading orphan', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  assert.equal((await sync(sb, { targets: 'claude,cursor' })).ok, true);

  const rulesDir = path.join(sb.projectDir, '.cursor', 'rules');
  const orphanPath = path.join(rulesDir, 'agents.mdc');
  fs.rmSync(orphanPath); // missing orphan, parent dir still exists

  const probe = path.join(sb.root, 'probe-remote-missing');
  if (!trySymlink('//hm-unreachable-host/share', probe, 'dir')) {
    t.skip('symlinks are not available on this platform');
    return;
  }
  removeLink(probe);

  let baselineOpens = 0;
  let swapping = false;
  let swapped = false;
  let leafTouchedAfterSwap = false;
  const origOpen = fs.openSync;
  const origLstat = fs.lstatSync;
  fs.openSync = (p, ...rest) => {
    const s = String(p);
    if (swapped && path.basename(s) === 'agents.mdc') leafTouchedAfterSwap = true;
    if (path.basename(s) === 'sync-baselines.json' && ++baselineOpens === 2 && !swapped && !swapping) {
      swapping = true;
      try {
        fs.rmSync(rulesDir, { recursive: true });
        fs.symlinkSync('//hm-unreachable-host/share', rulesDir, 'dir');
        swapped = true;
      } finally {
        swapping = false;
      }
    }
    return origOpen(p, ...rest);
  };
  fs.lstatSync = (p, ...rest) => {
    if (swapped && path.basename(String(p)) === 'agents.mdc') leafTouchedAfterSwap = true;
    return origLstat(p, ...rest);
  };
  let res;
  try {
    res = await sync(sb, { targets: 'claude', prune: true });
  } finally {
    fs.openSync = origOpen;
    fs.lstatSync = origLstat;
  }

  assert.equal(swapped, true);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'UNSAFE_PATH');
  assert.match(res.error, /no longer a local directory/);
  assert.equal(leafTouchedAfterSwap, false, 'missing orphan must not be stat/opened after parent redirects to share');
  assert.ok(baselineFor(sb, '.cursor/rules/agents.mdc'), 'baseline stays intact on abort');
});

test('#747 item 1: missing orphan whose parent directory was also removed still drops baseline safely and rejects remote/escaping replacement', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  assert.equal((await sync(sb, { targets: 'claude,cursor' })).ok, true);
  // Remove the entire .cursor/rules directory so the parent itself is absent at plan time.
  const rulesDir = path.join(sb.projectDir, '.cursor', 'rules');
  fs.rmSync(rulesDir, { recursive: true });

  const store = loadSyncBaselines({ configDir: sb.configDir });
  const orphans = findOrphanedRulesTargets({
    store,
    projectRoot: sb.projectDir,
    knownTargets: RULES_SYNC_TARGETS,
    activeAbsPaths: [path.join(sb.projectDir, 'CLAUDE.md')],
    sourceAbsPath: path.join(sb.projectDir, 'AGENTS.md'),
  });
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].parentMissing, true);
  assert.equal(verifyOrphanParent(orphans[0]).ok, true);

  // If .cursor/rules is replaced with a link to a remote share before commit, verifyOrphanParent refuses it.
  if (trySymlink('//hm-unreachable-host/share', rulesDir, 'dir')) {
    const blocked = verifyOrphanParent(orphans[0]);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'UNSAFE_PATH');
    assert.match(blocked.error, /no longer a local directory/);
    removeLink(rulesDir);
  }

  // If .cursor/rules is replaced with a link escaping outside the project, verifyOrphanParent refuses it.
  const outside = path.join(sb.root, 'outside');
  fs.mkdirSync(outside);
  if (trySymlink(outside, rulesDir, 'junction')) {
    const escaped = verifyOrphanParent(orphans[0]);
    assert.equal(escaped.ok, false);
    assert.equal(escaped.code, 'UNSAFE_PATH');
    removeLink(rulesDir);
  }

  // When nothing tampered with the missing parent, real --prune drops the baseline cleanly.
  const pruned = await sync(sb, { targets: 'claude', prune: true });
  assert.equal(pruned.ok, true, pruned.error);
  assert.deepEqual(pruned.orphans.map((o) => [o.relPath, o.appliedAction]), [
    ['.cursor/rules/agents.mdc', 'dropped-baseline'],
  ]);
  assert.equal(baselineFor(sb, '.cursor/rules/agents.mdc'), null);
});

test('#747 item 1: missing orphan whose parent folder is deleted mid-run still allows baseline-only drop', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  assert.equal((await sync(sb, { targets: 'claude,cursor' })).ok, true);
  const rulesDir = path.join(sb.projectDir, '.cursor', 'rules');
  fs.rmSync(path.join(rulesDir, 'agents.mdc')); // file gone, parent still exists at plan time

  const store = loadSyncBaselines({ configDir: sb.configDir });
  const orphans = findOrphanedRulesTargets({
    store,
    projectRoot: sb.projectDir,
    knownTargets: RULES_SYNC_TARGETS,
    activeAbsPaths: [path.join(sb.projectDir, 'CLAUDE.md')],
    sourceAbsPath: path.join(sb.projectDir, 'AGENTS.md'),
  });
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].parentMissing, false);
  assert.equal(orphans[0].pruneAction, 'drop-baseline');
  fs.rmSync(rulesDir, { recursive: true });
  assert.equal(verifyOrphanParent(orphans[0]).ok, true);
});

// ── Finding 2: Use inspected workspace in Doctor repair commands ──────────────────────────

test('#747 item 2: Doctor repair commands include shell-safe --cwd for a non-current workspace', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const otherDir = path.join(sb.root, 'other');
  fs.mkdirSync(otherDir, { recursive: true });
  fs.writeFileSync(path.join(otherDir, 'AGENTS.md'), '# Other rules\n\n- Keep tests green.\n', 'utf8');

  assert.equal(
    (await syncRules({ projectRoot: otherDir, configDir: sb.configDir, targets: 'gemini,cursor,copilot' })).ok,
    true
  );
  fs.appendFileSync(path.join(otherDir, 'GEMINI.md'), '\n- Local edit.\n');
  fs.rmSync(path.join(otherDir, '.cursor', 'rules', 'agents.mdc'));
  fs.appendFileSync(path.join(otherDir, 'AGENTS.md'), '\n- Canonical update.\n');

  const items = checkInstructionAndRulesHygiene({
    cwd: otherDir,
    processCwd: sb.projectDir,
    homeDir: sb.homeDir,
    harnesses: [],
    syncBaselinesPath: path.join(sb.configDir, 'sync-baselines.json'),
    env: {},
  }).items;

  const drift = items.find((i) => i.key.includes('rules-sync-drift:'));
  const missing = items.find((i) => i.key.includes('rules-sync-missing:'));
  const stale = items.find((i) => i.key.includes('rules-sync-stale:'));
  assert.ok(drift && missing && stale, JSON.stringify(items.map((i) => i.key)));

  const expectedCwdArg = /^[A-Za-z0-9._/-]+$/.test(otherDir) ? otherDir : '../other';
  const esc = expectedCwdArg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(drift.detail, new RegExp(`\`hm rules sync --cwd ${esc} --targets gemini --dry-run\``));
  assert.match(drift.detail, new RegExp(`\`hm rules sync --cwd ${esc} --targets gemini --on-drift pull\``));
  assert.match(drift.detail, new RegExp(`\`hm rules sync --cwd ${esc} --targets gemini --on-drift overwrite\``));
  assert.match(missing.detail, new RegExp(`\`hm rules sync --cwd ${esc} --targets cursor\``));
  assert.match(missing.detail, new RegExp(`\`hm rules sync --cwd ${esc} --prune --targets <list>\``));
  assert.match(stale.detail, new RegExp(`\`hm rules sync --cwd ${esc} --targets copilot\``));

  // When inspecting the current workspace, --cwd is omitted.
  const sameCwdItems = checkInstructionAndRulesHygiene({
    cwd: otherDir,
    processCwd: otherDir,
    homeDir: sb.homeDir,
    harnesses: [],
    syncBaselinesPath: path.join(sb.configDir, 'sync-baselines.json'),
    env: {},
  }).items;
  const sameDrift = sameCwdItems.find((i) => i.key.includes('rules-sync-drift:'));
  assert.doesNotMatch(sameDrift.detail, /--cwd/);
  assert.match(sameDrift.detail, /`hm rules sync --targets gemini --on-drift pull`/);
});

test('#747 item 2: Doctor repair commands use a <dir> placeholder when non-current workspace path is not shell-safe', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const unsafeDir = path.join(sb.root, 'my other repo');
  fs.mkdirSync(unsafeDir, { recursive: true });
  fs.writeFileSync(path.join(unsafeDir, 'AGENTS.md'), '# Space repo\n', 'utf8');
  assert.equal((await syncRules({ projectRoot: unsafeDir, configDir: sb.configDir, targets: 'gemini' })).ok, true);
  fs.appendFileSync(path.join(unsafeDir, 'GEMINI.md'), '\n- Local edit.\n');

  const items = checkInstructionAndRulesHygiene({
    cwd: unsafeDir,
    processCwd: sb.projectDir,
    homeDir: sb.homeDir,
    harnesses: [],
    syncBaselinesPath: path.join(sb.configDir, 'sync-baselines.json'),
    env: {},
  }).items;

  const drift = items.find((i) => i.key.includes('rules-sync-drift:'));
  assert.ok(drift);
  assert.match(drift.detail, /`hm rules sync --cwd <dir> --targets gemini --on-drift pull`/);
  assert.match(drift.detail, /<dir> is the inspected workspace, shown unquoted; quote it for your shell:/);
  assert.ok(drift.detail.includes(unsafeDir), 'shows the real path as unquoted data');
  assert.doesNotMatch(drift.detail, /--cwd ".*my other repo"/, 'never emits pre-quoted shell args');
});

test('#747 item 2: CLI `hm doctor --cwd ../other` includes --cwd in managed rules drift repair commands', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const otherDir = path.join(sb.root, 'other');
  fs.mkdirSync(otherDir, { recursive: true });
  fs.writeFileSync(path.join(otherDir, 'AGENTS.md'), '# Other\n\n- Rule one.\n', 'utf8');

  const env = { ...process.env, HM_CONFIG_DIR: sb.configDir, HOME: sb.homeDir, USERPROFILE: sb.homeDir, NO_COLOR: '1' };
  const s = spawnSync(process.execPath, [BIN_PATH, 'rules', 'sync', '--cwd', otherDir, '--targets', 'gemini', '--no-input'], {
    cwd: sb.projectDir,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    env,
  });
  assert.equal(s.status, 0, s.stderr);
  fs.appendFileSync(path.join(otherDir, 'GEMINI.md'), '\n- Edited in other.\n');

  const doc = spawnSync(process.execPath, [BIN_PATH, 'doctor', '--cwd', '../other', '--json'], {
    cwd: sb.projectDir,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    env,
  });
  assert.ok(doc.status === 0 || doc.status === 1, doc.stderr);
  const parsed = JSON.parse(doc.stdout);
  const items = Array.isArray(parsed.items) ? parsed.items : Array.isArray(parsed.diagnostics?.items) ? parsed.diagnostics.items : [];
  const drift = items.find((i) => typeof i.key === 'string' && i.key.includes('rules-sync-drift:'));
  assert.ok(drift, `expected rules-sync-drift item in: ${JSON.stringify(items.map((i) => i.key))}`);
  const expectedCwdArg = /^[A-Za-z0-9._/-]+$/.test(otherDir) ? otherDir : '../other';
  const esc = expectedCwdArg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(drift.detail, new RegExp(`\`hm rules sync --cwd ${esc} --targets gemini --on-drift pull\``));
});

// ── Finding 3: Retire target baseline when its file becomes the source ────────────────────

test('#747 item 3: switching --source to a former target retires its baseline so Doctor reports no drift after edits', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  fs.writeFileSync(path.join(sb.projectDir, 'RULES.md'), '# Canonical from RULES\n\n- Rule A.\n', 'utf8');
  fs.rmSync(path.join(sb.projectDir, 'AGENTS.md'));

  // Step 1: Sync RULES.md -> AGENTS.md (codex) and CLAUDE.md (claude).
  assert.equal((await sync(sb, { sourcePath: 'RULES.md', targets: 'codex,claude' })).ok, true);
  assert.ok(baselineFor(sb, 'AGENTS.md'), 'AGENTS.md starts with a target baseline from RULES.md');

  // Step 2: Dry-run source switch must NOT retire the baseline yet.
  assert.equal((await sync(sb, { sourcePath: 'AGENTS.md', targets: 'claude', dryRun: true })).ok, true);
  assert.ok(baselineFor(sb, 'AGENTS.md'), 'dry-run never modifies baselines');

  // Step 3: Commit the source switch to AGENTS.md (even without --prune).
  const switched = await sync(sb, { sourcePath: 'AGENTS.md', targets: 'claude' });
  assert.equal(switched.ok, true, switched.error);
  assert.deepEqual(switched.orphans, []);
  assert.equal(baselineFor(sb, 'AGENTS.md'), null, 'obsolete target baseline for AGENTS.md is retired');
  assert.ok(fs.existsSync(path.join(sb.projectDir, 'AGENTS.md')), 'AGENTS.md itself is preserved');

  // Step 4: Edit AGENTS.md as the new canonical source — Doctor must NOT report target drift.
  fs.appendFileSync(path.join(sb.projectDir, 'AGENTS.md'), '\n- Canonical edit after switch.\n');
  const ruleItems = doctorItems(sb).filter((i) => /rules-sync-/.test(i.key));
  assert.deepEqual(ruleItems, [], `expected no target drift after source switch, got: ${JSON.stringify(ruleItems)}`);
});

test('#747 item 3: switching --source to a former target retires its baseline even when no target file needs writing', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  fs.writeFileSync(path.join(sb.projectDir, 'RULES.md'), '# Canonical\n', 'utf8');
  fs.rmSync(path.join(sb.projectDir, 'AGENTS.md'));

  assert.equal((await sync(sb, { sourcePath: 'RULES.md', targets: 'codex' })).ok, true);
  assert.ok(baselineFor(sb, 'AGENTS.md'));

  // Only codex is selected (which is AGENTS.md itself -> skipped-source, writeQueue empty).
  const switched = await sync(sb, { sourcePath: 'AGENTS.md', targets: 'codex' });
  assert.equal(switched.ok, true, switched.error);
  assert.equal(baselineFor(sb, 'AGENTS.md'), null, 'baseline is retired even with zero writes');
  fs.appendFileSync(path.join(sb.projectDir, 'AGENTS.md'), '\n- Edit.\n');
  assert.deepEqual(doctorItems(sb).filter((i) => /rules-sync-/.test(i.key)), []);
});

// ── Finding 4 & Finding 6: Large managed copies divergence & CRLF header ──────────────────

test('#747 item 4: truncated managed copy whose visible body prefix differs from AGENTS.md is reported diverged; matching prefix is not', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const harnesses = ['claude', 'codex', 'gemini'].map((id) => ({ id, installed: true }));
  const line = '- Keep all rules consistent across harnesses.\n';
  const bigBody = `# Rules\n\n${line.repeat(14000)}`; // > 512 KiB Doctor read cap
  fs.writeFileSync(path.join(sb.projectDir, 'AGENTS.md'), bigBody, 'utf8');
  fs.writeFileSync(path.join(sb.projectDir, 'CLAUDE.md'), '<!-- hm-managed: source=AGENTS.md -->\n@AGENTS.md\n', 'utf8');

  // Matching managed copy (no local baselines, simulating a fresh checkout).
  const matchingGemini = renderRulesTargetContent({ format: 'managed-copy' }, bigBody, 'AGENTS.md');
  fs.writeFileSync(path.join(sb.projectDir, 'GEMINI.md'), matchingGemini, 'utf8');
  const findDiverged = () =>
    doctorItems(sb, { harnesses }).find((i) => i.key.startsWith('instruction-shadowing:diverged:'));
  assert.equal(findDiverged(), undefined, 'matching truncated managed copy is not diverged');

  // Matching prefix for the first 512 KiB, differing only past the read cap -> still not reported.
  fs.writeFileSync(path.join(sb.projectDir, 'GEMINI.md'), `${matchingGemini}\n- Trailing edit past 512 KiB.\n`, 'utf8');
  assert.equal(findDiverged(), undefined, 'matching visible prefix is still not reported');

  // Differing visible body prefix -> MUST be reported diverged even without local baselines.
  const divergedGemini = `<!-- hm-managed: source=AGENTS.md -->\n\n# Diverged Gemini Rules\n\n${line.repeat(14000)}`;
  fs.writeFileSync(path.join(sb.projectDir, 'GEMINI.md'), divergedGemini, 'utf8');
  const item = findDiverged();
  assert.ok(item, 'truncated managed copy with differing body prefix must be reported diverged');
  assert.match(item.title, /GEMINI\.md/);
  assert.match(item.title, /AGENTS\.md/);

  // Short AGENTS.md alongside a huge managed GEMINI.md that starts with AGENTS.md plus extra text -> diverged.
  fs.writeFileSync(path.join(sb.projectDir, 'AGENTS.md'), '# Rules\n\n- Short canonical.\n', 'utf8');
  fs.writeFileSync(
    path.join(sb.projectDir, 'GEMINI.md'),
    `<!-- hm-managed: source=AGENTS.md -->\n\n# Rules\n\n- Short canonical.\n${line.repeat(14000)}`,
    'utf8'
  );
  assert.ok(findDiverged(), 'truncated managed copy longer than full AGENTS.md is reported diverged');

  // A truncated managed GEMINI.md must NOT hide tail divergence between two unmanaged large siblings (AGENTS.md vs CLAUDE.md).
  fs.writeFileSync(path.join(sb.projectDir, 'AGENTS.md'), `${bigBody}\n- Agents tail.\n`, 'utf8');
  fs.writeFileSync(path.join(sb.projectDir, 'CLAUDE.md'), `${bigBody}\n- Claude tail.\n`, 'utf8');
  fs.writeFileSync(path.join(sb.projectDir, 'GEMINI.md'), matchingGemini, 'utf8');
  const tailDiv = findDiverged();
  assert.ok(tailDiv, 'managed copy prefix match must not hide hash divergence between unmanaged AGENTS.md and CLAUDE.md');
  assert.match(tailDiv.title, /CLAUDE\.md/);
  assert.match(tailDiv.title, /AGENTS\.md/);
});

test('#747 item 6: truncated managed GEMINI.md with CRLF line endings is recognized and compared cleanly', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const harnesses = ['claude', 'codex', 'gemini'].map((id) => ({ id, installed: true }));
  const line = '- Keep CRLF and LF managed instruction files aligned.\n';
  const bigBody = `# Rules\n\n${line.repeat(12000)}`; // > 512 KiB
  fs.writeFileSync(path.join(sb.projectDir, 'AGENTS.md'), bigBody, 'utf8');
  fs.writeFileSync(path.join(sb.projectDir, 'CLAUDE.md'), '<!-- hm-managed: source=AGENTS.md -->\r\n@AGENTS.md\r\n', 'utf8');

  // CRLF managed copy (with optional BOM) matching AGENTS.md -> NOT diverged.
  const crlfMatching = `\uFEFF<!-- hm-managed: source=AGENTS.md -->\r\n\r\n${bigBody.replace(/\n/g, '\r\n')}`;
  fs.writeFileSync(path.join(sb.projectDir, 'GEMINI.md'), crlfMatching, 'utf8');
  const findDiverged = () =>
    doctorItems(sb, { harnesses }).find((i) => i.key.startsWith('instruction-shadowing:diverged:'));
  assert.equal(findDiverged(), undefined, 'CRLF truncated managed GEMINI.md matching AGENTS.md must not diverge');

  // CRLF managed copy with differing visible body -> IS diverged.
  const crlfDiverged = `<!-- hm-managed: source=AGENTS.md -->\r\n\r\n# Different Rules\r\n\r\n${line.repeat(12000).replace(/\n/g, '\r\n')}`;
  fs.writeFileSync(path.join(sb.projectDir, 'GEMINI.md'), crlfDiverged, 'utf8');
  assert.ok(findDiverged(), 'CRLF truncated managed GEMINI.md with differing body must diverge');
});

// ── Finding 5: Mark prune candidates blocked when a selected target conflicts ─────────────

test('#747 item 5: --dry-run --no-input marks prune candidates blocked when a selected target has a drift conflict', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  assert.equal((await sync(sb, { targets: 'claude,gemini,copilot' })).ok, true);

  // Edit the selected target (CLAUDE.md), leave GEMINI.md unmodified, and delete copilot-instructions.md.
  fs.appendFileSync(path.join(sb.projectDir, 'CLAUDE.md'), '\n- Local Claude edit.\n');
  fs.rmSync(path.join(sb.projectDir, '.github', 'copilot-instructions.md'));

  // Dry-run with --no-input and no --on-drift: orphans must be `blocked`, NOT `would-delete`/`would-drop-baseline`.
  const dry = await sync(sb, { targets: 'claude', prune: true, dryRun: true, noInput: true });
  assert.equal(dry.ok, true, dry.error);
  assert.equal(dry.conflicts.length, 1);
  assert.deepEqual(dry.orphans.map((o) => [o.relPath, o.pruneAction, o.appliedAction]), [
    ['GEMINI.md', 'delete', 'blocked'],
    ['.github/copilot-instructions.md', 'drop-baseline', 'blocked'],
  ]);
  assert.match(dry.warnings.join(' '), /stops before pruning anything until drift in CLAUDE\.md is resolved/);

  // Interactive dry-run (resolveDrift provided, noInput false) still marks orphans blocked with interactive wording.
  const interactiveDry = await sync(sb, {
    targets: 'claude',
    prune: true,
    dryRun: true,
    noInput: false,
    resolveDrift: async () => 'keep-local',
  });
  assert.equal(interactiveDry.ok, true, interactiveDry.error);
  assert.deepEqual(interactiveDry.orphans.map((o) => o.appliedAction), ['blocked', 'blocked']);
  assert.match(interactiveDry.warnings.join(' '), /waits until drift in CLAUDE\.md is resolved interactively/);

  // CLI human output also prints [blocked] instead of [would-delete].
  const cliDry = await runCmdRules(['--targets', 'claude', '--prune', '--dry-run'], sb);
  assert.match(cliDry.text, /\[blocked\] GEMINI\.md/);
  assert.doesNotMatch(cliDry.text, /\[would-delete\] GEMINI\.md/);

  // Real run agrees: fails with DRIFT_CONFLICT and deletes nothing.
  const real = await sync(sb, { targets: 'claude', prune: true, noInput: true });
  assert.equal(real.ok, false);
  assert.equal(real.code, 'DRIFT_CONFLICT');
  assert.ok(fs.existsSync(path.join(sb.projectDir, 'GEMINI.md')));
  assert.ok(baselineFor(sb, 'GEMINI.md'));
  assert.ok(baselineFor(sb, '.github/copilot-instructions.md'));

  // Once --on-drift is provided, dry-run shows would-delete / would-drop-baseline again.
  const resolvedDry = await sync(sb, {
    targets: 'claude',
    prune: true,
    dryRun: true,
    noInput: true,
    onDrift: 'keep-local',
  });
  assert.equal(resolvedDry.ok, true, resolvedDry.error);
  assert.deepEqual(resolvedDry.orphans.map((o) => [o.relPath, o.appliedAction]), [
    ['GEMINI.md', 'would-delete'],
    ['.github/copilot-instructions.md', 'would-drop-baseline'],
  ]);
});

// ── Finding 7: Check CLAUDE_CONFIG_DIR and OPENCODE_CONFIG_DIR in rules-target detection ──

test('#747 item 7: CLAUDE_CONFIG_DIR and OPENCODE_CONFIG_DIR count as install markers for default rules sync', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const customClaude = path.join(sb.root, 'custom-claude');
  const customOpencode = path.join(sb.root, 'custom-opencode');
  fs.mkdirSync(customClaude);
  fs.mkdirSync(customOpencode);

  // Absolute paths
  assert.deepEqual(
    detectInstalledRulesTargetState({
      homeDir: sb.homeDir,
      env: { CLAUDE_CONFIG_DIR: customClaude, OPENCODE_CONFIG_DIR: customOpencode },
    }),
    { targetIds: ['claude', 'opencode'], uncertain: false }
  );

  // Leading ~/ expansion against homeDir
  const tildeClaude = path.join(sb.homeDir, 'alt-claude');
  const tildeOpencode = path.join(sb.homeDir, 'alt-opencode');
  fs.mkdirSync(tildeClaude);
  fs.mkdirSync(tildeOpencode);
  assert.deepEqual(
    detectInstalledRulesTargetState({
      homeDir: sb.homeDir,
      env: { CLAUDE_CONFIG_DIR: '~/alt-claude', OPENCODE_CONFIG_DIR: '~/alt-opencode' },
    }),
    { targetIds: ['claude', 'opencode'], uncertain: false }
  );

  // OPENCODE_CONFIG_DIR works even when XDG_CONFIG_HOME is also set without an opencode subdir.
  const emptyXdg = path.join(sb.root, 'empty-xdg');
  fs.mkdirSync(emptyXdg);
  assert.deepEqual(
    detectInstalledRulesTargetState({
      homeDir: sb.homeDir,
      env: { XDG_CONFIG_HOME: emptyXdg, OPENCODE_CONFIG_DIR: customOpencode },
    }),
    { targetIds: ['opencode'], uncertain: false }
  );

  // Relative paths are ignored (never probe CWD).
  assert.deepEqual(
    detectInstalledRulesTargetState({
      homeDir: sb.homeDir,
      env: { CLAUDE_CONFIG_DIR: 'relative/claude', OPENCODE_CONFIG_DIR: 'relative/opencode' },
    }),
    { targetIds: [], uncertain: false }
  );

  // Remote UNC override is refused safely (uncertain: true, never contacts host).
  assert.deepEqual(
    detectInstalledRulesTargetState({
      homeDir: sb.homeDir,
      env: { CLAUDE_CONFIG_DIR: '//hm-unreachable-host/share' },
    }),
    { targetIds: [], uncertain: true }
  );

  // scanInstalledRulesTargetIds forwards env when no CLI binary is found by the scanner.
  const scanned = await scanInstalledRulesTargetIds({
    homeDir: sb.homeDir,
    env: { CLAUDE_CONFIG_DIR: customClaude, OPENCODE_CONFIG_DIR: customOpencode },
    config: {},
    scan: async () => ({ harnesses: [] }),
  });
  assert.deepEqual(scanned, { targetIds: ['claude', 'opencode'], scanFailed: false });
});
