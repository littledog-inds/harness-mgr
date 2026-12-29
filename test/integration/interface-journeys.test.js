import test from 'node:test';
import assert from 'node:assert/strict';
import { sweep } from '../../scripts/qa-interface-sweep.mjs';

for (const [only, elements] of Object.entries({
  advisor: ['cancel','review','apply'], backup: ['create','explore','restore-file'],
  'doctor-fix-all': ['key-pageup','key-pagedown','key-home','key-end','diff','fix','rollback'], 'node-handoff': ['handoff-guidance','clipboard'],
  discover: ['filter','install-dry-run'], installed: ['tabs-1','hoverTargets-0','rows-1'],
})) {
  test('interactive PTY ' + only, { timeout: 180000 }, async () => {
    const rows = await sweep({ only, mode: '110x32-color' });
    const faults = rows.filter(r => r.assertion).map(r => r.element + ':' + r.assertion);
    for (const name of ['open', ...elements, 'restore']) {
      const row = rows.find(r => r.element === name);
      assert.ok(row, name + ' ' + faults.join(' '));
      if (name === 'restore') assert.equal(row.status, 'covered');
      else assert.equal(row.outcome, true, name + ' ' + faults.join(' '));
      if (name.startsWith('key-')) assert.equal(row.status, 'covered');
      if (name === 'apply') {
        assert.ok(row.busyMs > 300 && row.busyMs <= row.elapsed);
        assert.ok(['progress', null].includes(row.assertion));
      }
    }
  });
}
