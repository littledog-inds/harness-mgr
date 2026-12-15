// Pure planning for the Fuzz Monkey lifecycle runner (#630): catalog snapshot, stratified item sampling,
// a pairwise covering array over environment axes, and a seeded walk over the mutation graph.
// Everything here depends on the seed and the catalog alone, so the same seed always produces the
// same plan (and the same plan hash) on every platform.

import crypto from 'node:crypto';

import { createStreams } from './rng.mjs';

export const PLAN_SCHEMA_VERSION = 1;
export const DEFAULT_STEPS = 12;
export const MAX_STEPS = 200;
export const STRATA = Object.freeze(['harness', 'mcp', 'skill', 'lsp', 'utility', 'app']);
// One sub-stream per dimension (see rng.mjs): a new dimension never perturbs an existing seed.
export const DIMENSIONS = Object.freeze(['env', 'items', 'faults', 'walk']);
export const ACTIONS = Object.freeze(['install', 'configure', 'verify', 'fault', 'doctor', 'fix', 'update', 'sync', 'uninstall', 'backup', 'restore']);
// `hm uninstall` covers MCP servers, skills, utilities, and LSPs; harnesses and apps are not removable.
export const UNINSTALLABLE = Object.freeze(new Set(['mcp', 'skill', 'utility', 'lsp']));
export const SHIM_FAULTS = Object.freeze(['noop', 'offpath', 'exit1', 'partial', 'slow']);
export const CONFIG_FAULTS = Object.freeze([
  'truncated-json',
  'trailing-comma',
  'bom',
  'crlf',
  'toml-backslash',
  'read-only-config',
  'deleted-binary',
  'offpath-binary',
  'dangling-skill-link',
  'duplicate-hook',
  'stale-lock',
]);

/** Environment axes for the pairwise covering array. The first value of each axis is the baseline. */
export const ENV_AXES = Object.freeze({
  color: ['default', 'NO_COLOR'],
  term: ['xterm-256color', 'dumb'],
  lang: ['en_US.UTF-8', 'C'],
  sandboxPath: ['plain', 'spaces', 'unicode'],
  npmPrefix: ['default', 'custom'],
  codexHome: ['default', 'custom'],
  xdg: ['default', 'custom'],
  offline: ['online', 'offline'],
  shims: ['fast', 'slow'],
  targets: ['all', 'claude', 'codex', 'gemini', 'claude+codex', 'codex+gemini'],
  runtimeProfile: ['default', 'node-tarball', 'nvm', 'asdf', 'pipx', 'distro-apt', 'bare-linux'],
});

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** JSON with object keys sorted at every level: the hash input for plans and snapshots. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * The catalog the planner samples from: sorted ids per stratum plus a content hash.
 *
 * @param {{ id: string }[]} harnessCatalog built-in harnesses (src/catalog.js)
 * @param {Record<string, any>} registry catalog/registry.json
 */
export function snapshotFromSources(harnessCatalog, registry) {
  const ids = (list) => [...new Set((Array.isArray(list) ? list : []).map((x) => x?.id).filter((id) => typeof id === 'string' && id))].sort();
  /** @type {Record<string, string[]>} */
  const strata = {
    harness: ids([...(harnessCatalog || []), ...(registry?.harnesses || [])]),
    mcp: ids(registry?.mcps),
    skill: ids(registry?.skills),
    lsp: ids(registry?.lsps),
    utility: ids(registry?.utilities),
    app: ids(registry?.apps),
  };
  return { strata, hash: sha256(canonicalJson(strata)) };
}

/**
 * Stratified sampling: `perStratum` entries from every stratum at `(seed + i * stride) mod n`.
 * For `i = 0` consecutive seeds walk the stratum one entry at a time, so `n` consecutive seeds
 * cover every entry of an `n`-entry stratum.
 *
 * @param {Record<string, string[]>} strata
 * @param {number} seed
 * @param {{ perStratum?: number }} [opts]
 * @returns {{ id: string, kind: string }[]}
 */
export function stratifiedSample(strata, seed, { perStratum = 2 } = {}) {
  const out = [];
  for (const kind of STRATA) {
    const list = strata[kind] || [];
    const n = list.length;
    if (!n) continue;
    const take = Math.min(perStratum, n);
    const stride = Math.max(1, Math.floor(n / take));
    const seen = new Set();
    for (let i = 0; i < take; i++) {
      const id = list[(((seed >>> 0) % n) + i * stride) % n];
      if (!seen.has(id)) {
        seen.add(id);
        out.push({ id, kind });
      }
    }
  }
  return out;
}

/** Every value pair across two different axes, as `a=x|b=y` keys. */
export function allPairs(axes) {
  const names = Object.keys(axes);
  const pairs = new Set();
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      for (const x of axes[names[i]]) for (const y of axes[names[j]]) pairs.add(`${names[i]}=${x}|${names[j]}=${y}`);
    }
  }
  return pairs;
}

/** The pairs one row covers. */
export function rowPairs(row) {
  const names = Object.keys(row);
  const out = [];
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) out.push(`${names[i]}=${row[names[i]]}|${names[j]}=${row[names[j]]}`);
  }
  return out;
}

/**
 * A deterministic greedy pairwise covering array: every value of every axis meets every value of
 * every other axis in at least one row. Each row starts from the first uncovered pair, then fills the
 * other axes with the value that covers the most new pairs (first value on a tie).
 *
 * @param {Record<string, readonly string[]>} axes
 * @returns {Record<string, string>[]}
 */
export function pairwiseCoveringArray(axes) {
  const names = Object.keys(axes);
  const uncovered = allPairs(axes);
  const rows = [];
  while (uncovered.size) {
    const [first] = uncovered;
    const [[a, x], [b, y]] = first.split('|').map((p) => p.split('='));
    /** @type {Record<string, string>} */
    const row = { [a]: x, [b]: y };
    for (const name of names) {
      if (row[name] !== undefined) continue;
      let best = axes[name][0];
      let bestGain = -1;
      for (const v of axes[name]) {
        let gain = 0;
        for (const [k, val] of Object.entries(row)) {
          const key = names.indexOf(k) < names.indexOf(name) ? `${k}=${val}|${name}=${v}` : `${name}=${v}|${k}=${val}`;
          if (uncovered.has(key)) gain++;
        }
        if (gain > bestGain) {
          best = v;
          bestGain = gain;
        }
      }
      row[name] = best;
    }
    /** @type {Record<string, string>} */
    const ordered = {};
    for (const name of names) ordered[name] = row[name];
    for (const p of rowPairs(ordered)) uncovered.delete(p);
    rows.push(ordered);
  }
  return rows;
}

const ENV_ROWS = pairwiseCoveringArray(ENV_AXES);

/** The environment row for a seed. `ENV_ROWS.length` consecutive seeds cover every pair. */
export function envForSeed(seed) {
  return { ...ENV_ROWS[(seed >>> 0) % ENV_ROWS.length], row: (seed >>> 0) % ENV_ROWS.length, rows: ENV_ROWS.length };
}

/**
 * The expected-state model the walk is planned against.
 *
 * @returns {{ installed: string[], faults: string[], backups: number }}
 */
export function initialModel() {
  return { installed: [], faults: [], backups: 0 };
}

/**
 * Actions that make sense in `model`, in ACTIONS order.
 *
 * @param {{ installed: string[], faults: string[], backups: number }} model
 * @param {{ id: string, kind: string }[]} items
 */
export function validActions(model, items) {
  const installed = new Set(model.installed);
  const out = [];
  for (const action of ACTIONS) {
    if (action === 'install' && !items.some((it) => !installed.has(it.id))) continue;
    if ((action === 'update' || action === 'configure') && installed.size === 0) continue;
    if (action === 'uninstall' && !items.some((it) => installed.has(it.id) && UNINSTALLABLE.has(it.kind))) continue;
    if (action === 'fault' && model.faults.length >= 2) continue;
    if (action === 'fix' && model.faults.length === 0) continue;
    if (action === 'restore' && model.backups === 0) continue;
    out.push(action);
  }
  return out;
}

// Install dominates so most walks build real state to break; the rest are spread evenly.
const WEIGHTS = { install: 4, verify: 2, fault: 2, doctor: 2, fix: 2, uninstall: 2, backup: 1, restore: 1, configure: 1, update: 1, sync: 1 };

/**
 * Apply one planned step to the planning model (the runner keeps its own model from real outcomes).
 *
 * @param {ReturnType<typeof initialModel>} model
 * @param {any} step
 */
export function applyPlanned(model, step) {
  const next = { installed: [...model.installed], faults: [...model.faults], backups: model.backups };
  if (step.action === 'install' && !step.shimFault && !next.installed.includes(step.item)) next.installed.push(step.item);
  if (step.action === 'uninstall') next.installed = next.installed.filter((id) => id !== step.item);
  if (step.action === 'fault') next.faults.push(step.fault);
  if (step.action === 'fix') next.faults = [];
  if (step.action === 'backup') next.backups++;
  return next;
}

/**
 * Generate the whole plan up front: environment, items, and the walk. A plan with fewer steps is a
 * prefix of a plan with more steps for the same seed.
 *
 * @param {{ seed: number, steps?: number, catalog: { strata: Record<string, string[]>, hash: string }, hmVersion?: string }} opts
 */
export function buildPlan({ seed, steps = DEFAULT_STEPS, catalog, hmVersion = '' }) {
  const s = createStreams(seed >>> 0, DIMENSIONS);
  const env = envForSeed(seed);
  const items = stratifiedSample(catalog.strata, seed);
  const kindOf = new Map(items.map((it) => [it.id, it.kind]));
  // The items stream also orders the items, so two seeds with the same sample walk them differently.
  const order = s.items.shuffle(items);
  let model = initialModel();
  const walk = [];
  for (let i = 0; i < Math.min(Math.max(1, steps), MAX_STEPS); i++) {
    const valid = validActions(model, items);
    const bag = valid.flatMap((a) => Array(WEIGHTS[a] || 1).fill(a));
    // The first step always installs, so every walk has real state to break.
    const action = i === 0 && valid.includes('install') ? 'install' : s.walk.pick(bag);
    /** @type {any} */
    const step = { i, action };
    const installed = new Set(model.installed);
    if (action === 'install') {
      step.item = order.find((it) => !installed.has(it.id))?.id;
      if (s.faults.chance(0.25)) step.shimFault = s.faults.pick(SHIM_FAULTS);
    } else if (action === 'uninstall') {
      step.item = s.items.pick(items.filter((it) => installed.has(it.id) && UNINSTALLABLE.has(it.kind))).id;
    } else if (action === 'update') {
      step.item = s.items.pick(model.installed);
    } else if (action === 'fault') {
      step.fault = s.faults.pick(CONFIG_FAULTS);
    }
    if (step.item) step.kind = kindOf.get(step.item);
    walk.push(step);
    model = applyPlanned(model, step);
  }
  const plan = { schema: PLAN_SCHEMA_VERSION, seed: seed >>> 0, steps: walk.length, hmVersion, catalogHash: catalog.hash, env, items, walk };
  return plan;
}

/** The plan hash recorded in plan.json: sha256 of the canonical JSON of the plan body. */
export function planHash(plan) {
  const { hash: _ignored, ...body } = plan || {};
  return sha256(canonicalJson(body));
}
