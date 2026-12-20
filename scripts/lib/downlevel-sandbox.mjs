// Sandbox seeding for the Fuzz Monkey downlevel QA runner (#680), on top of the Fuzz Monkey
// lifecycle sandbox (#630). A round builds a fresh sandbox, installs every planned harness and
// ecosystem item at its downlevel version through the fake package managers (the same install
// commands hm itself would run), pins "latest" to the target version in hm's version cache, drops
// the package managers the profile does not have, plants drifted skill copies and user files, and
// is destroyed at the end.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { HARNESS_CATALOG } from '../../src/catalog.js';
import { getWinPathExts, writeFileAtomic } from '../../src/fs-safe.js';
import { writeNodeLtsCache } from '../../src/node-runtime.js';
import { loadBundledRegistry } from '../../src/registry.js';
import { extractSemver, resolveStandaloneInstallerCommand } from '../../src/utilities.js';
import { extractToolSpecificVersion } from '../../src/utility-version-helpers.js';
import { writeVersionCache } from '../../src/versions.js';
import { resolveWindowsNpmNodeShim } from '../../src/updater.js';
import {
  CORE_DOWNLEVEL_RUNTIMES,
  NODE_LTS_TARGET,
  SHIM_RUNTIME,
  buildShimPackages,
  createFuzzMonkeySandbox,
  installArgv,
  recordSandboxOsPkgOwner,
  runIn,
  seedForeignRuntimeProfile,
  setupNativePmShims,
  shutdownChildren,
  stopAllChildren,
  writeShimConfig,
} from './fuzz-monkey-sandbox.mjs';
import { BLOCKED_STUB_MARKER, SHIM_PM_BINS, classifyCommand, writeLauncher, writePmShims } from './fuzz-monkey-shim-runtime.mjs';
import { PM_PROFILES, TARGET_VERSION } from './downlevel-plan.mjs';

const IS_WIN = process.platform === 'win32';
// npm harnesses every platform can seed, tried in order when no planned harness could be.
const FALLBACK_HARNESSES = Object.freeze(['codex', 'gemini', 'pi']);
const writePrivate = (file, text) => writeFileAtomic(file, text, { mode: 0o600 });

/** The #630 sandbox for a downlevel plan: online, fast shims, no preinstalled harness launchers. */
export function createDownlevelSandbox(plan, { parent } = {}) {
  const e = plan.env;
  const row = { sandboxPath: e.sandboxPath, npmPrefix: e.npmPrefix, codexHome: e.codexHome, xdg: e.xdg, lang: e.lang === 'C' ? 'C' : 'utf8', color: e.color, term: 'xterm-256color', offline: 'online', shims: 'fast', targets: 'none', runtimeProfile: 'default' };
  const sb = createFuzzMonkeySandbox(row, parent ? { parent } : {});
  // Refusing fallback stubs live after all sandbox install dirs and before host dirs, so
  // uninstalling a seeded PM-shim utility (util-uv/util-go/util-rustup) never exposes host PATH.
  const blockedFallbackDir = path.join(sb.root, 'shims-blocked');
  fs.mkdirSync(blockedFallbackDir, { recursive: true, mode: 0o700 });
  sb.blockedFallbackDir = blockedFallbackDir;
  const pathParts = String(sb.env.PATH || '').split(path.delimiter);
  const hostIdx = pathParts.findIndex((d) => d && !d.startsWith(sb.top + path.sep));
  if (hostIdx >= 0) pathParts.splice(hostIdx, 0, blockedFallbackDir);
  else pathParts.push(blockedFallbackDir);
  sb.env.PATH = pathParts.join(path.delimiter);
  const nativePm = PM_PROFILES[e.profile]?.nativePm;
  if (nativePm && !IS_WIN) setupNativePmShims(sb, nativePm);
  liveSandboxes.add(sb.top);
  return sb;
}

// Sandboxes not yet destroyed, so an abort (second Ctrl+C) can still delete them.
const liveSandboxes = new Set();

/** Delete every sandbox this process created and has not destroyed yet. */
export async function destroyAllSandboxes() {
  await shutdownChildren();
  for (const top of liveSandboxes) fs.rmSync(top, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  liveSandboxes.clear();
}

/** Run one fake package manager directly through the shim runtime (no shell, no .cmd wrapper). */
const runPm = (sb, argv) => runIn(sb, process.execPath, [SHIM_RUNTIME, 'pm', ...argv], { timeoutMs: 60_000 });

function setPins(sb, pins) {
  const config = JSON.parse(fs.readFileSync(sb.shimConfig, 'utf8'));
  if (pins) config.pins = pins;
  else delete config.pins;
  writePrivate(sb.shimConfig, `${JSON.stringify(config, null, 2)}\n`);
}

/** SKILL.md text that depends on the name and version only, so equal versions are equal files. */
export const skillText = (name, version) => `---\nname: ${name}\ndescription: Fuzz Monkey downlevel drift fixture.\nversion: ${version}\n---\n\n# ${name} ${version}\n`;

// Status detects utilities by command, not by npm manifest. Keep package-only installs
// in the walk, but exempt them from status only when the bundled catalog agrees.
// An empty shim list alone could mean discover lost a command (#1287).
export function seededUtilitiesForStatus(seeded, utilities) {
  const packageOnly = new Set(utilities
    .filter((u) => u.checkCmd === null && !u.altCmds?.length)
    .map((u) => u.id));
  return seeded.filter((s) => s.kind === 'utility' && (s.bins.length > 0 || !packageOnly.has(s.id)));
}

/**
 * Seed the sandbox for `plan`. Items whose install does not run through a fake package manager on
 * this platform are returned in `skipped` with the reason, never silently dropped.
 *
 * @param {any} sb sandbox from createDownlevelSandbox
 * @param {any} plan
 * @param {any[]} discovered `hm discover --limit all --json` from the same sandbox
 */
export async function seedEnvironment(sb, plan, discovered) {
  const { packages, runnable } = buildShimPackages(discovered, classifyCommand);
  writeShimConfig(sb, packages);
  const specs = new Map(Object.values(packages).filter((p) => !p.companion).map((p) => [p.id, p]));
  const byId = new Map((Array.isArray(discovered) ? discovered : []).map((x) => [x.id, x]));
  const wanted = [...plan.harnesses.map((h) => ({ ...h, kind: 'harness' })), ...plan.items];
  // If no planned harness can be seeded on this platform (Windows PowerShell installers, say), the
  // first seedable npm harness stands in, so a round never passes with nothing to update.
  const fallbacks = FALLBACK_HARNESSES.filter((id) => !wanted.some((w) => w.id === id)).map((id) => ({ id, from: plan.harnesses[0]?.from || '1.0.0', kind: 'harness', fallback: true }));
  setPins(sb, Object.fromEntries([...wanted, ...fallbacks].map((w) => [w.id, w.from])));
  const seeded = [];
  const skipped = [];
  const seedOne = async (w) => {
    const item = byId.get(w.id);
    const argv = installArgv(item?.defaultInstall || item?.install);
    const cls = argv && classifyCommand(argv[0], argv.slice(1));
    if (!item || !argv || !cls || cls.op !== 'install' || !specs.has(w.id)) {
      skipped.push({ id: w.id, reason: item ? 'install not modelled on this platform' : 'not in the catalog on this platform' });
      return false;
    }
    const r = await runPm(sb, argv);
    if (r.code !== 0) {
      skipped.push({ id: w.id, reason: `seed install exited ${r.code}` });
      return false;
    }
    seeded.push({ id: w.id, kind: w.kind, from: w.from, pm: argv[0], bins: specs.get(w.id).bins || [], ...(w.fallback ? { fallback: true } : {}) });
    return true;
  };
  for (const w of wanted.filter((x) => x.kind === 'harness')) await seedOne(w);
  if (!seeded.length) {
    for (const f of fallbacks) if (await seedOne(f)) break;
    if (!seeded.length) throw new Error('setup: could not seed any downlevel harness');
  }
  for (const w of wanted.filter((x) => x.kind !== 'harness')) await seedOne(w);
  setPins(sb, null);

  // hm reads "latest" from its version cache when the registry is unreachable (the sandbox proxy
  // is dead), so every harness and utility with an upstream source resolves to its target version.
  const cache = {};
  const ts = Date.now();
  for (const h of HARNESS_CATALOG) {
    const s = h.latestSource;
    const key = s && s.type !== 'none' ? s.pkg || s.repo : null;
    if (key) cache[`${s.type}:${key}`] = { version: TARGET_VERSION, ts };
  }
  const bundled = loadBundledRegistry();
  for (const u of bundled?.utilities || []) {
    if (typeof u?.npmPkg === 'string' && u.npmPkg.trim()) {
      cache[`npm:${u.npmPkg.trim()}`] = { version: TARGET_VERSION, ts };
    } else {
      const gh =
        (typeof u?.githubRepo === 'string' && u.githubRepo.trim()) ||
        (typeof u?.homepage === 'string' && /^https:\/\/github\.com\/([^/]+\/[^/]+)/.exec(u.homepage)?.[1]) ||
        null;
      if (gh) cache[`github:${gh.replace(/\.git$/, '')}`] = { version: TARGET_VERSION, ts };
    }
  }
  writeVersionCache(cache, { cacheDir: sb.hmConfig });
  writeNodeLtsCache(
    { schemaVersion: 1, fetchedAt: new Date(ts).toISOString(), activeLts: { version: NODE_LTS_TARGET, major: Number(NODE_LTS_TARGET.split('.')[0]) || 26 }, latestByMajor: {} },
    { cacheDir: sb.hmConfig }
  );

  // Seed foreign-install & downlevel core runtime profiles (#723) when planned.
  const keep = new Set(PM_PROFILES[plan.env.profile].pms);
  const foreignSeeded = [];
  const pmVersions = {};
  const seededPmShims = new Set();
  const runtimeProfile = plan.env?.runtimeProfile || 'none';
  const nativePmBin = PM_PROFILES[plan.env.profile]?.nativePm || null;
  const nativeManager = nativePmBin === 'apt-get' ? 'apt' : nativePmBin;
  const writeBrewCellarBin = (formula, version, bin, { functionalPm = false } = {}) => {
    const brewRoot = path.dirname(sb.brewBin);
    const kegBin = path.join(brewRoot, 'Cellar', formula, version, 'bin');
    fs.mkdirSync(kegBin, { recursive: true, mode: 0o700 });
    const target = functionalPm
      ? writePmShims(kegBin, [bin], { node: process.execPath, runtime: SHIM_RUNTIME })[0]
      : writeLauncher(kegBin, bin, { node: process.execPath, runtime: SHIM_RUNTIME, kind: 'utility', version });
    const link = path.join(sb.brewBin, bin);
    fs.rmSync(link, { force: true });
    fs.symlinkSync(path.relative(sb.brewBin, target), link);
    return link;
  };
  const rmShim = (name) => {
    for (const n of [name, `${name}.cmd`]) fs.rmSync(path.join(sb.shims, n), { force: true });
    if (sb.blockedFallbackDir) writeBlockedStub(sb.blockedFallbackDir, name);
  };
  // Utilities whose command is also a pre-seeded PM shim (util-uv -> uv, util-go -> go,
  // util-rustup -> rustup/cargo) were installed by seedOne into their owning PM bin dir with
  // real package ownership; drop the generic shim in sb.shims so PATH resolves the installed
  // binary instead of shadowing it (and never replace it with a blocked stub below).
  for (const s of seeded) {
    for (const bin of s.bins || []) {
      if (!SHIM_PM_BINS.has(bin)) continue;
      rmShim(bin);
      seededPmShims.add(bin);
    }
  }
  const seededIds = new Set(seeded.map((s) => s.id));
  if (runtimeProfile === 'core-runtimes') {
    const bareLinux = Boolean(nativeManager) && !IS_WIN;
    for (const rt of CORE_DOWNLEVEL_RUNTIMES) {
      if (seededIds.has(rt.id)) continue;
      if (rt.id === 'util-node') {
        foreignSeeded.push(...seedForeignRuntimeProfile(sb, 'node-tarball', { skipIds: seededIds }));
        continue;
      }
      if (rt.id === 'util-go') {
        if (bareLinux || !keep.has('go')) continue;
        let manager = null;
        if (!IS_WIN && keep.has('brew')) {
          writeBrewCellarBin('go', rt.version, 'go', { functionalPm: true });
          manager = 'brew';
        } else if (IS_WIN && keep.has('winget')) {
          writePmShims(sb.wingetBin, ['go'], { node: process.execPath, runtime: SHIM_RUNTIME });
          manager = 'winget';
        } else if (process.platform === 'linux') {
          const goPath = writePmShims(sb.localBin, ['go'], { node: process.execPath, runtime: SHIM_RUNTIME })[0];
          recordSandboxOsPkgOwner(sb, goPath, { manager: 'apt', packageName: 'golang-go' });
          manager = 'apt';
        } else {
          continue;
        }
        rmShim('go');
        seededPmShims.add('go');
        pmVersions.go = rt.version;
        foreignSeeded.push({ id: rt.id, kind: 'utility', bin: rt.bin, from: rt.version, target: rt.target, manager });
        continue;
      }
      if (rt.id === 'util-uv') {
        if (!keep.has('uv')) continue;
        let manager = null;
        if (!IS_WIN) {
          writePmShims(sb.localBin, ['uv'], { node: process.execPath, runtime: SHIM_RUNTIME });
          const receiptDir = path.join(sb.xdgConfig, 'uv');
          writePrivate(path.join(receiptDir, 'uv-receipt.json'), `${JSON.stringify({ install_prefix: sb.localBin, install_layout: 'flat', binaries: ['uv'] })}\n`);
          manager = 'user-bin';
        } else if (keep.has('cargo')) {
          writePmShims(sb.cargoBin, ['uv'], { node: process.execPath, runtime: SHIM_RUNTIME });
          manager = 'cargo';
        } else if (keep.has('winget')) {
          writePmShims(sb.wingetBin, ['uv'], { node: process.execPath, runtime: SHIM_RUNTIME });
          manager = 'winget';
        } else {
          continue;
        }
        rmShim('uv');
        seededPmShims.add('uv');
        pmVersions.uv = rt.version;
        foreignSeeded.push({ id: rt.id, kind: 'utility', bin: rt.bin, from: rt.version, target: rt.target, manager });
        continue;
      }
      if (rt.id === 'util-gh') {
        let manager = null;
        if (bareLinux) {
          const ghPkg = nativeManager === 'pacman' || nativeManager === 'apk' ? 'github-cli' : 'gh';
          const ghPath = writeLauncher(sb.localBin, rt.bin, { node: process.execPath, runtime: SHIM_RUNTIME, kind: 'utility', version: rt.version });
          recordSandboxOsPkgOwner(sb, ghPath, { manager: nativeManager, packageName: ghPkg });
          manager = nativeManager;
        } else if (!IS_WIN && keep.has('brew')) {
          writeBrewCellarBin('gh', rt.version, rt.bin);
          manager = 'brew';
        } else if (IS_WIN && keep.has('winget')) {
          writeLauncher(sb.wingetBin, rt.bin, { node: process.execPath, runtime: SHIM_RUNTIME, kind: 'utility', version: rt.version });
          manager = 'winget';
        } else if (keep.has('go')) {
          writeLauncher(sb.goBin, rt.bin, { node: process.execPath, runtime: SHIM_RUNTIME, kind: 'utility', version: rt.version });
          manager = 'go';
        } else {
          continue;
        }
        foreignSeeded.push({ id: rt.id, kind: 'utility', bin: rt.bin, from: rt.version, target: rt.target, manager });
        continue;
      }
      if (rt.id === 'util-ripgrep') {
        let manager = null;
        if (bareLinux) {
          const rgPath = writeLauncher(sb.localBin, rt.bin, { node: process.execPath, runtime: SHIM_RUNTIME, kind: 'utility', version: rt.version });
          recordSandboxOsPkgOwner(sb, rgPath, { manager: nativeManager, packageName: 'ripgrep' });
          manager = nativeManager;
        } else if (keep.has('cargo')) {
          writeLauncher(sb.cargoBin, rt.bin, { node: process.execPath, runtime: SHIM_RUNTIME, kind: 'utility', version: rt.version });
          manager = 'cargo';
        } else if (!IS_WIN && keep.has('brew')) {
          writeBrewCellarBin('ripgrep', rt.version, rt.bin);
          manager = 'brew';
        } else if (IS_WIN && keep.has('winget')) {
          writeLauncher(sb.wingetBin, rt.bin, { node: process.execPath, runtime: SHIM_RUNTIME, kind: 'utility', version: rt.version });
          manager = 'winget';
        } else {
          continue;
        }
        foreignSeeded.push({ id: rt.id, kind: 'utility', bin: rt.bin, from: rt.version, target: rt.target, manager });
      }
    }
  } else if (runtimeProfile !== 'none') {
    foreignSeeded.push(...seedForeignRuntimeProfile(sb, runtimeProfile, { skipIds: seededIds }));
  }
  if (Object.keys(pmVersions).length > 0) {
    const config = JSON.parse(fs.readFileSync(sb.shimConfig, 'utf8'));
    config.pmVersions = { ...config.pmVersions, ...pmVersions };
    writePrivate(sb.shimConfig, `${JSON.stringify(config, null, 2)}\n`);
  }

  // The profile's package managers stay; the others vanish, as if uninstalled after the seed.
  const blocked = [];
  for (const name of fs.readdirSync(sb.shims)) {
    const pm = name.replace(/\.cmd$/i, '');
    if (keep.has(pm) || seededPmShims.has(pm)) continue;
    fs.rmSync(path.join(sb.shims, name), { force: true });
    // A host copy of a dropped manager (Node's own dir, /usr/bin, System32) must never run: it gets
    // a stub that fails like a missing command instead.
    if (hostResolves(sb, pm)) {
      writeBlockedStub(sb.shims, pm);
      blocked.push(pm);
    }
  }

  for (const sk of plan.skills || []) {
    for (const c of sk.copies) writePrivate(path.join(sb.home, ...c.scope.split('/'), sk.name, 'SKILL.md'), skillText(sk.name, c.version));
  }
  const userFiles = seedUserFiles(sb);
  const statusUtilities = seededUtilitiesForStatus(seeded, bundled.utilities);
  return { seeded, statusUtilities, foreignSeeded, skipped, specs, runnable, userFiles, blocked };
}

/** Check PATH and the standalone installer's fallback directories for a host command. */
export function hostResolves(sb, name) {
  const exts = IS_WIN ? ['.com', ...getWinPathExts(sb.env.PATHEXT)] : [''];
  const dirs = sb.env.PATH.split(path.delimiter).filter((d) => path.isAbsolute(d) && !d.startsWith(sb.top + path.sep));
  if (dirs.some((d) => exts.some((ext) => {
    try {
      return fs.statSync(path.join(d, name + ext)).isFile();
    } catch {
      return false;
    }
  }))) return true;
  // Standalone installers can also resolve through well-known directories absent from PATH.
  const result = resolveStandaloneInstallerCommand(name, {
    env: sb.env, pathEnv: dirs.join(path.delimiter), homeDir: sb.home, cwd: sb.work, tmpDir: sb.tmp,
  });
  return result.ok && !fs.realpathSync(result.path).startsWith(sb.top + path.sep);
}

/** A launcher for `pm` that fails like a missing command (exit 127) and runs nothing else. */
export function writeBlockedStub(dir, pm) {
  const msg = `${pm}: ${BLOCKED_STUB_MARKER}`;
  const file = path.join(dir, IS_WIN ? `${pm}.cmd` : pm);
  const text = IS_WIN ? `@echo off\r\necho ${msg} 1>&2\r\nexit /b 127\r\n` : `#!/bin/sh\necho '${msg}' >&2\nexit 127\n`;
  writeFileAtomic(file, text, { mode: 0o700 });
  return file;
}

/** Rules, hooks, and a user skill hm must never touch. Returns their paths by label. */
export function seedUserFiles(sb) {
  const files = {
    '~/.claude/CLAUDE.md': path.join(sb.home, '.claude', 'CLAUDE.md'),
    '~/.claude/hooks/user-hook.sh': path.join(sb.home, '.claude', 'hooks', 'user-hook.sh'),
    'CODEX_HOME/AGENTS.md': path.join(sb.codexHome, 'AGENTS.md'),
    '~/.gemini/GEMINI.md': path.join(sb.home, '.gemini', 'GEMINI.md'),
    '~/.claude/skills/user-keep/SKILL.md': path.join(sb.home, '.claude', 'skills', 'user-keep', 'SKILL.md'),
  };
  for (const [label, file] of Object.entries(files)) writePrivate(file, `# user file ${label}\nDo not touch (#680).\n`);
  return files;
}

/** sha256 per labelled file, or `absent`. */
export function digestFiles(files) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [label, file] of Object.entries(files)) {
    try {
      out[label] = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    } catch {
      out[label] = 'absent';
    }
  }
  return out;
}

/** Raw text of the three harness configs that carry the user's `keep-me` MCP server. */
export function readMcpConfigs(sb) {
  const read = (f) => {
    try {
      return fs.readFileSync(f, 'utf8');
    } catch {
      return '';
    }
  };
  return { claude: read(sb.configs.claude), codex: read(sb.configs.codex), gemini: read(sb.configs.gemini) };
}

/** Config digests: did a command change any harness config? */
export const configDigest = (sb) => JSON.stringify(digestFiles({ c: sb.configs.claude, s: sb.configs.claudeSettings, x: sb.configs.codex, g: sb.configs.gemini }));

/** Each drifted skill's copies as they are on disk now (`text: null` when missing). */
export function readSkillCopies(sb, skill) {
  return {
    name: skill.name,
    copies: skill.copies.map((c) => {
      try {
        return { scope: c.scope, version: c.version, text: fs.readFileSync(path.join(sb.home, ...c.scope.split('/'), skill.name, 'SKILL.md'), 'utf8') };
      } catch {
        return { scope: c.scope, version: c.version, text: null };
      }
    }),
  };
}

// Only the fixture package manager can record an install. Recheck its files before each mutation.
export function ownsInstall(sb, item) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(sb.fuzzMonkey, 'shim-installed.json'), 'utf8'));
    return Object.values(state).some((rec) => rec?.id === item && rec.files?.length > 0 &&
      rec.files.every((file) => fs.realpathSync(file).startsWith(sb.top + path.sep)));
  } catch {
    return false;
  }
}

/**
 * How many sandbox PATH directories hold `bin`, and what the first one says to `--version`.
 * Only sandbox directories count, so a host copy in /usr/bin never looks like a dual install.
 */
export async function probeBin(sb, bin) {
  // Count real installs but probe the launcher the sandbox will actually run.
  const dirs = sb.env.PATH.split(path.delimiter).filter((d) => d.startsWith(sb.top + path.sep));
  const hits = dirs.map((d) => path.join(d, IS_WIN ? `${bin}.cmd` : bin)).filter((f) => {
    try {
      return fs.realpathSync(f).startsWith(sb.top + path.sep) && fs.statSync(f).isFile() && fs.statSync(f).size > 0;
    } catch {
      return false;
    }
  });
  const count = hits.filter((f) => path.dirname(f) !== sb.shims && path.dirname(f) !== sb.blockedFallbackDir).length;
  if (!count) return { count: 0, version: null };
  // Use a fixed working directory and a restricted basename. No directory or user text enters cmd syntax.
  const verArg = bin.toLowerCase() === 'go' ? 'version' : '--version';
  let r;
  if (IS_WIN) {
    const shimScript = resolveWindowsNpmNodeShim(hits[0]);
    let safeShimScript = null;
    if (shimScript) {
      try {
        if (fs.realpathSync(shimScript).startsWith(sb.top + path.sep)) safeShimScript = shimScript;
      } catch {
        // Broken or unreadable shim script falls through to cmd.exe probe.
      }
    }
    if (safeShimScript) {
      r = await runIn({ ...sb, work: path.dirname(hits[0]) }, process.execPath, [safeShimScript, verArg], { timeoutMs: 20_000 });
    } else {
      if (!/^[a-z0-9][a-z0-9._-]*$/i.test(bin)) return { count, version: null };
      const cmd = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
      r = await runIn({ ...sb, work: path.dirname(hits[0]) }, cmd, ['/d', '/v:off', '/c', `.\\${bin}.cmd`, verArg], { timeoutMs: 20_000 });
    }
  } else {
    r = await runIn(sb, hits[0], [verArg], { timeoutMs: 20_000 });
  }
  if (r.code !== 0 || r.timedOut) return { count, version: null };
  const parsed = extractToolSpecificVersion(r.stdout, hits[0], extractSemver);
  return { count, version: parsed || null };
}

/**
 * Destroy the sandbox: stop every child it started, delete the tree, and report whether anything
 * survived (zero state may carry over into the next round).
 *
 * @returns {{ ok: boolean, residue: string | null }}
 */
export function destroySandbox(sb) {
  stopAllChildren();
  try {
    fs.rmSync(sb.top, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {}
  if (fs.existsSync(sb.top)) return { ok: false, residue: '<sandbox>' };
  liveSandboxes.delete(sb.top);
  return { ok: true, residue: null };
}
