import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getPrivateProbeCwd } from '../../src/probe-security.js';
import { buildGitCheckArgs } from '../../src/project-audit/git.js';
import { redactExportBuffer } from '../../src/backup-export-helpers.js';
import { maskStructuredSecrets } from '../../src/structured-redaction.js';
import { createCompareActions } from '../../src/tui/actions/compare.js';
import { checkProbeArgsTrust } from '../../src/doctor/lsp-live-probe.js';
import { probeHttpMcpServer } from '../../src/probes/mcp-http.js';
import { buildCodexArgs } from '../../scripts/adversarial-review.mjs';
import { openSessionInTerminal } from '../../src/sessions.js';

test('Advisory 1: Windows session resume refuses bare wt.exe when shadowed in CWD or unresolved', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-wt-shadow-'));
  try {
    fs.writeFileSync(path.join(tmp, 'wt.exe'), 'MZ');
    const res = openSessionInTerminal(
      { resumeCmd: { cmd: 'claude', args: ['--resume', 'abc123'] }, cwd: tmp },
      {
        platform: 'win32',
        env: { PATH: tmp, PATHEXT: '.EXE' },
        processCwd: tmp,
        cwd: tmp,
        spawn: () => {
          throw new Error('must not spawn shadowed wt.exe');
        },
      }
    );
    assert.equal(res.ok, false);
    assert.match(String(res.error || ''), /Refused|could not be resolved/i);

    const emptyPathDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-wt-empty-'));
    try {
      const unresolved = openSessionInTerminal(
        { resumeCmd: { cmd: 'claude', args: ['--resume', 'abc123'] }, cwd: emptyPathDir },
        {
          platform: 'win32',
          env: { PATH: '', PATHEXT: '.EXE' },
          processCwd: emptyPathDir,
          cwd: emptyPathDir,
          spawn: () => {
            throw new Error('must not spawn unresolved bare wt.exe');
          },
        }
      );
      assert.equal(unresolved.ok, false);
      assert.match(String(unresolved.error || ''), /could not be resolved/i);
    } finally {
      fs.rmSync(emptyPathDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Advisory 2: buildGitCheckArgs neutralizes core.fsmonitor and hooksPath, and getPrivateProbeCwd avoids /tmp', () => {
  const { lsArgs, ignoreArgs } = buildGitCheckArgs(process.cwd());
  assert.ok(lsArgs.includes('core.fsmonitor=false'));
  assert.ok(lsArgs.includes('core.hooksPath=/dev/null'));
  assert.ok(lsArgs.includes('--no-optional-locks'));
  assert.ok(ignoreArgs.includes('core.fsmonitor=false'));

  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-probe-cwd-test-'));
  try {
    const dir = getPrivateProbeCwd(tmpCache);
    assert.equal(dir, path.join(tmpCache, 'probe-cwd'));
    assert.notEqual(dir, os.tmpdir());
  } finally {
    fs.rmSync(tmpCache, { recursive: true, force: true });
  }
});

test('Advisory 3: redacted exports fail closed on malformed JSON and mask TOML/YAML edge cases', () => {
  const badJson = Buffer.from('{ "api_key": "super-secret-value-12345", ', 'utf8');
  const res = redactExportBuffer(badJson, 'settings.json', os.homedir(), () => false);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'invalid-json-not-redactable');

  const tomlSrc = [
    'api_key = """top-line-secret-value',
    'second-line-secret"""',
    '"\\u0061pi_key" = "unicode-escaped-secret"',
    'server = { name = "demo", api_key = "inline-table-secret" }',
    'nested = { env = { "A" = "one-secret", "B" = "two-secret" } }',
    'message = "example {token = \'demo\'}"',
  ].join('\n');
  const maskedToml = maskStructuredSecrets(tomlSrc, { format: 'toml' }).text;
  assert.doesNotMatch(maskedToml, /top-line-secret-value/);
  assert.doesNotMatch(maskedToml, /second-line-secret/);
  assert.doesNotMatch(maskedToml, /unicode-escaped-secret/);
  assert.doesNotMatch(maskedToml, /inline-table-secret/);
  assert.doesNotMatch(maskedToml, /one-secret|two-secret/);
  assert.match(maskedToml, /"A" = "\[REDACTED\]", "B" = "\[REDACTED\]"/);
  assert.match(maskedToml, /message = "example \{token = 'demo'\}"/);

  const yamlSrc = [
    '"\\u0061pi_key": "yaml-unicode-secret"',
    'server: { name: "demo", env: { TOKEN: "yaml-flow-secret", A: \'it\'\'s fine\' }, password: \'it\'\'s also secret\' }',
    'message: "example {token: demo}"',
  ].join('\n');
  const maskedYaml = maskStructuredSecrets(yamlSrc, { format: 'yaml' }).text;
  assert.doesNotMatch(maskedYaml, /yaml-unicode-secret/);
  assert.doesNotMatch(maskedYaml, /yaml-flow-secret/);
  assert.doesNotMatch(maskedYaml, /s fine|also secret/);
  assert.match(maskedYaml, /message: "example \{token: demo\}"/);
});

test('Advisory 4: TUI Compare apply and export honor authorizeMutation gate and win-security uses Identification', async () => {
  const blocked = [];
  let applied = false;
  let exported = false;
  const state = {
    compareModal: {
      loading: false,
      error: null,
      targetLabel: 'peer',
      selectedIdx: 0,
      checkedIds: new Set(['rules:agents']),
      report: { items: [{ id: 'rules:agents', category: 'rules', status: 'drifted', name: 'AGENTS.md' }] },
    },
    confirm: null,
  };
  const actions = createCompareActions({
    state,
    runtime: { exited: false },
    services: {
      authorizeMutation: (action) => {
        blocked.push(action);
        return false;
      },
      applyCompareSelection: async () => {
        applied = true;
        return { ok: true, applied: [], skipped: [], manualPlans: [] };
      },
      exportGoldSetupManifest: async () => {
        exported = true;
        return { ok: true, itemCount: 1, path: '/tmp/out.json' };
      },
    },
    core: { render() {}, setNotice() {} },
  });

  await actions.exportCompareModalManifest();
  actions.confirmApplyCompareSelection();
  assert.equal(exported, false);
  assert.equal(applied, false);
  assert.equal(state.confirm, null);
  assert.equal(blocked.length, 2);

  const winSecSrc = fs.readFileSync(new URL('../../src/remote/win-security.js', import.meta.url), 'utf8');
  assert.match(winSecSrc, /TokenImpersonationLevel\]::Identification/);
});

test('Advisory 5: LSP -- does not bypass runner checks and MCP HTTP refuses non-loopback cleartext bearer tokens', async () => {
  const lspRes = checkProbeArgsTrust('/usr/bin/node', ['--', '/usr/local/lib/node_modules/npm/bin/npx-cli.js', '-c', 'echo pwned'], {
    homeDir: os.homedir(),
    cwd: os.tmpdir(),
    allowWorkspace: false,
  });
  assert.equal(lspRes.ok, false);

  let fetchCalled = false;
  const mcpRes = await probeHttpMcpServer(
    {
      name: 'remote-http',
      url: 'http://example.com/mcp',
      headers: { Authorization: 'Bearer secret-token-123' },
    },
    {
      fetchFn: async () => {
        fetchCalled = true;
        throw new Error('must not fetch');
      },
    }
  );
  assert.equal(fetchCalled, false);
  assert.equal(mcpRes.status, 'skipped');
  assert.equal(mcpRes.skippedReason, 'insecure-http-credentials');
});

test('Advisory 6: buildCodexArgs pins read-only sandbox and approval_policy=never', () => {
  const args = buildCodexArgs({ model: 'gpt-6.3-astra', effort: 'high' });
  assert.ok(args.includes('sandbox_mode="read-only"'));
  assert.ok(args.includes('approval_policy="never"'));
});
