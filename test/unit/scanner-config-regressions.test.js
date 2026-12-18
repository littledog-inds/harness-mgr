// Regression tests for #441/#442 (u on utilities without an update command), #433 (Doctor diff
// symlink-target redaction), and #429 (--source inside a symlinked project root).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { stripAnsi } from '../../src/ansi.js';
import { redactDoctorText } from '../../src/doctor-tier3.js';
import { assertSafeProjectPath, syncRules } from '../../src/sync/index.js';
import { createInstallActions } from '../../src/tui/actions/install.js';
import { createPreviewActions } from '../../src/tui/actions/preview.js';
import { describeUpdateUnavailable, handleInstalledTabKeypress } from '../../src/tui/keypress/installed-tab.js';
import { renderDiffModal } from '../../src/tui/modals.js';
import { rmTemp } from '../helpers/rm-temp.js';

function makeTmp(t, prefix) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmTemp(root));
  return root;
}

/** Create a symlink, or skip the test where the platform refuses (Windows without Developer Mode). */
function symlinkOrSkip(t, target, linkPath, type) {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES') {
      t.skip(`symlink creation not permitted: ${err.code}`);
      return false;
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------
// #441 / #442
// ---------------------------------------------------------------------------------------------

function makeKeypressCtx(item) {
  const calls = { modal: [], update: 0, repair: 0, render: 0, batch: 0 };
  const state = { tabFilter: {}, batchSelected: new Set(), statusMessage: '' };
  const ctx = {
    state,
    services: {
      updateHostHarness: async () => {
        calls.update += 1;
        return { ok: false, skipped: true };
      },
      repairHostHarness: async () => {
        calls.repair += 1;
        return { ok: true };
      },
    },
    core: {
      setNotice: () => {},
      getActiveItem: () => item,
      render: () => {
        calls.render += 1;
      },
      runInModal: async (title, fn) => {
        calls.modal.push(title);
        return fn(() => {}, new AbortController().signal);
      },
    },
    actions: {
      confirmBatchUpdateInstalled: () => {
        calls.batch += 1;
      },
    },
  };
  return { ctx, state, calls };
}

const utility = (over) => ({
  itemKind: 'utility',
  kind: 'utility',
  installed: true,
  health: 'ok',
  updateAction: null,
  updateWithheldReason: null,
  updateGuidance: null,
  ...over,
});

test('#441 u on a bundled (Pi) / bundled (Hermes) utility shows guidance and opens no modal', async () => {
  const cases = [
    utility({
      id: 'fd',
      name: 'fd',
      source: 'bundled (Pi)',
      bundledByHarnessName: 'Pi',
      updateWithheldReason: 'Bundled with Pi — update Pi or install a standalone copy.',
    }),
    utility({
      id: 'uv',
      name: 'uv',
      source: 'bundled (Hermes)',
      bundledByHarnessName: 'Hermes',
      updateWithheldReason: 'Bundled with Hermes — update Hermes or install a standalone copy.',
    }),
  ];
  for (const item of cases) {
    const { ctx, state, calls } = makeKeypressCtx(item);
    assert.equal(await handleInstalledTabKeypress(ctx, 'u', {}), true);
    assert.deepEqual(calls.modal, [], `${item.name}: no modal`);
    assert.equal(calls.update, 0, `${item.name}: updateHostHarness not called`);
    assert.equal(calls.render, 1, `${item.name}: rendered once`);
    assert.ok(state.statusMessage.includes(item.updateWithheldReason), state.statusMessage);
    assert.match(state.statusMessage, new RegExp(`^${item.name}: `));
    assert.match(state.statusMessage, /Press \[Enter\] for actions\.$/);
    assert.doesNotMatch(state.statusMessage, /No automated update command available/);
  }
});

test('#441 u on an osPackageManager utility surfaces the update command; manual tools get a fallback', async () => {
  const withheld = utility({
    id: 'ripgrep',
    name: 'ripgrep',
    source: 'apt',
    osPackageManager: 'apt',
    osPackageName: 'ripgrep',
    updateGuidance: 'sudo apt install --only-upgrade ripgrep',
    updateWithheldReason: 'Managed by apt (package ripgrep) — update with `sudo apt install --only-upgrade ripgrep`.',
  });
  let run = makeKeypressCtx(withheld);
  await handleInstalledTabKeypress(run.ctx, 'u', {});
  assert.deepEqual(run.calls.modal, []);
  assert.ok(run.state.statusMessage.includes(withheld.updateWithheldReason));

  // Guidance only (no withheld reason): the command itself is shown.
  const guidanceOnly = utility({ id: 'jq', name: 'jq', source: 'brew', osPackageManager: 'brew', updateGuidance: 'brew upgrade jq' });
  run = makeKeypressCtx(guidanceOnly);
  await handleInstalledTabKeypress(run.ctx, 'u', {});
  assert.deepEqual(run.calls.modal, []);
  assert.equal(run.state.statusMessage, 'jq: Update with `brew upgrade jq`. Press [Enter] for actions.');

  // Manual user-bin / PATH tool with neither field.
  run = makeKeypressCtx(utility({ id: 'tool', name: 'tool', source: 'user-bin' }));
  await handleInstalledTabKeypress(run.ctx, 'u', {});
  assert.deepEqual(run.calls.modal, []);
  assert.equal(run.state.statusMessage, 'tool: No automatic update command (user-bin). Press [Enter] for actions.');

  assert.match(describeUpdateUnavailable({ name: 'x', bundledByHarnessId: 'pi' }), /Bundled with pi/);

  // Harnesses keep manual guidance in updateAction.label / .note with cmd: null.
  const harness = { id: 'opencode', name: 'OpenCode', itemKind: 'cli', installed: true, health: 'ok', source: 'npm-global' };
  run = makeKeypressCtx({ ...harness, updateAction: { cmd: null, label: 'Run `brew upgrade` manually' } });
  await handleInstalledTabKeypress(run.ctx, 'u', {});
  assert.deepEqual(run.calls.modal, []);
  assert.equal(run.state.statusMessage, 'OpenCode: Run `brew upgrade` manually. Press [Enter] for actions.');
  assert.equal(
    describeUpdateUnavailable({ ...harness, updateAction: { cmd: null, label: 'Auto-updates via Cursor app', note: 'No CLI updater.' } }),
    'OpenCode: Auto-updates via Cursor app. No CLI updater. Press [Enter] for actions.'
  );
  assert.match(describeUpdateUnavailable({ name: 'x', updateWithheldReason: '  ', updateGuidance: ' ' }), /managed externally/);
});

test('#441 u still runs the update modal with a command, and the repair modal for needs-repair', async () => {
  const updatable = utility({ id: 'rg', name: 'rg', updateAction: { cmd: 'npm', args: ['i', '-g', 'rg'], label: 'npm i -g rg' } });
  let run = makeKeypressCtx(updatable);
  await handleInstalledTabKeypress(run.ctx, 'u', {});
  assert.deepEqual(run.calls.modal, ['Updating rg']);
  assert.equal(run.calls.update, 1);

  const broken = utility({ id: 'fd', name: 'fd', health: 'needs-repair', repairAction: { cmd: 'npm', label: 'repair' } });
  run = makeKeypressCtx(broken);
  await handleInstalledTabKeypress(run.ctx, 'u', {});
  assert.deepEqual(run.calls.modal, ['Repairing fd']);
  assert.equal(run.calls.repair, 1);
  assert.equal(run.calls.update, 0);
});

test('#441 batch update skips items with no runnable command', () => {
  const mk = () => {
    const state = { statusMessage: '', confirm: null, batchSelected: new Set() };
    let renders = 0;
    const actions = createInstallActions({
      state,
      runtime: {},
      services: {},
      core: { setNotice: () => {}, render: () => (renders += 1), runInModal: async () => {} },
      actions: {},
    });
    return { state, actions, renders: () => renders };
  };
  const runnable = utility({ id: 'rg', name: 'rg', updateAction: { cmd: 'npm', label: 'npm i -g rg' } });
  const bundled = utility({ id: 'fd', name: 'fd', repairAction: { cmd: 'npm', label: 'repair' } }); // health ok: repair does not apply

  const mixed = mk();
  mixed.actions.confirmBatchUpdateInstalled([runnable, bundled]);
  assert.equal(mixed.state.confirm.title, 'Update Selected (1)');
  const text = stripAnsi(mixed.state.confirm.lines.join('\n'));
  assert.match(text, /1\. rg/);
  assert.doesNotMatch(text, /2\. /);
  assert.match(text, /Skipped 1 item\(s\) with no automatic update command\./);

  const none = mk();
  none.actions.confirmBatchUpdateInstalled([bundled]);
  assert.equal(none.state.confirm, null, 'no confirm dialog when nothing is runnable');
  assert.match(none.state.statusMessage, /No selected item has an automatic update command/);
  assert.equal(none.renders(), 1);
});

// ---------------------------------------------------------------------------------------------
// #433
// ---------------------------------------------------------------------------------------------

function previewActions() {
  return createPreviewActions({
    state: {},
    runtime: {},
    services: {},
    core: { setNotice: () => {}, render: () => {} },
    actions: {},
  });
}

for (const homeParts of [['Users', 'janedoe'], ['home', 'janedoe']]) {
  test(`#433 Doctor diff redacts a symlink target under /${homeParts.join('/')}`, (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX /Users and /home symlink path test runs on POSIX; Windows C:\\Users\\<name> covered below');
      return;
    }
    const root = makeTmp(t, 'hm-433-');
    // The real copy lives under a personal-home-shaped path; the scanned copy is a linked skill folder.
    const realDir = path.join(root, ...homeParts, 'skills', 'demo');
    const otherDir = path.join(root, 'proj', 'skills', 'demo');
    const linkParent = path.join(root, 'linked');
    fs.mkdirSync(realDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });
    fs.mkdirSync(linkParent, { recursive: true });
    fs.writeFileSync(path.join(realDir, 'SKILL.md'), 'same\n');
    fs.writeFileSync(path.join(otherDir, 'SKILL.md'), 'same\n');
    const linkDir = path.join(linkParent, 'demo');
    if (!symlinkOrSkip(t, realDir, linkDir, 'dir')) return;

    const item = {
      name: 'demo',
      kind: 'rule',
      paths: [path.join(otherDir, 'SKILL.md'), path.join(linkDir, 'SKILL.md')],
    };
    const { buildDiffModalForItem } = previewActions();

    // Non-Doctor previews are unchanged: the raw target is kept.
    const plain = buildDiffModalForItem(item);
    assert.equal(plain.pairs[0].leftSymlinkTarget, null);
    assert.ok(plain.pairs[0].rightSymlinkTarget.includes('janedoe'), 'fixture resolves through the home-shaped dir');

    const dm = buildDiffModalForItem({ ...item, doctorRedact: true });
    const target = dm.pairs[0].rightSymlinkTarget;
    assert.equal(typeof target, 'string');
    assert.ok(!target.includes('janedoe'), `target is redacted: ${target}`);
    assert.ok(target.includes('~'), `home is replaced with ~: ${target}`);
    assert.match(target, /skills[\\/]demo[\\/]SKILL\.md$/, 'the non-personal tail stays readable');

    const rendered = stripAnsi(renderDiffModal(dm, 160, 20).join('\n'));
    assert.match(rendered, /->/, 'the identical-file callout still shows the target');
    assert.ok(!rendered.includes('janedoe'), 'rendered Doctor diff has no personal home name');
  });
}

test('#433 the Doctor redactor used for symlink targets covers C:\\Users\\<name>', (t) => {
  for (const p of ['C:\\Users\\janedoe\\skills\\demo\\SKILL.md', 'C:/Users/janedoe/skills/demo/SKILL.md']) {
    const out = redactDoctorText(p);
    assert.ok(!out.includes('janedoe'), out);
    assert.match(out, /^~\/skills/);
  }
  // On Windows, also verify end-to-end Doctor diff modal redacts the real host C:\Users\<user> symlink/junction target.
  if (process.platform === 'win32') {
    const home = os.homedir();
    const homeUser = path.basename(home);
    const root = makeTmp(t, 'hm-433-win-');
    if (root.toLowerCase().startsWith(home.toLowerCase()) && homeUser) {
      const realDir = path.join(root, 'skills', 'demo');
      const otherDir = path.join(root, 'proj', 'skills', 'demo');
      const linkParent = path.join(root, 'linked');
      fs.mkdirSync(realDir, { recursive: true });
      fs.mkdirSync(otherDir, { recursive: true });
      fs.mkdirSync(linkParent, { recursive: true });
      fs.writeFileSync(path.join(realDir, 'SKILL.md'), 'same\n');
      fs.writeFileSync(path.join(otherDir, 'SKILL.md'), 'same\n');
      const linkDir = path.join(linkParent, 'demo');
      if (symlinkOrSkip(t, realDir, linkDir, 'junction')) {
        const item = {
          name: 'demo',
          kind: 'rule',
          paths: [path.join(otherDir, 'SKILL.md'), path.join(linkDir, 'SKILL.md')],
        };
        const { buildDiffModalForItem } = previewActions();
        const dm = buildDiffModalForItem({ ...item, doctorRedact: true });
        const target = dm.pairs[0].rightSymlinkTarget;
        assert.equal(typeof target, 'string');
        assert.ok(target.includes('~'), `Windows home is replaced with ~: ${target}`);
        assert.ok(!target.toLowerCase().includes(homeUser.toLowerCase()), `username not in target: ${target}`);
      }
    } else {
      t.skip('temp dir is not under user home; skipping Windows home-redaction E2E');
    }
  }
});

// ---------------------------------------------------------------------------------------------
// #429
// ---------------------------------------------------------------------------------------------

function symlinkedProject(t) {
  const root = makeTmp(t, 'hm-429-');
  const realProject = path.join(root, 'real', 'project');
  const linkProject = path.join(root, 'link-project');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(path.join(realProject, 'docs'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(realProject, 'docs', 'RULES.md'), '# Rules\n\n- Be kind.\n');
  fs.writeFileSync(path.join(outside, 'SECRET.md'), '# outside\n');
  if (!symlinkOrSkip(t, realProject, linkProject, 'dir')) return null;
  return { root, realProject, linkProject, outside };
}

test('#429 absolute path inside a symlinked project root is accepted in both spellings', (t) => {
  const sb = symlinkedProject(t);
  if (!sb) return;
  const { realProject, linkProject } = sb;

  // Root via the symlink, candidate via the real path.
  let res = assertSafeProjectPath(linkProject, path.join(realProject, 'docs', 'RULES.md'));
  assert.equal(res.ok, true, res.error);
  assert.equal(res.relPath, 'docs/RULES.md');
  assert.equal(res.absPath, path.join(linkProject, 'docs', 'RULES.md'), 'absPath is anchored under the given root');

  // Root via the real path, candidate via the symlink.
  res = assertSafeProjectPath(realProject, path.join(linkProject, 'docs', 'RULES.md'));
  assert.equal(res.ok, true, res.error);
  assert.equal(res.relPath, 'docs/RULES.md');
  assert.equal(res.absPath, path.join(realProject, 'docs', 'RULES.md'));

  // A leaf that does not exist yet resolves through its real parent directory.
  res = assertSafeProjectPath(linkProject, path.join(realProject, 'docs', 'new', 'NEW.md'));
  assert.equal(res.ok, true, res.error);
  assert.equal(res.relPath, 'docs/new/NEW.md');

  // The root itself.
  res = assertSafeProjectPath(linkProject, realProject);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.relPath, '.');
  res = assertSafeProjectPath(realProject, linkProject);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.relPath, '.');
  assert.equal(res.absPath, realProject);
});

test('#429 escapes outside the real project root are still refused', (t) => {
  const sb = symlinkedProject(t);
  if (!sb) return;
  const { root, realProject, linkProject, outside } = sb;

  // Plain absolute path outside, in both root spellings.
  for (const projectRoot of [linkProject, realProject]) {
    const res = assertSafeProjectPath(projectRoot, path.join(outside, 'SECRET.md'));
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'outside-root');
  }
  // Sibling whose name shares the root as a prefix.
  fs.mkdirSync(path.join(root, 'real', 'project-evil'));
  assert.equal(assertSafeProjectPath(linkProject, path.join(root, 'real', 'project-evil', 'X.md')).reason, 'outside-root');
  // `..` traversal spelled through the symlinked root.
  assert.equal(assertSafeProjectPath(realProject, path.join(linkProject, '..', 'outside', 'SECRET.md')).ok, false);

  // A directory symlink inside the project that points outside.
  fs.symlinkSync(outside, path.join(realProject, 'escape'), 'dir');
  for (const projectRoot of [linkProject, realProject]) {
    for (const base of [linkProject, realProject]) {
      const res = assertSafeProjectPath(projectRoot, path.join(base, 'escape', 'SECRET.md'));
      assert.equal(res.ok, false, `${projectRoot} <- ${base}`);
      assert.ok(['symlink-escape', 'outside-root'].includes(res.reason), res.reason);
    }
  }
  assert.equal(assertSafeProjectPath(linkProject, 'escape/SECRET.md').reason, 'symlink-escape');

  // A leaf symlink is refused even when the cross-spelling path is otherwise inside the root.
  fs.symlinkSync(path.join(outside, 'SECRET.md'), path.join(realProject, 'docs', 'LEAK.md'), 'file');
  let res = assertSafeProjectPath(linkProject, path.join(realProject, 'docs', 'LEAK.md'));
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'symlink-escape');
  fs.symlinkSync(path.join(realProject, 'docs', 'RULES.md'), path.join(realProject, 'docs', 'ALIAS.md'), 'file');
  res = assertSafeProjectPath(linkProject, path.join(realProject, 'docs', 'ALIAS.md'));
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'symlink-target');
});

test('#429 hm rules sync accepts --source <absolute real path> under a symlinked project root and refuses an escape', async (t) => {
  const sb = symlinkedProject(t);
  if (!sb) return;
  const { root, realProject, linkProject, outside } = sb;
  const configDir = path.join(root, 'hm-config');
  fs.mkdirSync(configDir);

  const ok = await syncRules({
    projectRoot: linkProject,
    sourcePath: path.join(realProject, 'docs', 'RULES.md'),
    dryRun: true,
    noInput: true,
    configDir,
  });
  assert.equal(ok.ok, true, ok.error);
  assert.equal(ok.sourceRelPath, 'docs/RULES.md');

  const refused = await syncRules({
    projectRoot: linkProject,
    sourcePath: path.join(outside, 'SECRET.md'),
    dryRun: true,
    noInput: true,
    configDir,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'UNSAFE_PATH');
  assert.match(refused.error, /outside project root/);
});
