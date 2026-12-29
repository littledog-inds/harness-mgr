// Physical evidence independent of hm's version cache and the update exit code.
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { resolveCatalogMcpServer } from '../../src/mcp-install.js';
import { getCatalogLspWiring } from '../../src/ecosystem/lsp-wiring.js';
import { readFileHash, readRegularFileNoFollowSafe, writeFileAtomic } from '../../src/fs-safe.js';
import { getBinaryVersionSignature, recordBinaryVersionCache } from '../../src/versions.js';
import { isConfinedToSandbox } from '../../src/sandbox-probes.js';
import { buildSandboxBinDirs, parseSkillFrontmatter } from './discover-live-core.mjs';

const safeName = (name) => typeof name === 'string' && /^[a-z0-9][a-z0-9._-]{0,150}$/i.test(name);
const key = (file) => process.platform === 'win32' ? path.normalize(file).toLowerCase() : path.normalize(file);

function confined(root, file) {
  const real = fs.realpathSync.native(file);
  if (!isConfinedToSandbox(real, root, root)) throw new Error('Outside sandbox');
  return real;
}

function read(root, file) {
  const result = readRegularFileNoFollowSafe(confined(root, file), { maxBytes: 1024 * 1024, skipTruncated: true });
  if (result.status !== 'ok' || result.truncated) throw new Error('Invalid sandbox file');
  return result.raw;
}

// Seed before running any upstream code. Compare the complete launch spec after the update.
export function seedWiring(item, layout) {
  if (item.qaCategory === 'mcps') {
    const { server } = resolveCatalogMcpServer(item, { env: {} });
    const { name: serverName, command, args, env } = server;
    const spec = { command, args, ...(env ? { env } : {}) };
    writeFileAtomic(layout.claudeConfig, JSON.stringify({ mcpServers: { [serverName]: spec } }), { mode: 0o600 });
    return { file: layout.claudeConfig, section: 'mcpServers', serverName, spec };
  }
  if (item.qaCategory === 'lsps') {
    const { serverName, command, args, extensions } = getCatalogLspWiring(item.id);
    const spec = { command: [command, ...args], extensions: Object.keys(extensions) };
    writeFileAtomic(layout.opencodeConfig, JSON.stringify({ lsp: { [serverName]: spec } }), { mode: 0o600 });
    return { file: layout.opencodeConfig, section: 'lsp', serverName, spec };
  }
  return null;
}

export function checkWiring(layout, wiring) {
  if (!wiring) return null;
  const { file, section, serverName, spec } = wiring;
  const actual = JSON.parse(read(layout.root, file))?.[section];
  return isDeepStrictEqual(actual, { [serverName]: spec }) ? null : 'changed-wiring';
}

// Hash binaries in chunks. A native launcher (e.g. ruff.exe) can be tens of MiB.
export function sameLauncher(file, target) {
  const hash = readFileHash(target);
  return hash !== null && readFileHash(file) === hash;
}

// Windows uv copies entry points. A venv-only downgrade leaves those copies at latest.
// Refresh only at seed time, so the post-upgrade check still detects a stale copy.
export function refreshUvLaunchers(layout, name) {
  const bin = confined(layout.root, layout.localBin);
  const scripts = confined(layout.root, path.join(layout.uvToolDir, name, 'Scripts'));
  if (key(bin) !== key(layout.localBin)) throw new Error('Invalid uv bin');
  for (const ent of fs.readdirSync(bin, { withFileTypes: true })) {
    if (!ent.isFile() || !safeName(ent.name) || !ent.name.toLowerCase().endsWith('.exe')) continue;
    const dest = path.join(bin, ent.name);
    const target = confined(scripts, path.join(scripts, ent.name));
    if (sameLauncher(dest, target)) continue;
    const tmp = path.join(bin, ent.name + '.seed');
    fs.copyFileSync(target, tmp, fs.constants.COPYFILE_EXCL);
    fs.renameSync(tmp, dest);
  }
}

// Sandboxed LSP scans never execute --version. Supply only the observed distribution
// version, keyed to the verified launcher's signature. hm still resolves latest and
// decides whether an update is needed. Never change the host cache or probe policy.
export function cacheUvLspVersion(layout, command, version) {
  const cacheDir = confined(layout.root, layout.hmCache);
  const launcher = path.join(layout.localBin, command + (process.platform === 'win32' ? '.exe' : ''));
  confined(layout.root, launcher);
  const sig = getBinaryVersionSignature(launcher);
  if (!sig || key(cacheDir) !== key(layout.hmCache)) throw new Error('Invalid sandbox cache');
  recordBinaryVersionCache([{ ...sig, version }], { cacheDir });
}

// An LSP or MCP may start a long-running server even for --version. Check the owning
// package and *every* launcher against its bin map instead of starting a server.
export function checkPackageShims(item, layout, pin, expected, activePath, previousBins) {
  const win = process.platform === 'win32';
  const command = item.mcpConfig?.command || item.checkCmd;
  const npm = pin.source === 'npm';
  const owner = npm ? layout.npmBin : layout.localBin;
  const bins = new Map();
  if (npm) {
    const pkg = confined(layout.root, path.join(layout.npmModules, pin.name));
    if (key(pkg) !== key(path.join(layout.npmModules, pin.name))) return 'invalid-bin';
    const manifest = JSON.parse(read(pkg, path.join(pkg, 'package.json')));
    if (manifest.name !== pin.name || manifest.version !== expected) return 'stale-package';
    // Utility status needs a command. Require both the catalog and the installed
    // manifest to agree before treating a missing launcher as intentional (#1492).
    const bin = manifest.bin;
    const noBins = manifest.directories?.bin === undefined && (bin === undefined || isDeepStrictEqual(bin, {}));
    if (noBins && item.discoverKind === 'utility' && item.checkCmd === null &&
        !item.altCmds?.length && !item.commands?.length && !command) return 'package-only-utility';
    const mapping = typeof bin === 'string' ? { [pin.name.split('/').at(-1)]: bin } : bin;
    for (const [name, rel] of Object.entries(mapping || {})) {
      if (!safeName(name) || typeof rel !== 'string' || rel.includes('\\') || rel.includes(':') ||
          path.isAbsolute(rel) || rel.split('/').includes('..')) return 'invalid-bin';
      const file = confined(pkg, path.join(pkg, rel));
      if (!fs.statSync(file).isFile()) return 'invalid-bin';
      bins.set(name, file);
    }
  } else {
    if (!safeName(command)) return 'invalid-command';
    const venv = confined(layout.root, path.join(layout.uvToolDir, pin.name));
    bins.set(command, confined(venv, path.join(venv, win ? 'Scripts' : 'bin', command + (win ? '.exe' : ''))));
  }
  if (!bins.has(command)) return 'missing-command';
  const names = new Set([...previousBins, ...bins.keys()]);
  const found = new Set();
  let active = !activePath;
  for (const dir of [...buildSandboxBinDirs(layout), layout.toolchainsBin]) {
    if (key(confined(layout.root, dir)) !== key(dir)) return 'unconfined-bin';
    for (const name of names) {
      for (const ext of win ? ['.exe', '.cmd', '.ps1', '.bat', ''] : ['']) {
        const file = path.join(dir, name + ext);
        if (!fs.lstatSync(file, { throwIfNoEntry: false })) continue;
        if (key(dir) !== key(owner)) return 'duplicate-shim';
        const target = bins.get(name);
        if (!target) return 'stale-shim';
        const real = confined(layout.root, file);
        if (win && npm) {
          if (!['.cmd', '.ps1', ''].includes(ext)) return 'duplicate-shim';
          const rel = path.relative(dir, target).replaceAll('\\', '/');
          const script = read(layout.root, file).replaceAll('\\', '/');
          const base = ext === '.cmd' ? '%dp0%' : '$basedir';
          if (!script.includes('"' + base + '/' + rel + '"')) return 'stale-shim';
        } else if (win) {
          // uv copies Windows launchers instead of symlinking them.
          if (ext !== '.exe' || !sameLauncher(real, target)) return 'stale-shim';
        } else if (real !== target || !(fs.statSync(real).mode & 0o111)) return 'stale-shim';
        if (!win || ['.cmd', '.exe'].includes(ext)) found.add(name);
        if (name === command && activePath && key(file) === key(activePath)) active = true;
      }
    }
  }
  if (!active || found.size !== bins.size) return 'missing-shim';
  for (const name of bins.keys()) previousBins.add(name);
  return null;
}

// A skill pack version is a repository tag, not the individual skills' frontmatter versions.
// Snapshot the catalog skills at both tags before the installer can change either checkout.
export function taggedSkills(root, ids) {
  const files = new Map();
  let hasManifest = false;
  if (key(fs.realpathSync.native(root)) !== key(root)) throw new Error('Invalid tag directory');
  const walk = (dir, depth) => {
    if (depth > 10 || key(confined(root, dir)) !== key(dir)) throw new Error('Invalid skill tree');
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, ent.name);
      if (ent.isDirectory() && ent.name !== '.git') walk(file, depth + 1);
      if (ent.name !== 'SKILL.md') continue;
      hasManifest = true;
      if (!ent.isFile()) continue;
      const text = read(root, file).replaceAll('\r\n', '\n');
      const { name } = parseSkillFrontmatter(text);
      if (!ids.includes(name)) continue;
      if (files.has(name) && files.get(name) !== text) throw new Error('Ambiguous skill');
      files.set(name, text);
    }
  };
  walk(root, 0);
  return hasManifest ? files : null;
}

export function checkSkills(item, layout, status, tagged) {
  if (!Array.isArray(status?.skills) || !item.skillIds?.length) return 'missing-skills';
  if (key(confined(layout.root, layout.home)) !== key(layout.home)) return 'missing-skills';
  for (const id of item.skillIds) {
    if (!safeName(id) || !tagged.has(id) || !status.skills.some((s) => s?.name === id)) return 'missing-skills';
    for (const root of [layout.agentsSkillsDir, layout.claudeSkillsDir]) {
      const content = read(layout.home, path.join(root, id, 'SKILL.md')).replaceAll('\r\n', '\n');
      if (content !== tagged.get(id) || parseSkillFrontmatter(content).name !== id) return 'stale-skill';
    }
  }
  return null;
}
