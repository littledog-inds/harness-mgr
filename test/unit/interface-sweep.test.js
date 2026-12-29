import test from 'node:test';
import assert from 'node:assert/strict';
import { plan, evaluate, replay, validate, controls, capture } from '../../scripts/lib/interface-ledger.mjs';

test('every surface has a route and restoration in every viewport', () => {
  const all = plan();
  assert.deepEqual(all, plan());
  for (const id of ['doctor', 'advisor', 'backup', 'action-menu-more-installed', 'error-inbox']) {
    assert.equal(all.filter(u => u.surface === id).length, 9);
  }
  const [job] = all;
  assert.throws(() => validate([job], []));
  assert.throws(() => validate([job], [{ ...job, element: 'open', status: 'planned' }]));
  assert.throws(() => controls({ unknownBtn: { row: 1, startCol: 2, endCol: 4 } }));
});

test('outcomes require a mutation and live progress after 300ms', () => {
  const sample = { ok: true, elapsed: 300, frames: ['Confirm?'] };
  assert.equal(evaluate(sample), null);
  assert.equal(evaluate({ ...sample, ok: false }), 'outcome');
  assert.equal(evaluate({ ...sample, elapsed: 301 }), 'progress');
  for (const frames of [['⠋ Applying','⠙ Applying'], ['Applying 1s'], ['⠋ Applying 1s','⠋ Applying 1s']]) {
    assert.equal(evaluate({ ...sample, elapsed: 900, frames }), 'progress');
  }
  assert.equal(evaluate({ ...sample, elapsed: 900, frames: ['⠋ Applying 0s','⠙ Applying 1s'] }), null);
  assert.equal(evaluate({ ...sample, exit: 1 }), 'exit');
  assert.equal(evaluate({ ...sample, restored: false }), 'restoration');
  for (const frame of ['foo\x1b[2J','\u0000','界界','a\nb']) {
    assert.equal(evaluate({ ...sample, frames: [frame], cols: 3, rows: 1 }), 'layout');
  }
});

test('replay must fail the same assertion on the same control', async () => {
  const bad = { element: 'apply', assertion: 'progress' };
  let runs = 0;
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const result = replay(async () => {
    if (++runs === 1) return [bad];
    started.resolve();
    return gate.promise;
  });
  await started.promise;
  assert.equal(runs, 2);
  gate.resolve([bad]);
  assert.equal((await result)[0].status, 'confirmed');
  for (const repeat of [[], [{ element: 'apply' }], [{ ...bad, assertion: 'exit' }], [{ ...bad, element: 'scan' }]]) {
    const queue = [[bad], repeat];
    assert.equal((await replay(async () => queue.shift()))[0].status, 'needs_validation');
  }
});

test('public captures exclude arbitrary host data and control bytes', () => {
  const snippet = capture('Help\n/tmp/fixture/private\nC:\\Users\\fixture\\work\n\x1b[2Jcustom-host\nAuthorization: secret');
  assert.match(snippet, /Help/);
  assert.doesNotMatch(snippet, /fixture|custom-host|secret|\x1b/);
});

import { evidence, fileConfirmed } from '../../scripts/lib/interface-filing.mjs';
import { due } from '../../scripts/qa-interface-loop.mjs';

test('Mac loop runs on each main advance and every two hours', () => {
  const prev = { sha: 'a', start: 10 };
  assert.ok(due(null, 'a', 0));
  assert.ok(due(prev, 'b', 11));
  assert.ok(!due(prev, 'a', 7200009));
  assert.ok(due(prev, 'a', 7200010));
});

const row = { surface: 'advisor', mode: '60x18-ascii', element: 'apply', assertion: 'progress', status: 'confirmed' };
const sha = 'a'.repeat(40);
const windows = evidence(row, 'windows-latest', sha, 'Advisor Apply\n/Users/fixture\nsecret');
test('filing evidence allows only known units and confirmed failures', () => {
  assert.equal(evidence({ ...row, status: 'needs_validation' }), null);
  for (const field of ['surface','mode','element','assertion']) {
    assert.throws(() => evidence({ ...row, [field]: '../unexpected' }, 'windows-latest', sha));
  }
  assert.doesNotMatch(windows.body, /fixture|secret/);
  assert.ok(windows.body.includes('node scripts/qa-interface-sweep.mjs --only advisor --mode 60x18-ascii'));
  for (const runner of ['macos-latest','ubuntu-latest','wsl']) {
    const other = evidence(row, runner, sha);
    assert.equal(other.family, windows.family);
    assert.notEqual(other.fingerprint, windows.fingerprint);
  }
});

test('one triaged issue per family, new platform or revision gets one comment', async () => {
  const writes = [];
  let existing = '';
  const gh = async (args, { input } = {}) => {
    if (input) writes.push(JSON.parse(input));
    const data = args[1] === 'list' ? existing ? [{ number: 5 }] : [] :
      args[1] === 'view' ? { body: existing, comments: [] } :
      args[1].includes('milestones') ? [{ title: 'v3.2.0', number: 26 }] : [];
    return { code: 0, stdout: JSON.stringify(data) };
  };
  await fileConfirmed([windows,windows], gh);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].type, 'Bug');
  assert.equal(writes[0].milestone, 26);
  assert.deepEqual(writes[0].labels, ['type: bug','area: tui','area: windows','priority: P1','effort: M']);
  existing = writes[0].body;
  await fileConfirmed([windows], gh);
  assert.equal(writes.length, 1);
  await fileConfirmed([evidence(row,'windows-latest','b'.repeat(40))], gh);
  assert.equal(writes.length, 2);
  assert.deepEqual(Object.keys(writes[1]), ['body']);
  await assert.rejects(fileConfirmed([windows], async () => ({ code: 1 })));
  existing = '';
  writes.length = 0;
  await fileConfirmed(['progress','exit','layout','outcome'].map(assertion =>
    evidence({ ...row, assertion },'windows-latest',sha)), gh);
  assert.equal(writes.length, 3);
});

import { keyPlan, layout, checkResults } from '../../scripts/lib/interface-ledger.mjs';

test('missing or duplicate controls fail before replay or filing', () => {
  const keys = keyPlan('doctor');
  assert.ok(keys.includes('F'));
  assert.throws(() => keyPlan('unexpected'));
  assert.throws(() => checkResults(['one','two'], [{ element: 'one' }]));
  assert.throws(() => checkResults(['one','two'], [{ element: 'one' }, { element: 'one' }]));
  const hits = controls({ topModal: 'confirm', tabs: [{ row: 1, startCol: 1, endCol: 4 }],
    confirmBtns: { row: 4, yesStart: 2, yesEnd: 4, noStart: 6, noEnd: 8 } });
  assert.deepEqual(hits.map(h => h.hit.side), ['yes', 'no']);
});

test('allow only complete terminal links and non-color emphasis in plain mode', () => {
  const link = '\x1b]8;;https://example.invalid\x07Help\x1b]8;;\x07';
  assert.ok(layout(link, 10, 1));
  assert.ok(!layout(link.slice(0, -1), 10, 1));
  assert.ok(!layout(link, 10, 1, true));
  assert.ok(layout('\x1b[1m\x1b[4mHelp\x1b[24m\x1b[22m\n', 10, 2, true));
  assert.ok(!layout('\x1b[2JHelp', 10, 1, true));
  assert.ok(!layout('\x1b[31mHelp', 10, 1, true));
});

test('duplicate plans and missing journeys cannot pass with the right count', () => {
  assert.throws(() => checkResults(['open', 'open'], [{ element: 'open' }, { element: 'bogus' }]));
  const [job] = plan({ only: 'advisor' });
  const partial = ['open','quit','Escape','restore'].map(element =>
    ({ ...job, element, status: 'covered', outcome: true }));
  assert.throws(() => validate([job], partial));
});

test('driver exceptions get a clean replay and never become public evidence', async () => {
  let attempts = 0;
  const result = await replay(async () => {
    attempts++;
    throw new Error('private driver output');
  });
  assert.equal(attempts, 2);
  assert.equal(result[0].status, 'needs_validation');
  assert.doesNotMatch(JSON.stringify(result), /private/);
  const bad = { element: 'open', assertion: 'layout' };
  const rows = await replay(async () => {
    if (++attempts === 3) return [bad];
    throw new Error('private replay output');
  });
  assert.equal(rows[0].status, 'needs_validation');
});

test('a shared Windows and Linux failure creates the missing OS label before filing', async () => {
  const writes = [];
  await fileConfirmed([windows, evidence(row, 'ubuntu-latest', sha)], async (args, { input } = {}) => {
    if (input) writes.push(JSON.parse(input));
    return { code: 0, stdout: JSON.stringify(args[1].includes('milestones') ? [{ title: 'v3.2.0', number: 26 }] : []) };
  });
  assert.equal(writes[0].name, 'area: linux');
  assert.ok(writes[1].labels.includes('area: linux'));
  assert.match(writes[1].body, /Platform: windows/);
  assert.match(writes[1].body, /Platform: linux/);
});

import { modalMovement } from '../../scripts/lib/interface-controls.mjs';

test('modal movement checks the exact offset, including intentional no-ops', () => {
  const state = { helpScroll: 0, confirm: { selected: 1, scrollOffset: 0 } };
  let top = 'help';
  const ui = { state, modal: () => top, map: () => ({ helpMaxScroll: 9 }) };
  const down = modalMovement(ui, 'pagedown');
  assert.equal(down(), false);
  state.helpScroll = 6;
  assert.equal(down(), true);
  top = 'confirm';
  assert.equal(down(), false);
  const idle = modalMovement(ui, 'end');
  assert.equal(idle(), true);
  const up = modalMovement(ui, 'up');
  assert.equal(up(), false);
  state.confirm.selected = 0;
  assert.equal(up(), true);
});

test('filing checks later label pages before attempting to create an OS label', async () => {
  const writes = [];
  await fileConfirmed([evidence(row, 'ubuntu-latest', sha)], async (args, { input } = {}) => {
    if (input) writes.push(JSON.parse(input));
    const route = args[1];
    const data = route.includes('milestones') ? [{ title: 'v3.2.0', number: 26 }] :
      route.includes('labels?') ? route.includes('&page=2') ? [{ name: 'area: linux' }] :
        Array.from({ length: 100 }, () => ({ name: 'other' })) : [];
    return { code: 0, stdout: JSON.stringify(data) };
  });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].type, 'Bug');
});
