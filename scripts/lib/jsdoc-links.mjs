// Validate JSDoc `{@link ...}`, `@see ...`, and `import('...').Type` references in public API
// modules (`src/api.js`, `src/json-contracts.js`, `src/types.js`, `types/*.d.ts`) as well as
// links and anchors in `docs/api.md` (#835). Zero runtime npm dependencies.

import fs from 'node:fs';
import path from 'node:path';
import { isInsideDir } from '../external-tool.mjs';

const BUILTIN_GLOBAL_SYMBOLS = new Set([
  'AbortController',
  'AbortSignal',
  'Array',
  'Boolean',
  'Buffer',
  'Date',
  'Error',
  'Function',
  'Map',
  'Number',
  'Object',
  'Promise',
  'Readonly',
  'Record',
  'RegExp',
  'Set',
  'String',
  'Symbol',
  'URL',
]);

const FILE_EXT_RE = /\.(?:md|m?js|d\.ts|ts|json)$/i;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const COMMONMARK_PUNCT_ESCAPE_RE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g;

function normalizeNewlines(text) {
  return String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function countLinesBefore(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === '\n') line++;
  }
  return line;
}

/**
 * Compute GitHub-flavored Markdown heading anchors for a Markdown document, including
 * `-1`, `-2` suffixes for duplicate headings and explicit `<a id>` / `<a name>` anchors.
 *
 * @param {string} markdown
 * @returns {Set<string>}
 */
export function extractMarkdownAnchors(markdown) {
  const anchors = new Set();
  const seen = new Map();
  const text = normalizeNewlines(markdown);
  for (const m of text.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) {
    anchors.add(m[1].toLowerCase());
  }
  let fenceChar = null;
  let fenceLen = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.replace(/^ {0,3}/, '');
    if (!fenceChar) {
      const open = /^(`{3,}|~{3,})/.exec(trimmed);
      if (open) {
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        continue;
      }
    } else {
      const closeRe = fenceChar === '`' ? /^`{3,}\s*$/ : /^~{3,}\s*$/;
      if (closeRe.test(trimmed) && trimmed.trim().length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const h = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!h) continue;
    let title = h[1].replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1');
    for (let prev = ''; prev !== title; ) {
      prev = title;
      title = title.replace(/<[^<>]*>/g, '');
    }
    const base = title
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .replace(/\s/g, '-');
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    anchors.add(n === 0 ? base : `${base}-${n}`);
  }
  return anchors;
}

/**
 * Extract exported/declared symbol names and JSDoc `@typedef` / `@callback` names from a JS or `.d.ts` file.
 *
 * @param {string} source
 * @returns {Set<string>}
 */
export function extractModuleSymbols(source) {
  const text = normalizeNewlines(source);
  const symbols = new Set();

  for (const m of text.matchAll(/^export\s+(?:declare\s+)?(?:async\s+)?(?:function|const|let|var|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/gm)) {
    symbols.add(m[1]);
  }
  for (const m of text.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    for (const part of m[1].split(',')) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(cleaned);
      if (asMatch) {
        symbols.add(asMatch[2]);
      } else if (/^[A-Za-z_$][\w$]*$/.test(cleaned)) {
        symbols.add(cleaned);
      }
    }
  }
  // JSDoc `@typedef { ... } Name` and `@callback Name`
  for (const blockMatch of text.matchAll(/\/\*\*[\s\S]*?\*\//g)) {
    const block = blockMatch[0];
    for (const line of block.split('\n')) {
      const stripped = line.replace(/^\s*\/?\*+\s?/, '').trim();
      const cb = /^@callback\s+([A-Za-z_$][\w$]*)/.exec(stripped);
      if (cb) symbols.add(cb[1]);
      if (stripped.startsWith('@typedef')) {
        // Match `@typedef Name` (no brace) or `@typedef {type} Name`
        const rest = stripped.slice('@typedef'.length).trim();
        if (!rest.startsWith('{')) {
          const nm = /^([A-Za-z_$][\w$]*)/.exec(rest);
          if (nm) symbols.add(nm[1]);
        }
      }
    }
    // Multiline `@typedef { ... } Name`
    let pos = 0;
    while (pos < block.length) {
      const tdIdx = block.indexOf('@typedef', pos);
      if (tdIdx < 0) break;
      const openIdx = block.indexOf('{', tdIdx + 8);
      const nlIdx = block.indexOf('\n', tdIdx + 8);
      if (openIdx >= 0 && (nlIdx < 0 || openIdx < nlIdx)) {
        let depth = 0;
        let cur = openIdx;
        while (cur < block.length) {
          if (block[cur] === '{') depth++;
          else if (block[cur] === '}' && --depth === 0) {
            cur++;
            break;
          }
          cur++;
        }
        const after = block.slice(cur).replace(/^\s*(?:\*\s*)?/, '');
        const nm = /^([A-Za-z_$][\w$]*)/.exec(after);
        if (nm) symbols.add(nm[1]);
        pos = cur;
      } else {
        pos = tdIdx + 8;
      }
    }
  }

  return symbols;
}

/**
 * Collect public API modules and their exported/declared symbols under `repoRoot`.
 *
 * @param {string} repoRoot
 */
export function collectPublicApiSymbols(repoRoot) {
  const absRoot = path.resolve(repoRoot);
  const allSymbols = new Set();
  /** @type {Map<string, Set<string>>} */
  const moduleExports = new Map();
  const scannedFiles = [];

  const registerFile = (rel, aliases = []) => {
    const abs = path.join(absRoot, rel);
    let text;
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      return;
    }
    scannedFiles.push(rel);
    const syms = extractModuleSymbols(text);
    for (const s of syms) allSymbols.add(s);
    moduleExports.set(rel, syms);
    for (const alias of aliases) {
      const existing = moduleExports.get(alias) || new Set();
      for (const s of syms) existing.add(s);
      moduleExports.set(alias, existing);
    }
  };

  registerFile('src/api.js', ['harness-mgr']);
  registerFile('src/json-contracts.js', ['harness-mgr/contracts']);
  registerFile('src/types.js');

  const typesDir = path.join(absRoot, 'types');
  let typeEntries = [];
  try {
    typeEntries = fs.readdirSync(typesDir, { withFileTypes: true });
  } catch {
    typeEntries = [];
  }
  for (const entry of typeEntries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith('.d.ts')) continue;
    const rel = `types/${entry.name}`;
    const aliases =
      entry.name === 'api.d.ts'
        ? ['harness-mgr']
        : entry.name === 'json-contracts.d.ts'
          ? ['harness-mgr/contracts']
          : [];
    registerFile(rel, aliases);
  }

  return { allSymbols, moduleExports, scannedFiles };
}

/**
 * Extract JSDoc `{@link ...}`, `{@linkcode ...}`, `{@linkplain ...}`, `@see ...`, and
 * `import('...').Symbol` references from `/** ... *\/` blocks in `source`.
 *
 * @param {string} source
 * @returns {Array<{ kind: 'link' | 'see' | 'import', target: string, member?: string, line: number }>}
 */
export function extractJsDocReferences(source) {
  const text = normalizeNewlines(source);
  const refs = [];

  for (const match of text.matchAll(/\/\*\*[\s\S]*?\*\//g)) {
    const block = match[0];
    const blockStartLine = countLinesBefore(text, match.index);
    const lines = block.split('\n');
    let inFence = false;

    for (let idx = 0; idx < lines.length; idx++) {
      const lineNo = blockStartLine + idx;
      const rawLine = lines[idx];
      const stripped = rawLine
        .replace(/^\s*\/\*\*\s?/, '')
        .replace(/\*\/\s*$/, '')
        .replace(/^\s*\*\s?/, '');

      if (/^\s*(?:```|~~~)/.test(stripped)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;

      // 1. Inline `{@link ...}`, `{@linkcode ...}`, `{@linkplain ...}`
      let pos = 0;
      let hasInlineLinkOnLine = false;
      while (pos < stripped.length) {
        const tagMatch = /\{@(?:linkcode|linkplain|link)\s+/.exec(stripped.slice(pos));
        if (!tagMatch) break;
        const start = pos + tagMatch.index + tagMatch[0].length;
        const end = stripped.indexOf('}', start);
        if (end < 0) break;
        const body = stripped.slice(start, end).trim();
        pos = end + 1;
        if (!body) continue;
        hasInlineLinkOnLine = true;
        // Target ends at first `|` or whitespace
        const pipeIdx = body.indexOf('|');
        const wsIdx = body.search(/\s/);
        let cut = body.length;
        if (pipeIdx >= 0 && pipeIdx < cut) cut = pipeIdx;
        if (wsIdx >= 0 && wsIdx < cut) cut = wsIdx;
        const target = body.slice(0, cut).trim();
        if (target) refs.push({ kind: 'link', target, line: lineNo });
      }

      // 2. `@see ...` tag
      const seeMatch = /^@see\s+(.+)$/.exec(stripped.trim());
      if (seeMatch) {
        const body = seeMatch[1].trim();
        if (!hasInlineLinkOnLine && body) {
          const mdLink = /^\[[^\]]*\]\(\s*<?([^)\s>]+)>?\s*\)/.exec(body);
          if (mdLink) {
            refs.push({ kind: 'see', target: mdLink[1], line: lineNo });
          } else {
            let token = body.split(/\s+/)[0] || '';
            if (token.startsWith('<') && token.endsWith('>')) token = token.slice(1, -1);
            // Trim trailing sentence punctuation unless it's part of a path/URL
            token = token.replace(/[,;:]+$/, '');
            if (token && !token.startsWith('{@')) {
              refs.push({ kind: 'see', target: token, line: lineNo });
            }
          }
        }
      }

      // 3. `import('./foo.js').TypeName` type imports in JSDoc comments
      for (const imp of stripped.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)\.([A-Za-z_$][\w$]*)/g)) {
        refs.push({ kind: 'import', target: imp[1], member: imp[2], line: lineNo });
      }
    }
  }

  return refs;
}

function checkExactCaseInsideRepo(absPath, repoRoot, dirCache) {
  const rel = path.relative(repoRoot, absPath);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return { ok: true };
  }
  let cur = repoRoot;
  for (const segment of rel.split(path.sep)) {
    let entries = dirCache.get(cur);
    if (!entries) {
      try {
        entries = new Set(fs.readdirSync(cur));
      } catch {
        return { ok: false, reason: `cannot read directory "${cur}"` };
      }
      dirCache.set(cur, entries);
    }
    if (!entries.has(segment)) {
      return { ok: false, reason: `exact-case mismatch at "${segment}"` };
    }
    cur = path.join(cur, segment);
  }
  return { ok: true };
}

function isFileLikeTarget(target) {
  if (target.startsWith('./') || target.startsWith('../') || target.startsWith('/')) return true;
  const beforeHash = target.split('#')[0];
  if (FILE_EXT_RE.test(beforeHash)) return true;
  return false;
}

function validateUrlTarget(target, location, errors) {
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    errors.push(`${location}: malformed URL target "${target}"`);
    return;
  }
  if (!parsed.hostname) {
    errors.push(`${location}: URL target "${target}" is missing a hostname`);
  }
}

function validateLocalPathTarget({
  rawTarget,
  location,
  sourceRelFile,
  absRoot,
  realRoot,
  dirCache,
  anchorCache,
  moduleExports,
  errors,
}) {
  const [withoutFrag] = rawTarget.split('#');
  const hashIdx = rawTarget.indexOf('#');
  const rawFrag = hashIdx >= 0 ? rawTarget.slice(hashIdx + 1) : '';
  const pathPart = withoutFrag.split('?')[0];

  const unescaped = pathPart.replace(COMMONMARK_PUNCT_ESCAPE_RE, '$1');
  let decoded;
  try {
    decoded = decodeURIComponent(unescaped);
  } catch {
    errors.push(`${location}: malformed percent-encoding in target "${rawTarget}"`);
    return;
  }
  if (decoded.includes('\0')) {
    errors.push(`${location}: invalid NUL byte in target "${rawTarget}"`);
    return;
  }

  let absTarget;
  if (!decoded) {
    absTarget = path.join(absRoot, sourceRelFile);
  } else if (decoded.startsWith('./') || decoded.startsWith('../')) {
    absTarget = path.resolve(path.dirname(path.join(absRoot, sourceRelFile)), decoded);
  } else if (decoded.startsWith('/')) {
    absTarget = path.resolve(absRoot, decoded.slice(1));
  } else {
    const repoCandidate = path.resolve(absRoot, decoded);
    const localCandidate = path.resolve(path.dirname(path.join(absRoot, sourceRelFile)), decoded);
    absTarget = fs.existsSync(repoCandidate) ? repoCandidate : localCandidate;
  }

  if (!isInsideDir(absTarget, absRoot)) {
    errors.push(`${location}: target "${rawTarget}" escapes repository root`);
    return;
  }

  let realTarget;
  try {
    realTarget = fs.realpathSync.native(absTarget);
  } catch {
    errors.push(`${location}: broken target "${rawTarget}" (file not found)`);
    return;
  }
  if (!isInsideDir(realTarget, realRoot)) {
    errors.push(`${location}: target "${rawTarget}" resolves outside repository root`);
    return;
  }

  const caseCheck = checkExactCaseInsideRepo(absTarget, absRoot, dirCache);
  if (!caseCheck.ok) {
    errors.push(`${location}: target "${rawTarget}" failed exact-case check (${caseCheck.reason})`);
    return;
  }

  if (rawFrag) {
    let decodedFrag;
    try {
      decodedFrag = decodeURIComponent(rawFrag);
    } catch {
      errors.push(`${location}: malformed fragment in target "${rawTarget}"`);
      return;
    }
    const relTarget = path.relative(absRoot, absTarget).split(path.sep).join('/');
    if (relTarget.endsWith('.md')) {
      let anchors = anchorCache.get(relTarget);
      if (!anchors) {
        anchors = extractMarkdownAnchors(fs.readFileSync(realTarget, 'utf8'));
        anchorCache.set(relTarget, anchors);
      }
      if (!anchors.has(decodedFrag.toLowerCase())) {
        errors.push(`${location}: broken anchor "#${decodedFrag}" in "${relTarget}"`);
      }
    } else if (/\.(?:m?js|d\.ts|ts)$/.test(relTarget)) {
      let syms = moduleExports.get(relTarget);
      if (!syms) {
        syms = extractModuleSymbols(fs.readFileSync(realTarget, 'utf8'));
        moduleExports.set(relTarget, syms);
      }
      const baseSym = decodedFrag.replace(/\(\)$/, '').split(/[.#]/)[0];
      if (!syms.has(baseSym)) {
        errors.push(`${location}: broken symbol anchor "#${decodedFrag}" in "${relTarget}"`);
      }
    }
  }
}

/**
 * Extract Markdown links and inline `{@link ...}` tags from `docs/api.md` outside code blocks/spans.
 *
 * @param {string} markdown
 */
export function extractDocMarkdownLinks(markdown) {
  const lines = normalizeNewlines(markdown).split('\n');
  const links = [];
  const inlineJsDocLinks = [];
  let fenceChar = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const rawLine = lines[i];
    const trimmed = rawLine.replace(/^ {0,3}/, '');
    if (!fenceChar) {
      const open = /^(`{3,}|~{3,})/.exec(trimmed);
      if (open) {
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        continue;
      }
    } else {
      const closeRe = fenceChar === '`' ? /^`{3,}\s*$/ : /^~{3,}\s*$/;
      if (closeRe.test(trimmed) && trimmed.trim().length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    // Mask inline code spans so `[a](./fake)` inside backticks is ignored.
    let masked = '';
    let idx = 0;
    while (idx < rawLine.length) {
      if (rawLine[idx] === '`') {
        let ticks = 0;
        while (idx + ticks < rawLine.length && rawLine[idx + ticks] === '`') ticks++;
        const delim = '`'.repeat(ticks);
        const close = rawLine.indexOf(delim, idx + ticks);
        if (close !== -1) {
          masked += ' '.repeat(close + ticks - idx);
          idx = close + ticks;
          continue;
        }
        masked += delim;
        idx += ticks;
        continue;
      }
      masked += rawLine[idx++];
    }

    // Reference-style link definition: `[id]: target`
    const refDef = /^ {0,3}\[[^\]]+\]:[ \t]*(<[^>]+>|\S+)/.exec(masked);
    if (refDef) {
      let dest = refDef[1];
      if (dest.startsWith('<') && dest.endsWith('>')) dest = dest.slice(1, -1).trim();
      if (dest) links.push({ target: dest, line: lineNo });
      continue;
    }

    for (const m of masked.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
      if (m[1]) links.push({ target: m[1], line: lineNo });
    }

    // Also catch any `{@link ...}` rendered directly into prose in docs/api.md
    let pos = 0;
    while (pos < masked.length) {
      const tagMatch = /\{@(?:linkcode|linkplain|link)\s+/.exec(masked.slice(pos));
      if (!tagMatch) break;
      const start = pos + tagMatch.index + tagMatch[0].length;
      const end = masked.indexOf('}', start);
      if (end < 0) break;
      const body = masked.slice(start, end).trim();
      pos = end + 1;
      if (!body) continue;
      const pipeIdx = body.indexOf('|');
      const wsIdx = body.search(/\s/);
      let cut = body.length;
      if (pipeIdx >= 0 && pipeIdx < cut) cut = pipeIdx;
      if (wsIdx >= 0 && wsIdx < cut) cut = wsIdx;
      const target = body.slice(0, cut).trim();
      if (target) inlineJsDocLinks.push({ target, line: lineNo });
    }
  }

  return { links, inlineJsDocLinks };
}

/**
 * Validate all JSDoc `{@link ...}`, `@see ...`, and `import('...').Type` references across public
 * API modules (`src/api.js`, `src/json-contracts.js`, `src/types.js`, `types/*.d.ts`) and all
 * links/anchors in `docs/api.md`.
 *
 * @param {string} repoRoot
 */
export function validateApiJsDocAndDocLinks(repoRoot) {
  const absRoot = path.resolve(repoRoot);
  let realRoot = absRoot;
  try {
    realRoot = fs.realpathSync.native(absRoot);
  } catch {
    realRoot = absRoot;
  }

  const { allSymbols, moduleExports, scannedFiles } = collectPublicApiSymbols(absRoot);
  const errors = [];
  const dirCache = new Map();
  const anchorCache = new Map();
  let jsdocRefCount = 0;
  let docLinkCount = 0;

  const validateSymbolOrPathRef = (target, location, sourceRelFile) => {
    if (/^https?:\/\//i.test(target)) {
      validateUrlTarget(target, location, errors);
      return;
    }
    if (SCHEME_RE.test(target)) {
      return;
    }
    if (isFileLikeTarget(target)) {
      validateLocalPathTarget({
        rawTarget: target,
        location,
        sourceRelFile,
        absRoot,
        realRoot,
        dirCache,
        anchorCache,
        moduleExports,
        errors,
      });
      return;
    }
    // Package/module-qualified symbol like `harness-mgr#scanStatus` or `harness-mgr/contracts#JSON_SCHEMA_VERSION`
    if (target.includes('#') && moduleExports.has(target.split('#')[0])) {
      const [modKey, rawSym] = target.split('#');
      const sym = rawSym.replace(/\(\)$/, '').split('.')[0];
      const modSyms = moduleExports.get(modKey);
      if (!modSyms || !modSyms.has(sym)) {
        errors.push(`${location}: broken JSDoc reference "${target}" ("${sym}" is not exported by ${modKey})`);
      }
      return;
    }
    // Bare or member symbol reference (`scanStatus`, `scanStatus()`, `ApiCallOptions.timeoutMs`, `ApiResult#ok`)
    const cleaned = target.replace(/^~/, '').replace(/\(\)$/, '');
    const baseSym = cleaned.split(/[.#]/)[0];
    if (!baseSym || (!allSymbols.has(baseSym) && !BUILTIN_GLOBAL_SYMBOLS.has(baseSym))) {
      errors.push(`${location}: broken JSDoc symbol reference "${target}"`);
    }
  };

  for (const rel of scannedFiles) {
    const abs = path.join(absRoot, rel);
    const source = fs.readFileSync(abs, 'utf8');
    const refs = extractJsDocReferences(source);
    for (const ref of refs) {
      jsdocRefCount++;
      const location = `${rel}:${ref.line}`;
      if (ref.kind === 'import') {
        // Resolve `import('./types.js').TypeName`
        const rawSpec = ref.target;
        if (!rawSpec.startsWith('./') && !rawSpec.startsWith('../')) continue;
        // In emitted `.d.ts` files, `import('./types.js')` resolves to `./types.d.ts` (NodeNext TS resolution)
        const baseDir = path.dirname(abs);
        let resolvedAbs = path.resolve(baseDir, rawSpec);
        if (!fs.existsSync(resolvedAbs) && rel.endsWith('.d.ts') && rawSpec.endsWith('.js')) {
          const dtsCand = path.resolve(baseDir, rawSpec.slice(0, -3) + '.d.ts');
          if (fs.existsSync(dtsCand)) resolvedAbs = dtsCand;
        }
        if (!isInsideDir(resolvedAbs, absRoot)) {
          errors.push(`${location}: JSDoc type import "${rawSpec}" escapes repository root`);
          continue;
        }
        let realResolved;
        try {
          realResolved = fs.realpathSync.native(resolvedAbs);
        } catch {
          errors.push(`${location}: broken JSDoc type import "${rawSpec}.${ref.member}" (module not found)`);
          continue;
        }
        if (!isInsideDir(realResolved, realRoot)) {
          errors.push(`${location}: JSDoc type import "${rawSpec}" resolves outside repository root`);
          continue;
        }
        const relMod = path.relative(absRoot, resolvedAbs).split(path.sep).join('/');
        let modSyms = moduleExports.get(relMod);
        if (!modSyms) {
          modSyms = extractModuleSymbols(fs.readFileSync(realResolved, 'utf8'));
          moduleExports.set(relMod, modSyms);
        }
        if (!modSyms.has(ref.member)) {
          errors.push(`${location}: broken JSDoc type import "${rawSpec}.${ref.member}" ("${ref.member}" not found in ${relMod})`);
        }
      } else {
        validateSymbolOrPathRef(ref.target, location, rel);
      }
    }
  }

  // Validate `docs/api.md` links, anchors, and any rendered `{@link ...}` references
  const apiDocRel = 'docs/api.md';
  const apiDocAbs = path.join(absRoot, apiDocRel);
  let apiDocText = null;
  try {
    apiDocText = fs.readFileSync(apiDocAbs, 'utf8');
  } catch {
    apiDocText = null;
  }
  if (apiDocText !== null) {
    anchorCache.set(apiDocRel, extractMarkdownAnchors(apiDocText));
    const { links, inlineJsDocLinks } = extractDocMarkdownLinks(apiDocText);
    for (const { target, line } of links) {
      docLinkCount++;
      const location = `${apiDocRel}:${line}`;
      if (/^https?:\/\//i.test(target)) {
        validateUrlTarget(target, location, errors);
        continue;
      }
      if (SCHEME_RE.test(target) || target.startsWith('//')) continue;
      validateLocalPathTarget({
        rawTarget: target,
        location,
        sourceRelFile: apiDocRel,
        absRoot,
        realRoot,
        dirCache,
        anchorCache,
        moduleExports,
        errors,
      });
    }
    for (const { target, line } of inlineJsDocLinks) {
      jsdocRefCount++;
      validateSymbolOrPathRef(target, `${apiDocRel}:${line}`, apiDocRel);
    }
  }

  return {
    ok: errors.length === 0,
    scannedFiles,
    jsdocRefCount,
    docLinkCount,
    errors,
  };
}
