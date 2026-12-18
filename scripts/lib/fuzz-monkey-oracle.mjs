// Fault oracle and per-step invariants for the Fuzz Monkey lifecycle runner (#630).
//
// FAULT_ORACLE: each fault breaks one sandbox file the way real machines break, and states what hm
// must do about it. `inject` only touches paths under the sandbox root (checked before every write).
// `present(target)` says whether the damage is still on disk (a restore, sync, or fix may undo it).
// `expect` is the contract the runner checks while the damage is present:
//   - `tolerated`: every hm command keeps its exit-code / JSON / no-stack-trace contract;
//   - `detect`: `hm doctor --json` lists an item of this kind for the damaged file;
//   - `quiet`: `hm doctor --json` must NOT list an item of this kind for it (hm tolerates the input);
//   - `fixClears`: `hm doctor --fix --yes` (Tier 1/2) removes the damage;
//   - `backupWorks`: `hm backup create` still succeeds.
// The invariant checkers are pure: they take one command result and return violations.

import fs from 'node:fs';
import path from 'node:path';
import { buildInstallPlan } from '../../src/install-plan.js';
import { resolveHarnessInstallSpec } from '../../src/install-spec.js';
import { resolveRegistryInstallAction } from '../../src/registry.js';
import { compareSemver } from '../../src/versions.js';

const IS_WIN = process.platform === 'win32';

/**
 * Refuse any path outside the sandbox root, as written or as resolved on disk, and any path that
 * crosses a symlink between the root and its parent directory.
 *
 * @param {string} root
 * @param {string} target
 * @returns {string}
 */
export function assertInsideSandbox(root, target) {
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('fuzz-monkey: refusing a path outside the sandbox root');
  let cur = root;
  for (const seg of path.dirname(rel).split(path.sep).filter((s) => s && s !== '.')) {
    cur = path.join(cur, seg);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) throw new Error('fuzz-monkey: refusing a symlinked sandbox path');
  }
  const realRoot = fs.realpathSync.native(root);
  const realParent = fs.realpathSync.native(path.dirname(target));
  const back = path.relative(realRoot, realParent);
  if (back.startsWith('..') || path.isAbsolute(back)) throw new Error('fuzz-monkey: refusing a path that resolves outside the sandbox root');
  return target;
}

const readText = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

const parsesAsJson = (file) => {
  try {
    JSON.parse(String(readText(file)).replace(/^\uFEFF/, ''));
    return true;
  } catch {
    return false;
  }
};

const isReadOnly = (file) => {
  try {
    return (fs.statSync(file).mode & 0o200) === 0;
  } catch {
    return false;
  }
};

/** How many copies of the planted Fuzz Monkey hook a Claude settings file holds. */
const hookCount = (file) => {
  try {
    const list = JSON.parse(String(readText(file)).replace(/^\uFEFF/, ''))?.hooks?.PreToolUse;
    return Array.isArray(list) ? list.filter((h) => JSON.stringify(h).includes('fuzz-monkey-hook.js')).length : 0;
  } catch {
    return 0;
  }
};

/** Overwrite a sandbox file in place (keeps its mode; faults are meant to look like real damage). */
function damage(ctx, file, text) {
  assertInsideSandbox(ctx.root, file);
  fs.writeFileSync(file, text);
  return true;
}

/** The first JSON config that exists among the targeted harnesses. */
function jsonConfig(ctx) {
  return [ctx.configs.claudeSettings, ctx.configs.gemini, ctx.configs.claude].find((f) => f && readText(f) !== null) || null;
}

/** The first installed launcher the runner knows about (an item it installed, then a harness). */
function someLauncher(ctx) {
  return (ctx.launchers || []).find((f) => fs.existsSync(f)) || null;
}

/**
 * @typedef {object} FaultCtx
 * @property {string} root sandbox root
 * @property {{ claude?: string, claudeSettings?: string, codex?: string, gemini?: string }} configs
 * @property {string} skillsDir a harness skills directory (`~/.claude/skills`)
 * @property {string} offPathDir
 * @property {string} backupDir
 * @property {string[]} [launchers]
 */

/** @type {Record<string, { description: string, inject: (ctx: FaultCtx) => string | null, present: (target: string) => boolean, expect: { tolerated: true, detect?: string, quiet?: string, fixClears?: boolean, backupWorks: boolean } }>} */
export const FAULT_ORACLE = {
  'truncated-json': {
    description: 'a harness JSON config cut off half way',
    inject: (ctx) => {
      const f = jsonConfig(ctx);
      const text = f && readText(f);
      return f && text && damage(ctx, f, text.slice(0, Math.max(1, Math.floor(text.length / 2)))) ? f : null;
    },
    present: (t) => !parsesAsJson(t),
    expect: { tolerated: true, detect: 'config-syntax', backupWorks: true },
  },
  'trailing-comma': {
    description: 'a trailing comma before the closing brace of a JSON config',
    inject: (ctx) => {
      const f = jsonConfig(ctx);
      const text = f && readText(f);
      if (!f || !text) return null;
      const end = text.lastIndexOf('}');
      return end > 0 && damage(ctx, f, `${text.slice(0, end).trimEnd()},\n${text.slice(end)}`) ? f : null;
    },
    present: (t) => !parsesAsJson(t),
    expect: { tolerated: true, detect: 'config-syntax', backupWorks: true },
  },
  bom: {
    description: 'a UTF-8 byte order mark at the start of a JSON config',
    inject: (ctx) => {
      const f = jsonConfig(ctx);
      const text = f && readText(f);
      return f && text !== null && damage(ctx, f, `\uFEFF${text.replace(/^\uFEFF/, '')}`) ? f : null;
    },
    present: (t) => String(readText(t)).startsWith('\uFEFF'),
    expect: { tolerated: true, quiet: 'config-syntax', backupWorks: true },
  },
  crlf: {
    description: 'CRLF line endings in the Codex TOML config',
    inject: (ctx) => {
      const f = ctx.configs.codex;
      const text = f && readText(f);
      return f && text !== null && damage(ctx, f, text.replace(/\r?\n/g, '\r\n')) ? f : null;
    },
    present: (t) => /\r\n/.test(String(readText(t))),
    expect: { tolerated: true, quiet: 'config-syntax', backupWorks: true },
  },
  'toml-backslash': {
    description: 'an unescaped Windows path (invalid TOML escape) in the Codex config',
    inject: (ctx) => {
      const f = ctx.configs.codex;
      const text = f && readText(f);
      return f && text !== null && damage(ctx, f, `${text}\n[mcp_servers.fuzz-monkey-win]\ncommand = "C:\\Users\\fuzzmonkey\\bin\\tool.exe"\n`) ? f : null;
    },
    present: (t) => String(readText(t)).includes('C:\\Users\\fuzzmonkey'),
    expect: { tolerated: true, detect: 'config-syntax', fixClears: true, backupWorks: true },
  },
  'read-only-config': {
    description: 'a harness JSON config without write permission',
    inject: (ctx) => {
      const f = jsonConfig(ctx);
      if (!f) return null;
      assertInsideSandbox(ctx.root, f);
      fs.chmodSync(f, 0o444);
      return f;
    },
    present: (t) => isReadOnly(t),
    expect: { tolerated: true, backupWorks: true },
  },
  'deleted-binary': {
    description: 'an installed launcher deleted from its bin directory',
    inject: (ctx) => {
      const f = someLauncher(ctx);
      if (!f) return null;
      assertInsideSandbox(ctx.root, f);
      fs.rmSync(f, { force: true });
      return f;
    },
    present: (t) => !fs.existsSync(t),
    expect: { tolerated: true, backupWorks: true },
  },
  'offpath-binary': {
    description: 'an installed launcher moved to a directory that is not on PATH',
    inject: (ctx) => {
      const f = someLauncher(ctx);
      if (!f) return null;
      const dest = path.join(ctx.offPathDir, path.basename(f));
      assertInsideSandbox(ctx.root, f);
      fs.mkdirSync(ctx.offPathDir, { recursive: true, mode: 0o700 });
      assertInsideSandbox(ctx.root, dest);
      fs.renameSync(f, dest);
      return f;
    },
    present: (t) => !fs.existsSync(t),
    expect: { tolerated: true, backupWorks: true },
  },
  'dangling-skill-link': {
    description: 'a skill link whose target was deleted',
    inject: (ctx) => {
      const link = path.join(ctx.skillsDir, 'fuzz-monkey-ghost');
      const target = path.join(ctx.root, 'gone', 'fuzz-monkey-ghost');
      fs.mkdirSync(ctx.skillsDir, { recursive: true, mode: 0o700 });
      assertInsideSandbox(ctx.root, link);
      fs.rmSync(link, { force: true, recursive: true });
      try {
        fs.symlinkSync(target, link, IS_WIN ? 'junction' : 'dir');
      } catch {
        return null;
      }
      return link;
    },
    present: (t) => Boolean(fs.lstatSync(t, { throwIfNoEntry: false })) && !fs.existsSync(t),
    expect: { tolerated: true, detect: 'instruction-hygiene', backupWorks: true },
  },
  'duplicate-hook': {
    description: 'the same Claude hook registered twice',
    inject: (ctx) => {
      const f = ctx.configs.claudeSettings;
      let json;
      try {
        json = JSON.parse(String(readText(f)).replace(/^\uFEFF/, ''));
      } catch {
        return null;
      }
      if (!json || typeof json !== 'object') return null;
      const entry = { matcher: 'Bash', hooks: [{ type: 'command', command: 'node fuzz-monkey-hook.js' }] };
      json.hooks = { ...json.hooks, PreToolUse: [entry, structuredClone(entry)] };
      return damage(ctx, f, `${JSON.stringify(json, null, 2)}\n`) ? f : null;
    },
    present: (t) => hookCount(t) >= 2,
    expect: { tolerated: true, detect: 'hook-hygiene', backupWorks: true },
  },
  'stale-lock': {
    description: 'a backup store lock left behind by a dead process an hour ago',
    inject: (ctx) => {
      const f = path.join(ctx.backupDir, '.store.lock');
      fs.mkdirSync(ctx.backupDir, { recursive: true, mode: 0o700 });
      assertInsideSandbox(ctx.root, f);
      fs.writeFileSync(f, JSON.stringify({ pid: 999999, token: 'fuzz-monkey-stale', createdAt: 0 }), { mode: 0o600 });
      const old = new Date(Date.now() - 3600_000);
      fs.utimesSync(f, old, old);
      return f;
    },
    // A lock older than the 30 s stale limit is reclaimed: backups keep working.
    present: (t) => fs.existsSync(t) && Date.now() - fs.statSync(t).mtimeMs > 30_000,
    expect: { tolerated: true, backupWorks: true },
  },
};

// ---------------------------------------------------------------------------------------------
// Invariants

export const ALLOWED_EXIT_CODES = Object.freeze([0, 1, 2]);
// A V8 stack frame (`    at fn (file.js:1:2)` / `    at file:///x.js:1:2`) or an uncaught programming error.
const STACK_FRAME_RE = /^\s+at (?:.+ \()?(?:file:\/\/|node:|[A-Za-z]:\\|\/)[^\n]*:\d+:\d+\)?$/m;
const PROGRAMMING_ERROR_RE = /\b(?:TypeError|ReferenceError|RangeError): |\bUncaught\b|\[ERR_[A-Z_]+\]|Cannot read properties of (?:undefined|null)/;

/**
 * Contract violations in one hm command result.
 *
 * @param {{ args: string[], code: number | null, stdout: string, stderr: string, timedOut?: boolean }} result
 * @returns {{ id: string, detail: string }[]}
 */
export function checkCommandInvariants(result) {
  const out = [];
  const label = `hm ${result.args.join(' ')}`.slice(0, 120);
  if (result.timedOut) out.push({ id: 'timeout', detail: `${label} did not finish in time` });
  else if (typeof result.code !== 'number' || !ALLOWED_EXIT_CODES.includes(result.code)) out.push({ id: 'exit-code', detail: `${label} exited ${result.code}` });
  if (result.args.includes('--json') && !result.timedOut) {
    const text = String(result.stdout || '').trim();
    let ok = false;
    try {
      JSON.parse(text);
      ok = text.length > 0;
    } catch {}
    if (!ok) out.push({ id: 'invalid-json', detail: `${label} printed no valid JSON on stdout` });
  }
  const both = `${result.stdout || ''}\n${result.stderr || ''}`;
  if (STACK_FRAME_RE.test(both)) out.push({ id: 'stack-trace', detail: `${label} printed a stack trace` });
  else if (PROGRAMMING_ERROR_RE.test(both)) out.push({ id: 'programming-error', detail: `${label} printed ${PROGRAMMING_ERROR_RE.exec(both)?.[0].trim()}` });
  return out;
}

/** The items of `hm doctor --json` (`{ items: [...] }`). */
const doctorItems = (json) => (Array.isArray(json?.items) ? json.items : []);

// hm doctor fix tiers: Tier 1 runs unattended, Tier 2 after a diff/confirm, Tier 3 is manual.
export const AUTO_FIX_TIERS = Object.freeze(['safe-auto', 'confirm-with-diff']);

/**
 * Item keys from `hm doctor --json`, sorted: the idempotency key for two doctor runs in a row.
 *
 * @param {any} json
 * @returns {string[]}
 */
export function doctorFindingKeys(json) {
  return doctorItems(json)
    .map((f) => [f?.kind || '', f?.fixTier || '', f?.severity || '', f?.key || f?.title || ''].join('|'))
    .sort();
}

/**
 * Doctor items at Tier 1 or 2 (`safe-auto`, `confirm-with-diff`) that are still listed.
 *
 * @param {any} json
 */
export function fixableFindings(json) {
  return doctorItems(json).filter((f) => AUTO_FIX_TIERS.includes(f?.fixTier));
}

/**
 * Doctor items of `kind` about `target` (by path, key, or title naming the file or link).
 *
 * @param {any} json
 * @param {string} kind
 * @param {string} target
 */
export function doctorItemsFor(json, kind, target) {
  const base = path.basename(String(target));
  return doctorItems(json).filter((f) => f?.kind === kind && (f?.path === target || `${f?.key || ''} ${f?.title || ''} ${f?.path || ''}`.includes(base)));
}

/**
 * What `hm doctor --fix --json` did per item key: `applied`, or `skipped` / `failed` with a reason.
 *
 * @param {any} json
 * @returns {Map<string, { status: string, reason: string }>}
 */
export function fixOutcomes(json) {
  const out = new Map();
  for (const [list, status] of [[json?.applied, 'applied'], [json?.skipped, 'skipped'], [json?.failed, 'failed']]) {
    for (const r of Array.isArray(list) ? list : []) {
      if (r?.key) out.set(r.key, { status: r.status || status, reason: String(r.reason || r.error || r.message || '') });
    }
  }
  return out;
}

/**
 * A stable fingerprint of a set of files (content only; mtimes are not compared). Missing files
 * hash as `absent`.
 *
 * @param {Record<string, string>} files label -> path
 * @returns {Record<string, string>}
 */
export function treeFingerprint(files) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [label, file] of Object.entries(files)) {
    const text = readText(file);
    out[label] = text === null ? 'absent' : `${text.length}:${hashText(text)}`;
  }
  return out;
}

function hashText(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}

/** Labels whose fingerprints differ between two trees. */
export function treeDiff(a, b) {
  return [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])].filter((k) => a?.[k] !== b?.[k]).sort();
}

/**
 * Known hm gaps the runner has found and that have a tracking issue. A matching violation is
 * reported as `known` (with the issue) instead of failing the seed; anything else still fails.
 * Remove an entry when its issue is fixed, so the runner guards the fix.
 */
export const KNOWN_GAPS = Object.freeze([]);

/**
 * The known gap a violation matches, or null.
 *
 * @param {{ id: string }} violation
 * @param {{ kind?: string | null }} context
 */
export function matchKnownGap(violation, { kind = null } = {}) {
  return KNOWN_GAPS.find((g) => g.id === violation.id && (!g.kinds || g.kinds.includes(String(kind)))) || null;
}

// ---------------------------------------------------------------------------------------------
// Non-circular seeded-version, actionability, and prerequisite-chain invariants (#723)

/**
 * Catalog tools that intentionally lack a public npm/GitHub-Releases `latestVersion` feed, with
 * the explicit reason why. Any other catalog tool detected without a `latestSource` / `latestVersion`
 * fails the catalog-wide and seeded-version invariants.
 */
export const DOCUMENTED_NO_LATEST_REASONS = Object.freeze({
  agy: 'Antigravity CLI has no public npm or GitHub Releases feed; managed via its native installer or cask.',
  cursor: 'Cursor Agent CLI has no public npm or GitHub Releases feed; managed via Cursor installer/app.',
  'util-git': 'Git publishes tags (not GitHub Releases) and is managed by OS package managers / Xcode / WinGet.',
  'util-go': 'Go does not publish GitHub Releases on golang/go; version tracking uses go.dev or OS package managers.',
  'util-orbstack': 'OrbStack has no public npm or GitHub Releases feed; distributed via orbstack.dev and Homebrew Cask.',
  'util-rex-server': 'Superlogical Rex Server has no public npm or GitHub Releases feed; distributed via pkgs.superlogical.com and its WinGet/OS packages.',
  'util-rustup': 'Rustup self-updates via `rustup self update` and does not publish standard GitHub Releases.',
});

const normalizeCmdTool = (cmd, isWin = process.platform === 'win32') => {
  const raw = typeof cmd === 'string' ? cmd.trim().replace(/^["']|["']$/g, '') : '';
  if (!raw) return '';
  const base = raw.replace(/\\/g, '/').split('/').pop() || '';
  return isWin ? base.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1|com)$/i, '') : base;
};

const hasExplicitCmdPath = (cmd) => /[\\/]/.test(String(cmd || '').trim().replace(/^["']|["']$/g, ''));
const hasWinCmdExt = (cmd) => /\.(?:exe|cmd|bat|ps1|com)$/i.test(String(cmd || '').trim().replace(/^["']|["']$/g, ''));

const hasExecutableUpdateAction = (entry, isCommandAvailable = null, isWin = process.platform === 'win32') => {
  const cmd = typeof entry?.updateAction?.cmd === 'string' ? entry.updateAction.cmd.trim() : '';
  if (!cmd) return false;
  if (typeof isCommandAvailable !== 'function') return true;
  if (hasExplicitCmdPath(cmd)) return Boolean(isCommandAvailable(cmd));
  const tool = normalizeCmdTool(cmd, isWin);
  if (tool === 'hm' && (!isWin || !hasWinCmdExt(cmd))) return true;
  if (isWin && !hasWinCmdExt(cmd)) return Boolean(isCommandAvailable(cmd) || (tool && isCommandAvailable(tool)));
  return Boolean(isCommandAvailable(cmd));
};

const hasActionableUpdateGuidance = (entry, kind) => {
  if (typeof entry?.updateGuidance === 'string' && entry.updateGuidance.trim().length > 0) return true;
  if (kind === 'harness' && !(typeof entry?.updateAction?.cmd === 'string' && entry.updateAction.cmd.trim().length > 0)) {
    const lbl = typeof entry?.updateAction?.label === 'string' ? entry.updateAction.label.trim() : '';
    if (lbl && lbl !== 'Manual update required') return true;
  }
  return false;
};

/**
 * Non-circular seeded-version & actionability oracle (#723): derives expected updates purely from
 * the seeded downlevel version vs. the expected target version (NEVER trusting hm's own `outdated`
 * flag). Always checks baseline detection and actionability (including tools with a documented
 * lack of a `latestVersion` feed); exempts only the unavailable `latestVersion`/`outdated` checks
 * for `DOCUMENTED_NO_LATEST_REASONS`.
 *
 * @param {{
 *   seeded: Array<{ id: string, kind: string, from: string, target?: string | null, overrideNoLatest?: boolean }>,
 *   statusJson: any,
 *   target?: string | null,
 *   nodeLtsTarget?: string | null,
 *   isCommandAvailable?: ((cmd: string) => boolean) | null,
 *   platform?: string,
 *   command?: string,
 * }} opts
 * @returns {{ id: string, kind: string, item: string, command: string, detail: string }[]}
 */
export function checkSeededDownlevelActionability({
  seeded,
  statusJson,
  target = null,
  nodeLtsTarget = null,
  isCommandAvailable = null,
  platform = process.platform,
  command = 'hm status',
}) {
  const isWin = platform === 'win32';
  const out = [];
  const harnessList = Array.isArray(statusJson)
    ? statusJson
    : Array.isArray(statusJson?.harnesses)
      ? statusJson.harnesses
      : [];
  const utilityList = Array.isArray(statusJson?.utilities) ? statusJson.utilities : [];
  const harnesses = new Map(harnessList.filter((h) => h && typeof h.id === 'string').map((h) => [h.id, h]));
  const utilities = new Map(utilityList.filter((u) => u && typeof u.id === 'string').map((u) => [u.id, u]));

  for (const item of Array.isArray(seeded) ? seeded : []) {
    if (!item || typeof item.id !== 'string' || !item.id || !item.from) continue;
    const kind = item.kind === 'harness' ? 'harness' : 'utility';
    const hasNoLatestReason = Object.hasOwn(DOCUMENTED_NO_LATEST_REASONS, item.id) && item.overrideNoLatest !== true;
    const expectedTarget =
      item.target !== undefined ? item.target : item.id === 'util-node' ? nodeLtsTarget : target;
    let expectOutdated = false;
    if (!hasNoLatestReason) {
      if (!expectedTarget) continue;
      const cmp = compareSemver(item.from, expectedTarget);
      if (cmp === null || cmp >= 0) continue;
      expectOutdated = true;
    }

    const observed = kind === 'harness' ? harnesses.get(item.id) : utilities.get(item.id);
    if (!observed || !observed.installed) {
      out.push({
        id: 'downlevel-not-detected',
        kind,
        item: item.id,
        command,
        detail: `${item.id}@${item.from} was seeded${expectOutdated ? ` downlevel (< ${expectedTarget})` : ''} but hm did not detect it as installed`,
      });
      continue;
    }

    if (expectOutdated) {
      if (!observed.latestVersion) {
        out.push({
          id: 'downlevel-missing-latest',
          kind,
          item: item.id,
          command,
          detail: `${item.id}@${item.from} reported latestVersion: null (expected ${expectedTarget})`,
        });
      } else {
        const isMarkedOutdated =
          kind === 'harness' ? observed.updateStatus === 'outdated' || observed.outdated === true : observed.outdated === true;
        if (!isMarkedOutdated) {
          out.push({
            id: 'downlevel-not-outdated',
            kind,
            item: item.id,
            command,
            detail: `${item.id}@${item.from} (< ${expectedTarget}) reported outdated=${observed.outdated} updateStatus=${observed.updateStatus}`,
          });
        }
      }
    }

    if (!hasExecutableUpdateAction(observed, isCommandAvailable, isWin) && !hasActionableUpdateGuidance(observed, kind)) {
      out.push({
        id: 'downlevel-not-actionable',
        kind,
        item: item.id,
        command,
        detail: `${item.id}@${item.from}${expectOutdated ? ` is downlevel (< ${expectedTarget})` : ' is installed'} but exposes neither an executable updateAction nor non-empty updateGuidance`,
      });
    }
  }
  return out;
}

/**
 * Prerequisite-chain actionability invariant (#723): every catalog install with missing
 * prerequisites on a given platform/environment must resolve either a native distro package
 * manager or an executable single-prompt ordered `installPlan` — never a dead-end `"install X
 * first"` refusal (`plan.blocked !== null`) and never a step whose command is unavailable in the
 * modeled environment (accounting for tools provided by earlier prerequisite steps).
 *
 * @param {{
 *   registry: { utilities?: any[], mcps?: any[], lsps?: any[] },
 *   harnesses?: any[],
 *   platform: string,
 *   hasBrew?: boolean,
 *   brewCmd?: string | null,
 *   nativePackageManager?: { manager: string, path: string, sudoPath?: string | null, isRoot?: boolean } | null,
 *   isCommandAvailable?: (cmd: string) => boolean,
 *   command?: string,
 * }} opts
 * @returns {{ id: string, kind: string, item: string, command: string, detail: string }[]}
 */
export function checkPrerequisiteChainActionability({
  registry,
  harnesses = [],
  platform,
  hasBrew = false,
  brewCmd = hasBrew ? 'brew' : null,
  nativePackageManager = null,
  isCommandAvailable = () => false,
  command = 'hm install <id>',
}) {
  const out = [];
  const resolveOpts = { platform, hasBrew, brewCmd, nativePackageManager };
  const planOpts = { ...resolveOpts, registry, isCommandAvailable };

  const isWin = platform === 'win32';
  const addProvidedTools = (provided, step) => {
    const names = [step?.tool, step?.item?.checkCmd, ...(Array.isArray(step?.item?.altCmds) ? step.item.altCmds : [])];
    for (const raw of names) {
      const t = normalizeCmdTool(raw, isWin);
      if (!t) continue;
      provided.add(t);
      const lower = t.toLowerCase();
      if (lower === 'uv') provided.add('uvx');
      if (lower === 'rustup') provided.add('cargo');
      if (lower === 'node') {
        provided.add('npm');
        provided.add('npx');
      }
    }
  };

  const isStepExecutable = (step, provided) => {
    const rawCmd = typeof step?.installAction?.cmd === 'string' ? step.installAction.cmd.trim() : '';
    if (!rawCmd) return false;
    const explicitPath = hasExplicitCmdPath(rawCmd);
    const tool = normalizeCmdTool(rawCmd, isWin);
    if (
      step.installAction.nativePackageManager &&
      nativePackageManager &&
      step.installAction.nativePackageManager === nativePackageManager.manager
    ) {
      const expectedCmd = nativePackageManager.isRoot ? nativePackageManager.path : nativePackageManager.sudoPath;
      if (expectedCmd && rawCmd === expectedCmd) return true;
    }
    if (hasBrew && ((brewCmd && rawCmd === brewCmd) || (!explicitPath && tool === 'brew'))) return true;
    if (explicitPath) return Boolean(isCommandAvailable(rawCmd));
    if (tool && (!isWin || !hasWinCmdExt(rawCmd)) && provided.has(tool)) return true;
    if (isWin && !hasWinCmdExt(rawCmd)) return Boolean(isCommandAvailable(rawCmd) || (tool && isCommandAvailable(tool)));
    return Boolean(isCommandAvailable(rawCmd));
  };

  const checkEntry = (entry, kind, act) => {
    if (!act?.cmd) return;
    if (act.nativePackageManager) {
      if (!isStepExecutable({ installAction: act }, new Set())) {
        out.push({
          id: 'prerequisite-unexecutable-step',
          kind,
          item: String(entry?.id || ''),
          command,
          detail: `${entry?.id} native install action '${act.cmd}' is not executable in the modeled environment`,
        });
      }
      return;
    }
    const plan = buildInstallPlan({ ...entry, defaultInstall: act }, planOpts);
    if (plan.blocked) {
      out.push({
        id: 'prerequisite-dead-end',
        kind,
        item: String(entry?.id || ''),
        command,
        detail: `${entry?.id} on ${platform} (${nativePackageManager?.manager || (hasBrew ? 'brew' : 'bare')}) hit a dead-end prerequisite refusal on ${plan.blocked.catalogId} (${plan.blocked.tool})`,
      });
      return;
    }
    const provided = new Set();
    for (const step of plan.steps) {
      if (!isStepExecutable(step, provided)) {
        out.push({
          id: 'prerequisite-unexecutable-step',
          kind,
          item: String(entry?.id || ''),
          command,
          detail: `${entry?.id} installPlan step ${step.id} command '${step.installAction?.cmd || ''}' is not executable in the modeled environment`,
        });
        return;
      }
      if (step.role === 'prereq') addProvidedTools(provided, step);
    }
  };

  for (const [kind, list] of [
    ['utility', registry?.utilities || []],
    ['mcp', registry?.mcps || []],
    ['lsp', registry?.lsps || []],
  ]) {
    for (const entry of list) {
      const act = resolveRegistryInstallAction(entry, kind, resolveOpts);
      checkEntry(entry, kind, act);
    }
  }
  for (const h of harnesses || []) {
    const act = resolveHarnessInstallSpec(h, resolveOpts);
    checkEntry(h, 'harness', act);
  }
  return out;
}
