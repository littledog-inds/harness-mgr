// #649: seeded differential property tests. hm's zero-dependency TOML writers are checked against
// Python 3.11+ stdlib `tomllib` (no npm dependency), and the shared TOML/JSONC scanners against
// generator ground truth. Reproduce a failure with HM_ORACLE_SEED=<seed> (and HM_ORACLE_ITERS=<n>).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { advanceTomlMultilineState } from '../../src/toml-scan.js';
import { jsoncAstToPlain, parseJsoncSafe, parseJsoncWithSpans, stripJsoncComments } from '../../src/jsonc.js';
import * as shared from '../../src/ecosystem/shared.js';
import * as ecosystem from '../../src/ecosystem.js';
import * as doctor from '../../src/doctor.js';
import { escapeUnescapedWindowsBackslashesInToml, rewriteBareWinMcpInTomlText } from '../../src/doctor-fixers.js';
import {
  MCP_SYNC_TARGETS,
  normalizeMcpServerDef,
  renderMcpTargetContent,
  serializeCodexMcpServerBlock,
} from '../../src/sync/mcp-sync.js';

const SRC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const SEED = Number.parseInt(process.env.HM_ORACLE_SEED || '', 10) || 0x649;
const ITERS = Math.max(1, Number.parseInt(process.env.HM_ORACLE_ITERS || '', 10) || 120);
const CODEX = MCP_SYNC_TARGETS.find((t) => t.format === 'codex-toml');

// ---------- seeded PRNG ----------
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const int = (rng, lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));
const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const many = (rng, lo, hi, fn) => Array.from({ length: int(rng, lo, hi) }, (_, i) => fn(i));

// ---------- Python tomllib oracle ----------
const PY_ORACLE = [
  'import sys, json, tomllib',
  "docs = json.loads(sys.stdin.buffer.read().decode('utf-8'))",
  'out = []',
  'for d in docs:',
  '    try:',
  "        out.append({'ok': True, 'value': tomllib.loads(d)})",
  '    except Exception as e:',
  "        out.append({'ok': False, 'error': str(e)[:300]})",
  "sys.stdout.buffer.write(json.dumps(out, ensure_ascii=True, default=str).encode('ascii'))",
].join('\n');

function findPython() {
  const candidates = process.platform === 'win32' ? [['python'], ['py', '-3'], ['python3']] : [['python3'], ['python']];
  for (const [cmd, ...pre] of candidates) {
    const r = spawnSync(cmd, [...pre, '-I', '-c', 'import sys, tomllib; print(sys.version_info >= (3, 11))'], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 30_000,
    });
    if (r.status === 0 && r.stdout.trim() === 'True') return [cmd, ...pre];
  }
  return null;
}
const PYTHON = findPython();
// CI runners ship Python 3.11+, so a missing oracle there is a failure, not a silent skip.
const ORACLE_SKIP = PYTHON || process.env.GITHUB_ACTIONS === 'true' ? false : 'Python 3.11+ (tomllib) not found';
test('#649 tomllib oracle is available in CI', { skip: process.env.GITHUB_ACTIONS !== 'true' }, () => {
  assert.ok(PYTHON, 'CI must provide Python 3.11+ with tomllib for the TOML oracle');
});

/** @param {string[]} docs */
function tomllibParse(docs) {
  assert.ok(PYTHON, 'Python 3.11+ with tomllib is required');
  const [cmd, ...pre] = PYTHON;
  const r = spawnSync(cmd, [...pre, '-I', '-c', PY_ORACLE], {
    input: Buffer.from(JSON.stringify(docs), 'utf8'),
    shell: false,
    windowsHide: true,
    timeout: 120_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(r.status, 0, `tomllib oracle failed: ${String(r.stderr || r.error || '')}`);
  const out = JSON.parse(r.stdout.toString('ascii'));
  assert.equal(out.length, docs.length);
  return out;
}

// ---------- TOML generator with known values and multiline ground truth ----------
const STR_TOKENS = [
  'a', 'Zz', '0', ' ', 'hello world', '# not a comment', '[mcp_servers.evil]', '[[mcp_servers]]', 'x = 1',
  '"', "'", '\\', '\\n', '\t', 'é', '中文', '🚀', '${HOME}', '%APPDATA%', 'C:\\Users\\dev', '\u0001', '\u007f', '=',
];
// The backslash fixer treats every backslash in a path-prefixed basic string as a path separator (by design),
// so its test draws unrelated strings without Windows path prefixes.
const NO_WIN_PATH_TOKENS = STR_TOKENS.filter((t) => !/^(?:%APPDATA%|C:)/.test(t));
let strTokens = STR_TOKENS;
const randStr = (rng, max = 6) => many(rng, 0, max, () => pick(rng, strTokens)).join('');

function tomlBasic(s) {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\t') out += '\\t';
    else if (c < 0x20 || c === 0x7f) out += `\\u${c.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

/** Multiline content tokens that never form a closing delimiter on their own. */
const ML_TOKENS = ['abc', ' ', '\n', '[mcp_servers.evil]', '# hash', 'x = """', '"', "'", '[[aot]]', 'é', 'key = "v"'];

/**
 * Emit a `"""`/`'''` multiline string. Raw delimiter quotes never run longer than two, so up to two
 * of them may touch the closing delimiter (`"""a""""` -> `a"`); a third is escaped (basic) or dropped (literal).
 * @returns {{ text: string, value: string }}
 */
function tomlMultiline(rng, literal) {
  const q = literal ? "'" : '"';
  let raw = '';
  let value = '';
  let run = 0;
  for (const ch of many(rng, 0, 8, () => pick(rng, ML_TOKENS)).join('')) {
    if (ch === q && run === 2) {
      if (literal) continue;
      raw += '\\"';
      run = 0;
    } else {
      raw += !literal && ch === '\\' ? '\\\\' : ch;
      run = ch === q ? run + 1 : 0;
    }
    value += ch;
  }
  const lead = rng() < 0.5 ? '\n' : '';
  if (!lead && raw.startsWith(q)) {
    raw = `x${raw}`;
    value = `x${value}`;
  }
  // a newline directly after the opening delimiter is trimmed
  if (!lead && value.startsWith('\n')) value = value.slice(1);
  return { text: `${q.repeat(3)}${lead}${raw}${q.repeat(3)}`, value };
}

/**
 * Random value as TOML text plus the value tomllib must return.
 * @returns {{ text: string, value: any }}
 */
function tomlValue(rng, depth = 0) {
  const kind = int(rng, 0, depth > 1 ? 5 : 7);
  if (kind === 0) {
    const n = int(rng, -1000, 100000);
    return { text: String(n), value: n };
  }
  if (kind === 1) {
    const b = rng() < 0.5;
    return { text: String(b), value: b };
  }
  if (kind === 2 || kind === 3) {
    const s = randStr(rng);
    return { text: tomlBasic(s), value: s };
  }
  if (kind === 4) {
    const s = randStr(rng).replace(/['\n\r\u0000-\u0008\u000a-\u001f\u007f]/g, '');
    return { text: `'${s}'`, value: s };
  }
  if (kind === 5) return tomlMultiline(rng, rng() < 0.5);
  if (kind === 6) {
    const items = many(rng, 0, 3, () => tomlValue(rng, depth + 1));
    return { text: `[${items.map((x) => x.text).join(', ')}]`, value: items.map((x) => x.value) };
  }
  const keys = many(rng, 0, 3, (i) => `i${i}`);
  const vals = keys.map(() => tomlValue(rng, depth + 1));
  const text = `{ ${keys.map((k, i) => `${k} = ${vals[i].text}`).join(', ')} }`;
  return { text: keys.length ? text : '{}', value: Object.fromEntries(keys.map((k, i) => [k, vals[i].value])) };
}

/**
 * A key/value block. `inside` flags, per physical line, whether a multiline string is open after it.
 * @returns {{ lines: string[], inside: boolean[], key: string, value: any }}
 */
function tomlKeyValue(rng, key) {
  const v = tomlValue(rng);
  const comment = rng() < 0.3 ? ` # ${pick(rng, ['note', 'has "quotes"', "'''", '"""', '[x]'])}` : '';
  const quotedKey = rng() < 0.2 ? tomlBasic(key) : key;
  const lines = `${quotedKey} = ${v.text}${comment}`.split('\n');
  return { lines, inside: lines.map((_, i) => i < lines.length - 1), key, value: v.value };
}

/**
 * Unrelated config sections (never under `mcp_servers`).
 * @returns {{ sections: Array<{ text: string, inside: boolean[] }>, value: Record<string, any> }}
 */
function unrelatedDoc(rng, uid) {
  const value = {};
  const sections = [];
  const pre = { lines: [], inside: [] };
  for (let i = int(rng, 0, 3) - 1; i >= 0; i--) {
    const kv = tomlKeyValue(rng, `top_${uid}_${i}`);
    pre.lines.push(...kv.lines);
    pre.inside.push(...kv.inside);
    value[kv.key] = kv.value;
  }
  const hasPre = pre.lines.length > 0;
  if (hasPre) sections.push({ text: pre.lines.join('\n'), inside: pre.inside });
  for (let s = 0; s < int(rng, 1, 3); s++) {
    const aot = rng() < 0.3;
    const name = aot ? `aot_${uid}` : `sec_${uid}_${s}`;
    const lines = [aot ? `[[${name}]]` : `[${name}]`];
    const inside = [false];
    const tbl = {};
    for (let k = 0; k < int(rng, 0, 4); k++) {
      if (rng() < 0.15) {
        lines.push(pick(rng, ['# [mcp_servers.ghost]', '', '  # comment "with" quotes']));
        inside.push(false);
        continue;
      }
      const kv = tomlKeyValue(rng, `k${k}`);
      lines.push(...kv.lines);
      inside.push(...kv.inside);
      tbl[kv.key] = kv.value;
    }
    if (aot) (value[name] ||= []).push(tbl);
    else value[name] = tbl;
    sections.push({ text: lines.join('\n'), inside });
  }
  return { sections, value, at: (r) => int(r, hasPre ? 1 : 0, sections.length) };
}

const SAFE_ARG = /^[A-Za-z0-9@/._=-]+$/;
const ARG_TOKENS = ['-y', '@scope/pkg', 'server.js', '--port=8080', 'a b', 'quote"d', 'back\\slash', 'é', '${HOME}', '#x', '[y]'];

function randServer(rng, name) {
  if (rng() < 0.3) {
    const headers = {};
    if (rng() < 0.5) headers.Authorization = 'Bearer ${TOKEN_X}';
    if (rng() < 0.5) headers['X-Trace'] = randStr(rng, 3).replace(/\$\{|\{env:/g, '');
    return normalizeMcpServerDef(name, { type: 'http', url: `https://example.test/${int(rng, 0, 99)}/mcp`, headers });
  }
  const env = {};
  for (let i = 0; i < int(rng, 0, 3); i++) {
    const k = `VAR_${i}`;
    env[k] = rng() < 0.3 ? `\${${k}}` : randStr(rng, 3).replace(/\$\{|\{env:/g, '');
  }
  const args = many(rng, 0, 4, () => pick(rng, ARG_TOKENS)).filter((a) => !a.includes('${'));
  return normalizeMcpServerDef(name, { command: pick(rng, ['npx', 'uvx', 'node', 'C:\\Tools\\srv.exe']), args, env });
}

/** The Codex table that tomllib must read back for a normalized server. */
function expectedCodexEntry(server, preserved = {}) {
  const e = { ...preserved };
  if (server.transport === 'http') {
    e.url = server.url;
    const auth = server.headers?.Authorization;
    if (auth) e.bearer_token_env_var = auth.replace(/^Bearer \$\{(.+)\}$/, '$1');
    const literal = Object.fromEntries(Object.entries(server.headers || {}).filter(([k]) => k !== 'Authorization'));
    if (Object.keys(literal).length) e.http_headers = literal;
  } else {
    e.command = server.command;
    if (server.args.length) e.args = server.args;
    const refs = Object.entries(server.env || {}).filter(([k, v]) => v === `\${${k}}`);
    const lit = Object.entries(server.env || {}).filter(([k, v]) => v !== `\${${k}}`);
    if (refs.length) e.env_vars = refs.map(([k]) => k).sort();
    if (lit.length) e.env = Object.fromEntries(lit);
  }
  return e;
}

const seedsFor = (offset) => Array.from({ length: ITERS }, (_, i) => (SEED + offset + i * 7919) >>> 0);
const withoutKey = (obj, key) => Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key));

// ---------- single-source and zero-divergence ----------

test('#649 TOML/JSONC scanners have one definition and every call site shares it', () => {
  assert.equal(shared.advanceTomlMultilineState, advanceTomlMultilineState);
  assert.equal(shared.stripJsoncComments, stripJsoncComments);
  assert.equal(shared.parseJsoncSafe, parseJsoncSafe);
  assert.equal(ecosystem.stripJsoncComments, stripJsoncComments);
  assert.equal(doctor.stripJsoncComments, stripJsoncComments);
  const defs = /\bfunction\s+(advanceTomlMultilineState|stripJsoncComments|stripJsonComments|parseJsoncSafe|parseJsoncWithSpans)\s*\(/g;
  const regexStrip = '/\\/\\*[\\s\\S]*?\\*\\//';
  const found = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.name.endsWith('.js')) {
        const text = fs.readFileSync(p, 'utf8');
        const rel = path.relative(SRC_DIR, p).replace(/\\/g, '/');
        for (const m of text.matchAll(defs)) found.push(`${rel}:${m[1]}`);
        if (text.includes(regexStrip)) found.push(`${rel}:regex-jsonc-strip`);
      }
    }
  };
  walk(SRC_DIR);
  assert.deepEqual(found.sort(), [
    'parsers/jsonc.js:parseJsoncSafe',
    'parsers/jsonc.js:parseJsoncWithSpans',
    'parsers/jsonc.js:stripJsoncComments',
    'parsers/toml.js:advanceTomlMultilineState',
  ]);
});

test('#649 advanceTomlMultilineState matches generator ground truth on tomllib-valid documents', { skip: ORACLE_SKIP }, () => {
  const docs = [];
  const expects = [];
  for (const seed of seedsFor(1)) {
    const rng = mulberry32(seed);
    const { sections, value } = unrelatedDoc(rng, 'm');
    docs.push(sections.map((s) => s.text).join('\n'));
    expects.push({ seed, value, inside: sections.flatMap((s) => s.inside) });
  }
  const parsed = tomllibParse(docs);
  docs.forEach((doc, d) => {
    const { seed, value, inside } = expects[d];
    assert.ok(parsed[d].ok, `seed ${seed}: generator emitted invalid TOML (${parsed[d].error})\n${doc}`);
    assert.deepEqual(parsed[d].value, value, `seed ${seed}: generator value mismatch\n${doc}`);
    let state = null;
    doc.split('\n').forEach((line, i) => {
      state = advanceTomlMultilineState(line, state);
      assert.equal(state !== null, inside[i], `seed ${seed}: line ${i + 1} ${JSON.stringify(line)}`);
    });
  });
});

test('#649 advanceTomlMultilineState: closing quote runs never reopen a string', () => {
  assert.equal(advanceTomlMultilineState('a = """x""""', null), null);
  assert.equal(advanceTomlMultilineState('x"""""  # "', '"""'), null);
  assert.equal(advanceTomlMultilineState("y'''''", "'''"), null);
  assert.equal(advanceTomlMultilineState('b = """', null), '"""');
  assert.equal(advanceTomlMultilineState('c = "\\"""" # """', null), null);
  assert.equal(advanceTomlMultilineState("d = '''x''' # '''", null), null);
  assert.equal(advanceTomlMultilineState('\\"""', '"""'), '"""');
  assert.equal(advanceTomlMultilineState('a = ["""x"""", """', null), '"""');
  assert.equal(advanceTomlMultilineState("a = ['''x'''', '''", null), "'''");
  const esc = escapeUnescapedWindowsBackslashesInToml("a = '''x''''\nb = \"\"\"y\"\"\"\"\np = \"C:\\tmp\\x\"\n");
  assert.equal(esc.text, "a = '''x''''\nb = \"\"\"y\"\"\"\"\np = \"C:\\\\tmp\\\\x\"\n");
});

// ---------- TOML writers vs tomllib ----------

test('#649 serializeCodexMcpServerBlock round-trips through tomllib', { skip: ORACLE_SKIP }, () => {
  const cases = [];
  for (const seed of seedsFor(2)) {
    const rng = mulberry32(seed);
    const name = pick(rng, ['demo', 'my.srv', 'with space', 'ü-srv', 'a"b', "it's", 'x[y]']);
    const server = randServer(rng, name);
    const ser = serializeCodexMcpServerBlock(server, []);
    assert.ok(ser.ok, `seed ${seed}: ${ser.reason}`);
    cases.push({ seed, server, text: /** @type {string} */ (ser.text) });
  }
  const parsed = tomllibParse(cases.map((c) => c.text));
  cases.forEach(({ seed, server, text }, i) => {
    assert.ok(parsed[i].ok, `seed ${seed}: invalid TOML (${parsed[i].error})\n${text}`);
    assert.deepEqual(parsed[i].value, { mcp_servers: { [server.name]: expectedCodexEntry(server) } }, `seed ${seed}\n${text}`);
  });
});

test('#649 renderMcpTargetContent (Codex) keeps data and unmanaged bytes, and is idempotent', { skip: ORACLE_SKIP }, () => {
  const cases = [];
  for (const seed of seedsFor(3)) {
    const rng = mulberry32(seed);
    const { sections, value, at: insertAt } = unrelatedDoc(rng, 'r');
    const keepName = `keep_${int(rng, 0, 9)}`;
    const keep = [`[mcp_servers.${keepName}]`, 'command = "keep"', `args = ["--x", ${tomlBasic(randStr(rng, 2))}]`].join('\n');
    const servers = many(rng, 1, 3, (i) => randServer(rng, pick(rng, [`s${i}`, `s.${i}`, `s ${i}`])));
    const old = servers
      .filter(() => rng() < 0.5)
      .map((s) => [`[mcp_servers.${tomlBasic(s.name)}]`, 'command = "old"', 'args = ["stale"]', `tool_timeout_sec = ${int(rng, 1, 99)}`].join('\n'));
    const blocks = sections.map((s) => s.text);
    blocks.splice(insertAt(rng), 0, keep, ...old);
    const input = `${blocks.join('\n\n')}\n`;
    const out = renderMcpTargetContent(CODEX, input, servers);
    assert.ok(out.ok, `seed ${seed}: ${out.error}`);
    const again = renderMcpTargetContent(CODEX, out.content, servers);
    assert.equal(again.content, out.content, `seed ${seed}: render is not idempotent`);
    // byte-for-byte preservation of every unmanaged block, in order
    let at = -1;
    for (const block of [...sections.map((s) => s.text), keep]) {
      const idx = /** @type {string} */ (out.content).indexOf(block.replace(/\n+$/, ''), block === keep ? 0 : at + 1);
      assert.ok(idx >= 0, `seed ${seed}: unmanaged block changed\n--- block\n${block}\n--- output\n${out.content}`);
      if (block !== keep) {
        assert.ok(idx > at, `seed ${seed}: unmanaged block order changed`);
        at = idx;
      }
    }
    cases.push({ seed, input, output: /** @type {string} */ (out.content), value, servers, keepName, old });
  }
  const parsed = tomllibParse(cases.flatMap((c) => [c.input, c.output]));
  cases.forEach(({ seed, input, output, value, servers, keepName }, i) => {
    const before = parsed[2 * i];
    const after = parsed[2 * i + 1];
    assert.ok(before.ok, `seed ${seed}: generator emitted invalid TOML (${before.error})\n${input}`);
    assert.ok(after.ok, `seed ${seed}: rendered invalid TOML (${after.error})\n${output}`);
    assert.deepEqual(withoutKey(after.value, 'mcp_servers'), value, `seed ${seed}: unrelated data changed`);
    const mcp = after.value.mcp_servers;
    assert.deepEqual(mcp[keepName], before.value.mcp_servers[keepName], `seed ${seed}: unmanaged server changed`);
    for (const s of servers) {
      const prior = before.value.mcp_servers[s.name];
      const preserved = prior ? { tool_timeout_sec: prior.tool_timeout_sec } : {};
      assert.deepEqual(mcp[s.name], expectedCodexEntry(s, preserved), `seed ${seed}: server ${s.name}\n${output}`);
    }
    assert.deepEqual(Object.keys(mcp).sort(), [keepName, ...servers.map((s) => s.name)].sort(), `seed ${seed}: phantom server`);
  });
});

test('#649 rewriteBareWinMcpInTomlText changes only command/args of the target server', { skip: ORACLE_SKIP }, () => {
  const cases = [];
  for (const seed of seedsFor(4)) {
    const rng = mulberry32(seed);
    const { sections, value, at: insertAt } = unrelatedDoc(rng, 'w');
    const runner = pick(rng, ['npx', 'uvx']);
    const args = many(rng, 0, 3, () => pick(rng, ['-y', '@scope/pkg', 'srv.js', '--port=1'])).filter((a) => SAFE_ARG.test(a));
    const argLines = args.length && rng() < 0.4 ? ['args = [', ...args.map((a) => `  ${tomlBasic(a)},`), ']'] : [`args = [${args.map(tomlBasic).join(', ')}]`];
    const target = ['[mcp_servers.demo]', `command = "${runner}"`, ...argLines, 'tool_timeout_sec = 5'].join('\n');
    const blocks = sections.map((s) => s.text);
    blocks.splice(insertAt(rng), 0, target);
    const input = `${blocks.join('\n')}\n`;
    const res = rewriteBareWinMcpInTomlText(input, { serverName: 'demo', runner });
    assert.ok(res.changed, `seed ${seed}: ${res.error || 'not changed'}\n${input}`);
    const inL = input.split('\n');
    const outL = res.text.split('\n');
    assert.equal(outL.length, inL.length, `seed ${seed}: line count changed`);
    const start = inL.indexOf('[mcp_servers.demo]');
    inL.forEach((l, i) => {
      if (outL[i] === l) return;
      assert.ok(i > start && i <= start + 2, `seed ${seed}: line ${i + 1} outside the managed keys changed`);
    });
    cases.push({ seed, input, output: res.text, value, runner, args });
  }
  const parsed = tomllibParse(cases.flatMap((c) => [c.input, c.output]));
  cases.forEach(({ seed, output, value, runner, args }, i) => {
    assert.ok(parsed[2 * i].ok && parsed[2 * i + 1].ok, `seed ${seed}: ${parsed[2 * i].error || parsed[2 * i + 1].error}\n${output}`);
    assert.deepEqual(withoutKey(parsed[2 * i + 1].value, 'mcp_servers'), value, `seed ${seed}`);
    assert.deepEqual(parsed[2 * i + 1].value.mcp_servers, {
      demo: { command: 'cmd', args: ['/c', runner, ...args], tool_timeout_sec: 5 },
    });
  });
});

test('#649 escapeUnescapedWindowsBackslashesInToml yields the correctly escaped document', { skip: ORACLE_SKIP }, () => {
  const SEGS = ['Users', 'temp', 'new', 'bin', 'b', 'tools x', 'é', 'npm', 'v1.2', 'u0041', 'node_modules'];
  const cases = [];
  for (const seed of seedsFor(5)) {
    const rng = mulberry32(seed);
    strTokens = NO_WIN_PATH_TOKENS;
    const { sections, value } = unrelatedDoc(rng, 'e');
    strTokens = STR_TOKENS;
    const paths = many(rng, 1, 4, () => {
      const root = pick(rng, ['C:', 'd:', '%APPDATA%', '%USERPROFILE%']);
      return `${root}\\${many(rng, 1, 4, () => pick(rng, SEGS)).join('\\')}${rng() < 0.2 ? '\\' : ''}`;
    });
    const style = paths.map(() => ({ ml: rng() < 0.5, comment: rng() < 0.3 ? ' # C:\\x' : '' }));
    const body = (enc) => ['[paths]', ...paths.map((p, k) => `p${k} = ${enc(p, style[k].ml)}${style[k].comment}`)].join('\n');
    const raw = body((p, ml) => (ml ? `"""${p}"""` : `"${p}"`));
    const good = body((p, ml) => (ml ? `"""${p.replace(/\\/g, '\\\\')}"""` : tomlBasic(p)));
    const pre = sections.map((s) => s.text).join('\n');
    const input = `${pre}\n${raw}\n`;
    const res = escapeUnescapedWindowsBackslashesInToml(input);
    assert.equal(res.text, `${pre}\n${good}\n`, `seed ${seed}: escaped document differs from the expected bytes`);
    assert.equal(escapeUnescapedWindowsBackslashesInToml(res.text).changed, false, `seed ${seed}: not idempotent`);
    cases.push({ seed, output: res.text, value, paths });
  }
  const parsed = tomllibParse(cases.map((c) => c.output));
  cases.forEach(({ seed, output, value, paths }, i) => {
    assert.ok(parsed[i].ok, `seed ${seed}: ${parsed[i].error}\n${output}`);
    assert.deepEqual(parsed[i].value, { ...value, paths: Object.fromEntries(paths.map((p, k) => [`p${k}`, p])) }, `seed ${seed}`);
  });
});

// ---------- JSONC: stripper parser vs span parser vs known values ----------

const JSON_STRS = ['', 'a', 'http://x//y', '/* not */', '// nor', 'q"uote', 'back\\slash', '\n', 'é', '🚀', ',}', ',]'];
function jsonValue(rng, depth = 0) {
  const k = int(rng, 0, depth > 2 ? 3 : 5);
  if (k === 0) return int(rng, -50, 5000) / pick(rng, [1, 4]);
  if (k === 1) return pick(rng, [true, false, null]);
  if (k <= 3) return pick(rng, JSON_STRS) + pick(rng, JSON_STRS);
  if (k === 4) return many(rng, 0, 3, () => jsonValue(rng, depth + 1));
  const o = {};
  for (const key of many(rng, 0, 3, () => pick(rng, ['a', 'b', 'mcpServers', '__proto__', 'constructor', '/*k*/', 'x y']))) {
    Object.defineProperty(o, key, { value: jsonValue(rng, depth + 1), enumerable: true, writable: true, configurable: true });
  }
  return o;
}
function jsoncText(rng, v) {
  const gap = () => pick(rng, ['', ' ', '\n  ', ' /* c */ ', ' // line\n', ' // cr\r', '\r\n', '\t/** ** */']);
  if (Array.isArray(v) || (v && typeof v === 'object')) {
    const isArr = Array.isArray(v);
    const parts = isArr ? v.map((x) => jsoncText(rng, x)) : Object.keys(v).map((k) => `${JSON.stringify(k)}${gap()}:${gap()}${jsoncText(rng, v[k])}`);
    const trailing = parts.length && rng() < 0.4 ? `,${gap()}` : '';
    return `${isArr ? '[' : '{'}${gap()}${parts.join(`${gap()},${gap()}`)}${trailing}${isArr ? ']' : '}'}`;
  }
  return JSON.stringify(v);
}
function stripParse(text) {
  const st = stripJsoncComments(text);
  if (!st.ok) return { ok: false, value: null };
  try {
    return { ok: true, value: JSON.parse(st.text) };
  } catch {
    return { ok: false, value: null };
  }
}
function spanParse(text) {
  try {
    return { ok: true, value: jsoncAstToPlain(parseJsoncWithSpans(text)) };
  } catch {
    return { ok: false, value: null };
  }
}

test('#649 JSONC parsers agree with each other and with the generated value', () => {
  for (const seed of seedsFor(6)) {
    const rng = mulberry32(seed);
    const v = jsonValue(rng);
    const text = (rng() < 0.2 ? '\uFEFF' : '') + jsoncText(rng, v) + pick(rng, ['', '\n', ' // end', '/* end */']);
    assert.deepEqual(parseJsoncSafe(text), v, `seed ${seed}: parseJsoncSafe\n${text}`);
    assert.deepEqual(spanParse(text), { ok: true, value: v }, `seed ${seed}: parseJsoncWithSpans\n${text}`);
    const stripped = stripJsoncComments(text);
    const body = text.replace(/^\uFEFF/, '');
    assert.equal(stripped.text.length, body.length, `seed ${seed}: strip changed offsets`);
    assert.deepEqual([...stripped.text].map((c, i) => (c === '\n' ? i : -1)).filter((i) => i >= 0), [...body].map((c, i) => (c === '\n' ? i : -1)).filter((i) => i >= 0));
    // mutation fuzz: both parsers must accept/reject the same corrupted text and agree on the value
    for (let m = 0; m < 4; m++) {
      const at = int(rng, 0, text.length);
      const bad = text.slice(0, at) + pick(rng, [',', '/', '*', '"', '}', ']', '', '\r', ',,']) + text.slice(at + int(rng, 0, 2));
      assert.deepEqual(spanParse(bad), stripParse(bad), `seed ${seed}.${m}: parsers diverge\n${JSON.stringify(bad)}`);
    }
  }
});
