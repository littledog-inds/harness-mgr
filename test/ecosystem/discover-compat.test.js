import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  validateRegistryPayload,
  loadBundledRegistry,
  writeCachedRemoteRegistry,
  readCachedRemoteRegistry,
  getActiveRegistry,
} from '../../src/registry.js';
import { buildDiscoverCatalog, formatWorksWith, collectInstalledCompatIds } from '../../src/discover.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REGISTRY_JSON_PATH = path.resolve(__dirname, '..', '..', 'catalog', 'registry.json');
const SAFE_WORKS_WITH_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;

test('registry: validateRegistryPayload accepts valid worksWith and deduplicates tokens', () => {
  const validated = validateRegistryPayload({
    schemaVersion: 2,
    updatedAt: '2026-12-06',
    utilities: [
      {
        id: 'util-exclusive',
        name: 'Exclusive Util',
        worksWith: ['claude'],
      },
      {
        id: 'util-multi-dedupe',
        name: 'Multi Util',
        worksWith: ['claude', 'codex', 'claude', 'opencode', 'codex'],
      },
      {
        id: 'util-universal',
        name: 'Universal Util',
        worksWith: ['any'],
      },
      {
        id: 'util-max-16',
        name: 'Max 16 Util',
        worksWith: Array.from({ length: 16 }, (_, i) => `tool-${i + 1}`),
      },
      {
        id: 'util-omitted',
        name: 'Omitted Util',
      },
    ],
    mcps: [
      {
        id: 'mcp-sample',
        name: 'Sample MCP',
        worksWith: ['mcp-clients'],
      },
    ],
    skills: [
      {
        id: 'skill-sample',
        name: 'Sample Skill',
        worksWith: ['skills-agents'],
      },
    ],
    lsps: [
      {
        id: 'lsp-sample',
        name: 'Sample LSP',
        worksWith: ['lsp-editors'],
      },
    ],
  });

  assert.ok(validated, 'Payload should validate');
  assert.deepEqual(validated.utilities.find((u) => u.id === 'util-exclusive').worksWith, ['claude']);
  assert.deepEqual(validated.utilities.find((u) => u.id === 'util-multi-dedupe').worksWith, [
    'claude',
    'codex',
    'opencode',
  ]);
  assert.deepEqual(validated.utilities.find((u) => u.id === 'util-universal').worksWith, ['any']);
  assert.equal(validated.utilities.find((u) => u.id === 'util-max-16').worksWith.length, 16);
  assert.equal(validated.utilities.find((u) => u.id === 'util-omitted').worksWith, null);
  assert.deepEqual(validated.mcps[0].worksWith, ['mcp-clients']);
  assert.deepEqual(validated.skills[0].worksWith, ['skills-agents']);
  assert.deepEqual(validated.lsps[0].worksWith, ['lsp-editors']);
});

test('registry: validateRegistryPayload rejects malformed worksWith types, tokens, empty arrays, and >16 items', () => {
  const malformedCases = [
    { id: 'bad-string', worksWith: 'claude' },
    { id: 'bad-number', worksWith: 42 },
    { id: 'bad-object', worksWith: { claude: true } },
    { id: 'bad-empty', worksWith: [] },
    { id: 'bad-non-string-el', worksWith: ['claude', 123] },
    { id: 'bad-null-el', worksWith: ['claude', null] },
    { id: 'bad-uppercase', worksWith: ['Claude'] },
    { id: 'bad-space', worksWith: ['claude code'] },
    { id: 'bad-empty-token', worksWith: [''] },
    { id: 'bad-leading-dash', worksWith: ['-claude'] },
    { id: 'bad-path-traversal', worksWith: ['../etc'] },
    { id: 'bad-double-dot', worksWith: ['foo..bar'] },
    { id: 'bad-ansi', worksWith: ['\x1b[31mclaude\x1b[0m'] },
    { id: 'bad-too-long', worksWith: ['a'.repeat(33)] },
    { id: 'bad-too-many', worksWith: Array.from({ length: 17 }, (_, i) => `h-${i + 1}`) },
  ];

  const validated = validateRegistryPayload({
    schemaVersion: 2,
    utilities: malformedCases.map((tc) => ({
      id: tc.id,
      name: tc.id,
      worksWith: tc.worksWith,
    })),
  });

  assert.ok(validated);
  for (const tc of malformedCases) {
    const entry = validated.utilities.find((u) => u.id === tc.id);
    assert.ok(entry, `Entry ${tc.id} should be present with stripped invalid worksWith`);
    assert.equal(entry.worksWith, null, `Malformed worksWith for ${tc.id} must be rejected to null`);
  }
});

test('registry: remote cache write/read and bundled merge preserve worksWith metadata', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-compat-cache-'));
  try {
    const url = 'https://example.com/registry.json';
    const remotePayload = {
      schemaVersion: 2,
      updatedAt: '2026-12-06',
      utilities: [
        {
          id: 'util-ccstatusline',
          name: 'ccstatusline',
          description: 'Remote override without worksWith should inherit bundled worksWith',
        },
        {
          id: 'util-remote-custom',
          name: 'Remote Custom Util',
          worksWith: ['claude', 'gemini'],
        },
      ],
    };

    const ok = writeCachedRemoteRegistry(remotePayload, url, Date.now(), tmpDir);
    assert.equal(ok, true, 'Cache write should succeed');

    const cached = readCachedRemoteRegistry(url, tmpDir);
    assert.ok(cached?.data, 'Cached remote registry should reload cleanly');
    assert.deepEqual(
      cached.data.utilities.find((u) => u.id === 'util-remote-custom').worksWith,
      ['claude', 'gemini']
    );

    const active = getActiveRegistry({ registryUrl: url, cacheDir: tmpDir });
    assert.deepEqual(
      active.utilities.find((u) => u.id === 'util-remote-custom').worksWith,
      ['claude', 'gemini']
    );
    assert.deepEqual(
      active.utilities.find((u) => u.id === 'util-ccstatusline').worksWith,
      ['claude'],
      'Bundled worksWith should be preserved when remote entry omits it'
    );
  } finally {
    rmTemp(tmpDir);
  }
});

test('catalog: every utility, MCP, skill, and LSP in catalog/registry.json has valid non-empty worksWith', () => {
  const raw = JSON.parse(fs.readFileSync(REGISTRY_JSON_PATH, 'utf8'));
  const bundled = loadBundledRegistry();

  for (const cat of ['utilities', 'mcps', 'skills', 'lsps']) {
    assert.ok(Array.isArray(raw[cat]) && raw[cat].length > 0, `${cat} must be non-empty`);
    assert.equal(bundled[cat].length, raw[cat].length, `all ${cat} entries must pass validation`);

    for (const entry of bundled[cat]) {
      assert.ok(
        Array.isArray(entry.worksWith) && entry.worksWith.length > 0 && entry.worksWith.length <= 16,
        `${cat}/${entry.id} must have a valid non-empty worksWith array`
      );
      for (const tok of entry.worksWith) {
        assert.match(tok, SAFE_WORKS_WITH_RE, `${cat}/${entry.id} token "${tok}" must match schema`);
      }
      assert.equal(
        new Set(entry.worksWith).size,
        entry.worksWith.length,
        `${cat}/${entry.id} worksWith must not contain duplicate tokens`
      );
    }
  }

  // Spot-check critical accuracy requirements
  const ccstatusline = bundled.utilities.find((u) => u.id === 'util-ccstatusline');
  assert.ok(ccstatusline);
  assert.deepEqual(ccstatusline.worksWith, ['claude']);
  assert.equal(formatWorksWith(ccstatusline).label, 'Claude Code only');

  const ccusage = bundled.utilities.find((u) => u.id === 'util-ccusage');
  assert.ok(ccusage);
  assert.deepEqual(ccusage.worksWith, ['claude', 'codex', 'opencode']);

  const mcpInspector = bundled.utilities.find((u) => u.id === 'util-mcp-inspector');
  assert.ok(mcpInspector);
  assert.deepEqual(mcpInspector.worksWith, ['mcp-clients']);

  const ripgrep = bundled.utilities.find((u) => u.id === 'util-ripgrep');
  assert.ok(ripgrep);
  assert.deepEqual(ripgrep.worksWith, ['any']);

  for (const mcp of bundled.mcps) {
    assert.ok(mcp.worksWith.includes('mcp-clients'), `${mcp.id} should include mcp-clients`);
  }
  for (const lsp of bundled.lsps) {
    assert.ok(lsp.worksWith.includes('lsp-editors'), `${lsp.id} should include lsp-editors`);
  }
});

test('discover: formatWorksWith handles exclusive, multi-harness, universal, installed matching, and unknown/missing IDs', () => {
  // Single exclusive harness
  const exclusive = formatWorksWith({ worksWith: ['claude'] }, [
    { id: 'claude', installed: true },
    { id: 'codex', installed: false },
  ]);
  assert.equal(exclusive.label, 'Claude Code only');
  assert.deepEqual(exclusive.tokens, ['claude']);
  assert.deepEqual(exclusive.matchedInstalled, ['claude']);
  assert.equal(exclusive.isUniversal, false);
  assert.equal(exclusive.isExclusive, true);

  // Exclusive harness when not installed
  const exclusiveUnmatched = formatWorksWith({ worksWith: ['claude'] }, ['codex']);
  assert.equal(exclusiveUnmatched.label, 'Claude Code only');
  assert.deepEqual(exclusiveUnmatched.matchedInstalled, []);
  assert.equal(exclusiveUnmatched.isExclusive, true);

  // Multi-harness list with partial installed match
  const multi = formatWorksWith({ worksWith: ['claude', 'codex', 'opencode'] }, [
    { id: 'claude', installed: true },
    { id: 'codex', installed: false },
    { id: 'opencode', installed: true },
  ]);
  assert.equal(multi.label, 'Claude Code · Codex · OpenCode');
  assert.deepEqual(multi.tokens, ['claude', 'codex', 'opencode']);
  assert.deepEqual(multi.matchedInstalled, ['claude', 'opencode']);
  assert.equal(multi.isUniversal, false);
  assert.equal(multi.isExclusive, false);

  // Universal tokens keep universal label without claiming arbitrary unverified protocol matches
  const anyRes = formatWorksWith({ worksWith: ['any'] }, ['claude', 'agy']);
  assert.equal(anyRes.label, 'Any CLI / Editor');
  assert.equal(anyRes.isUniversal, true);
  assert.equal(anyRes.isExclusive, false);
  assert.deepEqual(anyRes.matchedInstalled, []);

  const mcpRes = formatWorksWith({ worksWith: ['mcp-clients'] }, ['claude']);
  assert.equal(mcpRes.label, 'Any MCP client (Claude, Codex, OpenCode, Cursor, …)');
  assert.equal(mcpRes.isUniversal, true);
  assert.equal(mcpRes.isExclusive, false);

  const lspRes = formatWorksWith({ worksWith: ['lsp-editors'] });
  assert.equal(lspRes.label, 'Any LSP editor / harness');
  assert.equal(lspRes.isUniversal, true);
  assert.equal(lspRes.isExclusive, false);

  const skillsRes = formatWorksWith({ worksWith: ['skills-agents'] });
  assert.equal(skillsRes.label, 'Agent Skills (Claude, Codex, Antigravity, OpenCode, …)');
  assert.equal(skillsRes.isUniversal, true);
  assert.equal(skillsRes.isExclusive, false);

  // Unknown harness IDs and prototype-key names never crash or return undefined
  const unknownSingle = formatWorksWith({ worksWith: ['future-agent'] }, ['future-agent']);
  assert.equal(typeof unknownSingle.label, 'string');
  assert.ok(unknownSingle.label.includes('future-agent'));
  assert.equal(unknownSingle.isExclusive, true);
  assert.deepEqual(unknownSingle.matchedInstalled, ['future-agent']);

  const protoSafe = formatWorksWith({ worksWith: ['constructor', 'toString'] }, new Set(['constructor']));
  assert.equal(protoSafe.label, 'constructor · tostring');
  assert.deepEqual(protoSafe.matchedInstalled, ['constructor']);

  const unknownMulti = formatWorksWith({ worksWith: ['claude', 'future-agent'] });
  assert.equal(unknownMulti.label, 'Claude Code · future-agent');
  assert.equal(unknownMulti.isExclusive, false);

  // Missing / null / empty / non-string inputs never crash or return undefined
  for (const bad of [null, undefined, {}, { worksWith: null }, { worksWith: [] }, { worksWith: [123, null, ''] }]) {
    const empty = formatWorksWith(bad);
    assert.equal(empty.label, '');
    assert.deepEqual(empty.tokens, []);
    assert.deepEqual(empty.matchedInstalled, []);
    assert.equal(empty.isUniversal, false);
    assert.equal(empty.isExclusive, false);
  }
});

test('discover: buildDiscoverCatalog attaches worksWith and worksWithLabel to Discover items', () => {
  const catalog = buildDiscoverCatalog(
    {
      harnesses: [
        { id: 'claude', name: 'Claude Code', installed: true },
        { id: 'codex', name: 'OpenAI Codex CLI', installed: false },
      ],
      desktopInfo: {
        installed: [
          { id: 'app-vscode', name: 'VS Code' },
          { id: 'cursor-ide', harnessId: 'cursor', name: 'Cursor' },
        ],
      },
      ecosystem: { mcpServers: [], skills: [], lsps: [] },
    },
    { includeInstalledApps: true, registry: loadBundledRegistry() }
  );

  const awesomeCopilot = catalog.find((it) => it.id === 'skill-awesome-copilot');
  assert.ok(awesomeCopilot);
  assert.ok(
    awesomeCopilot.worksWithInfo?.matchedInstalled?.includes('vscode'),
    'Installed desktop editors (VS Code) must match worksWith compatibility targets'
  );
  const compatIds = collectInstalledCompatIds({
    harnesses: [],
    desktopInfo: {
      installed: [
        { id: 'cursor-ide', harnessId: 'cursor', name: 'Cursor' },
        { id: 'claude-desktop', harnessId: 'claude', name: 'Claude Desktop' },
        { id: 'vscode', harnessId: 'copilot', name: 'VS Code' },
        { id: 'zed-editor', name: 'Zed Editor' },
        { id: 'windsurf-ide', name: 'Windsurf' },
      ],
    },
  });
  assert.ok(compatIds.has('cursor'), 'Cursor IDE desktop app must map to cursor');
  assert.ok(compatIds.has('vscode'), 'VS Code desktop app must map to vscode');
  assert.ok(compatIds.has('zed'), 'Zed Editor (zed-editor) must map to zed');
  assert.ok(compatIds.has('windsurf'), 'Windsurf (windsurf-ide) must map to windsurf');
  assert.equal(compatIds.has('claude'), false, 'Claude Desktop must not count as Claude Code CLI');
  assert.equal(compatIds.has('copilot'), false, 'VS Code alone must not count as Copilot CLI');

  const ccstatusline = catalog.find((it) => it.id === 'util-ccstatusline');
  assert.ok(ccstatusline);
  assert.deepEqual(ccstatusline.worksWith, ['claude']);
  assert.equal(ccstatusline.worksWithLabel, 'Claude Code only');

  const ccusage = catalog.find((it) => it.id === 'util-ccusage');
  assert.ok(ccusage);
  assert.deepEqual(ccusage.worksWith, ['claude', 'codex', 'opencode']);
  assert.equal(ccusage.worksWithLabel, 'Claude Code · Codex · OpenCode');

  for (const kind of ['utility', 'mcp', 'skill', 'lsp']) {
    const items = catalog.filter((it) => it.discoverKind === kind);
    assert.ok(items.length > 0, `Expected ${kind} items in Discover catalog`);
    for (const it of items) {
      assert.ok(Array.isArray(it.worksWith) && it.worksWith.length > 0, `${it.id} missing worksWith`);
      assert.ok(typeof it.worksWithLabel === 'string' && it.worksWithLabel.length > 0, `${it.id} missing worksWithLabel`);
    }
  }
});
