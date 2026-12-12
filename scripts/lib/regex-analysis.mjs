// Zero-dependency JS regex parsing and the regex rules of codeql-patterns.mjs:
// unanchored alternation (js/regex/missing-regexp-anchor) and nested quantifiers (js/redos),
// plus CodeQL's "simple regex" matched-string model used by the escaping rule.

/**
 * @typedef {{ kind: 'char' | 'escape' | 'class' | 'group' | 'start' | 'end', raw: string, quant: { min: number, max: number } | null, lookaround?: boolean, inner?: RegexAlt }} RegexAtom
 * @typedef {{ alternatives: RegexAtom[][] }} RegexAlt
 */

const INFINITY = Number.POSITIVE_INFINITY;

/**
 * Parse a quantifier at `body[i]`.
 *
 * @param {string} body
 * @param {number} i
 * @returns {{ quant: { min: number, max: number } | null, next: number }}
 */
function parseQuantifier(body, i) {
  const ch = body[i];
  /** @type {{ min: number, max: number } | null} */
  let quant = null;
  let next = i;
  if (ch === '*') {
    quant = { min: 0, max: INFINITY };
    next = i + 1;
  } else if (ch === '+') {
    quant = { min: 1, max: INFINITY };
    next = i + 1;
  } else if (ch === '?') {
    quant = { min: 0, max: 1 };
    next = i + 1;
  } else if (ch === '{') {
    const m = /^\{(\d+)(,(\d*))?\}/.exec(body.slice(i, i + 24));
    if (m) {
      const min = Number(m[1]);
      quant = { min, max: m[2] === undefined ? min : m[3] === '' ? INFINITY : Number(m[3]) };
      next = i + m[0].length;
    }
  }
  if (quant && body[next] === '?') next++; // lazy
  return { quant, next };
}

/**
 * Parse a JS regex body (no slashes, no flags) into alternatives of atoms.
 * Unknown or malformed syntax degrades to literal characters; this never throws.
 *
 * @param {string} body
 * @returns {RegexAlt}
 */
export function parseRegexBody(body) {
  let i = 0;
  const len = body.length;

  /** @returns {RegexAlt} */
  function parseAlt(inGroup) {
    /** @type {RegexAtom[][]} */
    const alternatives = [[]];
    while (i < len) {
      const ch = body[i];
      if (ch === ')') {
        if (inGroup) break;
        i++;
        continue;
      }
      if (ch === '|') {
        alternatives.push([]);
        i++;
        continue;
      }
      const start = i;
      /** @type {RegexAtom} */
      let atom;
      if (ch === '\\') {
        const kind = body[i + 1];
        i += 2;
        if ((kind === 'p' || kind === 'P' || kind === 'u') && body[i] === '{') {
          const close = body.indexOf('}', i);
          i = close === -1 ? len : close + 1;
        } else if (kind === 'k' && body[i] === '<') {
          const close = body.indexOf('>', i);
          i = close === -1 ? len : close + 1;
        }
        atom = { kind: 'escape', raw: body.slice(start, i), quant: null };
      } else if (ch === '[') {
        i++;
        while (i < len && body[i] !== ']') i += body[i] === '\\' ? 2 : 1;
        i = Math.min(i + 1, len);
        atom = { kind: 'class', raw: body.slice(start, i), quant: null };
      } else if (ch === '(') {
        i++;
        let lookaround = false;
        if (body[i] === '?') {
          if (body[i + 1] === ':') {
            i += 2;
          } else if (body[i + 1] === '=' || body[i + 1] === '!') {
            lookaround = true;
            i += 2;
          } else if (body[i + 1] === '<' && (body[i + 2] === '=' || body[i + 2] === '!')) {
            lookaround = true;
            i += 3;
          } else if (body[i + 1] === '<') {
            const close = body.indexOf('>', i);
            i = close === -1 ? len : close + 1;
          } else {
            i++;
          }
        }
        const inner = parseAlt(true);
        if (body[i] === ')') i++;
        atom = { kind: 'group', raw: body.slice(start, i), quant: null, lookaround, inner };
      } else if (ch === '^') {
        i++;
        atom = { kind: 'start', raw: ch, quant: null };
      } else if (ch === '$') {
        i++;
        atom = { kind: 'end', raw: ch, quant: null };
      } else {
        i++;
        atom = { kind: 'char', raw: ch, quant: null };
      }
      const q = parseQuantifier(body, i);
      atom.quant = q.quant;
      i = q.next;
      alternatives[alternatives.length - 1].push(atom);
    }
    return { alternatives };
  }

  return parseAlt(false);
}

/**
 * @param {RegexAtom} atom
 * @returns {boolean}
 */
function atomHasLetters(atom) {
  if (atom.kind === 'char') return /[A-Za-z]/.test(atom.raw);
  if (atom.kind === 'class') return /[A-Za-z]/.test(atom.raw.replace(/\\./g, ''));
  if (atom.kind === 'group' && atom.inner) return atom.inner.alternatives.some((b) => b.some(atomHasLetters));
  return false;
}

/**
 * @param {RegexAlt} ast
 * @returns {number}
 */
function countAnchors(ast) {
  let n = 0;
  for (const branch of ast.alternatives) {
    for (const atom of branch) {
      if (atom.kind === 'start' || atom.kind === 'end') n++;
      else if (atom.kind === 'group' && atom.inner) n += countAnchors(atom.inner);
    }
  }
  return n;
}

/**
 * @param {RegexAtom | undefined} atom
 * @param {'leading' | 'trailing'} side
 * @returns {boolean}
 */
function isPseudoAnchor(atom, side) {
  if (!atom) return false;
  if (atom.kind === 'escape') return atom.raw === '\\b' || atom.raw === '\\B';
  if (atom.kind !== 'group' || !atom.lookaround) return false;
  return side === 'leading' ? atom.raw.startsWith('(?<') : !atom.raw.startsWith('(?<');
}

/**
 * `/^a|b/` and `/a|b$/`: an anchor on only the first (or last) top-level branch.
 * Mirrors CodeQL's hasMisleadingAnchorPrecedence (js/regex/missing-regexp-anchor):
 * patterns used as a replace() argument, branches without letters (`/^-+|-+$/`),
 * interior anchors, and explicit anchored groups (`/^(a|b)|c/`) are not reported.
 *
 * @param {RegexAlt} ast
 * @param {{ usedAsReplace?: boolean }} [context]
 * @returns {string | null}
 */
export function findUnanchoredAlternation(ast, context = {}) {
  const alts = ast.alternatives;
  if (alts.length < 2 || context.usedAsReplace) return null;
  if (alts.some((a) => a.length === 0)) return null;
  const first = alts[0];
  const last = alts[alts.length - 1];
  const leading = first[0].kind === 'start';
  const trailing = last[last.length - 1].kind === 'end';
  if (countAnchors(ast) !== Number(leading) + Number(trailing)) return null; // interior anchor
  const isGroupOnly = (/** @type {RegexAtom[]} */ a) => a.length === 1 && a[0].kind === 'group' && !a[0].quant;
  const isAnchoredGroup = (/** @type {RegexAtom[]} */ a) =>
    a.length === 2 && a.some((x) => x.kind === 'group') && a.some((x) => x.kind === 'start' || x.kind === 'end');
  if (alts.some(isAnchoredGroup) && !alts.some(isGroupOnly)) return null;
  const hasLetters = (/** @type {RegexAtom[]} */ a) => a.some(atomHasLetters);

  const others = alts.slice(1);
  if (leading && hasLetters(first) && others.some(hasLetters) && !others.some((a) => isPseudoAnchor(a[0], 'leading'))) {
    return '`^` anchors only the first alternative; wrap the alternation in a group: /^(?:a|b)/';
  }
  const before = alts.slice(0, -1);
  if (trailing && hasLetters(last) && before.some(hasLetters) &&
      !before.some((a) => isPseudoAnchor(a[a.length - 1], 'trailing'))) {
    return '`$` anchors only the last alternative; wrap the alternation in a group: /(?:a|b)$/';
  }
  return null;
}

/**
 * Flatten unquantified single-branch non-lookaround groups into their parent sequence.
 *
 * @param {RegexAtom[]} atoms
 * @returns {RegexAtom[]}
 */
function flattenSequence(atoms) {
  /** @type {RegexAtom[]} */
  const out = [];
  for (const atom of atoms) {
    if (atom.kind === 'group' && !atom.quant && !atom.lookaround && atom.inner?.alternatives.length === 1) {
      out.push(...flattenSequence(atom.inner.alternatives[0]));
    } else {
      out.push(atom);
    }
  }
  return out;
}

/**
 * A repeated branch is ambiguous when one unbounded atom carries it and everything else is
 * optional (`(a+)+`, `(\w+\s?)*`). A required separator (`(\s*,)*`, `(a+b)+`) disambiguates.
 *
 * @param {RegexAtom[]} branch
 * @returns {boolean}
 */
function isAmbiguousRepeatBranch(branch) {
  const atoms = flattenSequence(branch).filter(
    (a) => a.kind !== 'start' && a.kind !== 'end' && !(a.kind === 'group' && a.lookaround)
  );
  const unbounded = atoms.filter((a) => a.quant && a.quant.max === INFINITY);
  if (unbounded.length === 0) return false;
  const required = atoms.filter((a) => !(a.quant && a.quant.min === 0));
  return required.length <= 1 && required.every((a) => unbounded.includes(a));
}

/**
 * `(a+)+`, `(.*)*`, `(?:\w+\s?)+`, `(x|\d+){2,}`: an unbounded group whose body is itself
 * carried by one unbounded atom can match the same input in exponentially many ways.
 *
 * @param {RegexAlt} ast
 * @returns {string | null}
 */
export function findNestedQuantifier(ast) {
  for (const branch of ast.alternatives) {
    for (const atom of branch) {
      if (atom.kind !== 'group' || !atom.inner) continue;
      if (!atom.lookaround && atom.quant && atom.quant.max === INFINITY) {
        if (atom.inner.alternatives.some(isAmbiguousRepeatBranch)) {
          return `nested quantifier \`${atom.raw}${quantRaw(atom.quant)}\` can backtrack exponentially; remove the inner or outer repetition`;
        }
      }
      const inner = findNestedQuantifier(atom.inner);
      if (inner) return inner;
    }
  }
  return null;
}

/**
 * @param {{ min: number, max: number }} q
 * @returns {string}
 */
function quantRaw(q) {
  if (q.min === 0 && q.max === INFINITY) return '*';
  if (q.min === 1 && q.max === INFINITY) return '+';
  return q.max === INFINITY ? `{${q.min},}` : `{${q.min},${q.max}}`;
}

const SIMPLE_ESCAPES = /** @type {Record<string, string>} */ ({ n: '\n', r: '\r', t: '\t', f: '\f', v: '\v', 0: '\0' });
const MAX_MATCHED_STRINGS = 64;

/**
 * The literal a regex escape stands for, or null for class escapes (`\d`, `\w`, `\b`, ...).
 *
 * @param {string} raw
 * @returns {string | null}
 */
function escapeLiteral(raw) {
  const c = raw.slice(1);
  if (c.length !== 1) return null;
  if (c in SIMPLE_ESCAPES) return SIMPLE_ESCAPES[c];
  return /[A-Za-z0-9]/.test(c) ? null : c;
}

/**
 * Every string a "simple" regex can match (constants, groups, non-inverted classes of constants,
 * alternations; no quantifiers or class escapes), mirroring CodeQL's isSimple/getAMatchedString.
 * Returns null for anything else, and for more than 64 strings.
 *
 * @param {RegexAlt} ast
 * @returns {string[] | null}
 */
export function simpleMatchedStrings(ast) {
  /** @type {string[]} */
  const all = [];
  for (const branch of ast.alternatives) {
    /** @type {string[]} */
    let seq = [''];
    for (const atom of branch) {
      if (atom.quant) return null;
      /** @type {string[] | null} */
      let options = null;
      if (atom.kind === 'char') options = atom.raw === '.' ? null : [atom.raw];
      else if (atom.kind === 'escape') {
        const lit = escapeLiteral(atom.raw);
        options = lit === null ? null : [lit];
      } else if (atom.kind === 'class') options = classChars(atom.raw);
      else if (atom.kind === 'group' && atom.inner && !atom.lookaround) options = simpleMatchedStrings(atom.inner);
      if (!options) return null;
      seq = seq.flatMap((prefix) => (options ?? []).map((o) => prefix + o));
      if (seq.length > MAX_MATCHED_STRINGS) return null;
    }
    all.push(...seq);
    if (all.length > MAX_MATCHED_STRINGS) return null;
  }
  return all;
}

/**
 * Characters of a non-inverted class without ranges or class escapes, else null.
 *
 * @param {string} raw  e.g. `["'\\]`
 * @returns {string[] | null}
 */
function classChars(raw) {
  if (!raw.endsWith(']') || raw.startsWith('[^')) return null;
  const inner = raw.slice(1, -1);
  /** @type {string[]} */
  const chars = [];
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '\\') {
      const lit = escapeLiteral(inner.slice(i, i + 2));
      if (lit === null) return null;
      chars.push(lit);
      i++;
    } else if (inner[i] === '-' && i > 0 && i < inner.length - 1) {
      return null; // range
    } else {
      chars.push(inner[i]);
    }
  }
  return chars.length > 0 ? chars : null;
}
