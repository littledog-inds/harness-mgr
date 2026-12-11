// Offline fixtures for the lifecycle smoke suite (#615): three npm packages served by a loopback npm
// registry, so `hm install` runs the real `npm install -g` and `npx skills add` with no network.
// The packages use the names of bundled catalog entries (`mcp-context7`, `skill-find-skills`,
// `util-ccusage`): the bundled catalog is the only source of an MCP `mcpConfig` (#613).
// Zero runtime dependencies; the tarballs are plain ustar + gzip built in memory.

import crypto from 'node:crypto';
import http from 'node:http';
import zlib from 'node:zlib';

export const FIXTURE_VERSION = '9.8.7';
export const FIXTURE_SKILL_VERSION = '1.4.0';
export const FIXTURE_TOOL_NAME = 'resolve-library-id';

/** The catalog entries the suite drives, and the facts each phase checks. */
export const LIFECYCLE_TARGETS = Object.freeze({
  mcp: Object.freeze({ id: 'mcp-context7', pkg: '@upstash/context7-mcp', serverName: 'context7', command: 'context7-mcp' }),
  skill: Object.freeze({ id: 'skill-find-skills', skillName: 'find-skills', repo: 'vercel-labs/skills' }),
  utility: Object.freeze({ id: 'util-ccusage', pkg: 'ccusage', command: 'ccusage' }),
});

// Fixed mtime keeps the tarballs byte-identical between runs.
const TAR_MTIME = 1_700_000_000;

function tarHeader(name, size, mode) {
  const h = Buffer.alloc(512);
  if (Buffer.byteLength(name) > 100) throw new Error(`tar entry name too long: ${name}`);
  h.write(name, 0, 100, 'utf8');
  h.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 'ascii');
  h.write('0000000\0', 108, 'ascii');
  h.write('0000000\0', 116, 'ascii');
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  h.write(`${TAR_MTIME.toString(8).padStart(11, '0')}\0`, 136, 'ascii');
  h.fill(0x20, 148, 156);
  h.write('0', 156, 'ascii');
  h.write('ustar\0', 257, 'ascii');
  h.write('00', 263, 'ascii');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return h;
}

/**
 * A gzipped ustar archive with every file under `package/`, as `npm pack` lays it out.
 *
 * @param {Record<string, string>} files relative path -> UTF-8 content
 * @returns {Buffer}
 */
export function buildPackageTarball(files) {
  const parts = [];
  for (const [rel, content] of Object.entries(files)) {
    const body = Buffer.from(content, 'utf8');
    const mode = rel.endsWith('.js') ? 0o755 : 0o644;
    parts.push(tarHeader(`package/${rel}`, body.length, mode), body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts), { level: 9 });
}

const SHEBANG = '#!/usr/bin/env node\n';

// A stdio MCP server: newline-delimited JSON-RPC 2.0 with `initialize`, `tools/list`, and `ping`.
const MCP_SERVER_JS = `${SHEBANG}'use strict';
const readline = require('node:readline');
const VERSION = ${JSON.stringify(FIXTURE_VERSION)};
if (process.argv.includes('--version')) {
  process.stdout.write(VERSION + '\\n');
  process.exit(0);
}
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (msg === null || typeof msg !== 'object' || msg.id === undefined) return;
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
  if (msg.method === 'initialize') {
    reply({
      protocolVersion: (msg.params && msg.params.protocolVersion) || '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'hm-e2e-context7-fixture', version: VERSION },
    });
  } else if (msg.method === 'tools/list') {
    reply({
      tools: [
        {
          name: ${JSON.stringify(FIXTURE_TOOL_NAME)},
          description: 'Lifecycle fixture tool.',
          inputSchema: { type: 'object', properties: { libraryName: { type: 'string' } }, required: ['libraryName'] },
        },
      ],
    });
  } else if (msg.method === 'ping') {
    reply({});
  } else {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
  }
});
`;

const UTILITY_CLI_JS = `${SHEBANG}'use strict';
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  process.stdout.write(${JSON.stringify(`${FIXTURE_VERSION}\n`)});
} else {
  process.stdout.write('ccusage lifecycle fixture\\n');
}
`;

// Stands in for the \`skills\` CLI: \`skills add <github-url> --skill <name> -g -y\` copies the bundled
// skill into ~/.agents/skills/<name> and records it in ~/.agents/.skill-lock.json (written atomically).
const SKILLS_CLI_JS = `${SHEBANG}'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const argv = process.argv.slice(2);
if (argv[0] === '--version') {
  process.stdout.write(${JSON.stringify(`${FIXTURE_VERSION}\n`)});
  process.exit(0);
}
const fail = (msg) => {
  process.stderr.write('skills fixture: ' + msg + '\\n');
  process.exit(2);
};
if (argv[0] !== 'add' || !argv.includes('-g')) fail('only "add <repo> --skill <name> -g" is supported');
const source = String(argv[1] || '');
const repo = /^https:\\/\\/github\\.com\\/([\\w.-]+\\/[\\w.-]+?)(?:\\.git)?$/.exec(source);
const name = argv[argv.indexOf('--skill') + 1];
if (!repo || argv.indexOf('--skill') < 0 || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(String(name))) fail('bad source or skill name');
const from = path.join(__dirname, 'fixture', name);
if (!fs.existsSync(path.join(from, 'SKILL.md'))) fail('no fixture skill named ' + name);
const agents = path.join(os.homedir(), '.agents');
const dest = path.join(agents, 'skills', name);
fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
fs.cpSync(from, dest, { recursive: true });
const body = fs.readFileSync(path.join(dest, 'SKILL.md'));
const lockPath = path.join(agents, '.skill-lock.json');
let lock = { version: 3, skills: {} };
try {
  const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  if (parsed && typeof parsed.skills === 'object' && !Array.isArray(parsed.skills)) lock = parsed;
} catch {}
const now = new Date().toISOString();
lock.skills[name] = {
  source: repo[1],
  sourceType: 'github',
  sourceUrl: source,
  skillPath: 'skills/' + name + '/SKILL.md',
  skillFolderHash: crypto.createHash('sha256').update(body).digest('hex'),
  version: ${JSON.stringify(FIXTURE_SKILL_VERSION)},
  installedAt: now,
  updatedAt: now,
};
const tmp = lockPath + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
fs.writeFileSync(tmp, JSON.stringify(lock, null, 2) + '\\n', { mode: 0o600, flag: 'wx' });
fs.renameSync(tmp, lockPath);
process.stdout.write('Installed skill ' + name + '\\n');
`;

const SKILL_MD = `---
name: find-skills
description: Lifecycle fixture skill for the hm install/uninstall smoke suite.
version: ${FIXTURE_SKILL_VERSION}
---

# find-skills (fixture)

Search the skills catalog before you write a new skill.
`;

const manifest = (name, bin, extra = {}) =>
  `${JSON.stringify({ name, version: FIXTURE_VERSION, description: 'hm lifecycle smoke fixture', license: 'MIT', bin, ...extra }, null, 2)}\n`;

/** The fixture packages: `{ name, version, bin, files }`. */
export function fixturePackages() {
  return [
    {
      name: LIFECYCLE_TARGETS.mcp.pkg,
      files: { 'package.json': manifest(LIFECYCLE_TARGETS.mcp.pkg, { [LIFECYCLE_TARGETS.mcp.command]: 'server.js' }), 'server.js': MCP_SERVER_JS },
    },
    {
      name: LIFECYCLE_TARGETS.utility.pkg,
      files: { 'package.json': manifest(LIFECYCLE_TARGETS.utility.pkg, { [LIFECYCLE_TARGETS.utility.command]: 'cli.js' }), 'cli.js': UTILITY_CLI_JS },
    },
    {
      name: 'skills',
      files: {
        'package.json': manifest('skills', { skills: 'cli.js' }),
        'cli.js': SKILLS_CLI_JS,
        [`fixture/${LIFECYCLE_TARGETS.skill.skillName}/SKILL.md`]: SKILL_MD,
      },
    },
  ].map((p) => ({ ...p, version: FIXTURE_VERSION }));
}

/**
 * Start a loopback npm registry that serves only the fixture packages. Every other request gets a
 * 404, so an install that reaches for any other package fails instead of going to the network.
 *
 * @returns {Promise<{ url: string, requests: string[], close: () => Promise<void> }>}
 */
export async function startFixtureRegistry(packages = fixturePackages()) {
  const tarballs = new Map();
  const docs = new Map();
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    let key;
    try {
      key = decodeURIComponent(url.pathname.slice(1));
    } catch {
      key = '';
    }
    requests.push(`${req.method} ${key}`);
    const send = (status, type, body) => {
      res.writeHead(status, { 'content-type': type, 'content-length': body.length });
      res.end(body);
    };
    if (req.method === 'GET' && tarballs.has(key)) return send(200, 'application/octet-stream', tarballs.get(key));
    if (req.method === 'GET' && docs.has(key)) return send(200, 'application/json', Buffer.from(docs.get(key)));
    return send(404, 'application/json', Buffer.from('{"error":"not found"}'));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  const base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  for (const pkg of packages) {
    const tgz = buildPackageTarball(pkg.files);
    const file = `-/tarballs/${pkg.name.replace(/[@/]/g, '_')}-${pkg.version}.tgz`;
    tarballs.set(file, tgz);
    const meta = JSON.parse(pkg.files['package.json']);
    docs.set(
      pkg.name,
      JSON.stringify({
        name: pkg.name,
        'dist-tags': { latest: pkg.version },
        versions: {
          [pkg.version]: {
            ...meta,
            _id: `${pkg.name}@${pkg.version}`,
            dist: {
              tarball: `${base}/${file}`,
              shasum: crypto.createHash('sha1').update(tgz).digest('hex'),
              integrity: `sha512-${crypto.createHash('sha512').update(tgz).digest('base64')}`,
            },
          },
        },
      })
    );
  }
  return {
    url: `${base}/`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
