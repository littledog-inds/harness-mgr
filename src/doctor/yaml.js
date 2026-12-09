// Doctor submodule: yaml.js

function scanYamlQuotedUntilClose(str, quote, startIdx = 0) {
  let i = startIdx;
  while (i < str.length) {
    if (quote === '"' && str[i] === '\\') {
      i += i + 1 < str.length ? 2 : 1;
      continue;
    }
    if (quote === "'" && str[i] === "'" && str[i + 1] === "'") {
      i += 2;
      continue;
    }
    if (str[i] === quote) {
      return { closed: true, endIdx: i + 1 };
    }
    i++;
  }
  return { closed: false, endIdx: str.length };
}

function checkYamlQuotedScalar(fragment, lineNum) {
  const s = fragment.trim();
  if (!s) return { ok: true, openedQuote: null };
  if (s[0] !== '"' && s[0] !== "'") return { ok: true, openedQuote: null };

  const quote = s[0];
  const scan = scanYamlQuotedUntilClose(s, quote, 1);
  if (scan.closed) {
    const rest = s.slice(scan.endIdx).trim();
    if (!rest || rest.startsWith('#')) return { ok: true, openedQuote: null };
    return { ok: false, errorLine: lineNum, errorMessage: 'Unexpected characters after closing quote' };
  }
  return { ok: true, openedQuote: quote };
}

function scanYamlFlow(fragment, lineNum, flowStack) {
  let i = 0;
  let quote = null;
  while (i < fragment.length) {
    const ch = fragment[i];
    if (quote) {
      if (quote === '"' && ch === '\\') {
        i += i + 1 < fragment.length ? 2 : 1;
        continue;
      }
      if (quote === "'" && ch === "'" && fragment[i + 1] === "'") {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(fragment[i - 1]))) {
      break;
    }
    if ((ch === '"' || ch === "'") && (i === 0 || /[\s[{,:]/.test(fragment[i - 1]))) {
      quote = ch;
      i++;
      continue;
    }
    if (ch === '[' || ch === '{') {
      flowStack.push({ ch, line: lineNum });
    } else if (ch === ']' || ch === '}') {
      const expected = ch === ']' ? '[' : '{';
      if (flowStack.length === 0 || flowStack[flowStack.length - 1].ch !== expected) {
        return {
          ok: false,
          errorLine: lineNum,
          errorMessage: ch === ']' ? 'Unexpected closing bracket ]' : 'Unexpected closing brace }',
        };
      }
      flowStack.pop();
    }
    i++;
  }
  if (quote) {
    if (flowStack.length > 0) {
      return { ok: true, openedQuote: quote };
    }
    return { ok: false, errorLine: lineNum, errorMessage: 'Unterminated quoted string' };
  }
  return { ok: true, openedQuote: null };
}

function findYamlMappingColon(str) {
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < str.length) {
        i++;
        continue;
      }
      if (quote === "'" && ch === "'" && str[i + 1] === "'") {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if ((ch === '"' || ch === "'") && i === 0) {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(str[i - 1]))) return -1;
    if (ch === ':' && (i + 1 === str.length || /\s/.test(str[i + 1]))) {
      return i;
    }
  }
  return quote ? -2 : -1;
}

const YAML_BLOCK_SCALAR_RE = /^[|>](?:[+-]\d?|\d[+-]?)?(?:\s+#.*)?$/;
const YAML_NODE_PROP_ONLY_RE = /^(?:&[^\s,[\]{}]+|![^\s,[\]{}]*)(?:\s+(?:&[^\s,[\]{}]+|![^\s,[\]{}]*))?(?:\s+#.*)?$/;

/**
 * Lightweight zero-dep YAML syntax validator.
 * Rejects tab indentation, unbalanced quotes, unbalanced/mismatched flow brackets,
 * invalid nesting under inline scalar values, and malformed mapping/list lines without printing raw values.
 */
export function validateYamlSyntax(text) {
  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const flowStack = [];
  let blockScalarIndent = null;
  let openQuote = null; // { quote: '"' | "'", startLine: number, minIndent: number, inFlow: boolean }
  const parentStack = []; // { indent: number, kind: 'mapping' | 'sequence' | 'flow', hasValue: boolean, canContinuePlain: boolean }

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNum = idx + 1;
    const raw = lines[idx];
    const trimmed = raw.trim();

    if (!trimmed) continue;

    // Leading whitespace check
    const indentMatch = raw.match(/^([ \t]*)/);
    const leadingWs = indentMatch ? indentMatch[1] : '';

    if (blockScalarIndent !== null) {
      const spaceCount = leadingWs.replace(/\t/g, '  ').length;
      if (spaceCount > blockScalarIndent) {
        continue;
      }
      blockScalarIndent = null;
    }

    if (leadingWs.includes('\t')) {
      return {
        valid: false,
        errorLine: lineNum,
        errorMessage: 'Tab character used for indentation (YAML requires spaces)',
      };
    }

    const indent = leadingWs.length;

    // Continue an active multiline quoted scalar across indented continuation lines
    if (openQuote !== null) {
      if (!openQuote.inFlow && indent <= openQuote.minIndent) {
        return {
          valid: false,
          errorLine: openQuote.startLine,
          errorMessage: 'Unterminated quoted string',
        };
      }
      const scan = scanYamlQuotedUntilClose(trimmed, openQuote.quote, 0);
      if (!scan.closed) {
        continue;
      }
      const wasInFlow = openQuote.inFlow;
      openQuote = null;
      const rest = trimmed.slice(scan.endIdx).trim();
      if (wasInFlow) {
        if (rest) {
          const flowRes = scanYamlFlow(rest, lineNum, flowStack);
          if (!flowRes.ok) {
            return { valid: false, errorLine: flowRes.errorLine, errorMessage: flowRes.errorMessage };
          }
          if (flowRes.openedQuote) {
            openQuote = { quote: flowRes.openedQuote, startLine: lineNum, minIndent: -1, inFlow: true };
          }
        }
      } else {
        if (rest && !rest.startsWith('#')) {
          return {
            valid: false,
            errorLine: lineNum,
            errorMessage: 'Unexpected characters after closing quote',
          };
        }
      }
      continue;
    }

    if (trimmed.startsWith('#')) {
      if (parentStack.length > 0) {
        parentStack[parentStack.length - 1].canContinuePlain = false;
      }
      continue;
    }
    if (trimmed === '---' || trimmed === '...') {
      parentStack.length = 0;
      continue;
    }

    if (flowStack.length > 0) {
      const flowRes = scanYamlFlow(trimmed, lineNum, flowStack);
      if (!flowRes.ok) {
        return { valid: false, errorLine: flowRes.errorLine, errorMessage: flowRes.errorMessage };
      }
      if (flowRes.openedQuote) {
        openQuote = { quote: flowRes.openedQuote, startLine: lineNum, minIndent: -1, inFlow: true };
      }
      continue;
    }

    // Sequence item: `-` or `- ...`
    if (trimmed === '-' || /^-\s+/.test(trimmed)) {
      while (parentStack.length > 0 && parentStack[parentStack.length - 1].indent > indent) {
        parentStack.pop();
      }
      while (
        parentStack.length > 0 &&
        parentStack[parentStack.length - 1].indent === indent &&
        parentStack[parentStack.length - 1].kind === 'sequence'
      ) {
        parentStack.pop();
      }
      const parent = parentStack.length > 0 ? parentStack[parentStack.length - 1] : null;
      if (parent && parent.hasValue) {
        // In YAML block context, a more-indented line starting with `-` / `- ` after a plain scalar
        // is a folded plain-scalar continuation (e.g. `description: first\n  - second`),
        // unless it contains a mapping `: ` indicator.
        if (parent.canContinuePlain && indent > parent.indent) {
          const contColonIdx = findYamlMappingColon(trimmed);
          if (contColonIdx === -1) {
            continue;
          }
          return {
            valid: false,
            errorLine: lineNum,
            errorMessage: 'Unexpected indented mapping under scalar value',
          };
        }
        return {
          valid: false,
          errorLine: lineNum,
          errorMessage: 'Unexpected sequence item under scalar value',
        };
      }

      let curIndent = indent;
      let rest = raw.slice(indent);
      while (rest === '-' || /^-\s+/.test(rest)) {
        const dashMatch = rest.match(/^(-\s+)/);
        if (!dashMatch) {
          parentStack.push({ indent: curIndent, kind: 'sequence', hasValue: false, canContinuePlain: false });
          break;
        }
        const after = rest.slice(dashMatch[1].length);
        const afterTrimmed = after.trim();
        if (!afterTrimmed || afterTrimmed.startsWith('#') || YAML_NODE_PROP_ONLY_RE.test(afterTrimmed)) {
          parentStack.push({ indent: curIndent, kind: 'sequence', hasValue: false, canContinuePlain: false });
          break;
        }
        if (afterTrimmed === '-' || /^-\s+/.test(afterTrimmed)) {
          parentStack.push({ indent: curIndent, kind: 'sequence', hasValue: false, canContinuePlain: false });
          curIndent += dashMatch[1].length;
          rest = after;
          continue;
        }
        const itemIndent = curIndent + dashMatch[1].length;
        if (YAML_BLOCK_SCALAR_RE.test(afterTrimmed)) {
          parentStack.push({ indent: curIndent, kind: 'sequence', hasValue: true, canContinuePlain: false });
          blockScalarIndent = curIndent;
          break;
        }
        if (afterTrimmed.startsWith('[') || afterTrimmed.startsWith('{')) {
          parentStack.push({ indent: curIndent, kind: 'sequence', hasValue: true, canContinuePlain: false });
          const flowRes = scanYamlFlow(afterTrimmed, lineNum, flowStack);
          if (!flowRes.ok) return { valid: false, errorLine: flowRes.errorLine, errorMessage: flowRes.errorMessage };
          if (flowRes.openedQuote) {
            openQuote = { quote: flowRes.openedQuote, startLine: lineNum, minIndent: -1, inFlow: true };
          }
          break;
        }
        const colonIdx = findYamlMappingColon(afterTrimmed);
        if (colonIdx === 0) {
          return { valid: false, errorLine: lineNum, errorMessage: 'Empty mapping key before :' };
        }
        if (colonIdx > 0) {
          const val = afterTrimmed.slice(colonIdx + 1).trim();
          const valCheck = validateYamlValuePart(val, lineNum, itemIndent, flowStack);
          if (!valCheck.ok) return valCheck;
          parentStack.push({ indent: curIndent, kind: 'sequence', hasValue: false, canContinuePlain: false });
          parentStack.push({
            indent: itemIndent,
            kind: 'mapping',
            hasValue: valCheck.hasInlineValue,
            canContinuePlain: valCheck.isPlainScalar,
          });
          if (valCheck.startsBlockScalar) blockScalarIndent = itemIndent;
          if (valCheck.openedQuote) {
            openQuote = {
              quote: valCheck.openedQuote,
              startLine: lineNum,
              minIndent: valCheck.inFlow ? -1 : itemIndent,
              inFlow: Boolean(valCheck.inFlow),
            };
          }
          break;
        }
        const qCheck = checkYamlQuotedScalar(afterTrimmed, lineNum);
        if (!qCheck.ok) return { valid: false, errorLine: qCheck.errorLine, errorMessage: qCheck.errorMessage };
        const isQuoted = afterTrimmed[0] === '"' || afterTrimmed[0] === "'";
        parentStack.push({
          indent: curIndent,
          kind: 'sequence',
          hasValue: true,
          canContinuePlain: !isQuoted,
        });
        if (qCheck.openedQuote) {
          openQuote = { quote: qCheck.openedQuote, startLine: lineNum, minIndent: curIndent, inFlow: false };
        }
        break;
      }
      continue;
    }

    // Flow collection (`[...]` or `{...}`)
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      while (parentStack.length > 0 && parentStack[parentStack.length - 1].indent > indent) {
        parentStack.pop();
      }
      const parent = parentStack.length > 0 ? parentStack[parentStack.length - 1] : null;
      if (parent && parent.hasValue) {
        if (parent.canContinuePlain && indent > parent.indent) {
          if (findYamlMappingColon(trimmed) === -1) {
            continue;
          }
          return {
            valid: false,
            errorLine: lineNum,
            errorMessage: 'Unexpected indented mapping under scalar value',
          };
        }
        return {
          valid: false,
          errorLine: lineNum,
          errorMessage: 'Unexpected flow collection under scalar value',
        };
      }
      parentStack.push({ indent, kind: 'flow', hasValue: true, canContinuePlain: false });
      const flowRes = scanYamlFlow(trimmed, lineNum, flowStack);
      if (!flowRes.ok) return { valid: false, errorLine: flowRes.errorLine, errorMessage: flowRes.errorMessage };
      if (flowRes.openedQuote) {
        openQuote = { quote: flowRes.openedQuote, startLine: lineNum, minIndent: -1, inFlow: true };
      }
      continue;
    }

    // Mapping entry: `key: value` or `key:`
    const colonIdx = findYamlMappingColon(trimmed);
    if (colonIdx === -2) {
      return { valid: false, errorLine: lineNum, errorMessage: 'Unterminated quoted key' };
    }
    if (colonIdx === 0) {
      return { valid: false, errorLine: lineNum, errorMessage: 'Empty mapping key before :' };
    }
    if (colonIdx > 0) {
      while (parentStack.length > 0 && parentStack[parentStack.length - 1].indent >= indent) {
        parentStack.pop();
      }
      const parent = parentStack.length > 0 ? parentStack[parentStack.length - 1] : null;
      if (parent && parent.hasValue) {
        return {
          valid: false,
          errorLine: lineNum,
          errorMessage: 'Unexpected indented mapping under scalar value',
        };
      }
      const val = trimmed.slice(colonIdx + 1).trim();
      const valCheck = validateYamlValuePart(val, lineNum, indent, flowStack);
      if (!valCheck.ok) return valCheck;
      parentStack.push({
        indent,
        kind: 'mapping',
        hasValue: valCheck.hasInlineValue,
        canContinuePlain: valCheck.isPlainScalar,
      });
      if (valCheck.startsBlockScalar) blockScalarIndent = indent;
      if (valCheck.openedQuote) {
        openQuote = {
          quote: valCheck.openedQuote,
          startLine: lineNum,
          minIndent: valCheck.inFlow ? -1 : indent,
          inFlow: Boolean(valCheck.inFlow),
        };
      }
      continue;
    }

    // Allow indented plain-scalar continuation line only when immediately following an inline plain scalar at smaller indent
    const topParent = parentStack.length > 0 ? parentStack[parentStack.length - 1] : null;
    if (topParent && topParent.canContinuePlain && indent > topParent.indent) {
      const qCheck = checkYamlQuotedScalar(trimmed, lineNum);
      if (!qCheck.ok) return { valid: false, errorLine: qCheck.errorLine, errorMessage: qCheck.errorMessage };
      if (qCheck.openedQuote) {
        openQuote = { quote: qCheck.openedQuote, startLine: lineNum, minIndent: topParent.indent, inFlow: false };
      }
      continue;
    }

    return {
      valid: false,
      errorLine: lineNum,
      errorMessage: 'Expected YAML key: value mapping or - list item',
    };
  }

  if (openQuote) {
    return {
      valid: false,
      errorLine: openQuote.startLine,
      errorMessage: 'Unterminated quoted string',
    };
  }

  if (flowStack.length > 0) {
    const top = flowStack[flowStack.length - 1];
    return {
      valid: false,
      errorLine: top.line,
      errorMessage: top.ch === '[' ? 'Unclosed flow sequence [' : 'Unclosed flow mapping {',
    };
  }

  return { valid: true, errorLine: null, errorMessage: null };
}

function validateYamlValuePart(val, lineNum, indent, flowStack) {
  if (!val || val.startsWith('#') || YAML_NODE_PROP_ONLY_RE.test(val)) {
    return {
      ok: true,
      hasInlineValue: false,
      isPlainScalar: false,
      startsBlockScalar: false,
      openedQuote: null,
      inFlow: false,
    };
  }
  if (YAML_BLOCK_SCALAR_RE.test(val)) {
    return {
      ok: true,
      hasInlineValue: true,
      isPlainScalar: false,
      startsBlockScalar: true,
      openedQuote: null,
      inFlow: false,
    };
  }
  if (val.startsWith('[') || val.startsWith('{')) {
    const flowRes = scanYamlFlow(val, lineNum, flowStack);
    if (!flowRes.ok) {
      return { ok: false, valid: false, errorLine: flowRes.errorLine, errorMessage: flowRes.errorMessage };
    }
    return {
      ok: true,
      hasInlineValue: true,
      isPlainScalar: false,
      startsBlockScalar: false,
      openedQuote: flowRes.openedQuote || null,
      inFlow: Boolean(flowRes.openedQuote),
    };
  }
  const qCheck = checkYamlQuotedScalar(val, lineNum);
  if (!qCheck.ok) {
    return { ok: false, valid: false, errorLine: qCheck.errorLine, errorMessage: qCheck.errorMessage };
  }
  const isQuoted = val[0] === '"' || val[0] === "'";
  return {
    ok: true,
    hasInlineValue: true,
    isPlainScalar: !isQuoted,
    startsBlockScalar: false,
    openedQuote: qCheck.openedQuote || null,
    inFlow: false,
  };
}
