import assert from 'node:assert/strict';
import test from 'node:test';
import { buildExecutionMatrix, extractCliMetadataFromSource, runExecutionMatrix } from '../../scripts/cli-matrix.mjs';

for (const command of ['workspace', 'troubleshoot-report', 'telemetry', 'data', 'clone']) {
  test(`#1406: ${command} honors JSON, text and unsupported plain contracts`, async () => {
    const { checks, findings } = await runExecutionMatrix({ filterCommand: command });
    assert.deepEqual(findings.map(({ id, rule, detail, exitCode }) => ({ id, rule, detail, exitCode })), []);
    for (const format of ['json', 'text', 'plain']) {
      const results = checks.filter((c) => c.id.startsWith(`${format}:${command}:`));
      if (command === 'data') {
        assert.deepEqual(results.map((c) => c.id).sort(), [`${format}:data:status`, `${format}:data:sync`]);
      } else {
        assert.equal(results.length, 1);
      }
      for (const result of results) {
        assert.equal(result.status, 'pass');
        assert.equal(result.exitCode, format === 'plain' ? 2 : 0);
      }
    }
  });
}

test('#1406: every registered command has a non-help execution case', () => {
  const meta = extractCliMetadataFromSource();
  const sandbox = { work: '/work', outDir: '/out', tmp: '/fixture' };
  const cases = buildExecutionMatrix(meta, sandbox, { hostIsolation: true, platform: 'linux', wslDryRunExit: [1] });
  const exercised = new Set(cases.filter((c) =>
    !c.skipReason && !['help', 'invalid'].includes(c.category) && !c.args.includes('--help')
  ).map((c) => c.command));
  assert.deepEqual(meta.commandSpecs.map((c) => c.name).filter((name) => !exercised.has(name)), []);
  const workspace = cases.find((c) => c.id === 'json:workspace:list');
  const stdout = JSON.stringify({ ok: true, default: 'matrix', layouts: [null] });
  assert.equal(workspace.validate({ status: 0, stdout, stderr: '' })[0].rule, 'output-contract');
  for (const tc of cases.filter((c) => ['workspace', 'telemetry', 'troubleshoot-report', 'data', 'clone'].includes(c.command) && c.category === 'json')) {
    assert.equal(tc.validate({ status: 0, stdout: '{}', stderr: '' })[0].rule, 'output-contract');
  }
});
