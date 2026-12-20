// Zero-dependency targeted mutation testing core (#656).
// Generates token-aware mutations outside comments/strings/regexes for core safety modules
// (fs-safe.js, file-lock.js, TOML/JSONC parsers, and backup restore) and scores assertion strength.

/**
 * @typedef {{
 *   id: string,
 *   file: string,
 *   tests: readonly string[],
 *   suites?: readonly string[],
 *   startAnchor?: string,
 *   endAnchor?: string,
 * }} MutationTarget
 *
 * @typedef {{
 *   id: string,
 *   operator: 'equality' | 'relational' | 'logical' | 'boolean',
 *   line: number,
 *   start: number,
 *   end: number,
 *   original: string,
 *   replacement: string,
 * }} Mutant
 */

const RESTORE_TESTS = Object.freeze(['test/sync/backup-restore-undo.test.js']);
const RESTORE_SUITES = Object.freeze(['backup-199', 'backup-failures-558', 'backup-restore-symlink-708']);

/** @type {readonly MutationTarget[]} */
export const MUTATION_TARGETS = Object.freeze([
  Object.freeze({
    id: 'fs-safe',
    file: 'src/fs-safe.js',
    tests: Object.freeze([
      'test/sync/atomic-durability.test.js',
      'test/sync/fs-safe-cache-coord.test.js',
      'test/unit/architecture-modularization.test.js',
      'test/security/adversarial-security.test.js',
    ]),
    suites: Object.freeze([
      'atomic-write-failures-558',
      'atomic-write-alias-657',
      'fs-safe-cache-coord',
      'core-dedupe-483',
      'adversarial-security-656',
    ]),
  }),
  Object.freeze({
    id: 'file-lock',
    file: 'src/file-lock.js',
    tests: Object.freeze([
      'test/sync/backup-restore-undo.test.js',
      'test/sync/atomic-durability.test.js',
      'test/unit/architecture-modularization.test.js',
    ]),
    suites: Object.freeze([
      'restore-lock-recovery-801',
      'strict-lock-drafts-657',
      'publish-no-replace-657',
      'core-dedupe-483',
    ]),
  }),
  Object.freeze({
    id: 'jsonc-parser',
    file: 'src/parsers/jsonc.js',
    tests: Object.freeze(['test/unit/toml-jsonc-oracle.test.js']),
  }),
  Object.freeze({
    id: 'toml-scan',
    file: 'src/parsers/toml.js',
    startAnchor: 'export function advanceTomlMultilineState(',
    endAnchor: 'export function advanceTomlMultilineState(',
    tests: Object.freeze(['test/unit/toml-jsonc-oracle.test.js']),
  }),
  Object.freeze({
    id: 'toml-validator',
    file: 'src/doctor/toml.js',
    tests: Object.freeze(['test/unit/toml-jsonc-oracle.test.js', 'test/doctor/doctor-hygiene.test.js']),
  }),
  Object.freeze({
    id: 'backup-restore-path',
    file: 'src/backup-restore-path.js',
    tests: Object.freeze(['test/sync/backup-restore-undo.test.js', 'test/security/adversarial-security.test.js']),
    suites: Object.freeze(['backup-restore-symlink-708', 'adversarial-security-656']),
  }),
  Object.freeze({
    id: 'backup-restore-io',
    file: 'src/backup-restore-io.js',
    tests: Object.freeze(['test/sync/backup-restore-undo.test.js', 'test/security/adversarial-security.test.js']),
    suites: Object.freeze(['backup-restore-symlink-708', 'adversarial-security-656']),
  }),
  Object.freeze({
    id: 'backup-restore-plan',
    file: 'src/backup/restore-plan.js',
    tests: RESTORE_TESTS,
    suites: RESTORE_SUITES,
  }),
  Object.freeze({
    id: 'backup-restore',
    file: 'src/backup/restore.js',
    tests: RESTORE_TESTS,
    suites: RESTORE_SUITES,
  }),
]);

export const DEFAULT_MIN_MUTATION_SCORE = 60;
export const DEFAULT_MAX_MUTANTS_PER_TARGET = 40;
export const DEFAULT_MUTANT_TIMEOUT_MS = 30_000;
export const DEFAULT_CONCURRENCY = 2;

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'yield', 'await', 'else', 'do',
]);
const CONTROL_COND_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
const REGEX_PREV_PUNCT = new Set([
  '(', '[', '{', ',', ';', ':', '?', '!', '~', '=', '+', '-', '*', '%', '&', '|', '^', '<', '>', '=>', '/',
  '&&', '||', '??', '===', '!==', '==', '!=', '<=', '>=', '<<', '>>', '>>>', ')cond',
]);

function isIdentChar(ch) {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

/**
 * Resolve optional anchor range `[minOffset, maxOffset]` in `source`.
 *
 * @param {string} source
 * @param {{ startAnchor?: string, endAnchor?: string }} [opts]
 * @returns {{ minOffset: number, maxOffset: number }}
 */
function isRegexStartContext(prevKind, prevValue) {
  return (
    prevKind === 'start' ||
    (prevKind === 'punct' && REGEX_PREV_PUNCT.has(prevValue)) ||
    (prevKind === 'ident' && REGEX_PREV_KEYWORDS.has(prevValue))
  );
}

/**
 * Advance past a JS comment, string, template literal (including nested `${...}` expressions), or
 * regex literal starting at `idx`, or return `-1` if `source[idx]` does not start one.
 */
function skipJsNonCodeToken(source, idx, canStartRegex) {
  const ch = source[idx];
  const next = source[idx + 1] || '';
  if (ch === '/' && next === '/') {
    let i = idx + 2;
    while (i < source.length && source[i] !== '\n') i++;
    return i;
  }
  if (ch === '/' && next === '*') {
    let i = idx + 2;
    while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
    return i < source.length ? i + 2 : source.length;
  }
  if (ch === '\'' || ch === '"') {
    let i = idx + 1;
    while (i < source.length) {
      if (source[i] === '\\') i += 2;
      else if (source[i] === ch) return i + 1;
      else i++;
    }
    return source.length;
  }
  if (ch === '`') {
    let i = idx + 1;
    while (i < source.length) {
      if (source[i] === '\\') {
        i += 2;
        continue;
      }
      if (source[i] === '`') return i + 1;
      if (source[i] === '$' && source[i + 1] === '{') {
        const closeExpr = findMatchingJsDelimiter(source, i + 1, '{', '}');
        if (closeExpr < 0) return source.length;
        i = closeExpr + 1;
        continue;
      }
      i++;
    }
    return source.length;
  }
  if (ch === '/' && canStartRegex) {
    let i = idx + 1;
    let inClass = false;
    while (i < source.length) {
      if (source[i] === '\\') {
        i += 2;
        continue;
      }
      if (source[i] === '[') inClass = true;
      else if (source[i] === ']') inClass = false;
      else if (!inClass && source[i] === '/') {
        i++;
        while (i < source.length && /[a-z]/i.test(source[i])) i++;
        return i;
      } else if (source[i] === '\n') {
        return i + 1;
      }
      i++;
    }
    return source.length;
  }
  return -1;
}

/**
 * Find the matching closing delimiter (`)` or `}`) for `source[openIdx] === openCh` while ignoring
 * braces/parens inside JS comments, strings, template literals, and regex literals.
 */
function findMatchingJsDelimiter(source, openIdx, openCh, closeCh) {
  let depth = 0;
  let prevKind = 'start';
  let prevValue = '';
  let i = openIdx;
  while (i < source.length) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++;
      continue;
    }
    const skipped = skipJsNonCodeToken(source, i, isRegexStartContext(prevKind, prevValue));
    if (skipped >= 0) {
      if (ch === '/' && (source[i + 1] === '/' || source[i + 1] === '*')) {
        i = skipped;
        continue;
      }
      prevKind = 'literal';
      prevValue = ch;
      i = skipped;
      continue;
    }
    if (ch === openCh) {
      depth++;
      prevKind = 'punct';
      prevValue = ch;
      i++;
      continue;
    }
    if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
      prevKind = 'punct';
      prevValue = ch;
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < source.length && isIdentChar(source[i])) i++;
      prevKind = 'ident';
      prevValue = source.slice(start, i);
      continue;
    }
    if (/[0-9]/.test(ch)) {
      while (i < source.length && /[0-9a-fA-FxXoObBn._]/.test(source[i])) i++;
      prevKind = 'literal';
      prevValue = '0';
      continue;
    }
    prevKind = 'punct';
    prevValue = ch;
    i++;
  }
  return -1;
}

function findNextCodeChar(source, fromIdx, targetCh) {
  let prevKind = 'start';
  let prevValue = '';
  let i = fromIdx;
  while (i < source.length) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++;
      continue;
    }
    const skipped = skipJsNonCodeToken(source, i, isRegexStartContext(prevKind, prevValue));
    if (skipped >= 0) {
      if (ch === '/' && (source[i + 1] === '/' || source[i + 1] === '*')) {
        i = skipped;
        continue;
      }
      prevKind = 'literal';
      prevValue = ch;
      i = skipped;
      continue;
    }
    if (ch === targetCh) return i;
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < source.length && isIdentChar(source[i])) i++;
      prevKind = 'ident';
      prevValue = source.slice(start, i);
      continue;
    }
    prevKind = 'punct';
    prevValue = ch;
    i++;
  }
  return -1;
}

export function resolveAnchorBounds(source, opts = {}) {
  let minOffset = 0;
  let maxOffset = source.length;
  if (typeof opts.startAnchor === 'string' && opts.startAnchor) {
    const idx = source.indexOf(opts.startAnchor);
    if (idx < 0) {
      throw new Error(`Mutation startAnchor not found: ${JSON.stringify(opts.startAnchor)}`);
    }
    minOffset = idx;
  }
  if (typeof opts.endAnchor === 'string' && opts.endAnchor) {
    const endStart = source.indexOf(opts.endAnchor, minOffset);
    if (endStart < 0) {
      throw new Error(`Mutation endAnchor not found: ${JSON.stringify(opts.endAnchor)}`);
    }
    // Skip the function's parameter list `(...)` (which may contain default object literals or
    // strings containing `)` / `{`) before finding the function body opening `{`.
    const openParen = findNextCodeChar(source, endStart, '(');
    let scan = endStart;
    if (openParen >= 0) {
      const closeParen = findMatchingJsDelimiter(source, openParen, '(', ')');
      if (closeParen < 0) {
        throw new Error(`Mutation endAnchor parameter closing paren not found: ${JSON.stringify(opts.endAnchor)}`);
      }
      scan = closeParen + 1;
    }
    const braceIdx = findNextCodeChar(source, scan, '{');
    if (braceIdx < 0) {
      throw new Error(`Mutation endAnchor body opening brace not found: ${JSON.stringify(opts.endAnchor)}`);
    }
    const closeBrace = findMatchingJsDelimiter(source, braceIdx, '{', '}');
    if (closeBrace < 0) {
      throw new Error(`Mutation endAnchor body closing brace not found: ${JSON.stringify(opts.endAnchor)}`);
    }
    maxOffset = closeBrace + 1;
  }
  return { minOffset, maxOffset };
}

/**
 * Scan JS/ESM source with exact character offsets while skipping comments, strings, templates,
 * and regex literals, producing targeted mutants for relational, equality, logical, and boolean ops.
 *
 * @param {string} source
 * @param {{ startAnchor?: string, endAnchor?: string, maxMutants?: number }} [opts]
 * @returns {Mutant[]}
 */
export function generateMutants(source, opts = {}) {
  const src = String(source ?? '');
  const { minOffset, maxOffset } = resolveAnchorBounds(src, opts);
  /** @type {Mutant[]} */
  const mutants = [];

  let i = 0;
  let line = 1;
  let prevKind = 'punct';
  let prevValue = ';';
  /** @type {boolean[]} */
  const parenStack = [];

  const pushMutant = (operator, start, end, original, replacement, lineNo) => {
    if (start < minOffset || end > maxOffset) return;
    mutants.push({
      id: `m${mutants.length + 1}`,
      operator,
      line: lineNo,
      start,
      end,
      original,
      replacement,
    });
  };

  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];

    if (ch === '\n') {
      line++;
      i++;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      continue;
    }

    // Line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') line++;
        i++;
      }
      i += 2;
      continue;
    }

    // String literals
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < src.length) {
        if (src[i] === '\\') {
          if (src[i + 1] === '\n') line++;
          i += 2;
          continue;
        }
        if (src[i] === '\n') line++;
        if (src[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      prevKind = 'literal';
      prevValue = quote;
      continue;
    }

    // Template literals (skip whole template using the delimiter-aware scanner so literal `}`
    // inside interpolated strings or nested templates never ends the interpolation early).
    if (ch === '`') {
      const endTpl = skipJsNonCodeToken(src, i, false);
      for (let j = i; j < endTpl; j++) {
        if (src.charCodeAt(j) === 10) line++;
      }
      i = endTpl;
      prevKind = 'literal';
      prevValue = '`';
      continue;
    }

    // Regex literal
    if (
      ch === '/' &&
      next !== '/' &&
      next !== '*' &&
      ((prevKind === 'punct' && REGEX_PREV_PUNCT.has(prevValue)) ||
        (prevKind === 'ident' && REGEX_PREV_KEYWORDS.has(prevValue)))
    ) {
      i++;
      let inClass = false;
      while (i < src.length) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === '[') inClass = true;
        else if (src[i] === ']') inClass = false;
        else if (!inClass && src[i] === '/') {
          i++;
          while (i < src.length && /[a-z]/i.test(src[i])) i++;
          break;
        } else if (src[i] === '\n') {
          line++;
          i++;
          break;
        }
        i++;
      }
      prevKind = 'literal';
      prevValue = '/';
      continue;
    }

    // Identifiers and boolean keywords
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < src.length && isIdentChar(src[i])) i++;
      const word = src.slice(start, i);

      // Only mutate standalone boolean literals (not `.true` / `?.true`, not object literal keys
      // `{ true: 1 }` or `{ a: 1, false: 2 }`). Ternary operands (`cond ? true : false`) ARE mutated.
      if (
        (word === 'true' || word === 'false') &&
        !(prevKind === 'punct' && (prevValue === '.' || prevValue === '?.'))
      ) {
        let peek = i;
        while (peek < src.length && (src[peek] === ' ' || src[peek] === '\t')) peek++;
        const isObjectKey =
          src[peek] === ':' && prevKind === 'punct' && (prevValue === '{' || prevValue === ',');
        if (!isObjectKey) {
          pushMutant('boolean', start, i, word, word === 'true' ? 'false' : 'true', line);
        }
      }
      prevKind = 'ident';
      prevValue = word;
      continue;
    }

    // Multi-char operators
    const three = src.slice(i, i + 3);
    if (three === '===' || three === '!==') {
      pushMutant('equality', i, i + 3, three, three === '===' ? '!==' : '===', line);
      prevKind = 'punct';
      prevValue = three;
      i += 3;
      continue;
    }
    if (three === '>>>' || three === '...') {
      prevKind = 'punct';
      prevValue = three;
      i += 3;
      continue;
    }

    const two = src.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      pushMutant('logical', i, i + 2, two, two === '&&' ? '||' : '&&', line);
      prevKind = 'punct';
      prevValue = two;
      i += 2;
      continue;
    }
    if (two === '<=' || two === '>=') {
      pushMutant('relational', i, i + 2, two, two === '<=' ? '<' : '>', line);
      prevKind = 'punct';
      prevValue = two;
      i += 2;
      continue;
    }
    if (two === '=>' || two === '<<' || two === '>>' || two === '==' || two === '!=' || two === '??' || two === '?.') {
      prevKind = 'punct';
      prevValue = two;
      i += 2;
      continue;
    }

    if (ch === '<' || ch === '>') {
      pushMutant('relational', i, i + 1, ch, ch === '<' ? '<=' : '>=', line);
      prevKind = 'punct';
      prevValue = ch;
      i += 1;
      continue;
    }

    if (ch === '(') {
      parenStack.push(prevKind === 'ident' && CONTROL_COND_KEYWORDS.has(prevValue));
      prevKind = 'punct';
      prevValue = '(';
      i += 1;
      continue;
    }
    if (ch === ')') {
      const closesControlCond = parenStack.pop() === true;
      prevKind = 'punct';
      prevValue = closesControlCond ? ')cond' : ')';
      i += 1;
      continue;
    }

    prevKind = 'punct';
    prevValue = ch;
    i += 1;
  }

  return selectMutants(mutants, opts.maxMutants);
}

/**
 * Deterministically select up to `maxMutants` evenly distributed mutants so bounded runs
 * sample uniformly across the whole module.
 *
 * @param {Mutant[]} mutants
 * @param {number | undefined} maxMutants
 * @returns {Mutant[]}
 */
export function selectMutants(mutants, maxMutants) {
  if (!Number.isInteger(maxMutants) || maxMutants <= 0 || mutants.length <= maxMutants) {
    return mutants;
  }
  const selected = [];
  const step = mutants.length / maxMutants;
  for (let i = 0; i < maxMutants; i++) {
    selected.push(mutants[Math.floor(i * step)]);
  }
  return selected;
}

/**
 * Apply a single mutant to source text.
 *
 * @param {string} source
 * @param {Mutant} mutant
 * @returns {string}
 */
export function applyMutant(source, mutant) {
  return source.slice(0, mutant.start) + mutant.replacement + source.slice(mutant.end);
}

/**
 * Summarize mutation test outcomes across targets and evaluate against `minScore`.
 *
 * @param {Array<{
 *   id: string,
 *   file: string,
 *   baselineOk: boolean,
 *   killed: number,
 *   timeout: number,
 *   runnerErrors?: number,
 *   survived: Array<{ line: number, operator: string, original: string, replacement: string }>,
 *   total: number,
 * }>} targetResults
 * @param {{ minScore?: number }} [opts]
 */
export function summarizeMutationResults(targetResults, { minScore = DEFAULT_MIN_MUTATION_SCORE } = {}) {
  let total = 0;
  let killed = 0;
  let timeout = 0;
  let survived = 0;
  let runnerErrors = 0;
  let allBaselinesOk = true;
  /** @type {string[]} */
  const emptyTargets = [];

  const targets = targetResults.map((t) => {
    const tSurvived = Array.isArray(t.survived) ? t.survived.length : 0;
    const tRunnerErrors = Number.isInteger(t.runnerErrors) ? t.runnerErrors : 0;
    const tDetected = t.killed + t.timeout;
    const hasMutants = t.total > 0;
    const tScore = hasMutants ? (tDetected / t.total) * 100 : 0;
    total += t.total;
    killed += t.killed;
    timeout += t.timeout;
    survived += tSurvived;
    runnerErrors += tRunnerErrors;
    if (!t.baselineOk) allBaselinesOk = false;
    if (!hasMutants) emptyTargets.push(t.id);
    return {
      ...t,
      runnerErrors: tRunnerErrors,
      survivedCount: tSurvived,
      emptyTarget: !hasMutants,
      scorePct: Math.round(tScore * 100) / 100,
    };
  });

  const rawScorePct = total > 0 ? ((killed + timeout) / total) * 100 : 0;
  const scorePct = Math.round(rawScorePct * 100) / 100;
  const ok =
    targets.length > 0 &&
    total > 0 &&
    emptyTargets.length === 0 &&
    allBaselinesOk &&
    runnerErrors === 0 &&
    rawScorePct >= minScore;

  return {
    ok,
    minScore,
    allBaselinesOk,
    runnerErrors,
    emptyTargets,
    total,
    killed,
    timeout,
    survived,
    scorePct,
    targets,
  };
}

/**
 * Render a Markdown mutation testing report.
 *
 * @param {ReturnType<typeof summarizeMutationResults>} summary
 * @returns {string}
 */
export function formatMutationMarkdown(summary) {
  const lines = [
    '# Weekly Targeted Mutation Testing Report',
    '',
    `Result: **${summary.ok ? 'PASS' : 'FAIL'}** — Score: **${summary.scorePct.toFixed(2)}%** (min ${summary.minScore.toFixed(2)}%)`,
    '',
    '| Target | File | Baseline | Killed | Timeout | Survived | Total | Score |',
    '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const t of summary.targets) {
    const scoreCell = t.emptyTarget ? '0.00% (NO MUTANTS)' : `${t.scorePct.toFixed(2)}%`;
    lines.push(
      `| ${t.id} | \`${t.file}\` | ${t.baselineOk ? 'PASS' : 'FAIL'} | ${t.killed} | ${t.timeout} | ${t.survivedCount} | ${t.total} | ${scoreCell} |`
    );
  }
  lines.push(
    `| **TOTAL** | | ${summary.allBaselinesOk ? 'PASS' : 'FAIL'} | ${summary.killed} | ${summary.timeout} | ${summary.survived} | ${summary.total} | **${summary.scorePct.toFixed(2)}%** |`
  );

  if (Array.isArray(summary.emptyTargets) && summary.emptyTargets.length > 0) {
    lines.push(
      '',
      '## Empty Mutation Targets (Gate Failure)',
      '',
      ...summary.emptyTargets.map((id) => {
        const target = summary.targets.find((t) => t.id === id);
        return `- \`${id}\` (\`${target?.file || 'unknown'}\`): generated 0 mutants`;
      })
    );
  }

  const survivors = summary.targets.flatMap((t) =>
    (t.survived || []).map((s) => `- \`${t.file}:${s.line}\` (${s.operator}): \`${s.original}\` -> \`${s.replacement}\``)
  );
  if (survivors.length > 0) {
    lines.push('', '## Surviving Mutants', '', ...survivors);
  } else {
    lines.push('', 'No surviving mutants.');
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Parse CLI arguments for `scripts/run-mutation.mjs`.
 *
 * @param {string[]} argv
 */
export function parseMutationArgs(argv) {
  const opts = {
    targets: /** @type {string[]} */ ([]),
    maxMutants: DEFAULT_MAX_MUTANTS_PER_TARGET,
    minScore: DEFAULT_MIN_MUTATION_SCORE,
    concurrency: DEFAULT_CONCURRENCY,
    timeoutMs: DEFAULT_MUTANT_TIMEOUT_MS,
    out: /** @type {string | null} */ (null),
    jsonOut: /** @type {string | null} */ (null),
    dryRun: false,
    help: false,
  };

  const validIds = new Set(MUTATION_TARGETS.map((t) => t.id));

  const readVal = (idx, flag) => {
    const raw = argv[idx];
    const eq = raw.indexOf('=');
    if (eq >= 0) {
      const val = raw.slice(eq + 1);
      if (!val) throw new Error(`${flag} requires a value`);
      return { val, nextIdx: idx };
    }
    const val = argv[idx + 1];
    if (!val || val.startsWith('-')) throw new Error(`${flag} requires a value`);
    return { val, nextIdx: idx + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (arg === '--dry-run') {
      opts.dryRun = true;
      continue;
    }
    const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    if (flag === '--target') {
      const { val, nextIdx } = readVal(i, '--target');
      i = nextIdx;
      const parts = val.split(',').map((s) => s.trim()).filter(Boolean);
      if (parts.length === 0) {
        throw new Error(`--target requires at least one valid target id (${[...validIds].join(', ')})`);
      }
      for (const part of parts) {
        if (!validIds.has(part)) {
          throw new Error(`Unknown --target "${part}". Valid targets: ${[...validIds].join(', ')}`);
        }
        if (!opts.targets.includes(part)) opts.targets.push(part);
      }
      continue;
    }
    if (flag === '--max-mutants') {
      const { val, nextIdx } = readVal(i, '--max-mutants');
      i = nextIdx;
      const n = Number(val);
      if (!Number.isInteger(n) || n < 1 || n > 1000) throw new Error('--max-mutants must be an integer 1..1000');
      opts.maxMutants = n;
      continue;
    }
    if (flag === '--min-score') {
      const { val, nextIdx } = readVal(i, '--min-score');
      i = nextIdx;
      const n = Number(val);
      if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error('--min-score must be a number 0..100');
      opts.minScore = n;
      continue;
    }
    if (flag === '--concurrency') {
      const { val, nextIdx } = readVal(i, '--concurrency');
      i = nextIdx;
      const n = Number(val);
      if (!Number.isInteger(n) || n < 1 || n > 8) throw new Error('--concurrency must be an integer 1..8');
      opts.concurrency = n;
      continue;
    }
    if (flag === '--timeout-ms') {
      const { val, nextIdx } = readVal(i, '--timeout-ms');
      i = nextIdx;
      const n = Number(val);
      if (!Number.isInteger(n) || n < 1000 || n > 300_000) throw new Error('--timeout-ms must be an integer 1000..300000');
      opts.timeoutMs = n;
      continue;
    }
    if (flag === '--out') {
      const { val, nextIdx } = readVal(i, '--out');
      i = nextIdx;
      opts.out = val;
      continue;
    }
    if (flag === '--json-out') {
      const { val, nextIdx } = readVal(i, '--json-out');
      i = nextIdx;
      opts.jsonOut = val;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  return opts;
}
