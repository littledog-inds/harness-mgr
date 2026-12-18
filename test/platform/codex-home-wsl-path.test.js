import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getCodexHome } from '../../src/platform.js';
import { scanHarnessConfigsAndMcps } from '../../src/ecosystem/mcp.js';
import { scanHooksAndPlugins } from '../../src/ecosystem/hooks.js';
import { buildGlobalConfigTargets, validateConfigSyntax } from '../../src/doctor/syntax.js';

// JSON.stringify doubles backslashes on win32; escape the needle the same way.
const inJson = (obj, needle) => JSON.stringify(obj).includes(JSON.stringify(needle).slice(1, -1));

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hm-629-'));

test('#629 getCodexHome: env override, tilde expansion, fallback', () => {
  const home = tmp();
  assert.equal(getCodexHome(home, {}), path.join(home, '.codex'));
  assert.equal(getCodexHome(home, { CODEX_HOME: '  ' }), path.join(home, '.codex'));
  assert.equal(getCodexHome(home, { CODEX_HOME: '~/alt' }), path.join(home, 'alt'));
  const abs = path.join(tmp(), 'c');
  assert.equal(getCodexHome(home, { CODEX_HOME: abs }), abs);
});

test('#629 custom CODEX_HOME is read by MCP scan, hooks scan and doctor syntax', () => {
  const home = tmp();
  const custom = tmp();
  fs.writeFileSync(path.join(custom, 'config.toml'), '[mcp_servers.alpha]\ncommand = "node"\n[profiles.zed]\nmodel = "x"\n');
  const env = { CODEX_HOME: custom };

  const mcp = scanHarnessConfigsAndMcps({ opts: { homeDir: home, env } });
  assert.ok(mcp.mcpServers.some((s) => s.name === 'alpha' && s.harnessId === 'codex'));
  const cfg = mcp.configs.find((c) => c.id === 'codex');
  assert.ok(inJson(cfg.entries ?? cfg, custom), 'config entry points at CODEX_HOME');

  const hooks = scanHooksAndPlugins({ homeDir: home, env, cwd: null });
  assert.ok(inJson(hooks, path.join(custom, 'config.toml')), 'hooks scan reads CODEX_HOME');

  const targets = buildGlobalConfigTargets(home, null, process.platform, null, custom);
  assert.ok(targets.some((t) => t.harness === 'codex' && t.filePath === path.join(custom, 'config.toml')));

  fs.writeFileSync(path.join(custom, 'config.toml'), 'not = [valid');
  const res = validateConfigSyntax({ homeDir: home, env, cwd: null });
  assert.ok(inJson(res, path.join(custom, 'config.toml')));
});

test('#629 explicit homeDir without env ignores ambient CODEX_HOME', () => {
  const home = tmp();
  const prev = process.env.CODEX_HOME;
  process.env.CODEX_HOME = tmp();
  try {
    const res = validateConfigSyntax({ homeDir: home, cwd: null });
    assert.ok(!inJson(res, process.env.CODEX_HOME));
    const targets = buildGlobalConfigTargets(home);
    assert.ok(targets.some((t) => t.filePath === path.join(home, '.codex', 'config.toml')));
  } finally {
    if (prev === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prev;
  }
});

test('#629 WSL: /mnt/<drive> PATH dirs are dropped; native Linux keeps them', { skip: process.platform !== 'linux' }, () => {
  const code =
    "import('./src/ecosystem/shared.js').then(m=>console.log(JSON.stringify(m.parsePathEnvDirs('/mnt/c/Windows:/mnt/D/x:/usr/bin:/mnt/cc'))))";
  const run = (extra) =>
    JSON.parse(
      spawnSync(process.execPath, ['-e', code], {
        cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'),
        env: { PATH: process.env.PATH, ...extra },
        encoding: 'utf8',
        shell: false,
      }).stdout
    );
  assert.deepEqual(run({ WSL_DISTRO_NAME: 'Ubuntu' }), ['/usr/bin', '/mnt/cc']);
  if (!fs.existsSync('/proc/sys/fs/binfmt_misc/WSLInterop')) {
    assert.deepEqual(run({}), ['/mnt/c/Windows', '/mnt/D/x', '/usr/bin', '/mnt/cc']);
  }
});
