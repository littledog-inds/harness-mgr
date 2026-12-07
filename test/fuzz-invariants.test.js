import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  visibleLength,
  truncateVisible,
  wrapText,
  sliceVisible,
  dimBackdropLine,
  compositeCenteredOverlay,
  sanitizeText,
  padRight,
  stripAnsi,
  formatOscTitle,
  formatOsc8Link,
  setColorEnabled,
  isColorEnabled,
} from '../src/ansi.js';
import {
  stripJsoncComments,
  validateTomlSyntax,
  validateYamlSyntax,
  validateConfigSyntax,
} from '../src/doctor.js';

/**
 * Deterministic 32-bit seeded PRNG (Mulberry32) — zero external dependencies,
 * reproducible across all Node versions and OSes.
 */
function mulberry32(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick(rng, list) {
  return list[Math.floor(rng() * list.length)];
}

const ANSI_TOKENS = [
  // Plain ASCII & punctuation
  'a', 'Z', '0', ' ', '  ', 'hello', 'world', 'foo-bar_baz', '...', '/', ':',
  // Combining marks & zero-width joiners/spaces
  'e\u0301', 'a\u0308\u0302', 'o\u0327\u0301', '\u0301', '\u0308', '\u200b', '\u200d', '\ufeff',
  // ZWJ emojis, VS16/VS15, keycaps, regional indicator flags
  '👩‍💻', '👨‍👩‍👧‍👦', '🏳️‍🌈', '❤️‍🔥', '⚙️', '©\ufe0e', '1️⃣', '#️⃣', '🇺🇸', '🇯🇵', '🚀', '✨',
  // CJK wide chars, Hangul syllables & Jamo, fullwidth forms
  '中', '文', '日本語', '한글', '\u1100\u1161\u11a8', 'Ａ', 'Ｂ', '全角文字',
  // BMP Nerd Font Private Use Area glyphs (1-cell)
  '\uf489', '\uf058', '\uf071',
  // Whitespace & line breaks
  '\t', '\r', '\n', '\r\n',
  // Valid ANSI SGR & OSC-8 sequences
  '\x1b[0m', '\x1b[1;31m', '\x1b[38;2;224;108;117m', '\x1b[48;2;14;16;22m', '\x1b[2m', '\x1b[7m',
  '\x1b]8;;https://example.com/docs\x07link\x1b]8;;\x07',
  '\x1b]8;;https://example.com/st\x1b\\st-link\x1b]8;;\x1b\\',
  '\x1b]0;window-title\x07',
  // Malformed / truncated CSI, OSC, and bare ESC sequences
  '\x1b', '\x1b[', '\x1b[999;', '\x1b[?25l', '\x1b[38;2;', '\x1b]8;;unterminated', '\x1b]0;no-bel',
  // C0 & C1 control characters
  '\x00', '\x07', '\x08', '\x0b', '\x0c', '\x1f', '\x7f', '\x80', '\x9b',
];

function generateAdversarialAnsiString(rng, maxTokens = 28) {
  const count = randInt(rng, 0, maxTokens);
  let out = '';
  for (let i = 0; i < count; i++) {
    out += pick(rng, ANSI_TOKENS);
  }
  return out;
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. Seeded fuzz / property invariants for src/ansi.js
// ═════════════════════════════════════════════════════════════════════════════

test('fuzz ansi: visibleLength, truncateVisible, padRight, wrapText, sliceVisible, dimBackdropLine invariants (250 seeded inputs)', () => {
  const rng = mulberry32(0x20261206);
  const prevColor = isColorEnabled();
  const widths = [0, -3, 1, 2, 3, 4, 5, 8, 12, 20, 40, 80, 120, 200];

  try {
    for (let i = 0; i < 250; i++) {
      // Alternate color enabled / disabled to cover both truecolor and NO_COLOR paths
      setColorEnabled(i % 2 === 0);
      const input = generateAdversarialAnsiString(rng, 32);
      const w = i < widths.length ? widths[i] : randInt(rng, 0, 200);
      const expectedW = Math.max(0, w);

      // visibleLength: never throws, always a non-negative safe integer
      const len = visibleLength(input);
      assert.ok(Number.isSafeInteger(len) && len >= 0, `case ${i}: invalid visibleLength ${len}`);

      // truncateVisible: never throws, result fits within maxWidth
      const truncated = truncateVisible(input, w);
      assert.equal(typeof truncated, 'string');
      const truncLen = visibleLength(truncated);
      assert.ok(
        truncLen <= expectedW,
        `case ${i}: truncateVisible width ${truncLen} > ${expectedW} (w=${w})`
      );

      // padRight: exact display width for w > 0, empty for w <= 0
      const padded = padRight(input, w);
      assert.equal(
        visibleLength(padded),
        expectedW,
        `case ${i}: padRight width mismatch (expected ${expectedW})`
      );

      // wrapText: non-empty string array, every line fits within maxWidth
      const wrapped = wrapText(input, w);
      assert.ok(Array.isArray(wrapped) && wrapped.length >= 1, `case ${i}: wrapText must return non-empty array`);
      for (let li = 0; li < wrapped.length; li++) {
        const lineW = visibleLength(wrapped[li]);
        assert.ok(
          lineW <= expectedW,
          `case ${i} line ${li}: wrapText width ${lineW} > ${expectedW}`
        );
      }

      // sliceVisible: exact padded width, bounded unpadded plain width
      const startCol = randInt(rng, 0, Math.max(0, Math.min(len + 4, 40)));
      const span = randInt(rng, 0, Math.max(0, Math.min(expectedW, 60)));
      const endCol = startCol + span;

      const slicedPadded = sliceVisible(input, startCol, endCol, { pad: true });
      assert.equal(
        visibleLength(slicedPadded),
        span,
        `case ${i}: sliceVisible padded width mismatch (expected ${span})`
      );

      const slicedPlain = sliceVisible(input, startCol, endCol, { pad: false, plain: true });
      assert.ok(
        visibleLength(slicedPlain) <= span,
        `case ${i}: sliceVisible unpadded plain width > ${span}`
      );
      assert.equal(stripAnsi(slicedPlain), slicedPlain, `case ${i}: sliceVisible plain must contain no ANSI`);

      // dimBackdropLine: exact width
      const dimmed = dimBackdropLine(input, w);
      assert.equal(
        visibleLength(dimmed),
        expectedW,
        `case ${i}: dimBackdropLine width mismatch (expected ${expectedW})`
      );
    }
  } finally {
    setColorEnabled(prevColor);
  }
});

test('fuzz ansi: sanitizeText, formatOscTitle, and formatOsc8Link strip escapes and control chars (250 seeded inputs)', () => {
  const rng = mulberry32(0x20261207);

  for (let i = 0; i < 250; i++) {
    const input = generateAdversarialAnsiString(rng, 30);

    const sanitized = sanitizeText(input);
    assert.equal(typeof sanitized, 'string');
    assert.equal(sanitized.includes('\x1b'), false, `case ${i}: sanitizeText left ESC byte`);
    assert.equal(sanitized.includes('\t'), false, `case ${i}: sanitizeText left raw tab`);
    assert.equal(
      /[\x00-\x08\x0b-\x1f\x7f]/.test(sanitized),
      false,
      `case ${i}: sanitizeText left C0/DEL control character`
    );

    const oscTitle = formatOscTitle(input, { enabled: true });
    assert.ok(oscTitle.startsWith('\x1b]0;') && oscTitle.endsWith('\x07'), `case ${i}: invalid OSC title framing`);
    const titlePayload = oscTitle.slice(4, -1);
    assert.equal(
      /[\x00-\x1f\x7f-\x9f]/.test(titlePayload),
      false,
      `case ${i}: formatOscTitle payload leaked C0/C1 control char`
    );

    const oscLink = formatOsc8Link(input, 'https://example.com/path', { enabled: true });
    assert.ok(oscLink.startsWith('\x1b]8;;https://example.com/path\x07') && oscLink.endsWith('\x1b]8;;\x07'));
    const linkLabel = oscLink.slice('\x1b]8;;https://example.com/path\x07'.length, -'\x1b]8;;\x07'.length);
    assert.equal(
      /[\x00-\x1f\x7f-\x9f]/.test(linkLabel),
      false,
      `case ${i}: formatOsc8Link label leaked C0/C1 control char`
    );
  }
});

test('fuzz ansi: compositeCenteredOverlay preserves exact row count and row width (120 seeded frames)', () => {
  const rng = mulberry32(0x20261208);
  const prevColor = isColorEnabled();

  try {
    for (let i = 0; i < 120; i++) {
      setColorEnabled(i % 2 === 0);
      const width = i < 4 ? i : randInt(rng, 1, 120);
      const height = i < 4 ? i : randInt(rng, 1, 35);
      const bgCount = randInt(rng, 0, height + 3);
      const modalCount = randInt(rng, 0, height + 4);

      const bgLines = Array.from({ length: bgCount }, () => generateAdversarialAnsiString(rng, 18));
      const modalLines = Array.from({ length: modalCount }, () => generateAdversarialAnsiString(rng, 14));

      const frame = compositeCenteredOverlay(bgLines, modalLines, width, height, {
        shadow: i % 3 !== 0,
      });

      assert.equal(frame.length, height, `frame ${i}: row count mismatch (expected ${height})`);
      for (let r = 0; r < frame.length; r++) {
        assert.equal(
          visibleLength(frame[r]),
          width,
          `frame ${i} row ${r}: width ${visibleLength(frame[r])} !== ${width}`
        );
      }
    }

    // Lone unpaired regional indicators separated by zero-width marks must never throw or overflow width
    const loneRiCases = [
      '\u{1F1FA}\u200b\u{1F1FA}',
      '\u{1F1FA}\r\n\u{1F1F8}\x1b[31m\u{1F1FA}\x1b[0m',
      '\u{1F1FA}\u0301\u{1F1FA}\u200d\u{1F1FA}',
    ];
    for (const s of loneRiCases) {
      for (const w of [0, 1, 2, 5, 20]) {
        assert.ok(visibleLength(truncateVisible(s, w)) <= w);
        assert.equal(visibleLength(padRight(s, w)), w);
        for (const line of wrapText(s, w)) assert.ok(visibleLength(line) <= w);
        assert.ok(visibleLength(dimBackdropLine(s, w)) <= w);
        const ov = compositeCenteredOverlay([s, s], [s], w, 3);
        assert.equal(ov.length, 3);
        for (const row of ov) assert.ok(visibleLength(row) <= w);
      }
    }
  } finally {
    setColorEnabled(prevColor);
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. Seeded fuzz / property invariants for src/doctor.js config parsers
// ═════════════════════════════════════════════════════════════════════════════

const JSONC_TOKENS = [
  '{', '}', '[', ']', ':', ',', '"key"', '"val\\"', '"//not-comment"', '"/*also-str*/"',
  'true', 'false', 'null', '0', '-42.5', '1e9',
  '// line comment\n', '/* block\ncomment */', '/* unterminated',
  '\n', '\r\n', '  ', '\t', '\uFEFF',
  '"中文🚀"', '"e\u0301"', '\x00', '\x07', '\x1b[31m', '\x7f', '\x9b',
  '\\', '"', ',,', ',}', ',]', 'NaN', 'undefined',
];

const TOML_TOKENS = [
  '[section]\n', '[[array.table]]\n', '["quoted.key"]\n', '[bad\n', '[[unclosed]\n',
  'key = ', '"quoted" = ', "'lit' = ", 'a.b.c = ', '= ',
  '"hello\\""', "'literal'", '"""multi\nline"""', "'''lit\nmulti'''", '"""unterminated',
  'true', 'false', '42', '0xdead_beef', '3.14e-2', 'inf', '-nan', '2026-12-06T12:00:00Z',
  '[', ']', '{', '}', ',', ' # comment\n', '\n', '\r\n', '  ', '\t', '\uFEFF',
  '中文', '🚀', '\x00', '\x1b[0m', '\x7f', '\x9b', 'bare_bad_value',
];

const YAML_TOKENS = [
  'key: value\n', 'nested:\n', '  child: "quoted"\n', "  single: 'it''s'\n",
  '- item\n', '- - nested-seq\n', '- key: val\n', '---\n', '...\n',
  'block: |\n  line1\n  line2\n', 'folded: >-\n  para\n',
  '&anchor ', '!tag ', '# comment\n',
  '[', ']', '{', '}', ',', ': ', '"', "'", '\\',
  '\n', '\r\n', '  ', '    ', '\t', '\uFEFF',
  '中文: 日本語\n', 'emoji: 👩‍💻\n', '\x00', '\x07', '\x1b[31m', '\x7f', '\x9b',
];

function generateParserInput(rng, tokens, maxTokens = 40) {
  const count = randInt(rng, 0, maxTokens);
  let out = '';
  for (let i = 0; i < count; i++) {
    out += pick(rng, tokens);
  }
  return out;
}

function assertStructuredValidationResult(res, label) {
  assert.ok(res && typeof res === 'object', `${label}: result must be an object`);
  assert.equal(typeof res.valid, 'boolean', `${label}: res.valid must be boolean`);
  assert.ok(
    res.errorLine === null || (Number.isInteger(res.errorLine) && res.errorLine >= 1),
    `${label}: invalid errorLine ${String(res.errorLine)}`
  );
  assert.ok(
    res.errorMessage === null || typeof res.errorMessage === 'string',
    `${label}: invalid errorMessage ${typeof res.errorMessage}`
  );
  if (res.valid) {
    assert.equal(res.errorLine, null, `${label}: valid result must have null errorLine`);
    assert.equal(res.errorMessage, null, `${label}: valid result must have null errorMessage`);
  } else {
    assert.ok(
      typeof res.errorMessage === 'string' && res.errorMessage.length > 0,
      `${label}: invalid result must include non-empty errorMessage`
    );
  }
}

test('fuzz doctor: JSONC stripper + TOML + YAML syntax validators never throw, stay linear-time, and return structured results (540 seeded inputs)', () => {
  const rng = mulberry32(0x20261209);
  const startedAt = Date.now();

  // 180 seeded JSONC inputs + deeply nested pathological cases
  for (let i = 0; i < 180; i++) {
    const input =
      i === 0
        ? '['.repeat(500) + ']'.repeat(500)
        : i === 1
          ? '{"a":'.repeat(400) + '1' + '}'.repeat(400)
          : i === 2
            ? '/* ' + 'x'.repeat(16_384)
            : i === 3
              ? '// ' + 'y'.repeat(16_384) + '\n{"ok": true,}'
              : generateParserInput(rng, JSONC_TOKENS, 45);

    const stripped = stripJsoncComments(input);
    assert.ok(stripped && typeof stripped === 'object', `jsonc[${i}]: expected object`);
    assert.equal(typeof stripped.ok, 'boolean', `jsonc[${i}]: expected boolean ok`);
    assert.equal(typeof stripped.text, 'string', `jsonc[${i}]: expected string text`);
    assert.ok(
      stripped.errorLine === null || (Number.isInteger(stripped.errorLine) && stripped.errorLine >= 1),
      `jsonc[${i}]: invalid errorLine`
    );
    assert.ok(
      stripped.errorMessage === null || typeof stripped.errorMessage === 'string',
      `jsonc[${i}]: invalid errorMessage`
    );
  }

  // 180 seeded TOML inputs + deeply nested inline arrays/tables
  for (let i = 0; i < 180; i++) {
    const input =
      i === 0
        ? 'a = ' + '['.repeat(500) + '1' + ']'.repeat(500)
        : i === 1
          ? 'a = ' + '{ k = '.repeat(300) + '1' + ' }'.repeat(300)
          : i === 2
            ? 'k = """' + 'a'.repeat(16_384)
            : i === 3
              ? '[sec]\n'.repeat(400) + 'bad = SECRET_CANARY_99999'
              : generateParserInput(rng, TOML_TOKENS, 45);

    const res = validateTomlSyntax(input);
    assertStructuredValidationResult(res, `toml[${i}]`);
    if (i === 3) {
      assert.equal(res.valid, false);
      assert.equal(res.errorMessage.includes('SECRET_CANARY_99999'), false);
    }
  }

  // 180 seeded YAML inputs + deeply nested sequences/flow structures
  for (let i = 0; i < 180; i++) {
    const input =
      i === 0
        ? 'a: ' + '['.repeat(500) + '1' + ']'.repeat(500)
        : i === 1
          ? Array.from({ length: 400 }, (_, d) => `${'  '.repeat(Math.min(d, 40))}k${d}:`).join('\n')
          : i === 2
            ? '- '.repeat(300) + 'leaf'
            : i === 3
              ? 'token: "unterminated_SECRET_CANARY_88888'
              : generateParserInput(rng, YAML_TOKENS, 45);

    const res = validateYamlSyntax(input);
    assertStructuredValidationResult(res, `yaml[${i}]`);
    if (i === 3) {
      assert.equal(res.valid, false);
      assert.equal(res.errorMessage.includes('SECRET_CANARY_88888'), false);
    }
  }

  const elapsedMs = Date.now() - startedAt;
  // Generous ceiling catches catastrophic backtracking / exponential ReDoS while tolerating V8 coverage + CI load
  assert.ok(elapsedMs < 15000, `Expected 540 parser fuzz inputs to complete within linear budget (<15000ms), took ${elapsedMs}ms`);
});

test('fuzz doctor: validateConfigSyntax end-to-end across JSON, JSONC, TOML, and YAML files (64 seeded files)', (t) => {
  const rng = mulberry32(0x2026120a);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fuzz-doctor-'));
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const formats = [
    { format: 'json', ext: '.json', tokens: JSONC_TOKENS },
    { format: 'jsonc', ext: '.jsonc', tokens: JSONC_TOKENS },
    { format: 'toml', ext: '.toml', tokens: TOML_TOKENS },
    { format: 'yaml', ext: '.yaml', tokens: YAML_TOKENS },
  ];

  const targets = [];
  for (let i = 0; i < 64; i++) {
    const spec = formats[i % formats.length];
    const filePath = path.join(tmpDir, `cfg-${i}${spec.ext}`);
    const content =
      i < 4
        ? `{"secret": "CANARY_SECRET_${i}", broken`
        : generateParserInput(rng, spec.tokens, 35);
    fs.writeFileSync(filePath, content, 'utf8');
    targets.push({ filePath, harness: 'fuzz-harness', format: spec.format });
  }

  const startedAt = Date.now();
  const results = validateConfigSyntax({ files: targets });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(results.length, targets.length);
  // Generous ceiling catches catastrophic backtracking while tolerating Windows Defender / V8 coverage I/O spikes
  assert.ok(elapsedMs < 15000, `Expected validateConfigSyntax fuzz batch <15000ms, took ${elapsedMs}ms`);

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    assert.ok(r.status === 'valid' || r.status === 'invalid', `file ${i}: unexpected status ${r.status}`);
    assertStructuredValidationResult(r, `validateConfigSyntax[${i}]`);
    if (r.errorMessage) {
      assert.equal(r.errorMessage.includes('CANARY_SECRET_'), false, `file ${i}: leaked raw secret value`);
    }
  }
});
