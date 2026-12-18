import { STATUS_VOCAB } from '../../src/status-vocab.js';
import { tokenizeJs } from './js-tokenize.mjs';

const PRIMITIVES = new Set(['render.js', 'ansi.js', 'lifecycle-controller.js', 'about-logo.js']);

// Match SGR, including open template fragments, without flagging input CSI keys or bracketed paste.
const SGR = /(?:\x1b\[|\x9b)[0-9:;]*(?:m|$)/;
const BOX_DRAWING = /[\u2500-\u257f]/;

/** Check decoded literals, excluding comments and regexes used to parse terminal input. */
export function checkTuiStyle(relativePath, source) {
  const file = relativePath.replaceAll('\\', '/');
  if (!file.startsWith('src/tui/') || PRIMITIVES.has(file.slice('src/tui/'.length))) return [];
  const errors = [];
  function check(text, line) {
    if (SGR.test(text) || BOX_DRAWING.test(text)) {
      errors.push(`${file}:${line}: docs/tui-style-guide.md §3 Semantic Color Tokens: use theme.*, BOX or getUiGlyphs() instead of raw ANSI or box drawing`);
    }
  }
  const tokens = tokenizeJs(source, { onTemplateText: check });
  for (const [i, token] of tokens.entries()) {
    if (token.type === 'string') check(token.value, token.line);
    if (token.type !== 'ident') continue;
    const at = (offset) => tokens[i + offset]?.value;
    const badgeKey = tokens[i + 2];
    const literal = badgeKey?.type === 'string' ? badgeKey.value : badgeKey?.type === 'template' ? badgeKey.body : undefined;
    const unknownKey = token.value === 'statusBadge' && at(1) === '(' && [')', ','].includes(at(3)) &&
      literal !== undefined && !Object.hasOwn(STATUS_VOCAB, literal);
    // Inventory columns and inspector status rows must use the same formatter.
    // WSL's pathStatus reports PATH diagnostics, not an inventory state.
    const column = token.value === 'stCol' && at(1) === '=';
    const inspector = file === 'src/tui/render-panels.js' && token.value === 'kvRow' && at(2) === 'Status' && at(4) !== 'pathStatus';
    const start = column && at(2) !== 'padCol' ? 2 : 4;
    if (unknownKey || ((column || inspector) && (at(start) !== 'statusBadge' || at(start + 1) !== '('))) {
      errors.push(`${file}:${token.line}: docs/tui-style-guide.md §4 Canonical Status & Label Vocabulary: use statusBadge() with a STATUS_VOCAB key`);
    }
  }
  return errors;
}
