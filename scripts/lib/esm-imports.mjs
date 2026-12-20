// Shared zero-dependency ESM import/export scanner for scripts/lint.mjs and scripts/test-affected.mjs.
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tokenizeJsWithDiagnostics } from './js-tokenize.mjs';

/**
 * @typedef {{ specifier: string, line: number, kind: 'static' | 'reexport' | 'dynamic' }} ModuleSpecifier
 * @typedef {{ specifier: string, line: number }} UrlRef
 * @typedef {{ line: number, message: string }} ModuleScanError
 * @typedef {{ ok: boolean, specifiers: ModuleSpecifier[], urlRefs: UrlRef[], errors: ModuleScanError[] }} ModuleScanResult
 */

/**
 * @param {string} spec
 * @returns {boolean}
 */
export function isRelativeSpecifier(spec) {
  return spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../');
}

/**
 * Resolve a relative ESM specifier against `file`, enforcing `file:` protocol and rejecting
 * encoded path separators (`%2F` / `%5C`).
 *
 * @param {string} file
 * @param {string} specifier
 * @returns {{ ok: true, path: string } | { ok: false, reason: string }}
 */
export function resolveRelativeSpecifier(file, specifier) {
  let resolvedUrl;
  try {
    resolvedUrl = new URL(specifier, pathToFileURL(file));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `invalid module URL (${msg})` };
  }

  if (resolvedUrl.protocol !== 'file:') {
    return { ok: false, reason: `disallowed non-file URL protocol "${resolvedUrl.protocol}"` };
  }

  // Strip query and fragment components so specifiers like ./config.js?fresh=1 resolve cleanly.
  resolvedUrl.search = '';
  resolvedUrl.hash = '';

  if (/%2f|%5c/i.test(resolvedUrl.pathname)) {
    return { ok: false, reason: 'disallowed encoded path separator (%2F or %5C) in module URL' };
  }

  let resolvedPath;
  try {
    resolvedPath = fileURLToPath(resolvedUrl);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `invalid file URL path (${msg})` };
  }

  return { ok: true, path: resolvedPath };
}

/**
 * Scan tokens for static ESM imports, re-exports, literal dynamic `import(...)`, and
 * `new URL('./...', import.meta.url)` references, optionally collecting structural errors.
 *
 * @param {string} src
 * @returns {ModuleScanResult}
 */
export function scanModuleImportsStrict(src) {
  if (typeof src !== 'string' || src.includes('\0')) {
    return {
      ok: false,
      specifiers: [],
      urlRefs: [],
      errors: [{ line: 1, message: 'Source contains invalid NUL byte or non-string content' }],
    };
  }

  // Request decoded template bodies. Only templates without substitutions have a body.
  const { tokens, errors: tokErrors } = tokenizeJsWithDiagnostics(src, { onTemplateText: () => undefined });
  /** @type {ModuleSpecifier[]} */
  const specifiers = [];
  /** @type {UrlRef[]} */
  const urlRefs = [];
  /** @type {ModuleScanError[]} */
  const errors = [...tokErrors];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];

    // Best-effort: `new URL('./mod.js', import.meta.url)`
    if (
      tok.type === 'ident' &&
      tok.value === 'new' &&
      tokens[i + 1]?.type === 'ident' &&
      tokens[i + 1].value === 'URL' &&
      tokens[i + 2]?.type === 'punct' &&
      tokens[i + 2].value === '(' &&
      tokens[i + 3]?.type === 'string' &&
      tokens[i + 4]?.type === 'punct' &&
      tokens[i + 4].value === ',' &&
      tokens[i + 5]?.type === 'ident' &&
      tokens[i + 5].value === 'import' &&
      tokens[i + 6]?.type === 'punct' &&
      tokens[i + 6].value === '.' &&
      tokens[i + 7]?.type === 'ident' &&
      tokens[i + 7].value === 'meta' &&
      tokens[i + 8]?.type === 'punct' &&
      tokens[i + 8].value === '.' &&
      tokens[i + 9]?.type === 'ident' &&
      tokens[i + 9].value === 'url'
    ) {
      const specTok = tokens[i + 3];
      if (isRelativeSpecifier(specTok.value)) {
        urlRefs.push({ specifier: specTok.value, line: specTok.line });
      }
      continue;
    }

    if (tok.type !== 'ident' || (tok.value !== 'import' && tok.value !== 'export')) {
      continue;
    }
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    // Ignore property accesses (`obj.import`) and object keys (`{ import: 1 }`)
    if (prev && prev.type === 'punct' && prev.value === '.') continue;
    if (!next || (next.type === 'punct' && next.value === ':')) continue;

    if (tok.value === 'import') {
      // import.meta
      if (next.type === 'punct' && next.value === '.') continue;

      // Dynamic import('...') or parenthesized import(/** @type {string} */ ('...'))
      if (next.type === 'punct' && next.value === '(') {
        let depth = 0;
        let k = i + 1;
        let firstComma = -1;
        for (; k < tokens.length; k++) {
          const cur = tokens[k];
          if (cur.type === 'punct' && cur.value === '(') depth++;
          else if (cur.type === 'punct' && cur.value === ')') {
            depth--;
            if (depth === 0) break;
          } else if (depth === 1 && firstComma === -1 && cur.type === 'punct' && cur.value === ',') {
            firstComma = k;
          }
        }
        if (depth !== 0) {
          errors.push({ line: tok.line, message: 'Unclosed dynamic import(' });
          continue;
        }
        let argStart = i + 2;
        let argEnd = firstComma !== -1 ? firstComma : k;
        while (
          argStart + 1 < argEnd &&
          tokens[argStart].type === 'punct' &&
          tokens[argStart].value === '(' &&
          tokens[argEnd - 1].type === 'punct' &&
          tokens[argEnd - 1].value === ')'
        ) {
          // Only unwrap when the leading `(` directly matches the trailing `)`.
          let parenDepth = 0;
          let matchesEnd = false;
          for (let p = argStart; p < argEnd; p++) {
            if (tokens[p].type === 'punct' && tokens[p].value === '(') parenDepth++;
            else if (tokens[p].type === 'punct' && tokens[p].value === ')') {
              parenDepth--;
              if (parenDepth === 0) {
                matchesEnd = p === argEnd - 1;
                break;
              }
            }
          }
          if (!matchesEnd) break;
          argStart++;
          argEnd--;
        }
        if (argEnd - argStart === 1) {
          const arg = tokens[argStart];
          const literal = arg.type === 'string' ? arg.value : arg.type === 'template' ? arg.body : undefined;
          if (literal !== undefined) specifiers.push({ specifier: literal, line: arg.line, kind: 'dynamic' });
        }
        continue;
      }

      // Side-effect import '...'
      if (next.type === 'string') {
        specifiers.push({ specifier: next.value, line: next.line, kind: 'static' });
        continue;
      }

      // Static import ... from '...'
      let j = i + 1;
      let braceDepth = 0;
      let foundFrom = false;
      while (j < tokens.length) {
        const cur = tokens[j];
        if (cur.type === 'punct' && cur.value === '{') {
          braceDepth++;
        } else if (cur.type === 'punct' && cur.value === '}') {
          braceDepth--;
          if (braceDepth < 0) break;
        } else if (
          braceDepth === 0 && cur.type === 'ident' && cur.value === 'from' &&
          // In `import from from './file.js'` or `import * as from from './file.js'`, the first "from" is a binding.
          j !== i + 1 && !(tokens[j - 2].value === '*' && tokens[j - 1].value === 'as')
        ) {
          foundFrom = true;
          const specTok = tokens[j + 1];
          if (specTok && specTok.type === 'string') {
            specifiers.push({ specifier: specTok.value, line: specTok.line, kind: 'static' });
            i = j + 1; // Imported names can themselves be keywords.
          } else {
            errors.push({ line: cur.line, message: 'Missing module specifier after from' });
          }
          break;
        } else if (braceDepth === 0 && cur.type === 'punct' && cur.value === ';') {
          break;
        } else if (
          braceDepth === 0 &&
          cur.type === 'punct' &&
          cur.value !== '*' &&
          cur.value !== ','
        ) {
          break;
        }
        j++;
      }
      if (!foundFrom) {
        errors.push({
          line: tok.line,
          message: braceDepth > 0 ? 'Unclosed import specifier brace' : 'Incomplete import declaration (missing from clause)',
        });
      }
      continue;
    }

    // tok.value === 'export'
    if (next.type === 'punct' && next.value === '*') {
      // export * from '...' or export * as ns from '...'
      let j = i + 2;
      if (tokens[j]?.type === 'ident' && tokens[j].value === 'as') {
        j += 2;
        i = j - 1; // Skip the namespace alias.
      }
      if (tokens[j]?.type === 'ident' && tokens[j].value === 'from') {
        if (tokens[j + 1]?.type === 'string') {
          specifiers.push({ specifier: tokens[j + 1].value, line: tokens[j + 1].line, kind: 'reexport' });
        } else {
          errors.push({ line: tokens[j].line, message: 'Missing module specifier after from' });
        }
      } else {
        errors.push({ line: tok.line, message: 'Incomplete export * declaration (missing from clause)' });
      }
      continue;
    }

    if (next.type === 'punct' && next.value === '{') {
      // export { ... } from '...'
      let j = i + 2;
      let braceDepth = 1;
      while (j < tokens.length && braceDepth > 0) {
        if (tokens[j].type === 'punct' && tokens[j].value === '{') braceDepth++;
        else if (tokens[j].type === 'punct' && tokens[j].value === '}') braceDepth--;
        j++;
      }
      i = j - 1; // Exported names such as `import` are not declarations.
      if (braceDepth > 0) {
        errors.push({ line: tok.line, message: 'Unclosed export specifier brace' });
      } else if (tokens[j]?.type === 'ident' && tokens[j].value === 'from') {
        if (tokens[j + 1]?.type === 'string') {
          specifiers.push({ specifier: tokens[j + 1].value, line: tokens[j + 1].line, kind: 'reexport' });
        } else {
          errors.push({ line: tokens[j].line, message: 'Missing module specifier after from' });
        }
      } else if (tokens[j]?.type === 'string') {
        errors.push({ line: tokens[j].line, message: 'Incomplete export re-export (missing from clause)' });
      }
    }
  }

  return {
    ok: errors.length === 0,
    specifiers,
    urlRefs,
    errors,
  };
}

/**
 * Extract static, re-export, and literal dynamic ESM module specifiers from source text.
 *
 * @param {string} src
 * @returns {ModuleSpecifier[]}
 */
export function extractModuleSpecifiers(src) {
  return scanModuleImportsStrict(src).specifiers;
}

/**
 * Normalize an absolute file path to a POSIX repo-relative path.
 *
 * @param {string} repoRoot
 * @param {string} absPath
 * @returns {string}
 */
export function toRepoRelativePosix(repoRoot, absPath) {
  return path.relative(repoRoot, absPath).split(path.sep).join('/');
}
