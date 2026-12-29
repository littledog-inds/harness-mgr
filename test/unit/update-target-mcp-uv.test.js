import assert from 'node:assert/strict';
import test from 'node:test';
import { uvMcpPackage, distributionVersion } from '../../src/update-target-mcp-uv.js';

test('#1513 only a plain uv tool install names a PyPI update target', () => {
  const pkg = 'mcp-server-git';
  const install = { cmd: 'uv', args: ['tool', 'install', pkg] };
  assert.equal(uvMcpPackage(install), pkg);
  for (const action of [null, { ...install, cmd: 'uvx' }, { ...install, args: 'tool install' },
    { ...install, args: ['tool', 'run', pkg] }, { ...install, args: [...install.args, '--force'] }]) {
    assert.equal(uvMcpPackage(action), null);
  }
  for (const name of ['../other', '..\\other', '--help', 'a\nb', 'a.b==1', 'git+https://example.invalid', 'a b', null]) {
    assert.equal(uvMcpPackage({ ...install, args: ['tool', 'install', name] }), null);
  }
});

test('#1513 read only unambiguous Python distribution headers, including CRLF and calendar versions', () => {
  const read = (headers) => distributionVersion(headers, 'mcp-server-git');
  for (const eol of ['\n', '\r\n']) {
    assert.equal(read(['Metadata-Version: 2.4', 'Name: MCP_Server_Git', 'Version: 2026.12.18',
      '', 'Version: 0.0.1'].join(eol)), '2026.12.18');
  }
  for (const headers of ['Name: other\nVersion: 1.0.0', 'Name: mcp-server-git\n\nVersion: 1.0.0',
    'Name: mcp-server-git\nVersion: invalid', 'Name: mcp-server-git\nVersion: 1.0.0\nVersion: 2.0.0',
    'Name: other\nName: mcp-server-git\nVersion: 1.0.0']) assert.equal(read(headers), null);
});
