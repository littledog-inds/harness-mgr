// Zero-dependency static check for four CodeQL JavaScript alerts that keep recurring in CI:
//   file-system-race        js/file-system-race (check-then-use on the same path)
//   incomplete-escaping     js/incomplete-sanitization (backslash escape without escaping `\` first)
//   unanchored-alternation  js/regex/missing-regexp-anchor (`/^a|b/` anchors only one branch)
//   nested-quantifier       js/polynomial-redos / js/redos (`/(a+)+/`, `/(.*)*/`)
//
// The check is token-based (see js-tokenize.mjs) and deliberately conservative: it flags the
// shapes CodeQL flags, not every theoretical variant. Suppress a deliberate hit with a trailing
// comment on the same line, or a comment-only line directly above:
//   // hm-lint-ignore[<rule-id>] <reason>
import fs from 'node:fs';
import path from 'node:path';

import { tokenizeJs } from './js-tokenize.mjs';
import { findNestedQuantifier, findUnanchoredAlternation, parseRegexBody, simpleMatchedStrings } from './regex-analysis.mjs';

export { findNestedQuantifier, findUnanchoredAlternation, parseRegexBody, simpleMatchedStrings };

/** @typedef {import('./js-tokenize.mjs').JsToken} JsToken */
/** @typedef {{ file: string, line: number, rule: string, message: string }} Finding */

export const CODEQL_PATTERN_RULES = Object.freeze([
  'file-system-race',
  'incomplete-escaping',
  'unanchored-alternation',
  'nested-quantifier',
]);

const SUPPRESS_RE = /hm-lint-ignore\[([a-z-]+)\][ \t]*\S/g;

// fs receivers for the async (non-Sync) API names, which are too generic to match bare.
const FS_RECEIVERS = new Set(['fs', 'fsp', 'fsPromises', 'promises']);
// CodeQL js/file-system-race: FileCheck and FileUse members. CodeQL allows a read after an exists
// check (`not (check.isExistsCheck() and use.isFileRead())`), and so does this check.
const CODEQL_CHECKS = new Set([
  'existsSync', 'exists', 'accessSync', 'access', 'statSync', 'stat', 'lstatSync', 'lstat', 'openSync', 'open',
]);
const CODEQL_USES = new Set(['readFileSync', 'readFile', 'writeFileSync', 'writeFile', 'appendFileSync', 'appendFile', 'openSync', 'open']);
const READS = new Set(['readFileSync', 'readFile']);
const EXISTS_CHECKS = new Set(['existsSync', 'exists']);
// Issue #757: deleting a path guarded by an exists check acts on whatever is there by then.
const EXISTS_DESTRUCTIVE_USES = new Set(['unlinkSync', 'unlink', 'rmSync', 'rm']);

// ---------------------------------------------------------------------------
// Token helpers
// ---------------------------------------------------------------------------

/**
 * @param {JsToken | undefined} tok
 * @param {string} value
 */
function isPunct(tok, value) {
  return Boolean(tok && tok.type === 'punct' && tok.value === value);
}

/**
 * Index of the token that closes the bracket opened at `open` (or -1).
 *
 * @param {JsToken[]} tokens
 * @param {number} open
 * @returns {number}
 */
function matchClose(tokens, open) {
  let depth = 0;
  for (let j = open; j < tokens.length; j++) {
    const t = tokens[j];
    if (t.type !== 'punct') continue;
    if (t.value === '(' || t.value === '[' || t.value === '{' || t.value === '${') depth++;
    else if (t.value === ')' || t.value === ']' || t.value === '}') {
      depth--;
      if (depth === 0) return j;
    }
  }
  return -1;
}

/**
 * Index of the token that opens the bracket closed at `close` (or -1).
 *
 * @param {JsToken[]} tokens
 * @param {number} close
 * @returns {number}
 */
function matchOpen(tokens, close) {
  let depth = 0;
  for (let j = close; j >= 0; j--) {
    const t = tokens[j];
    if (t.type !== 'punct') continue;
    if (t.value === ')' || t.value === ']' || t.value === '}') depth++;
    else if (t.value === '(' || t.value === '[' || t.value === '{' || t.value === '${') {
      depth--;
      if (depth === 0) return j;
    }
  }
  return -1;
}

/**
 * Split the arguments of a call whose `(` is at `open`.
 *
 * @param {JsToken[]} tokens
 * @param {number} open
 * @returns {{ args: JsToken[][], close: number } | null}
 */
function callArgs(tokens, open) {
  const close = matchClose(tokens, open);
  if (close === -1) return null;
  /** @type {JsToken[][]} */
  const args = [[]];
  let depth = 0;
  for (let j = open + 1; j < close; j++) {
    const t = tokens[j];
    if (t.type === 'punct') {
      if (t.value === '(' || t.value === '[' || t.value === '{' || t.value === '${') depth++;
      else if (t.value === ')' || t.value === ']' || t.value === '}') depth--;
      else if (t.value === ',' && depth === 0) {
        args.push([]);
        continue;
      }
    }
    args[args.length - 1].push(t);
  }
  return { args, close };
}

/**
 * @typedef {{ name: string, index: number, line: number, open: number, close: number, args: JsToken[][], receiver: string | null }} CallSite
 */

/**
 * All `name(...)` / `recv.name(...)` call sites (declarations excluded).
 *
 * @param {JsToken[]} tokens
 * @returns {CallSite[]}
 */
function collectCalls(tokens) {
  /** @type {CallSite[]} */
  const calls = [];
  for (let k = 0; k < tokens.length - 1; k++) {
    const tok = tokens[k];
    if (tok.type !== 'ident' || !isPunct(tokens[k + 1], '(')) continue;
    const prev = tokens[k - 1];
    if (prev && prev.type === 'ident' && prev.value === 'function') continue;
    const parsed = callArgs(tokens, k + 1);
    if (!parsed) continue;
    if (isPunct(tokens[parsed.close + 1], '{') && !isPunct(prev, '.')) continue; // method definition
    const receiver = isPunct(prev, '.') && tokens[k - 2]?.type === 'ident' ? tokens[k - 2].value : null;
    calls.push({ name: tok.value, index: k, line: tok.line, open: k + 1, close: parsed.close, args: parsed.args, receiver });
  }
  return calls;
}

/**
 * @param {CallSite} call
 * @returns {boolean}
 */
function isFsCall(call) {
  if (call.name.endsWith('Sync')) return true;
  return call.receiver !== null && FS_RECEIVERS.has(call.receiver);
}

/**
 * Stable text key for an argument expression, or null when it cannot be compared reliably
 * (empty, or a template literal whose text chunks the tokenizer drops).
 *
 * @param {JsToken[] | undefined} arg
 * @returns {string | null}
 */
function exprKey(arg) {
  if (!arg || arg.length === 0) return null;
  if (arg.some((t) => t.type === 'template' || t.value === '${')) return null;
  return arg.map((t) => `${t.type}:${t.value}`).join(' ');
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

const EXIT_KEYWORDS = new Set(['return', 'continue', 'break', 'throw']);
const CONTROL_HEAD_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
const BLOCK_HEAD_KEYWORDS = new Set(['else', 'try', 'catch', 'finally', 'do']);
// Keywords that can take a following expression or statement across a newline without ASI.
const NON_ASI_PREV_KEYWORDS = new Set([
  'else', 'do',
  'await', 'typeof', 'void', 'delete', 'new', 'in', 'instanceof', 'of',
  'var', 'let', 'const',
  'case', 'default', 'export', 'import', 'throw',
]);
// Punctuators at the start of a new line that continue the previous expression instead of ASI.
const CONTINUATION_PUNCT = new Set([
  '.', '?', ':', '+', '-', '*', '/', '%', '&', '|', '^', '<', '>', '=', ',', '(', '[', '=>', '${',
]);
const MAX_BRANCH_DEPTH = 32;

/**
 * True when `tokens[close]` is the `)` closing an `if`/`while`/`for`/`for await`/`with` header.
 *
 * @param {JsToken[]} tokens
 * @param {number} close
 * @returns {boolean}
 */
function isControlCloseParen(tokens, close) {
  if (!isPunct(tokens[close], ')')) return false;
  const open = matchOpen(tokens, close);
  if (open < 1) return false;
  const kw = tokens[open - 1];
  if (kw?.type !== 'ident') return false;
  if (kw.value === 'await') {
    const beforeAwait = tokens[open - 2];
    return beforeAwait?.type === 'ident' && beforeAwait.value === 'for' && !isPunct(tokens[open - 3], '.');
  }
  if (kw.value === 'while' && !isPunct(tokens[open - 2], '.')) {
    // A `while (...)` closing a `do { ... } while (...)` statement does not take a following body.
    if (isPunct(tokens[open - 2], '}')) {
      const bodyOpen = matchOpen(tokens, open - 2);
      if (bodyOpen > 0 && tokens[bodyOpen - 1]?.type === 'ident' && tokens[bodyOpen - 1].value === 'do' &&
          !isPunct(tokens[bodyOpen - 2], '.')) {
        return false;
      }
    }
    return true;
  }
  return CONTROL_HEAD_KEYWORDS.has(kw.value) && !isPunct(tokens[open - 2], '.');
}

/**
 * True when `tokens[idx]` can terminate a statement before a line break via ASI.
 *
 * @param {JsToken[]} tokens
 * @param {number} idx
 * @returns {boolean}
 */
function canEndStatementByAsi(tokens, idx) {
  const tok = tokens[idx];
  if (!tok) return true;
  if (tok.type === 'number' || tok.type === 'string' || tok.type === 'template' || tok.type === 'regex') return true;
  if (tok.type === 'ident') return isPunct(tokens[idx - 1], '.') || !NON_ASI_PREV_KEYWORDS.has(tok.value);
  if (tok.type === 'punct') {
    if (tok.value === ']' || tok.value === '}' || tok.value === '++' || tok.value === '--') return true;
    if (tok.value === ')') return !isControlCloseParen(tokens, idx);
  }
  return false;
}

/**
 * True when `tok` starting a new line continues the previous expression rather than starting a
 * new statement.
 *
 * @param {JsToken} tok
 * @returns {boolean}
 */
function continuesExpression(tok) {
  if (tok.type === 'punct') return CONTINUATION_PUNCT.has(tok.value);
  if (tok.type === 'ident') return tok.value === 'in' || tok.value === 'instanceof';
  return tok.type === 'template';
}

/**
 * True when `tokens[j]` starts a statement (after `;`, `{`, `}`, or an ASI line break), so it is
 * not the body of a braceless `if`/`else`/loop or part of a `&&`/`||`/`?:` operand.
 *
 * @param {JsToken[]} tokens
 * @param {number} j
 * @returns {boolean}
 */
function isStatementStart(tokens, j) {
  if (j <= 0) return true;
  const prev = tokens[j - 1];
  if (isPunct(prev, ';') || isPunct(prev, '{') || isPunct(prev, '}')) return true;
  if (tokens[j].line <= prev.line) return false;
  return canEndStatementByAsi(tokens, j - 1);
}

/**
 * True when the block `{ ... }` from `open` to `close` always leaves the enclosing flow: it holds a
 * top-level `return`/`continue`/`break`/`throw` statement (not one nested in an `if`).
 *
 * @param {JsToken[]} tokens
 * @param {number} open
 * @param {number} close
 * @returns {boolean}
 */
function blockExits(tokens, open, close) {
  let depth = 0;
  for (let k = open + 1; k < close; k++) {
    const t = tokens[k];
    if (t.type === 'punct' && ['(', '[', '{', '${'].includes(t.value)) depth++;
    else if (t.type === 'punct' && [')', ']', '}'].includes(t.value)) depth--;
    else if (depth === 0 && t.type === 'ident' && EXIT_KEYWORDS.has(t.value)) {
      if (isStatementStart(tokens, k)) return true;
    }
  }
  return false;
}

/**
 * Last token index guarded by an `if (...)` condition that closes at `condClose`: its body, or
 * every later token when the body always exits (`if (!existsSync(p)) return;`).
 *
 * @param {JsToken[]} tokens
 * @param {number} condClose
 * @returns {number}
 */
function ifGuardEnd(tokens, condClose) {
  if (isPunct(tokens[condClose + 1], '{')) {
    const bodyClose = matchClose(tokens, condClose + 1);
    if (bodyClose < 0) return -1;
    return blockExits(tokens, condClose + 1, bodyClose) ? Number.POSITIVE_INFINITY : bodyClose;
  }
  const first = tokens[condClose + 1];
  if (first?.type === 'ident' && EXIT_KEYWORDS.has(first.value)) return Number.POSITIVE_INFINITY;
  return statementEnd(tokens, condClose + 1);
}

/**
 * When the block closed at `close` is a `try { }` whose `catch` leaves the enclosing flow
 * unconditionally (return/continue/break/throw), code after the try statement only runs after the try body
 * completed, so a check inside the try still dominates it. Returns the index of the last token
 * of the try statement, or -1.
 *
 * @param {JsToken[]} tokens
 * @param {number} close  index of the `}` that closes the try block
 * @returns {number}
 */
function tryStatementEndIfCatchExits(tokens, close) {
  const open = matchOpen(tokens, close);
  if (open < 1 || tokens[open - 1]?.type !== 'ident' || tokens[open - 1].value !== 'try') return -1;
  if (tokens[close + 1]?.type !== 'ident' || tokens[close + 1].value !== 'catch') return -1;
  let bodyOpen = close + 2;
  if (isPunct(tokens[bodyOpen], '(')) bodyOpen = matchClose(tokens, bodyOpen) + 1;
  if (!isPunct(tokens[bodyOpen], '{')) return -1;
  const bodyClose = matchClose(tokens, bodyOpen);
  if (bodyClose < 0) return -1;
  if (!blockExits(tokens, bodyOpen, bodyClose)) return -1;
  if (tokens[bodyClose + 1]?.type === 'ident' && tokens[bodyClose + 1].value === 'finally' && isPunct(tokens[bodyClose + 2], '{')) {
    return matchClose(tokens, bodyClose + 2);
  }
  return bodyClose;
}

/**
 * True when `tokens[j]` is a simple assignment `ident = ...` (not `==`, `===`, `obj.ident =`).
 *
 * @param {JsToken[]} tokens
 * @param {number} j
 * @param {string} ident
 * @returns {boolean}
 */
function isPlainAssignmentTarget(tokens, j, ident) {
  const t = tokens[j];
  return Boolean(
    t && t.type === 'ident' && t.value === ident &&
    isPunct(tokens[j + 1], '=') && !isPunct(tokens[j + 2], '=') &&
    !isPunct(tokens[j - 1], '.')
  );
}

/**
 * Inclusive index of the last token of an expression or jump statement starting at `from`
 * (including a trailing `;` when present, or stopping at ASI / closing bracket). When
 * `stopAtComma` is true, a top-level `,` also ends the assignment expression.
 *
 * @param {JsToken[]} tokens
 * @param {number} from
 * @param {number} limit  exclusive upper bound
 * @param {boolean} [stopAtComma]
 * @returns {number}
 */
function expressionStatementEnd(tokens, from, limit, stopAtComma = false) {
  let depth = 0;
  for (let k = from; k < limit; k++) {
    const t = tokens[k];
    if (depth === 0 && k > from) {
      if (isPunct(t, ';') || (stopAtComma && isPunct(t, ','))) return k;
      if (t.type === 'punct' && (t.value === '}' || t.value === ')' || t.value === ']')) return k - 1;
      if (t.line > tokens[k - 1].line && canEndStatementByAsi(tokens, k - 1) && !continuesExpression(t)) {
        return k - 1;
      }
    }
    if (t.type !== 'punct') continue;
    if (t.value === '(' || t.value === '[' || t.value === '{' || t.value === '${') depth++;
    else if (t.value === ')' || t.value === ']' || t.value === '}') {
      if (depth === 0) return k - 1;
      depth--;
    }
  }
  return Math.max(from, limit - 1);
}

/**
 * True when the `{` at `j` (already known not to be a function body and at `parenDepth === 0`)
 * opens a statement block rather than an object literal, destructuring pattern, template
 * interpolation, or class body.
 *
 * @param {JsToken[]} tokens
 * @param {number} j
 * @param {boolean} parentIsBlock
 * @returns {boolean}
 */
function isStatementBlockOpen(tokens, j, parentIsBlock) {
  if (tokens[j].value !== '{') return false;
  const prev = tokens[j - 1];
  if (!prev) return true;
  if (isPunct(prev, ';') || isPunct(prev, '{') || isPunct(prev, '}') || isPunct(prev, ':')) return parentIsBlock;
  if (isPunct(prev, ')')) return true;
  return prev.type === 'ident' && BLOCK_HEAD_KEYWORDS.has(prev.value) && !isPunct(tokens[j - 2], '.');
}

/**
 * True when the `{` at `j` opens a `switch (...) {` body.
 *
 * @param {JsToken[]} tokens
 * @param {number} j
 * @returns {boolean}
 */
function isSwitchBlockOpen(tokens, j) {
  if (!isPunct(tokens[j - 1], ')')) return false;
  const open = matchOpen(tokens, j - 1);
  return open > 0 && tokens[open - 1]?.type === 'ident' && tokens[open - 1].value === 'switch' && !isPunct(tokens[open - 2], '.');
}

/**
 * Number of unclosed `(` / `[` surrounding `tokens[idx]` inside its innermost `{ ... }` block.
 *
 * @param {JsToken[]} tokens
 * @param {number} idx
 * @returns {number}
 */
function enclosingParenDepth(tokens, idx) {
  let closeParens = 0;
  let braceDepth = 0;
  let openParens = 0;
  for (let k = idx - 1; k >= 0; k--) {
    const t = tokens[k];
    if (t.type !== 'punct') continue;
    if (t.value === '}') braceDepth++;
    else if (t.value === '{' || t.value === '${') {
      if (braceDepth === 0) break;
      braceDepth--;
    } else if (braceDepth === 0) {
      if (t.value === ')' || t.value === ']') closeParens++;
      else if (t.value === '(' || t.value === '[') {
        if (closeParens > 0) closeParens--;
        else openParens++;
      }
    }
  }
  return openParens;
}

/**
 * True when the block `{ ... }` from `open` to `close` declares a block-local binding named
 * `ident` (`let`/`const`/`class`/`function`), which shadows any outer variable of that name.
 *
 * @param {JsToken[]} tokens
 * @param {number} open
 * @param {number} close
 * @param {string} ident
 * @returns {boolean}
 */
function blockDeclaresLocalBinding(tokens, open, close, ident) {
  for (let k = open + 1; k < close; k++) {
    const t = tokens[k];
    if (t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{' || t.value === '${')) {
      const end = matchClose(tokens, k);
      if (end < 0 || end >= close) return false;
      k = end;
      continue;
    }
    if (!isStatementStart(tokens, k) || t.type !== 'ident') continue;
    if (t.value === 'function' || t.value === 'class') {
      if (tokens[k + 1]?.type === 'ident' && tokens[k + 1].value === ident) return true;
      continue;
    }
    if (t.value === 'let' || t.value === 'const') {
      const declEnd = expressionStatementEnd(tokens, k, close);
      // Scan declarator binding names outside `=` initializers.
      let depth = 0;
      let initDepth = -1;
      for (let m = k + 1; m <= declEnd; m++) {
        const dt = tokens[m];
        if (dt.type === 'punct') {
          if (dt.value === '(' || dt.value === '[' || dt.value === '{' || dt.value === '${') depth++;
          else if (dt.value === ')' || dt.value === ']' || dt.value === '}') {
            depth--;
            if (initDepth >= 0 && depth < initDepth) initDepth = -1;
          } else if (initDepth < 0 && dt.value === '=') initDepth = depth;
          else if (initDepth === depth && dt.value === ',') initDepth = -1;
          continue;
        }
        if (initDepth < 0 && dt.type === 'ident' && dt.value === ident && !isPunct(tokens[m + 1], ':')) {
          return true;
        }
      }
      k = declEnd;
    }
  }
  return false;
}

/**
 * True when the block `{ ... }` from `open` to `close` unconditionally reassigns `ident` or leaves
 * the enclosing flow on every path through the block.
 *
 * @param {JsToken[]} tokens
 * @param {number} open
 * @param {number} close
 * @param {string} ident
 * @param {number} depth
 * @returns {boolean}
 */
function blockHandlesIdent(tokens, open, close, ident, depth) {
  const shadowed = blockDeclaresLocalBinding(tokens, open, close, ident);
  for (let k = open + 1; k < close; k++) {
    const t = tokens[k];
    if (t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{' || t.value === '${')) {
      const end = matchClose(tokens, k);
      if (end < 0 || end >= close) return false;
      k = end;
      continue;
    }
    if (!isStatementStart(tokens, k)) continue;
    if (!shadowed && isPlainAssignmentTarget(tokens, k, ident)) return true;
    if (t.type === 'ident' && EXIT_KEYWORDS.has(t.value)) return true;
    if (!shadowed && t.type === 'ident' && t.value === 'if' && isPunct(tokens[k + 1], '(')) {
      if (ifElseReassignsEnd(tokens, k, ident, close, depth + 1) >= 0) return true;
    }
  }
  return false;
}

/**
 * Analyze a single `if`/`else` branch statement starting at `start`. Returns its inclusive end
 * token index when it unconditionally reassigns `ident` or exits, or null otherwise.
 *
 * @param {JsToken[]} tokens
 * @param {number} start
 * @param {string} ident
 * @param {number} limit
 * @param {number} depth
 * @returns {number | null}
 */
function branchHandledEnd(tokens, start, ident, limit, depth) {
  if (start >= limit || depth > MAX_BRANCH_DEPTH) return null;
  const first = tokens[start];
  if (isPunct(first, '{')) {
    const close = matchClose(tokens, start);
    if (close < 0 || close >= limit) return null;
    return blockHandlesIdent(tokens, start, close, ident, depth) ? close : null;
  }
  if (first.type === 'ident' && first.value === 'if' && isPunct(tokens[start + 1], '(')) {
    const end = ifElseReassignsEnd(tokens, start, ident, limit, depth + 1);
    return end >= 0 ? end : null;
  }
  if (isPlainAssignmentTarget(tokens, start, ident)) return expressionStatementEnd(tokens, start, limit);
  if (first.type === 'ident' && EXIT_KEYWORDS.has(first.value)) return expressionStatementEnd(tokens, start, limit);
  return null;
}

/**
 * When the `if (...) ... else ...` statement at `ifIdx` has an `else` branch and every branch
 * unconditionally reassigns `ident` (or exits), returns the inclusive end token index of the
 * complete `if/else` statement; otherwise returns -1.
 *
 * @param {JsToken[]} tokens
 * @param {number} ifIdx
 * @param {string} ident
 * @param {number} limit
 * @param {number} depth
 * @returns {number}
 */
function ifElseReassignsEnd(tokens, ifIdx, ident, limit, depth) {
  if (depth > MAX_BRANCH_DEPTH) return -1;
  let cur = ifIdx;
  while (cur < limit) {
    if (tokens[cur]?.type !== 'ident' || tokens[cur].value !== 'if' || !isPunct(tokens[cur + 1], '(')) return -1;
    const condClose = matchClose(tokens, cur + 1);
    if (condClose < 0 || condClose >= limit - 1) return -1;
    const thenEnd = branchHandledEnd(tokens, condClose + 1, ident, limit, depth + 1);
    if (thenEnd === null) return -1;
    const afterThen = thenEnd + 1;
    if (afterThen >= limit || tokens[afterThen]?.type !== 'ident' || tokens[afterThen].value !== 'else') return -1;
    const elseBody = afterThen + 1;
    if (elseBody >= limit) return -1;
    if (tokens[elseBody]?.type === 'ident' && tokens[elseBody].value === 'if' && isPunct(tokens[elseBody + 1], '(')) {
      cur = elseBody;
      continue;
    }
    const elseEnd = branchHandledEnd(tokens, elseBody, ident, limit, depth + 1);
    return elseEnd === null ? -1 : elseEnd;
  }
  return -1;
}

/**
 * Check-then-use on the same path, reported as file-system-race:
 *   - CodeQL parity: a FileCheck (exists/access/stat/lstat/open) then a FileUse
 *     (readFile/writeFile/appendFile/open) on the same variable, property path, or constant;
 *     a read after an exists check is allowed, as in CodeQL.
 *   - Issue #757: an exists check that guards (`if (existsSync(p))`, `existsSync(p) && ...`) an
 *     unlink/rm of the same path expression.
 * The use must come later in code the check dominates (approximated per block: braceless
 * bodies, conditional evaluation, try/catch, and nested function bodies are handled); the scan
 * stops at the end of the enclosing block or ignores uses dominated by a reassignment of the
 * path variable (including ASI, in-branch reassignments, and full `if`/`else` chains).
 *
 * @param {JsToken[]} tokens
 * @param {CallSite[]} calls
 * @returns {{ line: number, message: string }[]}
 */
function findFileSystemRaces(tokens, calls) {
  /** @type {{ line: number, message: string }[]} */
  const out = [];
  const fsCalls = calls.filter(isFsCall);
  const byIndex = new Map(fsCalls.map((c) => [c.index, c]));
  const label = (/** @type {CallSite} */ c) => (c.receiver ? `${c.receiver}.${c.name}` : c.name);
  for (const check of fsCalls) {
    if (!CODEQL_CHECKS.has(check.name)) continue;
    const key = exprKey(check.args[0]);
    if (!key) continue;
    const isExists = EXISTS_CHECKS.has(check.name);
    // CodeQL compares values (same variable, property path, or constant), so two `f(x)` calls
    // never alias for the parity rule; the destructive rule compares the expression text.
    const plainValue = check.args[0].every((t) => t.type !== 'punct' || t.value === '.');
    const singleIdent = check.args[0].length === 1 && check.args[0][0].type === 'ident' ? check.args[0][0].value : null;

    const { end: regionEnd, guardEnd } = checkContext(tokens, check.index, check.close);
    const limit = regionEnd < 0 ? tokens.length : regionEnd;
    /** @type {{ isBlock: boolean, isSwitch: boolean, reassigned: boolean, reassignAt: number, inCaseHeader: boolean, caseTernaryDepth: number, caseLabelColon: number }[]} */
    const stack = [{ isBlock: true, isSwitch: false, reassigned: false, reassignAt: -1, inCaseHeader: false, caseTernaryDepth: 0, caseLabelColon: -1 }];
    let parenDepth = enclosingParenDepth(tokens, check.index);
    for (let j = check.close + 1; j < limit; j++) {
      const top = stack[stack.length - 1];
      if (top.reassignAt >= 0 && j > top.reassignAt) {
        top.reassigned = true;
        top.reassignAt = -1;
        if (stack.length === 1) break;
      }
      const t = tokens[j];
      if (t.type === 'punct' && (t.value === '(' || t.value === '[')) {
        parenDepth++;
        continue;
      }
      if (t.type === 'punct' && (t.value === ')' || t.value === ']')) {
        if (parenDepth > 0) parenDepth--;
        continue;
      }
      if (t.type === 'punct' && (t.value === '{' || t.value === '${')) {
        if (isPunct(tokens[j - 1], '=>') || isFunctionBodyBrace(tokens, j)) {
          const end = matchClose(tokens, j);
          if (end === -1) break;
          j = end;
          continue;
        }
        const isBlock = parenDepth === 0 && isStatementBlockOpen(tokens, j, top.isBlock);
        const isSwitch = isBlock && isSwitchBlockOpen(tokens, j);
        stack.push({ isBlock, isSwitch, reassigned: false, reassignAt: -1, inCaseHeader: false, caseTernaryDepth: 0, caseLabelColon: -1 });
        continue;
      }
      if (t.type === 'punct' && t.value === '}') {
        if (stack.length > 1) {
          stack.pop();
          continue;
        }
        const tryEnd = regionEnd < 0 ? tryStatementEndIfCatchExits(tokens, j) : -1;
        if (tryEnd < 0) break;
        j = tryEnd;
        continue;
      }
      if (top.isSwitch && parenDepth === 0) {
        if (t.type === 'ident' && (t.value === 'case' || t.value === 'default') && !isPunct(tokens[j - 1], '.')) {
          top.reassigned = false;
          top.reassignAt = -1;
          top.inCaseHeader = true;
          top.caseTernaryDepth = 0;
          top.caseLabelColon = -1;
          continue;
        }
        if (top.inCaseHeader) {
          if (isPunct(t, '?') && !isPunct(tokens[j + 1], '.') && !isPunct(tokens[j + 1], '?') && !isPunct(tokens[j - 1], '?')) {
            top.caseTernaryDepth++;
            continue;
          }
          if (isPunct(t, ':')) {
            if (top.caseTernaryDepth > 0) top.caseTernaryDepth--;
            else {
              top.inCaseHeader = false;
              top.caseLabelColon = j;
            }
            continue;
          }
        }
      }
      const alreadyReassigned = stack.some((b) => b.reassigned);
      const stmtStart = isStatementStart(tokens, j) || (top.caseLabelColon >= 0 && j - 1 === top.caseLabelColon);
      if (singleIdent && !alreadyReassigned && parenDepth === 0 && top.isBlock && !top.inCaseHeader && stmtStart) {
        if (isPlainAssignmentTarget(tokens, j, singleIdent)) {
          const end = expressionStatementEnd(tokens, j, limit, true);
          if (top.reassignAt < 0 || end < top.reassignAt) top.reassignAt = end;
        } else if (t.type === 'ident' && t.value === 'if' && isPunct(tokens[j + 1], '(')) {
          const end = ifElseReassignsEnd(tokens, j, singleIdent, limit, 0);
          if (end >= 0 && (top.reassignAt < 0 || end < top.reassignAt)) top.reassignAt = end;
        }
      }
      if (alreadyReassigned) continue;
      const use = byIndex.get(j);
      if (!use || exprKey(use.args[0]) !== key) continue;
      const codeqlHit = plainValue && CODEQL_USES.has(use.name) && !(isExists && READS.has(use.name));
      const destructiveHit = isExists && j <= guardEnd && EXISTS_DESTRUCTIVE_USES.has(use.name);
      if (!codeqlHit && !destructiveHit) continue;
      out.push({
        line: use.line,
        message: `${label(use)}() uses the path that ${label(check)}() checked at line ${check.line}; the file can change in between (TOCTOU). Act on the path and handle the error instead.`,
      });
    }
  }
  return out;
}

/**
 * Index of the `;` or `,` that ends the expression statement containing `from`, or of the
 * bracket that closes around it.
 *
 * @param {JsToken[]} tokens
 * @param {number} from
 * @returns {number}
 */
function statementEnd(tokens, from) {
  let depth = 0;
  for (let j = from; j < tokens.length; j++) {
    const t = tokens[j];
    if (t.type !== 'punct') continue;
    if (t.value === '(' || t.value === '[' || t.value === '{' || t.value === '${') depth++;
    else if (t.value === ')' || t.value === ']' || t.value === '}') {
      depth--;
      if (depth < 0) return j;
    } else if ((t.value === ';' || t.value === ',') && depth === 0) return j;
  }
  return tokens.length;
}

/**
 * Where a check at `idx` dominates later code. `end` is the exclusive end index of a limited
 * region, or -1 when the check dominates the rest of its enclosing block:
 *   - inside a braceless `if (...) stmt` / `else stmt` body: the rest of that statement;
 *   - evaluated conditionally (after `?`, `:`, `&&`, `||`, `??`, `=>`): the rest of the statement,
 *     or only the guarded body when the check sits in an `if (...)` / `while (...)` condition.
 *
 * `guardEnd` is the last token index whose execution the check's result decides (-1 for none):
 * the body of the `if (...)` / `while (...)` whose condition holds the check (everything after it
 * when that body always exits), or the rest of the expression after `check(...) &&`, `||`, `?`.
 *
 * @param {JsToken[]} tokens
 * @param {number} idx  index of the check's name token
 * @param {number} close  index of the check's closing paren
 * @returns {{ end: number, guardEnd: number }}
 */
function checkContext(tokens, idx, close) {
  const after = tokens[close + 1];
  const exprGuard = isPunct(after, '&') || isPunct(after, '|') || (isPunct(after, '?') && !isPunct(tokens[close + 2], '.'));
  const exprGuardEnd = exprGuard ? statementEnd(tokens, close + 1) : -1;
  const r = (/** @type {number} */ end, condGuardEnd = -1) => ({ end, guardEnd: Math.max(exprGuardEnd, condGuardEnd) });
  let conditional = false;
  for (let k = idx - 1; k >= 0; k--) {
    const t = tokens[k];
    if (t.type === 'ident') {
      if (t.value === 'else') return r(statementEnd(tokens, idx));
      continue;
    }
    if (t.type !== 'punct') continue;
    const v = t.value;
    if (v === ')' || v === ']') {
      const open = matchOpen(tokens, k);
      if (open < 0) return r(-1);
      const kw = tokens[open - 1];
      if (v === ')' && kw?.type === 'ident' && ['if', 'while', 'for'].includes(kw.value)) {
        return r(statementEnd(tokens, idx)); // braceless control body
      }
      k = open;
      continue;
    }
    if (v === '(' || v === '[') {
      const kw = tokens[k - 1];
      if (v === '(' && kw?.type === 'ident' && (kw.value === 'if' || kw.value === 'while')) {
        const condClose = matchClose(tokens, k);
        if (condClose < 0) return r(-1);
        const guardEnd = ifGuardEnd(tokens, condClose);
        if (!conditional) return r(-1, guardEnd);
        return r(
          isPunct(tokens[condClose + 1], '{') ? matchClose(tokens, condClose + 1) : statementEnd(tokens, condClose + 1),
          guardEnd
        );
      }
      continue; // call arguments: keep walking outward
    }
    if (v === ';' || v === '{' || v === '}' || v === '${') break;
    if (v === '?' || v === ':' || v === '&' || v === '|' || v === '=>') conditional = true;
  }
  return r(conditional ? statementEnd(tokens, idx) : -1);
}

/**
 * True when the `{` at `j` opens a `function (...) {` body or a method body `name(...) {`.
 *
 * @param {JsToken[]} tokens
 * @param {number} j
 * @returns {boolean}
 */
function isFunctionBodyBrace(tokens, j) {
  if (!isPunct(tokens[j - 1], ')')) return false;
  const open = matchOpen(tokens, j - 1);
  if (open <= 0) return false;
  const before = tokens[open - 1];
  if (before?.type !== 'ident') return false;
  if (before.value === 'function') return true;
  const twoBefore = tokens[open - 2];
  if (twoBefore?.type === 'ident' && twoBefore.value === 'function') return true;
  // Control-flow keywords take a block, not a function body.
  if (['if', 'for', 'while', 'switch', 'catch', 'with', 'await'].includes(before.value)) return false;
  // `name(...) {` at statement/class-member level is a method definition.
  return !isPunct(twoBefore, '.');
}

const METACHARS = new Set("'\"\\&<>\n\r\t*|{}[]%$");
const URL_ESCAPE_RE = /^(?:%[0-9A-Fa-f]{2})+$/;
const PATH_SANITIZER_STRINGS = new Set(['..', '/..', '../', '/../']);
const DELIMITER_PAIRS = /** @type {Record<string, string>} */ ({ '[': ']', '{': '}', '(': ')', '"': '"', "'": "'" });
const CHAIN_METHODS = new Set(['replace', 'replaceAll', 'slice', 'substr', 'substring', 'toLowerCase', 'toUpperCase', 'trim']);

/**
 * The method call `recv.m(...)` whose closing paren sits at `closeIndex`, if any.
 *
 * @param {JsToken[]} tokens
 * @param {number} closeIndex
 * @param {Map<number, CallSite>} callsByIndex
 * @returns {CallSite | null}
 */
function callEndingAt(tokens, closeIndex, callsByIndex) {
  if (!isPunct(tokens[closeIndex], ')')) return null;
  const open = matchOpen(tokens, closeIndex);
  return open < 1 ? null : callsByIndex.get(open - 1) ?? null;
}

/**
 * @typedef {{ call: CallSite, isRegex: boolean, global: boolean, strings: string[] | null, simple: boolean, replacement: string, display: string }} ReplaceInfo
 */

/**
 * @param {CallSite} call
 * @returns {ReplaceInfo | null}
 */
function describeReplace(call) {
  if (call.args.length < 2 || call.args[0].length !== 1 || call.args[1].length !== 1) return null;
  const [pattern] = call.args[0];
  const [repl] = call.args[1];
  if (repl.type !== 'string') return null;
  if (pattern.type === 'regex') {
    const strings = simpleMatchedStrings(parseRegexBody(pattern.body ?? ''));
    return {
      call,
      isRegex: true,
      global: call.name === 'replaceAll' || (pattern.flags ?? '').includes('g'),
      strings,
      simple: strings !== null,
      replacement: repl.value,
      display: `/${pattern.body}/${pattern.flags ?? ''}`,
    };
  }
  if (pattern.type === 'string') {
    return {
      call,
      isRegex: false,
      global: call.name === 'replaceAll',
      strings: [pattern.value],
      simple: true,
      replacement: repl.value,
      display: JSON.stringify(pattern.value),
    };
  }
  return null;
}

/**
 * CodeQL isBackslashEscape: a global regex replace inserting `\$&`, `\$1`, or `\c` for `c`.
 *
 * @param {ReplaceInfo | null} info
 * @returns {boolean}
 */
function isBackslashEscape(info) {
  if (!info || !info.isRegex || !info.global) return false;
  if (/^\\\$(?:&|\d)$/.test(info.replacement)) return true;
  return info.strings !== null && info.strings.length === 1 && info.replacement === `\\${info.strings[0]}`;
}

/**
 * Backslash escapes that skip backslashes (CodeQL "does not escape backslash characters"), and
 * non-global replaces of metacharacters, URL escapes, or `..` (CodeQL "replaces only the first
 * occurrence"), with CodeQL's exclusions for self-assignment loops, delimiter unwrapping, and
 * newline/%/$ removal.
 *
 * @param {JsToken[]} tokens
 * @param {CallSite[]} calls
 * @returns {{ line: number, message: string }[]}
 */
function findIncompleteEscaping(tokens, calls) {
  /** @type {{ line: number, message: string }[]} */
  const out = [];
  const callsByIndex = new Map(calls.map((c) => [c.index, c]));
  const isMethod = (/** @type {CallSite} */ c) => isPunct(tokens[c.index - 1], '.');
  const receiverCall = (/** @type {CallSite} */ c) => callEndingAt(tokens, c.index - 2, callsByIndex);
  const nextCall = (/** @type {CallSite} */ c) =>
    isPunct(tokens[c.close + 1], '.') ? callsByIndex.get(c.close + 2) ?? null : null;

  /** @param {CallSite} start */
  function allBackslashesEscaped(start) {
    /** @type {CallSite | null} */
    let c = start;
    while (c) {
      if (c.name === 'stringify' && c.receiver === 'JSON') return true;
      if (!isMethod(c) || !CHAIN_METHODS.has(c.name)) return false;
      const info = c.name === 'replace' || c.name === 'replaceAll' ? describeReplace(c) : null;
      if (isBackslashEscape(info) && info && (!info.simple || info.strings?.includes('\\'))) return true;
      c = receiverCall(c);
    }
    return false;
  }

  /** @param {CallSite | null} c @param {string} str */
  const removesFirst = (c, str) => {
    const info = c && (c.name === 'replace' || c.name === 'replaceAll') ? describeReplace(c) : null;
    return Boolean(info && !info.isRegex && !info.global && info.strings?.[0] === str && info.replacement === '');
  };

  for (const call of calls) {
    if ((call.name !== 'replace' && call.name !== 'replaceAll') || !isMethod(call)) continue;
    const info = describeReplace(call);
    if (!info) continue;

    if (isBackslashEscape(info) && !allBackslashesEscaped(call)) {
      out.push({ line: call.line, message: `.${call.name}(${info.display}, ...) adds backslash escapes but does not escape backslashes; escape \`\\\` first (or use a non-literal escaper).` });
      continue;
    }

    if (info.global || !info.strings) continue;
    const sanitizer = info.strings.some(
      (m) => METACHARS.has(m) || URL_ESCAPE_RE.test(m) || PATH_SANITIZER_STRINGS.has(m)
    ) || URL_ESCAPE_RE.test(info.replacement);
    if (!sanitizer) continue;
    // `x = x.replace(...)`: likely a loop that repeats until nothing is left.
    const recvTok = tokens[call.index - 2];
    if (recvTok?.type === 'ident' && isPunct(tokens[call.index - 3], '=') && tokens[call.index - 4]?.value === recvTok.value &&
        tokens[call.index - 4]?.type === 'ident') continue;
    // Delimiter unwrapping: `.replace('[', '').replace(']', '')`.
    const only = info.strings.length === 1 ? info.strings[0] : null;
    if (only !== null && info.replacement === '' && !info.isRegex) {
      const prev = receiverCall(call);
      const next = nextCall(call);
      const right = DELIMITER_PAIRS[only];
      const left = Object.keys(DELIMITER_PAIRS).find((k) => DELIMITER_PAIRS[k] === only);
      if ((right && removesFirst(next, right)) || (left && removesFirst(prev, left))) continue;
      const chained = (prev && CHAIN_METHODS.has(prev.name) && (prev.name === 'replace' || prev.name === 'replaceAll')) ||
        (next && (next.name === 'replace' || next.name === 'replaceAll'));
      if (['\n', '%', '$'].includes(only) && !chained) continue;
    }
    out.push({ line: call.line, message: `.replace(${info.display}, ...) replaces only the first occurrence; use a global regex or replaceAll.` });
  }
  return out;
}

/**
 * Regex sources from literals and `RegExp('<string literal>')` / `new RegExp('<string literal>')`.
 *
 * @param {JsToken[]} tokens
 * @returns {{ line: number, body: string, usedAsReplace: boolean }[]}
 */
function collectRegexSources(tokens) {
  /** @type {{ line: number, body: string, usedAsReplace: boolean }[]} */
  const out = [];
  // The pattern starting at `start` is the first argument of `.replace(` / `.replaceAll(`.
  const isReplacePattern = (/** @type {number} */ start) =>
    isPunct(tokens[start - 1], '(') &&
    (tokens[start - 2]?.value === 'replace' || tokens[start - 2]?.value === 'replaceAll') &&
    isPunct(tokens[start - 3], '.');
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.type === 'regex') {
      out.push({ line: t.line, body: t.body ?? '', usedAsReplace: isReplacePattern(k) });
    } else if (t.type === 'ident' && t.value === 'RegExp' && isPunct(tokens[k + 1], '(') &&
               tokens[k + 2]?.type === 'string' && (isPunct(tokens[k + 3], ')') || isPunct(tokens[k + 3], ','))) {
      const start = tokens[k - 1]?.type === 'ident' && tokens[k - 1].value === 'new' ? k - 1 : k;
      out.push({ line: tokens[k + 2].line, body: tokens[k + 2].value, usedAsReplace: isReplacePattern(start) });
    }
  }
  return out;
}

/**
 * @param {string} src
 * @returns {Map<number, Set<string>>} 1-based line -> suppressed rule ids
 */
function collectSuppressions(src) {
  /** @type {Map<number, Set<string>>} */
  const out = new Map();
  const lines = src.split(/\n|\u2028|\u2029/);
  for (let n = 0; n < lines.length; n++) {
    if (!lines[n].includes('hm-lint-ignore[')) continue;
    // A trailing comment covers its own line; a comment-only line also covers the next line.
    // The marker must follow a comment opener, so text inside a string literal does not count.
    const commentOnly = /^\s*(?:\/\/|\/\*|\*)/.test(lines[n]);
    const commentStart = commentOnly ? 0 : Math.min(...['//', '/*'].map((o) => lines[n].indexOf(o)).filter((i) => i >= 0));
    for (const m of lines[n].matchAll(SUPPRESS_RE)) {
      if (!Number.isFinite(commentStart) || (m.index ?? 0) < commentStart) continue;
      for (const target of commentOnly ? [n + 1, n + 2] : [n + 1]) {
        if (!out.has(target)) out.set(target, new Set());
        out.get(target)?.add(m[1]);
      }
    }
  }
  return out;
}

/**
 * Scan one source file's text.
 *
 * @param {string} src
 * @param {string} relPath  repo-relative path used in diagnostics
 * @returns {Finding[]}
 */
export function scanSourceForCodeqlPatterns(src, relPath) {
  const tokens = tokenizeJs(src);
  const calls = collectCalls(tokens);
  /** @type {Finding[]} */
  const findings = [];
  const add = (/** @type {string} */ rule, /** @type {{ line: number, message: string }} */ f) =>
    findings.push({ file: relPath, line: f.line, rule, message: f.message });

  for (const f of findFileSystemRaces(tokens, calls)) add('file-system-race', f);
  for (const f of findIncompleteEscaping(tokens, calls)) add('incomplete-escaping', f);
  for (const { line, body, usedAsReplace } of collectRegexSources(tokens)) {
    const ast = parseRegexBody(body);
    const anchor = findUnanchoredAlternation(ast, { usedAsReplace });
    if (anchor) add('unanchored-alternation', { line, message: anchor });
    const nested = findNestedQuantifier(ast);
    if (nested) add('nested-quantifier', { line, message: nested });
  }

  const suppressed = collectSuppressions(src);
  const seen = new Set();
  return findings
    .filter((f) => !suppressed.get(f.line)?.has(f.rule))
    .filter((f) => {
      const id = `${f.line}\0${f.rule}\0${f.message}`;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    })
    .sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
}

/**
 * @param {Finding} f
 * @returns {string}
 */
export function formatFinding(f) {
  return `${f.file}:${f.line}: [${f.rule}] ${f.message}`;
}

/**
 * Scan absolute file paths; diagnostics use paths relative to `repoRoot` with `/` separators.
 *
 * @param {string[]} files
 * @param {string} repoRoot
 * @returns {{ ok: boolean, count: number, findings: Finding[], errors: string[] }}
 */
export function checkCodeqlPatterns(files, repoRoot) {
  /** @type {Finding[]} */
  const findings = [];
  /** @type {string[]} */
  const errors = [];
  for (const file of files) {
    const rel = path.relative(repoRoot, file).split(path.sep).join('/');
    let src;
    try {
      src = fs.readFileSync(file, 'utf8');
    } catch (err) {
      errors.push(`${rel}: failed to read file (${/** @type {Error} */ (err).message})`);
      continue;
    }
    findings.push(...scanSourceForCodeqlPatterns(src, rel));
  }
  errors.push(...findings.map(formatFinding));
  return { ok: errors.length === 0, count: files.length, findings, errors };
}
