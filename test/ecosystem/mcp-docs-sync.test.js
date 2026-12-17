// #476: docs/mcp-server.md must document every registered MCP tool and input schema parameter.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MCP_SESSION_TOOL_DEFINITIONS } from '../../src/mcp-server-session.js';
import { createMcpServer } from '../../src/mcp-server.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DOC = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'mcp-server.md'), 'utf8').replace(/\r\n/g, '\n');
// `allowWrite: true` registers the read-only and the write tools.
const TOOLS = createMcpServer({ allowWrite: true, session: null }).getTools();

/** Body of the "#### `name`" section, up to the next heading. */
function toolSection(doc, name) {
  const heading = `\n#### \`${name}\`\n`;
  const start = doc.indexOf(heading);
  if (start < 0) return null;
  const body = doc.slice(start + heading.length);
  const next = body.search(/^#{1,4} /m);
  return next < 0 ? body : body.slice(0, next);
}

/** Every tool, parameter, and enum value that the doc does not cover. */
function findDocDrift(doc, tools) {
  const missing = [];
  for (const { name, inputSchema } of tools) {
    const section = toolSection(doc, name);
    if (section === null) {
      missing.push(name);
      continue;
    }
    for (const [prop, schema] of Object.entries(inputSchema.properties || {})) {
      const row = section.split('\n').find((line) => line.startsWith(`| \`${prop}\` |`));
      if (!row) {
        missing.push(`${name}.${prop}`);
        continue;
      }
      for (const value of schema.enum || []) {
        if (!row.includes(`\`${value}\``)) missing.push(`${name}.${prop}=${value}`);
      }
    }
  }
  return missing;
}

test('#476: docs/mcp-server.md documents every registered tool, parameter, and enum value', () => {
  assert.equal(TOOLS.length, 18);
  assert.deepEqual(findDocDrift(DOC, TOOLS), []);
});

test('#1259: document the troubleshooting tools and every protocol revision', () => {
  assert.equal(MCP_SESSION_TOOL_DEFINITIONS.length, 4);
  assert.deepEqual(findDocDrift(DOC, MCP_SESSION_TOOL_DEFINITIONS), []);
  for (const version of ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28']) {
    assert.ok(DOC.includes('| `' + version + '`'), version);
  }
});

test('#476: the drift check reports a missing tool, parameter, and enum value', () => {
  const drifted = [
    { name: 'hm_not_documented', inputSchema: {} },
    {
      name: 'hm_status',
      inputSchema: { properties: { notDocumented: {}, includeDesktop: { enum: ['nope'] } } },
    },
  ];
  assert.deepEqual(findDocDrift(DOC, drifted), [
    'hm_not_documented',
    'hm_status.notDocumented',
    'hm_status.includeDesktop=nope',
  ]);
});

test('#1262: document network tools, prompts, resources and shared skill guidance', async () => {
  const server = createMcpServer({ allowWrite: true, allowNetwork: true, session: null });
  const network = server.getTools().filter(tool => tool.annotations.openWorldHint);
  assert.deepEqual(network.map(t => t.name).sort(), ['hm_doctor_live', 'hm_refresh_versions']);
  assert.deepEqual(findDocDrift(DOC, network), []);
  assert.ok(DOC.includes('--allow-network'));
  const skill = fs.readFileSync(path.join(REPO_ROOT, 'skills/hm/SKILL.md'), 'utf8');
  const request = async (method, params) => {
    assert.ok(DOC.includes('`' + method + '`'));
    return (await server.handleMessage({ jsonrpc: '2.0', id: 1, method, params })).result;
  };
  for (const { name } of (await request('prompts/list')).prompts) {
    assert.ok(DOC.includes('`' + name + '`'));
    const text = (await request('prompts/get', { name })).messages[0].content.text;
    for (const guidance of ['Check `isError` first.', 'Never read or dump raw auth files', 'back up before manual edits']) {
      assert.ok(skill.includes(guidance) && text.includes(guidance), name + ': ' + guidance);
    }
  }
  for (const { uri } of (await request('resources/list')).resources) assert.ok(DOC.includes('`' + uri + '`'));
  const { resourceTemplates } = await request('resources/templates/list');
  assert.ok(DOC.includes('`' + resourceTemplates[0].uriTemplate + '`'));
  assert.ok(DOC.includes('`resources/read`'));
});
