/**
 * Frame-local / revision-memoized derived views for the TUI (#270).
 *
 * List builders (`getListForTab`, `getInstalledUnifiedList`, `getEcosystemItems`, …) are pure
 * functions of `state`, but one frame used to call them up to 8× (header chips, selection sync,
 * master panel, inspector). `memoDerived` shares one build per key while a derived frame is open.
 *
 * - Outside a frame nothing is cached: handlers that mutate state always read fresh lists.
 * - A normal frame starts with an empty cache (state may have changed since the last paint).
 * - A `reuse` frame (spinner tick, coalesced stream repaint, pure selection move) keeps the
 *   previous frame's cache only when the shallow state revision signature is unchanged AND both
 *   frames were quiescent. Async scans and version checks write harness fields in place, which no
 *   shallow signature can see, so the caller reports `quiescent: false` while any such work runs.
 * - Only the frame's own state object, or a variant made by `deriveFilterVariant`, reads the cache.
 *   Any other state object (an ad-hoc spread copy) builds fresh.
 */

/** State keys that never feed a list builder; they change on navigation, spinner ticks, and log streaming. */
const VOLATILE_STATE_KEYS = new Set([
  'selected',
  'selectedKey',
  'spinIdx',
  'inspectorScroll',
  'statusMessage',
  'navigationStatus',
  'modal',
  'toast',
  'detailPopup',
  'busy',
]);

/** @type {Map<string, any> | null} */
let activeCache = null;
/** @type {object | null} */
let frameState = null;
let depth = 0;
/** @type {WeakMap<object, { sig: any[], cache: Map<string, any>, quiescent: boolean }>} */
const retained = new WeakMap();
/** @type {WeakMap<object, object>} variant state -> the state it was derived from */
const variantRoot = new WeakMap();
const stats = { builds: 0, hits: 0, byName: /** @type {Record<string, number>} */ ({}) };

function computeRevisionSignature(state) {
  const sig = [];
  for (const key of Object.keys(state)) {
    if (VOLATILE_STATE_KEYS.has(key)) continue;
    const v = state[key];
    sig.push(key, v);
    // Shallow size fingerprints catch in-place push/set/add on the top-level collections.
    if (Array.isArray(v)) sig.push(v.length);
    else if (v instanceof Map || v instanceof Set) sig.push(v.size);
  }
  return sig;
}

function sameSignature(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

/**
 * Run `fn` with a derived-view cache open. Reentrant: a nested frame joins the outer one, except
 * that a nested non-reuse frame first drops everything cached so far (it signals possible mutation).
 *
 * @template T
 * @param {object} state
 * @param {{ reuse?: boolean, quiescent?: boolean }} opts `quiescent: false` means async work may be
 *   changing list inputs in place right now; such a frame never reuses and is never reused.
 * @param {() => T} fn
 * @returns {T}
 */
export function withDerivedFrame(state, opts, fn) {
  const quiescent = opts?.quiescent !== false;
  const reuse = Boolean(opts?.reuse) && quiescent;
  if (!state || typeof state !== 'object') return fn();
  if (depth > 0) {
    if (!reuse) activeCache?.clear();
    depth++;
    try {
      return fn();
    } finally {
      depth--;
    }
  }
  const sig = computeRevisionSignature(state);
  const prev = retained.get(state);
  const cache = reuse && prev && prev.quiescent && sameSignature(prev.sig, sig) ? prev.cache : new Map();
  activeCache = cache;
  frameState = state;
  depth = 1;
  try {
    return fn();
  } finally {
    depth = 0;
    activeCache = null;
    frameState = null;
    retained.set(state, { sig, cache, quiescent });
  }
}

/**
 * Copy `state` with the text filter cleared and `tabFilter` entries overridden. The copy shares the
 * frame cache of `state`: every memoized builder keys on `filter` and its own `tabFilter` entry, and
 * no other list input differs.
 *
 * @param {any} state
 * @param {Record<string, string>} tabFilterOverrides
 */
export function deriveFilterVariant(state, tabFilterOverrides) {
  const variant = { ...state, filter: '', tabFilter: { ...state?.tabFilter, ...tabFilterOverrides } };
  if (state && typeof state === 'object') variantRoot.set(variant, variantRoot.get(state) || state);
  return variant;
}

/** Drop any cache retained for `state` so the next reuse frame rebuilds. */
export function invalidateDerived(state) {
  if (state && typeof state === 'object') retained.delete(state);
  if (depth > 0) activeCache?.clear();
}

/**
 * Return the cached value for `name` + `keyParts` inside a derived frame, else call `build`.
 *
 * @template T
 * @param {string} name
 * @param {object | null | undefined} state the state the builder reads
 * @param {ReadonlyArray<unknown>} keyParts scalar inputs that can differ between calls within one frame
 * @param {() => T} build
 * @returns {T}
 */
export function memoDerived(name, state, keyParts, build) {
  const inFrame =
    activeCache !== null &&
    state !== null &&
    typeof state === 'object' &&
    (state === frameState || variantRoot.get(state) === frameState);
  if (!activeCache || !inFrame) {
    stats.builds++;
    stats.byName[name] = (stats.byName[name] || 0) + 1;
    return build();
  }
  const key = `${name}\u0000${keyParts.join('\u0000')}`;
  if (activeCache.has(key)) {
    stats.hits++;
    return activeCache.get(key);
  }
  stats.builds++;
  stats.byName[name] = (stats.byName[name] || 0) + 1;
  const value = build();
  activeCache.set(key, value);
  return value;
}

/** Build/hit counters for tests and benchmarks. */
export function getDerivedStats() {
  return { builds: stats.builds, hits: stats.hits, byName: { ...stats.byName } };
}

export function resetDerivedStats() {
  stats.builds = 0;
  stats.hits = 0;
  stats.byName = {};
}
