import { deprecatedKeys } from './knowledge.js';
// Doctor submodule: syntax.js

import path from 'node:path';
import os from 'node:os';
import { getCodexHome, normalizeFsPath } from '../platform.js';
import { resolveWorkspaceCwd } from '../wsl-workspace.js';
import { stripJsoncComments } from '../parsers/jsonc.js';
import { resolveEnvOverrideDir, openAndReadNoFollowSingleFd, formatLimitBytes } from './helpers.js';
import { MAX_CONFIG_VALIDATION_BYTES } from './constants.js';
import { validateTomlSyntax } from './toml.js';
import { validateYamlSyntax } from './yaml.js';

function lineNumberAtOffset(text, offset) {
  if (!Number.isFinite(offset) || offset < 0) return null;
  const limit = Math.min(text.length, offset);
  let line = 1;
  for (let i = 0; i < limit; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * Sanitize a JSON.parse error message so no raw config snippets or secrets ever leak.
 */
function sanitizeJsonError(err, text) {
  const raw = String(err?.message || 'Invalid JSON syntax');
  let errorLine = null;

  const lineM = raw.match(/\bline\s+(\d+)\b/i);
  if (lineM) {
    errorLine = Number(lineM[1]);
  } else {
    const posM = raw.match(/\bposition\s+(\d+)\b/i);
    if (posM) {
      errorLine = lineNumberAtOffset(text, Number(posM[1]));
    }
  }

  let msg = 'Invalid JSON syntax';
  if (/Unexpected end of JSON/i.test(raw)) {
    msg = 'Unexpected end of JSON input';
    if (!errorLine) errorLine = text.split(/\r?\n/).length;
  } else if (/Expected property name/i.test(raw)) {
    msg = 'Expected property name or closing brace';
  } else if (/Expected double-quoted property name/i.test(raw)) {
    msg = 'Expected double-quoted property name';
  } else if (/Expected ['"]?,['"]? or ['"]?\}['"]?/i.test(raw)) {
    msg = "Expected ',' or '}' in object";
  } else if (/Expected ['"]?,['"]? or ['"]?\][\s'"]*/i.test(raw)) {
    msg = "Expected ',' or ']' in array";
  } else if (/Expected ['"]?:['"]?/i.test(raw)) {
    msg = "Expected ':' after property name";
  } else if (/Unterminated string/i.test(raw)) {
    msg = 'Unterminated string literal';
  } else if (/Bad control character/i.test(raw)) {
    msg = 'Invalid control character in string literal';
  } else if (/Bad escaped character/i.test(raw) || /Bad Unicode escape/i.test(raw)) {
    msg = 'Invalid escape sequence in string literal';
  } else if (/Unexpected non-whitespace character/i.test(raw)) {
    msg = 'Unexpected trailing characters after JSON value';
  } else if (/Unexpected token/i.test(raw)) {
    msg = 'Unexpected token in JSON';
  } else if (/No number after minus sign/i.test(raw)) {
    msg = 'Invalid number literal';
  }

  return { errorLine, errorMessage: msg };
}

// JSONC also accepts comments. Strict JSON repair may change only trailing commas.
export function fixJsonTrailingCommas(text) {
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const raw = text.slice(bom.length);
  const stripped = stripJsoncComments(raw);
  if (!stripped.ok || stripped.text.length !== raw.length || stripped.text === raw) return null;
  let repaired = '';
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === stripped.text[i]) continue;
    if (raw[i] !== ',' || stripped.text[i] !== ' ') return null;
    repaired += raw.slice(start, i);
    start = i + 1;
  }
  repaired += raw.slice(start);
  try {
    JSON.parse(repaired);
    return bom + repaired;
  } catch {
    return null;
  }
}

function validateJsonOrJsonc(text, isJsonc) {
  const cleaned = String(text ?? '').replace(/^\uFEFF/, '');
  let parseTarget = cleaned;
  if (isJsonc) {
    const stripped = stripJsoncComments(cleaned);
    if (!stripped.ok) {
      return { valid: false, errorLine: stripped.errorLine, errorMessage: stripped.errorMessage };
    }
    parseTarget = stripped.text;
  }
  try {
    JSON.parse(parseTarget);
    return { valid: true, errorLine: null, errorMessage: null };
  } catch (err) {
    const { errorLine, errorMessage } = sanitizeJsonError(err, parseTarget);
    return { valid: false, errorLine, errorMessage, trailingComma: !isJsonc && fixJsonTrailingCommas(cleaned) !== null };
  }
}

export function buildGlobalConfigTargets(home, localAppData, effectivePlatform = process.platform, xdgConfigHome = null, codexHome = null) {
  if (!home) return [];
  const ocConfigDir = xdgConfigHome || path.join(home, '.config');
  const targets = [
    { filePath: path.join(home, '.claude.json'), harness: 'claude', format: 'json', scope: 'global' },
    { filePath: path.join(home, '.claude', 'settings.json'), harness: 'claude', format: 'json', scope: 'global' },
    { filePath: path.join(ocConfigDir, 'opencode', 'opencode.json'), harness: 'opencode', format: 'jsonc', scope: 'global' },
    { filePath: path.join(ocConfigDir, 'opencode', 'opencode.jsonc'), harness: 'opencode', format: 'jsonc', scope: 'global' },
    { filePath: path.join(home, '.cursor', 'mcp.json'), harness: 'cursor', format: 'json', scope: 'global' },
    { filePath: path.join(home, '.gemini', 'settings.json'), harness: 'gemini', format: 'json', scope: 'global' },
    { filePath: path.join(codexHome || path.join(home, '.codex'), 'config.toml'), harness: 'codex', format: 'toml', scope: 'global' },
    { filePath: path.join(home, '.hermes', 'config.yaml'), harness: 'hermes', format: 'yaml', scope: 'global' },
    { filePath: path.join(home, '.cursor', 'cli-config.json'), harness: 'cursor', format: 'json', scope: 'global' },
    { filePath: path.join(home, '.cursor', 'hooks.json'), harness: 'cursor', format: 'json', scope: 'global' },
    { filePath: path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), harness: 'agy', format: 'json', scope: 'global' },
    { filePath: path.join(home, '.gemini', 'antigravity-cli', 'config.json'), harness: 'agy', format: 'json', scope: 'global' },
    { filePath: path.join(home, '.gemini', 'antigravity-cli', 'hooks.json'), harness: 'agy', format: 'json', scope: 'global' },
    { filePath: path.join(home, '.gemini', 'config', 'mcp_config.json'), harness: 'agy', format: 'json', scope: 'global' },
    { filePath: path.join(home, '.gemini', 'antigravity', 'mcp_config.json'), harness: 'agy', format: 'json', scope: 'global' },
    { filePath: path.join(home, '.pi', 'agent', 'settings.json'), harness: 'pi', format: 'json', scope: 'global' },
    { filePath: path.join(home, '.grok', 'config.json'), harness: 'grok', format: 'json', scope: 'global' },
  ];
  if (effectivePlatform === 'win32' && localAppData) {
    const winHermesYaml = path.join(localAppData, 'hermes', 'config.yaml');
    if (normalizeFsPath(winHermesYaml) !== normalizeFsPath(path.join(home, '.hermes', 'config.yaml'))) {
      targets.push({ filePath: winHermesYaml, harness: 'hermes', format: 'yaml', scope: 'global' });
    }
  }
  return targets;
}

export function buildProjectConfigTargets(cwd) {
  if (!cwd) return [];
  return [
    { filePath: path.join(cwd, '.mcp.json'), harness: 'claude', format: 'json', scope: 'project' },
    { filePath: path.join(cwd, '.claude', 'settings.json'), harness: 'claude', format: 'json', scope: 'project' },
    { filePath: path.join(cwd, '.claude', 'settings.local.json'), harness: 'claude', format: 'json', scope: 'project' },
    { filePath: path.join(cwd, '.gemini', 'settings.json'), harness: 'gemini', format: 'json', scope: 'project' },
    { filePath: path.join(cwd, 'opencode.json'), harness: 'opencode', format: 'jsonc', scope: 'project' },
    { filePath: path.join(cwd, 'opencode.jsonc'), harness: 'opencode', format: 'jsonc', scope: 'project' },
    { filePath: path.join(cwd, '.opencode', 'opencode.json'), harness: 'opencode', format: 'jsonc', scope: 'project' },
    { filePath: path.join(cwd, '.opencode', 'opencode.jsonc'), harness: 'opencode', format: 'jsonc', scope: 'project' },
    { filePath: path.join(cwd, '.codex', 'config.toml'), harness: 'codex', format: 'toml', scope: 'project' },
  ];
}

/**
 * Validate syntax of existing global and project-scoped harness config files (JSON, JSONC, TOML, YAML).
 * Read-only, single-FD O_NOFOLLOW bounded at 512 KiB, rejects leaf symlinks, skips protected auth files, and never exposes secret values.
 */
export function validateConfigSyntax(opts = {}) {
  const effectivePlatform = opts.platform || process.platform;
  const home =
    opts.homeDir === undefined
      ? os.homedir()
      : typeof opts.homeDir === 'string' && opts.homeDir.trim()
        ? opts.homeDir.trim()
        : null;
  const localAppData = resolveEnvOverrideDir(
    opts.localAppDataDir,
    'LOCALAPPDATA',
    opts,
    home ? path.join(home, 'AppData', 'Local') : null
  );
  const xdgConfigHome = resolveEnvOverrideDir(
    opts.xdgConfigHome,
    'XDG_CONFIG_HOME',
    opts,
    home ? path.join(home, '.config') : null
  );
  const codexHome = home
    ? getCodexHome(home, { CODEX_HOME: resolveEnvOverrideDir(opts.codexHome, 'CODEX_HOME', opts, '') })
    : null;
  const rawCwd =
    opts.cwd !== undefined
      ? typeof opts.cwd === 'string' && opts.cwd.trim()
        ? opts.cwd
        : null
      : opts.homeDir !== undefined
        ? null
        : process.cwd();
  const cwd = resolveWorkspaceCwd(rawCwd, opts);
  const maxBytes =
    typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes >= 0
      ? Math.floor(opts.maxBytes)
      : MAX_CONFIG_VALIDATION_BYTES;

  const defaultTargets = [
    ...buildGlobalConfigTargets(home, localAppData, effectivePlatform, xdgConfigHome, codexHome),
    ...buildProjectConfigTargets(cwd),
  ];

  const targets = Array.isArray(opts.files) ? opts.files : defaultTargets;
  const results = [];
  const seen = new Set();

  for (const target of targets) {
    if (!target?.filePath) continue;
    const norm = normalizeFsPath(target.filePath);
    if (seen.has(norm)) continue;
    seen.add(norm);

    const readRes = openAndReadNoFollowSingleFd(target.filePath, maxBytes);
    if (readRes.status === 'skip') continue;

    const fmt = String(target.format || 'json').toLowerCase();
    const scope = target.scope || 'global';

    if (readRes.status === 'oversized') {
      const limitLabel = formatLimitBytes(maxBytes);
      results.push({
        filePath: target.filePath,
        harness: target.harness || 'unknown',
        format: fmt,
        scope,
        status: 'skipped',
        valid: null,
        sizeBytes: readRes.sizeBytes,
        maxBytes,
        errorLine: null,
        errorMessage: `Skipped (>${limitLabel} validation limit)`,
      });
      continue;
    }

    if (readRes.status === 'unreadable') {
      results.push({
        filePath: target.filePath,
        harness: target.harness || 'unknown',
        format: fmt,
        scope,
        status: 'unreadable',
        valid: null,
        errorLine: null,
        errorMessage: 'Unable to read config file',
      });
      continue;
    }

    const raw = readRes.text;
    let res;
    if (fmt === 'json') {
      res = validateJsonOrJsonc(raw, false);
    } else if (fmt === 'jsonc') {
      res = validateJsonOrJsonc(raw, true);
    } else if (fmt === 'toml') {
      res = validateTomlSyntax(raw);
    } else if (fmt === 'yaml' || fmt === 'yml') {
      res = validateYamlSyntax(raw);
    } else {
      res = { valid: true, errorLine: null, errorMessage: null };
    }

    if (res.valid && opts.onDeprecatedKey) {
      for (const item of deprecatedKeys(raw, fmt, target)) opts.onDeprecatedKey(item);
    }
    results.push({
      filePath: target.filePath,
      harness: target.harness || 'unknown',
      format: fmt,
      scope,
      status: res.valid ? 'valid' : 'invalid',
      valid: Boolean(res.valid),
      errorLine: res.errorLine ?? null,
      errorMessage: res.errorMessage ?? null,
      ...(res.trailingComma ? { trailingComma: true } : {}),
      ...(Array.isArray(res.warnings) && res.warnings.length > 0 ? { warnings: res.warnings } : {}),
    });
  }

  return results;
}
