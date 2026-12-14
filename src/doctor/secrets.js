// Doctor submodule: secrets.js

import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { resolveWorkspaceCwd } from '../wsl-workspace.js';
import { isProtectedAuthFile } from '../ecosystem.js';
import { formatSecretEnvAdvice } from '../doctor-tier3.js';
import { resolveEnvOverrideDir, readConfigTextNoFollowSafe } from './helpers.js';
import { buildGlobalConfigTargets, buildProjectConfigTargets } from './syntax.js';
import { MAX_CONFIG_VALIDATION_BYTES } from './constants.js';

const MAX_SECRET_FINDINGS_PER_FILE = 20;

const CONFIG_SECRET_PATTERNS = [
  { id: 'anthropic', re: /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g, label: 'Anthropic API key', envHint: 'ANTHROPIC_API_KEY' },
  { id: 'openai-proj', re: /\bsk-proj-[A-Za-z0-9_-]{12,}\b/g, label: 'OpenAI project API key', envHint: 'OPENAI_API_KEY' },
  { id: 'sk-generic', re: /\bsk-(?!ant-|proj-)[A-Za-z0-9_-]{20,}\b/g, label: 'API key (sk-...)', envHint: 'OPENAI_API_KEY' },
  { id: 'google-api', re: /\bAIza[0-9A-Za-z_-]{20,}\b/g, label: 'Google/Gemini API key', envHint: 'GEMINI_API_KEY' },
  { id: 'github-pat', re: /\bgithub_pat_[0-9A-Za-z_]{20,}\b/g, label: 'GitHub fine-grained token', envHint: 'GITHUB_TOKEN' },
  { id: 'github-classic', re: /\bghp_[0-9A-Za-z]{20,}\b/g, label: 'GitHub personal access token', envHint: 'GITHUB_TOKEN' },
];
const CONFIG_BEARER_TOKEN_RE = /\bBearer[ \t]+([^\s"'`,;}\]]{12,})/gi;
const BEARER_PLACEHOLDER_RE =
  /^(?:\[?REDACTED\]?|YOUR[_-].*|REPLACE[_-].*|EXAMPLE[_-].*|PLACEHOLDER[_-]?.*|\*+|x{8,})$/i;

function isEnvRefOrPlaceholderToken(token) {
  if (typeof token !== 'string' || !token) return true;
  if (token.startsWith('$') || token.startsWith('{env:') || token.startsWith('{{') || token.startsWith('<')) {
    return true;
  }
  if (token.startsWith('%') && token.endsWith('%')) return true;
  if (BEARER_PLACEHOLDER_RE.test(token)) return true;
  return false;
}

/**
 * Scan all hardcoded credential patterns on a single line (returning metadata & offsets ONLY — never matched secret text).
 */
function detectAllSecretsOnLine(line, maxMatches = MAX_SECRET_FINDINGS_PER_FILE) {
  if (typeof line !== 'string' || !line || maxMatches <= 0) return [];
  const matches = [];

  for (const spec of CONFIG_SECRET_PATTERNS) {
    spec.re.lastIndex = 0;
    let m;
    while ((m = spec.re.exec(line)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (!matches.some((prev) => start < prev.end && end > prev.start)) {
        matches.push({ start, end, id: spec.id, label: spec.label, envHint: spec.envHint });
        if (matches.length >= maxMatches * 2) break;
      }
    }
  }

  CONFIG_BEARER_TOKEN_RE.lastIndex = 0;
  let bm;
  while ((bm = CONFIG_BEARER_TOKEN_RE.exec(line)) !== null) {
    if (isEnvRefOrPlaceholderToken(bm[1])) continue;
    const start = bm.index;
    const end = start + bm[0].length;
    if (!matches.some((prev) => start < prev.end && end > prev.start)) {
      matches.push({ start, end, id: 'bearer', label: 'Bearer token', envHint: 'API_TOKEN' });
      if (matches.length >= maxMatches * 2) break;
    }
  }

  matches.sort((a, b) => a.start - b.start);
  return matches.slice(0, maxMatches);
}

const CLEAN_KEY_HINT_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,39}$/;
const HIGH_ENTROPY_TOKEN_RE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)[A-Za-z0-9]{20,}$/;

function isSafeCleanKeyHint(candidate) {
  if (typeof candidate !== 'string' || !CLEAN_KEY_HINT_RE.test(candidate)) return false;
  if (HIGH_ENTROPY_TOKEN_RE.test(candidate)) return false;
  if (detectAllSecretsOnLine(candidate, 1).length > 0) return false;
  return true;
}

/**
 * Extract the immediately owning syntactic assignment key strictly outside quotes up to `matchStart`.
 * Never matches text inside quoted strings (e.g. Base64-padded Bearer tokens) or non-identifier tokens.
 */
function extractSafeKeyHintNearOffset(line, matchStart = 0) {
  if (typeof line !== 'string' || !line) return null;
  const end = matchStart > 0 ? Math.min(matchStart, line.length) : line.length;
  let inQuote = null;
  let quoteStart = -1;
  let quoteBuf = '';
  let lastQuoted = null;
  let expectingKey = true;
  let owningKey = null;

  for (let i = 0; i < end; i++) {
    const ch = line[i];
    if (inQuote) {
      if (inQuote === '"' && ch === '\\' && i + 1 < end) {
        quoteBuf += line[i + 1];
        i++;
        continue;
      }
      if (ch === inQuote) {
        lastQuoted = { value: quoteBuf, start: quoteStart, end: i };
        inQuote = null;
        quoteStart = -1;
        quoteBuf = '';
      } else {
        quoteBuf += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      inQuote = ch;
      quoteStart = i;
      quoteBuf = '';
      continue;
    }
    if (ch === '{' || ch === ',' || ch === ';') {
      expectingKey = true;
      lastQuoted = null;
      if (ch === ',' || ch === ';') owningKey = null;
      continue;
    }
    if (ch === '}' || ch === ']') {
      expectingKey = false;
      owningKey = null;
      lastQuoted = null;
      continue;
    }
    if ((ch === ':' || ch === '=') && expectingKey) {
      let j = i - 1;
      while (j >= 0 && (line[j] === ' ' || line[j] === '\t')) j--;
      let candidate = null;
      if (lastQuoted && lastQuoted.end === j) {
        let before = lastQuoted.start - 1;
        while (before >= 0 && (line[before] === ' ' || line[before] === '\t')) before--;
        if (before < 0 || line[before] === '{' || line[before] === ',' || line[before] === ';' || line[before] === '.' || line[before] === '-') {
          candidate = lastQuoted.value;
        }
      } else if (j >= 0) {
        let k = j;
        while (k >= 0 && /[A-Za-z0-9_.-]/.test(line[k])) k--;
        const rawIdent = line.slice(k + 1, j + 1);
        let before = k;
        while (before >= 0 && (line[before] === ' ' || line[before] === '\t')) before--;
        if (
          rawIdent &&
          (before < 0 || line[before] === '{' || line[before] === ',' || line[before] === ';' || line[before] === '-')
        ) {
          const parts = rawIdent.split('.');
          candidate = parts[parts.length - 1] || rawIdent;
        }
      }
      owningKey = candidate && isSafeCleanKeyHint(candidate) ? candidate : null;
      expectingKey = false;
      lastQuoted = null;
    }
  }

  return owningKey;
}

export function scanConfigSecrets(opts = {}) {
  const items = [];
  const configSecrets = [];
  const effectivePlatform = opts.platform || process.platform;
  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : null;
  const cwd = resolveWorkspaceCwd(opts.cwd, opts);
  const appDataDir = resolveEnvOverrideDir(
    opts.appDataDir,
    'APPDATA',
    opts,
    homeDir ? path.join(homeDir, 'AppData', 'Roaming') : null
  );
  const localAppDataDir = resolveEnvOverrideDir(
    opts.localAppDataDir,
    'LOCALAPPDATA',
    opts,
    homeDir ? path.join(homeDir, 'AppData', 'Local') : null
  );
  const xdgConfigHome = resolveEnvOverrideDir(
    opts.xdgConfigHome,
    'XDG_CONFIG_HOME',
    opts,
    homeDir ? path.join(homeDir, '.config') : null
  );

  const targets = [];
  if (Array.isArray(opts.files)) {
    targets.push(...opts.files);
  } else {
    if (homeDir) {
      targets.push(...buildGlobalConfigTargets(homeDir, localAppDataDir, effectivePlatform, xdgConfigHome));
      targets.push(
        { filePath: path.join(homeDir, '.claude', 'settings.local.json'), harness: 'claude', format: 'json', scope: 'global' },
        { filePath: path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'), harness: 'agy', format: 'json', scope: 'global' }
      );
      const claudeDesktopPaths =
        effectivePlatform === 'win32'
          ? appDataDir
            ? [path.join(appDataDir, 'Claude', 'claude_desktop_config.json')]
            : []
          : effectivePlatform === 'darwin'
            ? [
                path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
                path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json'),
              ]
            : [
                ...(xdgConfigHome ? [path.join(xdgConfigHome, 'Claude', 'claude_desktop_config.json')] : []),
                path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json'),
              ];
      for (const desktopCfg of claudeDesktopPaths) {
        targets.push({
          filePath: desktopCfg,
          harness: 'claude-desktop',
          format: 'json',
          scope: 'global',
        });
      }
    }
    if (cwd) {
      targets.push(...buildProjectConfigTargets(cwd));
    }
  }

  const seen = new Set();
  for (const target of targets) {
    if (!target?.filePath) continue;
    const norm = normalizeFsPath(target.filePath);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);

    if (isProtectedAuthFile(target.filePath)) continue;
    const raw = readConfigTextNoFollowSafe(target.filePath, MAX_CONFIG_VALIDATION_BYTES);
    if (raw === null) continue;

    const lines = raw.split(/\r?\n/);
    let fileMatches = 0;
    const scope = target.scope || 'global';
    const harness = target.harness || 'unknown';
    const baseName = path.basename(target.filePath);

    for (let idx = 0; idx < lines.length; idx++) {
      const remaining = MAX_SECRET_FINDINGS_PER_FILE - fileMatches;
      if (remaining <= 0) break;
      const lineMatches = detectAllSecretsOnLine(lines[idx], remaining);
      if (lineMatches.length === 0) continue;

      const lineNum = idx + 1;
      for (let mIdx = 0; mIdx < lineMatches.length; mIdx++) {
        const meta = lineMatches[mIdx];
        fileMatches++;
        const keyHint = extractSafeKeyHintNearOffset(lines[idx], meta.start);
        const record = {
          filePath: target.filePath,
          harness,
          scope,
          line: lineNum,
          matchIndex: mIdx + 1,
          keyHint,
          secretType: meta.label,
          envHint: meta.envHint,
        };
        configSecrets.push(record);

        const locHint = keyHint ? `key "${keyHint}", line ${lineNum}` : `line ${lineNum}`;
        const scopeTag = scope === 'project' ? ' (project)' : '';
        const itemKey =
          mIdx === 0
            ? `config-secret:${harness}:${norm}:${lineNum}`
            : `config-secret:${harness}:${norm}:${lineNum}:${mIdx + 1}`;
        items.push({
          key: itemKey,
          kind: 'config-secret',
          severity: 'error',
          title: `Plaintext ${meta.label} in ${baseName}${scopeTag}`,
          subtitle: keyHint ? `${keyHint} · line ${lineNum}` : `line ${lineNum}`,
          detail: `Hardcoded ${meta.label} detected in ${target.filePath} (${locHint}). Remove plaintext secrets from config files and ${formatSecretEnvAdvice(harness, meta.envHint)}.`,
          harness,
          path: target.filePath,
          sizeBytes: 0,
          secretFinding: record,
          actions: target.filePath ? ['preview', 'open-config'] : [],
        });
      }
    }
  }

  return { items, configSecrets };
}
