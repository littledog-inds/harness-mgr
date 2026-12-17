import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseJsoncSafe } from '../../src/ecosystem/shared.js';
import { missingMcpSyncSpec, readProjectMcpSource } from '../../src/sync/mcp-sync.js';
import { rmTemp } from '../helpers/rm-temp.js';

function edit(t, harness) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-insert-')));
  t.after(() => rmTemp(root));
  fs.writeFileSync(path.join(root, 'hm.mcp.json'), '{"servers":{"new":{"command":"hello"}}}');
  const req = { name: 'new', scope: 'project', harnesses: [harness] };
  return missingMcpSyncSpec(root, req, readProjectMcpSource(root)).transform;
}

test('#633 insert one MCP server without changing JSON literals or formatting', (t) => {
  const transform = edit(t, 'gemini');
  const original = '\uFEFF{\r\n "n":9007199254740993, "mcpServers":{"old":{"command":"keep","extra":2e+100}}\r\n}';
  const updated = transform(original);
  assert.equal(updated, original.replace('"mcpServers":{', '"mcpServers":{"new": {"command":"hello"},'));
  assert.equal(transform(updated), null);
});

test('#633 add the OpenCode MCP map to JSONC without touching comments or trailing commas', (t) => {
  const transform = edit(t, 'opencode');
  const original = '{\r\n  // keep this comment with the existing field\r\n  "custom":9007199254740993, /* } */\r\n}\r\n';
  const updated = transform(original);
  assert.ok(updated.endsWith(original.slice(1)));
  assert.deepEqual(parseJsoncSafe(updated).mcp.new.command, ['hello']);
  assert.equal(transform(updated), null);
  const emptyMap = '{ "mcp": {\r\n    /* empty */\r\n  }, "untouched": true }';
  const populated = transform(emptyMap);
  assert.ok(populated.endsWith(emptyMap.slice(emptyMap.indexOf('{', 1) + 1)));
  assert.deepEqual(parseJsoncSafe(populated).mcp.new.command, ['hello']);
  for (const ambiguous of ['{"mcp":{},"mcp":{}}', '{"mcp":{"old":{},"old":{}}}', '{"mcp":[]}']) {
    assert.throws(() => transform(ambiguous));
  }
});

test('#633 append exactly one TOML table after original bytes and refuse incompatible definitions', (t) => {
  const transform = edit(t, 'codex');
  const original = '\uFEFFmodel = "gpt"  # keep\r\n\r\n\r\n[features]\r\nnumber = 9007199254740993';
  const updated = transform(original);
  assert.equal(updated, original + '\r\n\r\n' + transform('').replace(/\n/g, '\r\n'));
  assert.equal(transform(updated), null);
  assert.equal(transform('[mcp_servers."new".custom]\nflags = true\n'), null);
  for (const ambiguous of [
    '[[mcp_servers]]\ncommand = "keep"\n',
    'mcp_servers = { other = { command = "keep" } }\n',
    'mcp_servers.new = { command = "keep" }\n',
    '[mcp_servers]\nnew = { command = "keep" }\n',
    'model = """open\n',
  ]) {
    assert.throws(() => transform(ambiguous));
  }
});
