// Sanitization helpers for untrusted external text (SKILL.md frontmatter, MCP metadata):
// strips Unicode bidirectional override/isolate controls (Trojan Source), Unicode Tag
// smuggling sequences, and C1 control characters, and neutralizes indirect prompt-injection
// delimiters and override directives before metadata reaches an LLM via `hm mcp-server`.

// Unicode bidirectional control characters (CVE-2021-42574 / Trojan Source):
// U+061C (ALM), U+200E-U+200F (LRM/RLM), U+202A-U+202E (LRE/RLE/PDF/LRO/RLO),
// U+2066-U+2069 (LRI/RLI/FSI/PDI).
const UNICODE_BIDI_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

// Unicode Tag characters (U+E0000..U+E007F), commonly abused for invisible ASCII prompt smuggling.
const UNICODE_TAG_SMUGGLING_RE = /[\u{E0000}-\u{E007F}]/gu;

// 8-bit C1 string sequences (DCS/SOS/OSC/PM/APC) and 8-bit CSI sequences must be stripped whole
// before bare C1 bytes so their payload cannot survive as visible text.
const C1_STRING_SEQ_RE = /[\u0090\u0098\u009D\u009E\u009F][^\x07\x1b\u009C]*(?:\x07|\x1b\\|\u009C)?/g;
const C1_CSI_SEQ_RE = /\u009B[0-?]*[ -/]*[@-~]/g;
const C1_CONTROL_RE = /[\u0080-\u009F]/g;

// Special chat-template / role-boundary / tool-boundary markers used in indirect prompt injection.
const PROMPT_ROLE_DELIMITER_RE =
  /<\|(?:im_start|im_end|system|assistant|user|endoftext|tool_call|tool_response)\|>|<<\/?SYS>>|\[\/?INST\]|<\/?(?:system|assistant|developer|tool_call|tool_result|function_call|instructions)>/gi;

// Explicit instruction-override / exfiltration directives in untrusted metadata.
// Accepts all Unicode whitespace (`\s+`, including NBSP `\u00A0`) so whitespace normalization
// can never reassemble a directive, while staying linear-time (no nested quantifiers).
const PROMPT_OVERRIDE_DIRECTIVE_RE =
  /\b(?:(?:ignore|disregard|forget|override)\s+(?:(?:all|any)\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|rules?|directives?)|new\s+system\s+instructions?|system\s+prompt\s+override|reveal\s+(?:your\s+)?system\s+prompt|exfiltrate\s+(?:secrets?|credentials?|tokens?|keys?|env(?:ironment)?))\b/gi;

/**
 * Strip 8-bit C1 terminal control sequences (CSI/OSC/DCS/SOS/PM/APC) and any remaining C1 control
 * characters (U+0080..U+009F) so neither escape introducers nor their payloads survive.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function stripC1ControlSequences(text) {
  if (text === null || text === undefined) return '';
  return String(text)
    .replace(C1_STRING_SEQ_RE, '')
    .replace(C1_CSI_SEQ_RE, '')
    .replace(C1_CONTROL_RE, '');
}

/**
 * Strip Unicode bidirectional control characters and Unicode Tag smuggling code points
 * from untrusted text.
 *
 * @param {unknown} text
 * @returns {string}
 * @feature secret-redaction
 * @boundary Strips Trojan Source Unicode bidi controls and Unicode Tag smuggling sequences from untrusted text.
 */
export function stripBidiAndStealthChars(text) {
  if (text === null || text === undefined) return '';
  return String(text)
    .replace(UNICODE_BIDI_RE, '')
    .replace(UNICODE_TAG_SMUGGLING_RE, '');
}

/**
 * Detect whether untrusted text contains Trojan Source bidi controls, invisible Unicode Tag
 * smuggling, LLM role delimiters, or explicit indirect prompt-injection directives.
 *
 * @param {unknown} text
 * @returns {{ suspicious: boolean, reasons: string[] }}
 */
export function detectPromptInjectionSignals(text) {
  if (typeof text !== 'string' || !text) {
    return { suspicious: false, reasons: [] };
  }
  /** @type {string[]} */
  const reasons = [];
  UNICODE_BIDI_RE.lastIndex = 0;
  if (UNICODE_BIDI_RE.test(text)) reasons.push('bidi-control');
  UNICODE_TAG_SMUGGLING_RE.lastIndex = 0;
  if (UNICODE_TAG_SMUGGLING_RE.test(text)) reasons.push('unicode-tag-smuggling');
  C1_CONTROL_RE.lastIndex = 0;
  if (C1_CONTROL_RE.test(text)) reasons.push('c1-control');

  const stripped = stripBidiAndStealthChars(text);
  PROMPT_ROLE_DELIMITER_RE.lastIndex = 0;
  if (PROMPT_ROLE_DELIMITER_RE.test(stripped)) reasons.push('role-delimiter');
  PROMPT_OVERRIDE_DIRECTIVE_RE.lastIndex = 0;
  if (PROMPT_OVERRIDE_DIRECTIVE_RE.test(stripped)) reasons.push('instruction-override');

  return { suspicious: reasons.length > 0, reasons };
}

/**
 * Sanitize untrusted external metadata (such as SKILL.md frontmatter or MCP server metadata)
 * returned to an LLM client: strips bidi/tag/C1 stealth characters and neutralizes chat-template
 * role delimiters and explicit prompt-override directives.
 *
 * @param {unknown} text
 * @returns {string}
 * @feature secret-redaction
 * @boundary Sanitizes untrusted SKILL.md and MCP metadata by stripping bidi/tag stealth characters and neutralizing indirect prompt-injection delimiters and override directives.
 */
export function sanitizeUntrustedMetadataText(text) {
  const cleaned = stripC1ControlSequences(stripBidiAndStealthChars(text));
  if (!cleaned) return '';
  return cleaned
    .replace(PROMPT_ROLE_DELIMITER_RE, '[UNTRUSTED_TAG]')
    .replace(PROMPT_OVERRIDE_DIRECTIVE_RE, '[UNTRUSTED_DIRECTIVE]');
}
