import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('#493/#984: security-alerts-monitor.yml runs weekly and on demand via SHA-pinned org reusable with minimal permissions', () => {
  const yml = fs
    .readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'security-alerts-monitor.yml'), 'utf8')
    .replace(/\r\n/g, '\n');

  assert.match(yml, /\n {2}schedule:\n {4}- cron: '\d+ \d+ \* \* [0-6]'\n/);
  assert.match(yml, /\n {2}workflow_dispatch:\n/);
  assert.match(yml, /\npermissions: \{\}\n\n/);
  assert.match(yml, /\n {4}if: github\.ref == 'refs\/heads\/main'\n/);
  assert.match(
    yml,
    /\n {4}permissions:\n {6}contents: read\n {6}issues: write\n {6}security-events: read\n {6}vulnerability-alerts: read\n/,
  );
  assert.match(yml, /\nconcurrency:\n/);

  const pinMatch = yml.match(
    /uses: littledog-inds\/\.github\/\.github\/workflows\/security-alerts-monitor-reusable\.yml@([0-9a-f]{40}) # v\d+\.\d+\.\d+$/m,
  );
  assert.ok(pinMatch, 'must pin security-alerts-monitor-reusable.yml to a 40-char commit SHA');
  assert.ok(yml.includes(`helper_ref: '${pinMatch[1]}'`), 'helper_ref must match uses SHA');
  assert.match(yml, /\n {6}environment: 'security-monitor'\n/);
  assert.match(yml, /\n {6}issue_labels: 'type: chore,priority: P1,area: cli'\n/);
  assert.ok(yml.includes('SECURITY_ALERTS_TOKEN: ${{ secrets.SECURITY_ALERTS_TOKEN }}'));
  assert.doesNotMatch(yml, /actions\/checkout|secrets:\s*inherit/);
});
