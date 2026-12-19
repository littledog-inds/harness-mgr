// Hardcoded plaintext secret scanner for project instruction and config files (zero-leak).

import { normalizeFsPath } from '../platform.js';
import { PLACEHOLDER_VALUE_RE, hashKeyToken } from './shared.js';

const MAX_SECRETS_PER_FILE = 10;
const SECRET_LINE_CHUNK_SIZE = 4096;
const SECRET_LINE_CHUNK_OVERLAP = 256;

/** @type {Array<{ re: RegExp, label: string, envHint: string }>} */
const SECRET_PATTERNS = [
  { re: /\bsk-ant-[A-Za-z0-9_-]{12,}\b/, label: 'Anthropic API key', envHint: 'ANTHROPIC_API_KEY' },
  { re: /\bsk-(?:proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{16,}\b/, label: 'API key (sk-*)', envHint: 'OPENAI_API_KEY' },
  { re: /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/, label: 'GitHub token', envHint: 'GITHUB_TOKEN' },
  { re: /\bAIza[A-Za-z0-9_-]{20,}\b/, label: 'Google/Gemini API key', envHint: 'GEMINI_API_KEY' },
  { re: /\bxai-[A-Za-z0-9_-]{12,}\b/, label: 'xAI API key', envHint: 'XAI_API_KEY' },
  { re: /\bnpm_[A-Za-z0-9]{20,}\b/, label: 'npm token', envHint: 'NPM_TOKEN' },
  { re: /\bglpat-[A-Za-z0-9_-]{16,}\b/, label: 'GitLab token', envHint: 'GITLAB_TOKEN' },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/, label: 'Slack token', envHint: 'SLACK_TOKEN' },
  { re: /\bAKIA[0-9A-Z]{16}\b/, label: 'AWS access key ID', envHint: 'AWS_ACCESS_KEY_ID' },
  { re: /-----BEGIN [A-Z0-9 ]{0,48}PRIVATE KEY(?: BLOCK)?-----/, label: 'PEM private key', envHint: 'a secret manager' },
  { re: /\bBearer[ \t]+([A-Za-z0-9._~+/=-]{20,})\b/i, label: 'Bearer token', envHint: 'an environment variable' },
];

const ASSIGNED_SECRET_RE =
  /["']?([A-Za-z0-9_.-]{0,48}(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|webhook[_-]?secret))["']?[ \t]*[:=][ \t]*["']([^"'\r\n]{12,})["']/i;

/**
 * Scan a single text chunk for secret patterns without capturing secret values.
 *
 * @param {string} chunk
 * @returns {{ label: string, envHint: string, keyHint: string | null } | null}
 */
function detectSecretInChunk(chunk) {
  for (const pat of SECRET_PATTERNS) {
    const m = pat.re.exec(chunk);
    if (!m) continue;
    if (pat.label === 'Bearer token' && m[1] && PLACEHOLDER_VALUE_RE.test(m[1])) {
      continue;
    }
    return { label: pat.label, envHint: pat.envHint, keyHint: null };
  }
  const assignRe = new RegExp(ASSIGNED_SECRET_RE.source, 'gi');
  let assignM;
  while ((assignM = assignRe.exec(chunk)) !== null) {
    const keyName = assignM[1];
    const val = assignM[2].trim();
    if (
      val &&
      !PLACEHOLDER_VALUE_RE.test(val) &&
      !val.startsWith('${') &&
      !val.startsWith('$') &&
      !val.includes('[REDACTED]')
    ) {
      return { label: 'hardcoded secret value', envHint: 'an environment variable', keyHint: keyName };
    }
  }
  return null;
}

/**
 * Scan a bounded text file line-by-line (chunking long lines with overlap so minified configs are
 * never skipped) for hardcoded plaintext secret patterns without ever capturing or returning values.
 *
 * @param {string} rawText
 * @param {string} absPath
 * @param {string} relPath
 * @param {string} harness
 * @returns {Array<any>}
 */
export function scanTextForHardcodedSecrets(rawText, absPath, relPath, harness) {
  /** @type {Array<any>} */
  const findings = [];
  const lines = String(rawText || '').split(/\r?\n/);
  const normHash = hashKeyToken(normalizeFsPath(absPath));

  for (let i = 0; i < lines.length && findings.length < MAX_SECRETS_PER_FILE; i++) {
    const line = lines[i];
    if (!line) continue;
    const lineNum = i + 1;

    /** @type {{ label: string, envHint: string, keyHint: string | null } | null} */
    let hit = null;
    if (line.length <= SECRET_LINE_CHUNK_SIZE) {
      hit = detectSecretInChunk(line);
    } else {
      const step = SECRET_LINE_CHUNK_SIZE - SECRET_LINE_CHUNK_OVERLAP;
      for (let off = 0; off < line.length; off += step) {
        const slice = line.slice(off, off + SECRET_LINE_CHUNK_SIZE);
        hit = detectSecretInChunk(slice);
        if (hit) break;
        if (off + SECRET_LINE_CHUNK_SIZE >= line.length) break;
      }
    }

    if (!hit) continue;

    const safeKeyHint = hit.keyHint && /^[A-Za-z0-9_.-]{1,40}$/.test(hit.keyHint) ? hit.keyHint : null;
    const loc = safeKeyHint ? `key "${safeKeyHint}", line ${lineNum}` : `line ${lineNum}`;
    findings.push({
      key: `config-secret:${harness}:${normHash}:${lineNum}`,
      kind: 'config-secret',
      severity: 'error',
      title: `Plaintext ${hit.label} in ${relPath}`,
      subtitle: safeKeyHint ? `${safeKeyHint} · line ${lineNum}` : `line ${lineNum}`,
      detail: `Plaintext ${hit.label} detected in ${relPath} (${loc}). Remove plaintext credentials from repository files and inject via ${hit.envHint}.`,
      harness,
      path: absPath,
      relPath,
      line: lineNum,
      sizeBytes: 0,
      actions: [],
    });
  }
  return findings;
}
