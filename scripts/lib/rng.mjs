// Seeded randomness shared by the QA runners (#444 TUI fuzzer, #630 Fuzz Monkey lifecycle runner).
// Every stream is mulberry32: small, seedable, and identical on every platform and Node version.

/**
 * mulberry32 over a 32-bit seed. Returns floats in [0, 1).
 *
 * @param {number} seed
 * @returns {() => number}
 */
export function createRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * FNV-1a over the UTF-16 code units of `label`: a stable 32-bit name for a sub-stream.
 *
 * @param {string} label
 * @returns {number}
 */
export function hashLabel(label) {
  let h = 0x811c9dc5;
  for (const ch of String(label)) {
    for (let i = 0; i < ch.length; i++) {
      h ^= ch.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return h >>> 0;
}

/**
 * The seed of one named sub-stream. It depends on the run seed and the label only, so adding a new
 * dimension never shifts the numbers an existing dimension draws.
 *
 * @param {number} seed
 * @param {string} label
 * @returns {number}
 */
export function deriveSeed(seed, label) {
  const mixed = createRng((seed >>> 0) ^ hashLabel(label));
  return Math.floor(mixed() * 4294967296) >>> 0;
}

/**
 * A sub-stream with the usual helpers.
 *
 * @param {number} seed
 * @param {string} label
 */
export function createStream(seed, label) {
  const next = createRng(deriveSeed(seed, label));
  /** @param {number} min @param {number} max inclusive bounds */
  const int = (min, max) => min + Math.floor(next() * (max - min + 1));
  return {
    next,
    int,
    /** @param {number} p */
    chance: (p) => next() < p,
    /** @template T @param {readonly T[]} list @returns {T} */
    pick: (list) => list[int(0, list.length - 1)],
    /** Fisher-Yates on a copy. @template T @param {readonly T[]} list @returns {T[]} */
    shuffle: (list) => {
      const out = [...list];
      for (let i = out.length - 1; i > 0; i--) {
        const j = int(0, i);
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    },
  };
}

/**
 * One independent stream per dimension.
 *
 * @template {string} D
 * @param {number} seed
 * @param {readonly D[]} dims
 * @returns {Record<D, ReturnType<typeof createStream>>}
 */
export function createStreams(seed, dims) {
  /** @type {any} */
  const out = {};
  for (const d of dims) out[d] = createStream(seed, d);
  return out;
}

/**
 * Parse a non-negative 32-bit integer seed; `null` when the text is not one.
 *
 * @param {unknown} text
 * @returns {number | null}
 */
export function parseSeed(text) {
  const s = String(text ?? '').trim();
  if (!/^\d{1,10}$/.test(s)) return null;
  const n = Number(s);
  return n <= 0xffffffff ? n : null;
}
