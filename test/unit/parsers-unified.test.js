import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as parsers from '../../src/parsers/index.js';
import {
  stripJsoncComments,
  jsoncHasComments,
  parseJsoncSafe,
  parseJsonOrJsoncSafe,
  parseJsoncWithSpans,
  jsoncAstToPlain,
  parseUniqueJsoncWithSpans,
} from '../../src/parsers/jsonc.js';
import {
  advanceTomlMultilineState,
  findUnquotedChar,
  stripTomlLineComment,
  stripTomlTrailingComment,
  stripTomlLineCommentSafe,
  decodeTomlBasicString,
  decodeTomlBasicStringLiteral,
  readTomlQuotedKey,
  parseTomlStringToken,
  parseTomlKeySegments,
  parseTomlHeaderLine,
  splitTomlAssignment,
  parseTomlStringValue,
  parseTomlStringArray,
  decodeTomlStringArray,
  decodeTomlMultilineString,
  decodeTomlMultilineStringAt,
  parseTomlInlineStringTable,
  formatTomlString,
  formatTomlKey,
  formatTomlScalar,
  parseSimpleTomlScalar,
} from '../../src/parsers/toml.js';
import {
  stripYamlScalar,
  stripYamlComment,
  unquoteYamlScalar,
  yamlQuote,
  scanYamlQuotedUntilClose,
  findYamlMappingColon,
  splitYamlMappingLine,
  parseYamlFlowMapping,
  splitYamlFlowKeyValue,
  parseYamlFlowArray,
  parseYamlFlowStringArray,
  foldYamlLines,
  readYamlBlockScalar,
  findYamlBlockEnd,
  findTopLevelYamlKeySpan,
} from '../../src/parsers/yaml.js';
import {
  splitFrontmatter,
  extractFrontmatterRaw,
  parseMdcFrontmatter,
  hasPathScopedClaudeFrontmatter,
  parseCopilotApplyTo,
} from '../../src/parsers/frontmatter.js';

import * as jsoncShim from '../../src/jsonc.js';
import * as tomlScanShim from '../../src/toml-scan.js';
import * as ecoShared from '../../src/ecosystem/shared.js';
import * as doctorToml from '../../src/doctor/toml.js';
import * as rulesMod from '../../src/ecosystem/rules.js';
import * as skillSplitMod from '../../src/ecosystem/skill-split.js';
import * as statuslineNative from '../../src/statusline/native.js';
import * as probesMcp from '../../src/probes/mcp-parsers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SRC_DIR = path.join(ROOT, 'src');

function walkJsFiles(dir) {
  /** @type {string[]} */
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkJsFiles(full));
    else if (ent.name.endsWith('.js')) out.push(full);
  }
  return out;
}

// ── 1. Single-source consolidation & backwards-compatible re-export identity ─

test('#300: unified src/parsers/* exports match shims and re-exporting modules by reference', () => {
  assert.equal(jsoncShim.stripJsoncComments, stripJsoncComments);
  assert.equal(jsoncShim.jsoncHasComments, jsoncHasComments);
  assert.equal(jsoncShim.parseJsoncSafe, parseJsoncSafe);
  assert.equal(jsoncShim.parseJsoncWithSpans, parseJsoncWithSpans);
  assert.equal(jsoncShim.jsoncAstToPlain, jsoncAstToPlain);
  assert.equal(jsoncShim.parseUniqueJsoncWithSpans, parseUniqueJsoncWithSpans);

  assert.equal(tomlScanShim.advanceTomlMultilineState, advanceTomlMultilineState);

  assert.equal(ecoShared.advanceTomlMultilineState, advanceTomlMultilineState);
  assert.equal(ecoShared.parseTomlKeySegments, parseTomlKeySegments);
  assert.equal(ecoShared.parseTomlStringValue, parseTomlStringValue);
  assert.equal(ecoShared.parseTomlStringArray, parseTomlStringArray);
  assert.equal(ecoShared.stripYamlScalar, stripYamlScalar);
  assert.equal(ecoShared.parseJsoncSafe, parseJsoncSafe);
  assert.equal(ecoShared.stripJsoncComments, stripJsoncComments);

  assert.equal(doctorToml.findUnquotedChar, findUnquotedChar);
  assert.equal(doctorToml.stripTomlLineComment, stripTomlLineComment);
  assert.equal(doctorToml.parseTomlKeySegments, parseTomlKeySegments);
  assert.equal(doctorToml.splitTomlAssignment, splitTomlAssignment);

  assert.equal(rulesMod.parseMdcFrontmatter, parseMdcFrontmatter);
  assert.equal(rulesMod.hasPathScopedClaudeFrontmatter, hasPathScopedClaudeFrontmatter);
  assert.equal(skillSplitMod.extractFrontmatterRaw, extractFrontmatterRaw);
  assert.equal(statuslineNative.jsonHasComments, jsoncHasComments);
  assert.equal(probesMcp.parseYamlFlowStringArray, parseYamlFlowStringArray);

  // Barrel re-exports all four modules cleanly
  assert.equal(parsers.stripJsoncComments, stripJsoncComments);
  assert.equal(parsers.advanceTomlMultilineState, advanceTomlMultilineState);
  assert.equal(parsers.stripYamlScalar, stripYamlScalar);
  assert.equal(parsers.splitFrontmatter, splitFrontmatter);
});

test('#300: consolidated parser primitives have exactly one function definition across src/', () => {
  const canonical = new Map([
    ['stripJsoncComments', 'parsers/jsonc.js'],
    ['jsoncHasComments', 'parsers/jsonc.js'],
    ['parseJsoncSafe', 'parsers/jsonc.js'],
    ['parseJsonOrJsoncSafe', 'parsers/jsonc.js'],
    ['parseJsoncWithSpans', 'parsers/jsonc.js'],
    ['advanceTomlMultilineState', 'parsers/toml.js'],
    ['stripTomlLineComment', 'parsers/toml.js'],
    ['stripTomlTrailingComment', 'parsers/toml.js'],
    ['stripTomlLineCommentSafe', 'parsers/toml.js'],
    ['parseTomlKeySegments', 'parsers/toml.js'],
    ['parseTomlStringValue', 'parsers/toml.js'],
    ['parseTomlStringArray', 'parsers/toml.js'],
    ['decodeTomlBasicString', 'parsers/toml.js'],
    ['decodeTomlStringArray', 'parsers/toml.js'],
    ['decodeTomlMultilineString', 'parsers/toml.js'],
    ['decodeTomlMultilineStringAt', 'parsers/toml.js'],
    ['formatTomlString', 'parsers/toml.js'],
    ['formatTomlKey', 'parsers/toml.js'],
    ['stripYamlScalar', 'parsers/yaml.js'],
    ['stripYamlComment', 'parsers/yaml.js'],
    ['unquoteYamlScalar', 'parsers/yaml.js'],
    ['yamlQuote', 'parsers/yaml.js'],
    ['parseYamlFlowArray', 'parsers/yaml.js'],
    ['parseYamlFlowStringArray', 'parsers/yaml.js'],
    ['parseYamlFlowMapping', 'parsers/yaml.js'],
    ['splitYamlFlowKeyValue', 'parsers/yaml.js'],
    ['splitYamlMappingLine', 'parsers/yaml.js'],
    ['foldYamlLines', 'parsers/yaml.js'],
    ['readYamlBlockScalar', 'parsers/yaml.js'],
    ['findTopLevelYamlKeySpan', 'parsers/yaml.js'],
    ['splitFrontmatter', 'parsers/frontmatter.js'],
    ['extractFrontmatterRaw', 'parsers/frontmatter.js'],
    ['parseMdcFrontmatter', 'parsers/frontmatter.js'],
    ['hasPathScopedClaudeFrontmatter', 'parsers/frontmatter.js'],
    ['parseCopilotApplyTo', 'parsers/frontmatter.js'],
  ]);

  const fnNames = [...canonical.keys()].join('|');
  const fnRe = new RegExp(`\\bfunction\\s+(${fnNames})\\s*\\(`, 'g');
  /** @type {Map<string, string[]>} */
  const found = new Map();

  for (const file of walkJsFiles(SRC_DIR)) {
    const rel = path.relative(SRC_DIR, file).replace(/\\/g, '/');
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(fnRe)) {
      const name = m[1];
      if (!found.has(name)) found.set(name, []);
      found.get(name).push(rel);
    }
  }

  for (const [name, expectedFile] of canonical) {
    assert.deepEqual(
      found.get(name) || [],
      [expectedFile],
      `Expected ${name} to be defined solely in src/${expectedFile}`
    );
  }
});

// ── 2. JSONC unit & edge-case tests ─────────────────────────────────────────

test('#300 JSONC: comments, URLs inside strings, BOM, CRLF, trailing commas, and duplicate-key refusal', () => {
  const raw = '\uFEFF// top comment\r\n{\r\n  "url": "https://example.com//keep/*ok*/",\r\n  /* block\r\n     comment */\r\n  "items": [1, 2,],\r\n}\r\n';
  assert.equal(jsoncHasComments(raw), true);
  assert.equal(jsoncHasComments('{"url":"https://example.com//not-a-comment"}'), false);
  assert.equal(jsoncHasComments('{"a":"/* not a comment */"}'), false);

  const parsed = parseJsoncSafe(raw);
  assert.deepEqual(parsed, { url: 'https://example.com//keep/*ok*/', items: [1, 2] });

  // File-path-aware strict JSON vs JSONC
  assert.equal(parseJsonOrJsoncSafe('// comment\n{"a":1}', 'settings.json'), null);
  assert.deepEqual(parseJsonOrJsoncSafe('// comment\n{"a":1,}', 'opencode.json'), { a: 1 });
  assert.deepEqual(parseJsonOrJsoncSafe('// comment\n{"a":1,}', 'C:\\Users\\demo\\opencode.jsonc'), { a: 1 });
  assert.deepEqual(parseJsonOrJsoncSafe('// comment\n{"a":1,}', { allowComments: true }), { a: 1 });

  // Unterminated block comment fails cleanly
  const bad = stripJsoncComments('{ /* unclosed');
  assert.equal(bad.ok, false);
  assert.equal(bad.errorLine, 1);

  // Span AST preserves __proto__ as own property & rejects duplicate keys
  const ast = parseJsoncWithSpans('{"__proto__":{"polluted":true},"ok":1}');
  const plain = jsoncAstToPlain(ast);
  assert.equal(({}).polluted, undefined);
  assert.deepEqual(Object.getOwnPropertyDescriptor(plain, '__proto__')?.value, { polluted: true });
  assert.throws(() => parseUniqueJsoncWithSpans('{"a":1,"a":2}'), /Duplicate JSON key/);
});

// ── 3. TOML unit & edge-case tests ──────────────────────────────────────────

test('#300 TOML: multiline state, comments, keys, headers, escapes, arrays, inline tables, and formatting', () => {
  // Multiline tracking with quote runs and literal strings
  assert.equal(advanceTomlMultilineState('x = """hello', null), '"""');
  assert.equal(advanceTomlMultilineState('still in "string" # not comment', '"""'), '"""');
  assert.equal(advanceTomlMultilineState('end"""" # comment', '"""'), null);
  assert.equal(advanceTomlMultilineState("y = '''C:\\Users\\demo", null), "'''");
  assert.equal(advanceTomlMultilineState("done'''", "'''"), null);

  // Line comments & unquoted char search
  assert.deepEqual(stripTomlLineComment('k = "a # b" # real comment'), { ok: true, text: 'k = "a # b" ' });
  assert.equal(stripTomlLineComment('k = "unterminated').ok, false);
  assert.equal(stripTomlTrailingComment("p = 'C:\\a#b' # tail").trim(), "p = 'C:\\a#b'");
  assert.deepEqual(stripTomlLineCommentSafe('s = """abc # keep'), { text: 's = """abc # keep', inMultiline: true });
  assert.equal(findUnquotedChar('a="x=y" = 1', '='), 1);

  // Strict vs lenient basic string decoding & key segments (including Windows paths)
  assert.equal(decodeTomlBasicString('a\\nb\\u0041\\U0001F600'), 'a\nbA\u{1F600}');
  assert.equal(decodeTomlBasicString('\\uD800', { rejectSurrogates: true }), null);
  assert.equal(decodeTomlBasicStringLiteral('"hi\\t!"'), 'hi\t!');
  assert.equal(decodeTomlBasicStringLiteral('"bad\\q"'), null);
  assert.deepEqual(parseTomlKeySegments('projects."C:\\\\work\\\\repo"'), ['projects', 'C:\\work\\repo']);
  assert.deepEqual(parseTomlKeySegments('mcp_servers."my.srv".env', { strictEscapes: true }), ['mcp_servers', 'my.srv', 'env']);
  assert.equal(parseTomlKeySegments('a."bad\\q"', { strictEscapes: true }), null);

  // Quoted key with TOML 1.1 escapes
  const qk = readTomlQuotedKey('"d\\u0065mo\\x21"', 0);
  assert.deepEqual(qk, { value: 'demo!', next: 15, closed: true });

  // Headers with quoted brackets, array tables, and trailing comments
  assert.deepEqual(parseTomlHeaderLine('[mcp_servers."a]b"] # note'), { isArrayTable: false, segments: ['mcp_servers', 'a]b'] });
  assert.deepEqual(parseTomlHeaderLine('[[profiles.dev]]'), { isArrayTable: true, segments: ['profiles', 'dev'] });
  assert.equal(parseTomlHeaderLine('[broken] trailing'), null);

  // Assignments, scalars, multiline strings, arrays, inline tables
  assert.deepEqual(splitTomlAssignment('"a=b" = "c=d"'), { keyPart: '"a=b"', valPart: '"c=d"' });
  assert.equal(parseTomlStringValue("'C:\\Users\\demo\\bin' # win"), 'C:\\Users\\demo\\bin');
  assert.deepEqual(parseTomlStringToken('"hello"', 0), { ok: true, value: 'hello', nextIdx: 7 });
  assert.deepEqual(parseSimpleTomlScalar('42'), { ok: true, value: 42 });
  assert.deepEqual(parseSimpleTomlScalar('true'), { ok: true, value: true });

  const ml = decodeTomlMultilineString('"""\nline1\\\n   line2"""" # ok');
  assert.equal(ml, 'line1line2"');
  assert.deepEqual(decodeTomlMultilineStringAt("'''\nraw\\n'''", 0), { value: 'raw\\n', end: 12 });

  const arr = parseTomlStringArray(['args = ["-y", # comment', '  "@pkg/demo",', ']'], 0, 8);
  assert.deepEqual(arr, { ok: true, items: ['-y', '@pkg/demo'], endLineIdx: 2 });
  assert.deepEqual(decodeTomlStringArray('"-y", \'C:\\\\bin\', # ok\n'), { ok: true, values: ['-y', 'C:\\\\bin'] });

  const tbl = parseTomlInlineStringTable('{ A = "1", "__proto__" = "skip", "X-B" = \'two\' } # c', {
    forbiddenKeys: new Set(['__proto__']),
  });
  assert.deepEqual(tbl, { ok: true, map: { A: '1', 'X-B': 'two' } });

  // Formatting (escapes control chars including 0x7f)
  assert.equal(formatTomlKey('simple_key-1'), 'simple_key-1');
  assert.equal(formatTomlKey('has.dot'), '"has.dot"');
  assert.equal(formatTomlString('a\\b"c\x7f'), '"a\\\\b\\"c\\u007f"');
  assert.equal(formatTomlScalar(false), 'false');
  assert.equal(formatTomlScalar(12), '12');
  assert.equal(formatTomlScalar(Number.NaN), null);
});

// ── 4. YAML unit & edge-case tests ──────────────────────────────────────────

test('#300 YAML: scalars, comments, quotes, mapping split, flow collections, block scalars, and key spans', () => {
  assert.equal(stripYamlScalar('"hello \\"world\\"" # comment'), 'hello "world"');
  assert.equal(stripYamlScalar("'it''s ok' # comment"), "it's ok");
  assert.equal(stripYamlScalar('plain value # trailing'), 'plain value');
  assert.equal(stripYamlScalar('null'), null);
  assert.equal(stripYamlScalar('~'), null);
  assert.equal(stripYamlComment('url: "http://a#b" # strip'), 'url: "http://a#b" ');
  assert.equal(unquoteYamlScalar('"Auto"'), 'auto');
  assert.equal(unquoteYamlScalar("'Can''t'", { lower: false }), "Can't");
  assert.equal(yamlQuote('a\\b"c'), '"a\\\\b\\"c"');

  assert.deepEqual(scanYamlQuotedUntilClose("'a''b' rest", "'", 1), { closed: true, endIdx: 6 });
  assert.equal(findYamlMappingColon('"a:b": value'), 5);
  assert.deepEqual(splitYamlMappingLine('"a:b": value'), { key: 'a:b', value: 'value' });

  const entries = parseYamlFlowMapping('mode: "ask", nested: { a: 1, b: 2 }');
  assert.deepEqual(entries, ['mode: "ask"', ' nested: { a: 1, b: 2 }']);
  assert.deepEqual(splitYamlFlowKeyValue('mode: "ask"'), { key: 'mode', value: ' "ask"' });

  assert.deepEqual(parseYamlFlowArray('["*.ts", \'a,b\', plain]'), ['*.ts', 'a,b', 'plain']);
  assert.deepEqual(parseYamlFlowArray("[user's model, cost]"), ["user's model", 'cost']);
  assert.deepEqual(parseYamlFlowStringArray('["a", \'b\', c] # ok'), { ok: true, items: ['a', 'b', 'c'] });
  assert.deepEqual(parseYamlFlowStringArray("[user's arg, --flag]"), { ok: true, items: ["user's arg", '--flag'] });
  assert.equal(parseYamlFlowStringArray('["unclosed').ok, false);

  const lines = ['cmd: >', '  first line', '  second line', '', '  next para', 'other: 1'];
  assert.deepEqual(readYamlBlockScalar(lines, 0, 0, '>'), { text: 'first line second line\nnext para', last: 4 });
  assert.equal(foldYamlLines(['a', 'b', '  indented', 'c']), 'a b\n  indented\nc');
  assert.equal(findYamlBlockEnd(['a:', '  b: 1', '# comment', '  c: 2', 'd: 3'], 0), 4);
  assert.deepEqual(
    findTopLevelYamlKeySpan(['globs:', '  - "*.ts"', '', 'alwaysApply: true'], (k) => k === 'globs'),
    { start: 0, end: 2, rawKey: 'globs', comment: '' }
  );
});

// ── 5. Frontmatter unit & edge-case tests ───────────────────────────────────

test('#300 Frontmatter: CRLF/LF, UTF-8 BOM, --- and ... closing, MDC, Claude paths, Copilot applyTo', () => {
  const crlfBom = '\uFEFF---\r\nname: demo\r\ndescription: "Test skill"\r\n---\r\n# Body\r\nLine 2\r\n';
  const split = splitFrontmatter(crlfBom);
  assert.equal(split.bom, '\uFEFF');
  assert.equal(split.eol, '\r\n');
  assert.equal(split.hasBomBeforeFrontmatter, true);
  assert.equal(split.hasFrontmatter, true);
  assert.equal(split.unclosed, false);
  assert.deepEqual(split.fmLines, ['name: demo', 'description: "Test skill"']);
  assert.equal(split.bodyStartLine, 5);

  const rawExt = extractFrontmatterRaw(crlfBom);
  assert.equal(rawExt.hasFrontmatter, true);
  assert.equal(rawExt.bom + rawExt.frontmatterRaw + rawExt.body, crlfBom);

  const ellipsis = '---\napplyTo: "**/*.ts"\n...\nBody';
  assert.equal(parseCopilotApplyTo(ellipsis), '**/*.ts');
  assert.equal(splitFrontmatter('---\nunclosed: true\nbody').unclosed, true);
  assert.deepEqual(
    { hasFrontmatter: splitFrontmatter('---').hasFrontmatter, unclosed: splitFrontmatter('---').unclosed },
    { hasFrontmatter: true, unclosed: true }
  );
  assert.equal(parseMdcFrontmatter('---').unclosed, true);

  // Nested multiline array row like ["ctrl+]"] inside [tui] must not masquerade as a table header
  const nestedArrToml = '[tui]\n"a=b" = "["\nbindings = [\n  ["ctrl+]"]\n]\nstatus_line = ["model"]\n';
  const slUpdate = statuslineNative.setCodexTomlStatusline(nestedArrToml, ['git-branch']);
  assert.equal(slUpdate.ok, true);
  assert.equal((slUpdate.content.match(/\bstatus_line\s*=/g) || []).length, 1);
  assert.match(slUpdate.content, /status_line = \["git-branch"\]/);

  const mdc = parseMdcFrontmatter('---\ndescription: >\n  Line one\n  Line two\nglobs: ["*.ts", "*.ts", "*.tsx"]\nalwaysApply: true\n---\n# Rule');
  assert.equal(mdc.hasFrontmatter, true);
  assert.equal(mdc.unclosed, false);
  assert.equal(mdc.description, 'Line one Line two');
  assert.deepEqual(mdc.globs, ['*.ts', '*.tsx']);
  assert.equal(mdc.alwaysApply, true);
  assert.equal(mdc.body, '# Rule');

  assert.equal(hasPathScopedClaudeFrontmatter('---\npaths:\n  - src/**/*.js\n---\nBody'), true);
  assert.equal(hasPathScopedClaudeFrontmatter('---\npaths: []\n---\nBody'), false);
  assert.equal(hasPathScopedClaudeFrontmatter('# No frontmatter'), false);
});

// ── 6. ADR & zero-runtime-dependency contract checks ────────────────────────

test('#300: ADR 0001 documents parser trade-offs and Node 24 LTS migration checklist with zero runtime deps', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies ?? {}, {}, 'package.json#dependencies must remain empty');

  const adrPath = path.join(ROOT, 'docs', 'adr', '0001-node24-lts-and-parser-strategy.md');
  assert.ok(fs.existsSync(adrPath), 'ADR 0001 must exist at docs/adr/0001-node24-lts-and-parser-strategy.md');
  const adr = fs.readFileSync(adrPath, 'utf8');

  // Parser comparison dimensions
  assert.match(adr, /src\/parsers\/jsonc\.js/);
  assert.match(adr, /src\/parsers\/toml\.js/);
  assert.match(adr, /src\/parsers\/yaml\.js/);
  assert.match(adr, /src\/parsers\/frontmatter\.js/);
  assert.match(adr, /smol-toml/);
  assert.match(adr, /Tarball Delta/i);
  assert.match(adr, /Auditability/i);
  assert.match(adr, /Correctness/i);

  // Concrete Node 24 LTS migration checklist items
  assert.match(adr, />=24\.0\.0/);
  assert.match(adr, /CI Matrix/i);
  assert.match(adr, /RegExp\.escape/);
  assert.match(adr, /fs\.glob/);
  assert.match(adr, /URLPattern/);
  assert.match(adr, /import\.meta\.dirname/);
  assert.match(adr, /--permission/);
  assert.match(adr, /#431/);
  assert.match(adr, /#502/);
});
