// Pure classification, redaction, ref resolution, and path selector helpers for Time Machine backup catalog (#646).

import os from 'node:os';
import path from 'node:path';
import { IS_WIN } from './platform.js';
import { redactSecretsText } from './redaction.js';
import { inferStructuredFormat, parseJsoncWithSpans, redactStructuredConfigText } from './structured-redaction.js';
import { maskShellSecrets } from './shell-profiles/mask.js';

const HEAD_TILDE_RE = /^(?:HEAD)?~(\d+)$/i;
const SHELL_PROFILE_BASENAMES = new Set([
  '.profile',
  '.bashrc',
  '.bash_profile',
  '.zshrc',
  '.zprofile',
  '.zshenv',
  'microsoft.powershell_profile.ps1',
  'powershell_profile.ps1',
]);
const SHELL_SCRIPT_EXT_RE = /\.(?:sh|bash|zsh|fish|ps1|psm1|psd1)$/i;

const SHELL_PROFILE_ALIAS_MAP = Object.freeze({
  profile: '.profile',
  bashrc: '.bashrc',
  bash_profile: '.bash_profile',
  zshrc: '.zshrc',
  zprofile: '.zprofile',
  zshenv: '.zshenv',
  fish: 'fish/config.fish',
  'config.fish': 'fish/config.fish',
  pwsh: 'powershell/microsoft.powershell_profile.ps1',
  'windows-powershell': 'windowspowershell/microsoft.powershell_profile.ps1',
});

/**
 * Normalize a filesystem path into a comparison key (case-insensitive on Windows).
 *
 * @param {string} p
 * @param {boolean} [isWin]
 * @returns {string}
 */
export function normalizeCatalogPathKey(p, isWin = IS_WIN) {
  const raw = String(p ?? '');
  if (!raw) return '';
  if (isWin) {
    const norm = path.win32.normalize(raw).replace(/\//g, '\\').toLowerCase();
    return norm.length > 1 ? norm.replace(/[\\/]+$/, '') : norm;
  }
  const norm = path.posix.normalize(raw);
  return norm.length > 1 ? norm.replace(/\/+$/, '') : norm;
}

/**
 * @param {string} p
 * @returns {string}
 */
export function toSlashPath(p) {
  return String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
}

/**
 * True when `filePath` is one of the well-known shell startup profiles (POSIX, fish, or PowerShell).
 *
 * @param {string} filePath
 * @returns {boolean}
 */
export function isShellProfilePath(filePath) {
  const slash = toSlashPath(filePath);
  if (!slash) return false;
  const lower = slash.toLowerCase();
  const base = lower.slice(lower.lastIndexOf('/') + 1);
  if (SHELL_PROFILE_BASENAMES.has(base)) return true;
  if (lower.endsWith('/fish/config.fish') || lower === 'fish/config.fish' || base === 'config.fish') return true;
  return false;
}

/**
 * True when `filePath` is a shell startup profile or shell script needing shell env-assignment secret masking.
 *
 * @param {string} filePath
 * @param {string | null} [category]
 * @returns {boolean}
 */
export function isShellMaskTarget(filePath, category = null) {
  if (category === 'shell-profile') return true;
  const s = String(filePath ?? '');
  return isShellProfilePath(s) || SHELL_SCRIPT_EXT_RE.test(s);
}

/**
 * Detect a UTF-16LE (`FF FE`, excluding UTF-32LE `FF FE 00 00`) or UTF-16BE (`FE FF`) BOM.
 *
 * @param {Buffer} buf
 * @returns {'utf16le' | 'utf16be' | null}
 */
export function detectUtf16Bom(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return null;
  if (buf[0] === 0xff && buf[1] === 0xfe) {
    if (buf.length >= 4 && buf[2] === 0x00 && buf[3] === 0x00) return null;
    return 'utf16le';
  }
  if (buf[0] === 0xfe && buf[1] === 0xff) return 'utf16be';
  return null;
}

/**
 * Decode a BOM-marked UTF-16 buffer when it contains valid text (no embedded NUL code units).
 *
 * @param {Buffer} buf
 * @param {{ partial?: boolean }} [opts]
 * @returns {{ encoding: 'utf16le' | 'utf16be', text: string } | null}
 */
export function decodeUtf16TextBuffer(buf, { partial = false } = {}) {
  const encoding = detectUtf16Bom(buf);
  if (!encoding) return null;
  if (!partial && buf.length % 2 !== 0) return null;
  const bodyLen = ((buf.length - 2) >> 1) << 1;
  const body = buf.subarray(2, 2 + bodyLen);
  let text;
  if (encoding === 'utf16le') {
    text = body.toString('utf16le');
  } else {
    const swapped = Buffer.from(body);
    swapped.swap16();
    text = swapped.toString('utf16le');
  }
  if (text.includes('\u0000')) return null;
  return { encoding, text };
}

/**
 * Binary check that recognizes BOM-marked UTF-16 Windows PowerShell / shell profiles as text.
 *
 * @param {Buffer} buf
 * @param {(b: Buffer) => boolean} isBinaryBufferFn
 * @param {string} [filePath]
 * @param {string | null} [category]
 * @param {{ partial?: boolean }} [opts]
 * @returns {boolean}
 */
export function isBinaryBufferForBackup(buf, isBinaryBufferFn, filePath = '', category = null, opts = {}) {
  if (isShellMaskTarget(filePath, category) && decodeUtf16TextBuffer(buf, opts) !== null) {
    return false;
  }
  return isBinaryBufferFn(buf);
}

/**
 * Decode a buffer that starts with a UTF-16 BOM, stripping any trailing odd byte or NUL code units
 * so display/redaction paths never fall back to UTF-8 and expose unmasked UTF-16 secrets.
 *
 * @param {Buffer} buf
 * @param {'utf16le' | 'utf16be'} encoding
 * @returns {{ encoding: 'utf16le' | 'utf16be', text: string }}
 */
function forceDecodeUtf16WithBom(buf, encoding) {
  const bodyLen = ((buf.length - 2) >> 1) << 1;
  const body = buf.subarray(2, 2 + bodyLen);
  let text;
  if (encoding === 'utf16le') {
    text = body.toString('utf16le');
  } else {
    const swapped = Buffer.from(body);
    swapped.swap16();
    text = swapped.toString('utf16le');
  }
  return { encoding, text: text.replace(/\u0000/g, '\ufffd') };
}

/**
 * Decode a backup/profile text buffer (UTF-16LE/BE with BOM for shell targets, UTF-8 otherwise).
 *
 * @param {Buffer} buf
 * @param {string} [filePath]
 * @param {string | null} [category]
 * @param {{ partial?: boolean }} [opts]
 * @returns {{ text: string, encoding: 'utf8' | 'utf16le' | 'utf16be' }}
 */
export function decodeBackupTextBuffer(buf, filePath = '', category = null, opts = {}) {
  if (isShellMaskTarget(filePath, category)) {
    const u16 = decodeUtf16TextBuffer(buf, opts);
    if (u16) return u16;
    const bom = detectUtf16Bom(buf);
    if (bom) return forceDecodeUtf16WithBom(buf, bom);
  }
  return { text: buf.toString('utf8'), encoding: 'utf8' };
}

/**
 * Re-encode text back into its original backup text encoding (preserving UTF-16 BOM when present).
 *
 * @param {string} text
 * @param {'utf8' | 'utf16le' | 'utf16be'} [encoding]
 * @returns {Buffer}
 */
export function encodeBackupTextBuffer(text, encoding = 'utf8') {
  if (encoding === 'utf16le') {
    return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  }
  if (encoding === 'utf16be') {
    const body = Buffer.from(text, 'utf16le');
    body.swap16();
    return Buffer.concat([Buffer.from([0xfe, 0xff]), body]);
  }
  return Buffer.from(text, 'utf8');
}

/**
 * Classify a backup entry's category with v1 manifest backwards compatibility.
 *
 * @param {{ path?: string, category?: string } | string} entryOrPath
 * @returns {'shell-profile' | 'harness-config' | 'rules' | 'hooks' | 'skills' | 'statusline' | 'hm-config' | 'other'}
 */
export function classifyBackupEntryCategory(entryOrPath) {
  const explicit = typeof entryOrPath === 'object' && entryOrPath ? entryOrPath.category : null;
  const rawPath = typeof entryOrPath === 'string' ? entryOrPath : String(entryOrPath?.path || '');
  if (explicit === 'shell-profile' || isShellProfilePath(rawPath)) return 'shell-profile';
  if (
    explicit === 'harness-config' ||
    explicit === 'rules' ||
    explicit === 'hooks' ||
    explicit === 'skills' ||
    explicit === 'statusline' ||
    explicit === 'hm-config'
  ) {
    return explicit;
  }
  const lower = toSlashPath(rawPath).toLowerCase();
  if (lower.includes('/harness-mgr/') || lower.includes('/harness-manager/')) return 'hm-config';
  if (lower.includes('/skills/')) return 'skills';
  if (
    lower.includes('/hooks/') ||
    lower.includes('/commands/') ||
    lower.includes('/command/') ||
    lower.includes('/agents/') ||
    lower.includes('/agent/') ||
    lower.includes('/plugins/') ||
    lower.includes('/plugin/') ||
    lower.endsWith('/hooks.json')
  ) {
    return 'hooks';
  }
  if (
    /(?:^|\/)(?:claude|agents(?:\.override)?|gemini|soul|memory|user)\.md$/i.test(lower) ||
    lower.includes('/rules/')
  ) {
    return 'rules';
  }
  if (
    lower.includes('/.claude') ||
    lower.includes('/.codex') ||
    lower.includes('/.gemini') ||
    lower.includes('/opencode') ||
    lower.includes('/.cursor') ||
    lower.includes('/.hermes') ||
    lower.endsWith('/claude_desktop_config.json')
  ) {
    return 'harness-config';
  }
  return 'other';
}

/**
 * Infer the harness / domain label for an entry path (for `--harness` filtering and display badges).
 *
 * @param {string} entryPath
 * @param {string | null} [category]
 * @returns {string}
 */
export function inferEntryHarness(entryPath, category = null) {
  const cat = category || classifyBackupEntryCategory(entryPath);
  if (cat === 'shell-profile') return 'shell';
  const lower = toSlashPath(entryPath).toLowerCase();
  if (lower.includes('/harness-mgr/') || lower.includes('/harness-manager/')) return 'hm';
  if (lower.includes('/.claude') || lower.includes('/claude/')) return 'claude';
  if (lower.includes('/.codex') || lower.includes('/codex/')) return 'codex';
  if (lower.includes('/.gemini') || lower.includes('/gemini/')) return 'gemini';
  if (lower.includes('/opencode/')) return 'opencode';
  if (lower.includes('/.cursor') || lower.includes('/cursor/')) return 'cursor';
  if (lower.includes('/.hermes') || lower.includes('/hermes/')) return 'hermes';
  if (lower.includes('/.agents/')) return 'universal';
  return 'other';
}

/**
 * Redact backup diff text safely: applies shell env-assignment secret masking for shell profiles/scripts
 * (`export *_KEY=...`, `set -gx *_TOKEN ...`, `$env:*_SECRET = ...`) and structural config masking for
 * JSON/JSONC/TOML/YAML, followed by regex secret redaction.
 *
 * @param {string} text
 * @param {string} entryPath
 * @param {string | null} [category]
 * @returns {string}
 */
export function redactBackupDiffText(text, entryPath = '', category = null) {
  const raw = String(text ?? '');
  if (!raw) return '';
  const format = inferStructuredFormat(entryPath, raw);
  const isShell = isShellMaskTarget(entryPath, category);
  let validJson = false;
  if (format === 'json') {
    try {
      parseJsoncWithSpans(raw);
      validJson = true;
    } catch {
      validJson = false;
    }
  }
  if (isShell && !validJson) {
    const shellMasked = maskShellSecrets(raw);
    const afterStruct = format ? redactStructuredConfigText(shellMasked, { filePath: entryPath, homeDir: '' }) : shellMasked;
    return redactSecretsText(afterStruct, { homeDir: '' });
  }
  return redactStructuredConfigText(raw, { filePath: entryPath, homeDir: '' });
}

/**
 * Classify a trigger string into a canonical Time Machine trigger family.
 *
 * @param {string | null | undefined} trigger
 * @returns {'manual' | 'auto' | 'pre-restore' | 'pre-op'}
 */
export function classifyTriggerFamily(trigger) {
  const t = String(trigger || '').trim().toLowerCase();
  if (t === 'manual') return 'manual';
  if (t === 'auto:periodic' || t === 'auto') return 'auto';
  if (t === 'pre-restore') return 'pre-restore';
  return 'pre-op';
}

/**
 * Check whether a snapshot trigger matches a user filter token (`manual`, `auto`, `pre-op`, `pre-restore`,
 * or exact trigger string like `auto:update`).
 *
 * @param {string | null | undefined} trigger
 * @param {string | null | undefined} filter
 * @returns {boolean}
 */
export function matchesTriggerFilter(trigger, filter) {
  const f = String(filter || '').trim().toLowerCase();
  if (!f || f === 'all') return true;
  const raw = String(trigger || '').trim().toLowerCase();
  if (raw === f) return true;
  const fam = classifyTriggerFamily(raw);
  if (f === 'pre-op' || f === 'preop') return fam === 'pre-op' || fam === 'pre-restore';
  return fam === f;
}

/**
 * Resolve a snapshot reference (`HEAD`, `latest`, `HEAD~N`, `~N`, exact id, unique id prefix, or `prev`
 * relative to `relativeToIndex`) against a newest-first snapshot summary list.
 *
 * @param {string} rawRef
 * @param {Array<{ id: string }>} snapshots Newest-first list of snapshots.
 * @param {{ relativeToIndex?: number }} [opts]
 * @returns {{ ok: boolean, snapshot?: { id: string, [k: string]: any }, index?: number, isEmpty?: boolean, code?: string, error?: string, matches?: string[] }}
 */
export function resolveSnapshotRef(rawRef, snapshots, opts = {}) {
  const list = Array.isArray(snapshots) ? snapshots : [];
  const ref = typeof rawRef === 'string' ? rawRef.trim() : '';
  if (!ref) return { ok: false, code: 'EINVAL', error: 'Snapshot reference cannot be empty' };
  const lower = ref.toLowerCase();
  if (lower === 'prev' || lower === 'previous') {
    const baseIdx = Number.isInteger(opts.relativeToIndex) ? /** @type {number} */ (opts.relativeToIndex) : 0;
    const prevIdx = baseIdx + 1;
    if (prevIdx >= list.length) return { ok: true, isEmpty: true, index: -1 };
    return { ok: true, snapshot: list[prevIdx], index: prevIdx, isEmpty: false };
  }
  if (lower === 'head' || lower === 'latest') {
    if (list.length === 0) return { ok: false, code: 'ENOENT', error: 'No backup snapshots found' };
    return { ok: true, snapshot: list[0], index: 0, isEmpty: false };
  }
  const tilde = HEAD_TILDE_RE.exec(ref);
  if (tilde) {
    const offset = Number.parseInt(tilde[1], 10);
    if (!Number.isFinite(offset) || offset < 0 || offset >= list.length) {
      return {
        ok: false,
        code: 'ENOENT',
        error: `Snapshot reference "${ref}" is out of range (${list.length} snapshot(s) available)`,
      };
    }
    return { ok: true, snapshot: list[offset], index: offset, isEmpty: false };
  }
  const exactIdx = list.findIndex((s) => s?.id === ref);
  if (exactIdx >= 0) return { ok: true, snapshot: list[exactIdx], index: exactIdx, isEmpty: false };
  if (ref.length < 4 || !/^[0-9A-Za-z][0-9A-Za-z_-]{3,127}$/.test(ref)) {
    return { ok: false, code: 'EINVAL', error: `Invalid snapshot reference "${ref}"` };
  }
  const matches = list
    .map((s, idx) => ({ s, idx }))
    .filter(({ s }) => typeof s?.id === 'string' && s.id.toLowerCase().startsWith(lower));
  if (matches.length === 1) return { ok: true, snapshot: matches[0].s, index: matches[0].idx, isEmpty: false };
  if (matches.length > 1) {
    return {
      ok: false,
      code: 'EAMBIGUOUS',
      error: `Ambiguous snapshot ref "${ref}" matches ${matches.length} snapshots: ${matches.map((m) => m.s.id).join(', ')}`,
      matches: matches.map((m) => m.s.id),
    };
  }
  return { ok: false, code: 'ENOENT', error: `Snapshot "${ref}" not found` };
}

/**
 * Expand `~` and recognize `$PROFILE` / shell profile aliases when matching a user path selector against entries.
 *
 * @param {string} rawSelector
 * @param {Array<{ path: string, [k: string]: any }>} entries
 * @param {{ homeDir?: string, isWin?: boolean }} [opts]
 * @returns {{ ok: boolean, entries?: any[], code?: string, error?: string, matches?: string[] }}
 */
export function resolvePathSelector(rawSelector, entries, opts = {}) {
  const list = Array.isArray(entries) ? entries : [];
  if (rawSelector === undefined || rawSelector === null) return { ok: true, entries: list };
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : IS_WIN;
  if (typeof rawSelector !== 'string' || !rawSelector.trim() || rawSelector.includes('\0')) {
    return { ok: false, code: 'EINVAL', error: 'Target path cannot be empty or contain NUL bytes' };
  }
  const raw = isWin ? rawSelector.trim() : rawSelector;
  const home = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : os.homedir();
  const pathMod = isWin ? path.win32 : path.posix;

  if (/^\$profile$/i.test(raw)) {
    const psMatches = list.filter((e) => {
      const lower = toSlashPath(e?.path || '').toLowerCase();
      return lower.endsWith('microsoft.powershell_profile.ps1') || lower.endsWith('powershell_profile.ps1');
    });
    if (psMatches.length > 0) return { ok: true, entries: psMatches };
    return { ok: false, code: 'ENOENT', error: 'No PowerShell $PROFILE entry found in backup history' };
  }

  let expanded = raw;
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) {
    expanded = pathMod.join(home, raw.slice(1));
  }
  const isAbs = path.posix.isAbsolute(expanded) || /^[A-Za-z]:[\\/]/.test(expanded) || expanded.startsWith('\\\\');
  const normWanted = normalizeCatalogPathKey(isAbs ? expanded : pathMod.resolve(expanded), isWin);
  const exact = list.filter((e) => normalizeCatalogPathKey(e?.path || '', isWin) === normWanted);
  if (exact.length > 0) return { ok: true, entries: exact };

  const sep = isWin ? '\\' : '/';
  const dirPrefix = normWanted.endsWith(sep) ? normWanted : normWanted + sep;
  const underDir = list.filter((e) => normalizeCatalogPathKey(e?.path || '', isWin).startsWith(dirPrefix));
  if (underDir.length > 0) return { ok: true, entries: underDir };

  // Home-anchored paths (`~/...`) and absolute paths never fall back to project-local suffix matches (#646 R3).
  if (isAbs) return { ok: false, code: 'ENOENT', error: `Target "${raw}" not found` };

  const querySlash = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const cmpQuery = isWin ? querySlash.toLowerCase() : querySlash;
  const suffixHits = list.filter((e) => {
    const entrySlash = toSlashPath(e?.path || '');
    const cmpEntry = isWin ? entrySlash.toLowerCase() : entrySlash;
    return cmpEntry === cmpQuery || cmpEntry.endsWith(`/${cmpQuery}`);
  });
  if (suffixHits.length > 0) {
    const distinctKeys = new Set(suffixHits.map((e) => normalizeCatalogPathKey(e.path, isWin)));
    if (distinctKeys.size === 1) return { ok: true, entries: suffixHits };
    const uniquePaths = [...new Map(suffixHits.map((e) => [normalizeCatalogPathKey(e.path, isWin), e.path])).values()];
    return {
      ok: false,
      code: 'EAMBIGUOUS',
      error: `Ambiguous target "${raw}" matches ${uniquePaths.length} paths: ${uniquePaths.join(', ')}`,
      matches: uniquePaths,
    };
  }

  const aliasLower = querySlash.toLowerCase();
  const mappedSuffix = Object.prototype.hasOwnProperty.call(SHELL_PROFILE_ALIAS_MAP, aliasLower)
    ? SHELL_PROFILE_ALIAS_MAP[aliasLower]
    : null;
  if (mappedSuffix) {
    const aliasHits = list.filter((e) => toSlashPath(e?.path || '').toLowerCase().endsWith(`/${mappedSuffix}`));
    if (aliasHits.length > 0) return { ok: true, entries: aliasHits };
  }

  return { ok: false, code: 'ENOENT', error: `Target "${raw}" not found` };
}
