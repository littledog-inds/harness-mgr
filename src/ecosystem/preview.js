import { openCodeServers } from '../opencode-mcp.js';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { readFileBoundedSingleFd } from '../diff.js';
import { previewShellProfile } from '../shell-profiles/preview.js';
import {
  MAX_ECO_READ_BYTES,
  isProtectedAuthFile,
  lstatSafe,
  readJsonSafe,
  redactHookDisplayText,
  resolveLocalPathSafe,
  stripJsoncComments,
} from './shared.js';
import {
  extractUrlString,
  normalizeTransport,
  parseTomlMcpServers,
  parseYamlMcpServers,
} from './mcp.js';

function formatPreviewBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isAuthEcosystemItem(item, targetPath) {
  if (item?.isAuth === true || item?.file?.isAuth === true) return true;
  const normTarget = targetPath ? normalizeFsPath(targetPath) : null;
  if (item?.config) {
    if (
      item.config.primaryIsAuth === true &&
      (!normTarget || (item.config.primaryPath && normalizeFsPath(item.config.primaryPath) === normTarget))
    ) {
      return true;
    }
    if (normTarget && Array.isArray(item.config.configFiles)) {
      if (item.config.configFiles.some((f) => f?.isAuth === true && f.path && normalizeFsPath(f.path) === normTarget)) {
        return true;
      }
    }
  }
  return isProtectedAuthFile(targetPath, false);
}

function extractTomlTopSummary(text) {
  const sections = [];
  const topKeys = [];
  const seenSec = new Set();
  const seenKeys = new Set();
  let inSection = false;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const secM = line.match(/^\[\[?\s*([^\]\r\n]+?)\s*\]\]?$/);
    if (secM) {
      inSection = true;
      const body = secM[1].trim();
      const firstSegM = body.match(/^"([^"]+)"/) || body.match(/^'([^']+)'/) || body.match(/^([^.\s]+)/);
      const topSec = firstSegM ? firstSegM[1].trim() : '';
      if (topSec && !seenSec.has(topSec) && sections.length < 30) {
        seenSec.add(topSec);
        sections.push(topSec);
      }
      continue;
    }
    if (!inSection) {
      const keyM = line.match(/^["']?([A-Za-z0-9_-]+)["']?\s*=/);
      if (keyM && !seenKeys.has(keyM[1]) && topKeys.length < 30) {
        seenKeys.add(keyM[1]);
        topKeys.push(keyM[1]);
      }
    }
  }
  return { sections, topKeys };
}

function extractYamlTopSections(text) {
  const sections = [];
  const seen = new Set();
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    if (!rawLine || /^\s/.test(rawLine)) continue;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed === '---' || trimmed === '...') continue;
    const keyM = trimmed.match(/^["']?([A-Za-z0-9_.-]+)["']?\s*:/);
    if (keyM && !seen.has(keyM[1]) && sections.length < 30) {
      seen.add(keyM[1]);
      sections.push(keyM[1]);
    }
  }
  return sections;
}

function extractJsonAllowlistedSummary(text) {
  const stripped = stripJsoncComments(String(text || ''));
  if (!stripped.ok) {
    throw new SyntaxError(stripped.errorMessage || 'Invalid JSONC');
  }
  const parsed = JSON.parse(stripped.text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { sections: [], mcps: [] };
  }
  const sections = Object.keys(parsed).slice(0, 30);
  const root = parsed.mcpServers || parsed.mcp_servers || openCodeServers(parsed.mcp) || null;
  const mcps = [];
  if (root && typeof root === 'object' && !Array.isArray(root)) {
    for (const [name, cfg] of Object.entries(root)) {
      if (typeof name !== 'string' || !name.trim()) continue;
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      const url = extractUrlString(cfg);
      const rawT = cfg.type ?? cfg.transport;
      const transport = normalizeTransport(rawT || (url ? 'http' : 'stdio'));
      mcps.push({ name: name.trim(), transport });
    }
  }
  return { sections, mcps };
}

/**
 * Build a safe preview payload for an ecosystem item (LSP, auth file, TOML/YAML/JSON config, directory, skill, or rule).
 * Auth/credential files always return metadata-only redacted output, and TOML/YAML/JSON configs always return
 * a strictly allowlisted summary (never dumping raw header, env, or token values).
 */
export function previewEcosystemItem(item) {
  if (item?.kind === 'shell') return previewShellProfile(item);
  if (item?.kind === 'lsp') {
    const l = item.lsp || item;
    const cfgPath = l?.configPath;
    if (!cfgPath || !fs.existsSync(cfgPath)) {
      return {
        ok: false,
        protected: false,
        kind: 'lsp',
        notice: {
          level: 'info',
          text: `${item?.name || l?.name || 'LSP'} is an LSP binary — press Enter to copy path or open its folder.`,
        },
        lines: [],
      };
    }
    const isWsRel = Boolean(l.workspaceRelative || l.status === 'workspace-relative');
    const statusText = l.broken
      ? 'Missing executable'
      : isWsRel
        ? `workspace-relative (configured in ${cfgPath})`
        : l.inPath
          ? 'Installed (on PATH)'
          : 'Installed (off PATH)';
    const binaryPathText = l.broken ? '(not found)' : isWsRel ? '(workspace-relative)' : l.path || '—';
    const lines = [
      `Server:       ${l.unparsedCommand ? `${l.configKey || l.language || 'LSP'} LSP` : l.name}`,
      ...(l.version ? [`Version:      ${l.version}`] : []),
      `Language:     ${l.language || '—'}`,
      ...(l.configKey ? [`Config Key:   ${l.configKey}`] : []),
      `Executable:   ${l.unparsedCommand ? '(unparsed command string — omitted)' : l.command || '—'}`,
      `Status:       ${statusText}`,
      `Binary Path:  ${binaryPathText}`,
      `Config File:  ${cfgPath}`,
      `Configured:   ${(l.configuredIn || []).join(', ') || 'OpenCode'}`,
    ];
    try {
      const parsed = readJsonSafe(cfgPath);
      const langKey = l.configKey || (l.language || '').split(',')[0].trim();
      const block = parsed?.lsp && typeof parsed.lsp === 'object' ? parsed.lsp[langKey] : null;
      if (block && typeof block === 'object') {
        lines.push('', 'Allowlisted Config Metadata (args & env values omitted):');
        if (Array.isArray(block.extensions)) {
          const exts = block.extensions.filter((e) => typeof e === 'string').slice(0, 20);
          if (exts.length) lines.push(`  extensions:  ${exts.join(', ')}`);
        }
        if (typeof block.disabled === 'boolean') {
          lines.push(`  disabled:    ${block.disabled}`);
        }
        const envObj =
          block.environment && typeof block.environment === 'object'
            ? block.environment
            : block.env && typeof block.env === 'object'
              ? block.env
              : null;
        if (envObj) {
          const envKeys = Object.keys(envObj).slice(0, 20);
          if (envKeys.length) {
            lines.push(`  env keys:    ${envKeys.map((k) => `${k}=[REDACTED]`).join(', ')}`);
          }
        }
      }
    } catch { /* Best-effort LSP config metadata summary */ }
    return {
      ok: true,
      protected: false,
      kind: 'lsp',
      title: `${item?.name || l.name} · LSP config summary`,
      subtitle: 'safe metadata view',
      lines,
    };
  }

  const targetPath = item?.file?.path || item?.path || item?.config?.primaryPath || null;
  if (!targetPath) {
    return {
      ok: false,
      protected: false,
      kind: item?.kind || 'file',
      notice: { level: 'warn', text: 'File does not exist on disk: none' },
      lines: [],
    };
  }
  const resolvedPreview = resolveLocalPathSafe(targetPath, {
    rejectProtectedAuth: false,
    rejectStructuredConfig: false,
  });
  if (!resolvedPreview.ok) {
    const noticeText =
      resolvedPreview.reason === 'not-found'
        ? `File does not exist on disk: ${targetPath}`
        : resolvedPreview.reason === 'remote-unc'
          ? `Refused remote/WSL path: ${targetPath}`
          : `Unable to resolve symlink target: ${targetPath}`;
    return {
      ok: false,
      protected: false,
      kind: item?.kind || 'file',
      notice: { level: 'warn', text: noticeText },
      lines: [],
    };
  }

  const realPath = resolvedPreview.path;
  const st = lstatSafe(realPath);
  if (!st) {
    return {
      ok: false,
      protected: false,
      kind: item?.kind || 'file',
      notice: { level: 'warn', text: `Unable to stat file: ${targetPath}` },
      lines: [],
    };
  }

  const base = path.basename(targetPath);
  const realBase = path.basename(realPath);
  const label = item?.name || base;

  if (st.isDirectory()) {
    const entries = fs.readdirSync(realPath).slice(0, 60);
    return {
      ok: true,
      protected: false,
      kind: item?.kind || 'directory',
      title: `${label} · directory`,
      subtitle: `${entries.length} entries`,
      lines: [`Path: ${targetPath}`, '', ...entries.map((e) => `  • ${e}`)],
    };
  }

  // Always check explicit auth flags AND protected credential/auth filenames across EVERY symlink hop
  const isProtected =
    resolvedPreview.sawProtectedAuth ||
    isAuthEcosystemItem(item, targetPath) ||
    isAuthEcosystemItem(item, realPath) ||
    isProtectedAuthFile(realPath, false);
  if (isProtected) {
    let topKeys = [];
    try {
      if (base.toLowerCase().endsWith('.json') || realBase.toLowerCase().endsWith('.json')) {
        const parsed = readJsonSafe(realPath);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          topKeys = Object.keys(parsed).slice(0, 30);
        }
      }
    } catch { /* Best-effort JSON key preview for protected files */ }
    return {
      ok: true,
      protected: true,
      kind: item?.kind || 'config',
      title: `${label} · ${base} (protected)`,
      subtitle: 'credentials hidden',
      lines: [
        `Path:     ${targetPath}`,
        `Size:     ${formatPreviewBytes(st.size)}`,
        `Modified: ${new Date(st.mtimeMs).toISOString()}`,
        '',
        'This file stores authentication credentials. Raw contents are intentionally suppressed.',
        ...(topKeys.length ? ['', 'Top-level keys present:', ...topKeys.map((k) => `  • ${k}: [REDACTED]`)] : []),
      ],
    };
  }

  const ext = path.extname(base).toLowerCase();
  const realExt = path.extname(realBase).toLowerCase();
  const structuredExts = new Set(['.toml', '.yaml', '.yml', '.json', '.jsonc']);
  const isStructuredConfig =
    resolvedPreview.sawStructuredConfig ||
    structuredExts.has(ext) ||
    structuredExts.has(realExt) ||
    item?.kind === 'config' ||
    item?.kind === 'mcp';

  // Never dump raw TOML, YAML, JSON, or config files verbatim — render strict allowlisted metadata only
  if (isStructuredConfig) {
    const effectiveExt = structuredExts.has(realExt) ? realExt : ext;
    const formatLabel =
      effectiveExt === '.toml'
        ? 'TOML'
        : effectiveExt === '.yaml' || effectiveExt === '.yml'
          ? 'YAML'
          : effectiveExt === '.json' || effectiveExt === '.jsonc'
            ? 'JSON'
            : 'Config';
    const lines = [
      `Path:     ${targetPath}`,
      `Size:     ${formatPreviewBytes(st.size)}`,
      `Modified: ${new Date(st.mtimeMs).toISOString()}`,
      `Format:   ${formatLabel}`,
      '',
      'Allowlisted Config Summary (raw values, headers, env & tokens omitted):',
    ];

    if (!structuredExts.has(effectiveExt)) {
      lines.push('Summary:        raw config contents intentionally omitted');
    } else {
      const boundedCfg = readFileBoundedSingleFd(
        realPath,
        MAX_ECO_READ_BYTES,
        resolvedPreview.identity ? { expectedIdentity: resolvedPreview.identity } : null
      );
      if (!boundedCfg.ok) {
        return {
          ok: false,
          protected: false,
          kind: item?.kind || 'config',
          notice: { level: 'warn', text: `Unable to read ${base}: ${boundedCfg.error || 'unreadable'}` },
          lines: [],
        };
      }
      const raw = boundedCfg.text;
      if (effectiveExt === '.toml') {
        const { sections, topKeys } = extractTomlTopSummary(raw);
        const mcps = parseTomlMcpServers(raw);
        if (topKeys.length) lines.push(`Top-level keys: ${topKeys.join(', ')}`);
        if (sections.length) lines.push(`Sections:       ${sections.join(', ')}`);
        if (mcps.length) {
          lines.push('', 'MCP servers:');
          for (const s of mcps) {
            lines.push(`  • ${s.name} (${normalizeTransport(s.transport)})`);
          }
        } else {
          lines.push('MCP servers:    none detected');
        }
      } else if (effectiveExt === '.yaml' || effectiveExt === '.yml') {
        const sections = extractYamlTopSections(raw);
        const mcps = parseYamlMcpServers(raw);
        if (sections.length) lines.push(`Sections:       ${sections.join(', ')}`);
        if (mcps.length) {
          lines.push('', 'MCP servers:');
          for (const s of mcps) {
            lines.push(`  • ${s.name} (${normalizeTransport(s.transport)})`);
          }
        } else {
          lines.push('MCP servers:    none detected');
        }
      } else if (effectiveExt === '.json' || effectiveExt === '.jsonc') {
        try {
          const { sections, mcps } = extractJsonAllowlistedSummary(raw);
          if (sections.length) lines.push(`Sections:       ${sections.join(', ')}`);
          if (mcps.length) {
            lines.push('', 'MCP servers:');
            for (const s of mcps) {
              lines.push(`  • ${s.name} (${s.transport})`);
            }
          } else {
            lines.push('MCP servers:    none detected');
          }
        } catch {
          lines.push('Summary:        unable to parse JSON structure (raw text omitted)');
        }
      }
      if (boundedCfg.truncated) {
        lines.push('', '[config summary truncated at 256 KiB cap]');
      }
    }

    return {
      ok: true,
      protected: false,
      kind: item?.kind || 'config',
      title: `${label} · ${base}`,
      subtitle: 'safe config summary',
      lines,
    };
  }

  const bounded = readFileBoundedSingleFd(
    realPath,
    MAX_ECO_READ_BYTES,
    resolvedPreview.identity ? { expectedIdentity: resolvedPreview.identity } : null
  );
  if (!bounded.ok) {
    return {
      ok: false,
      protected: false,
      kind: item?.kind || 'file',
      notice: { level: 'warn', text: `Unable to read ${base}: ${bounded.error || 'unreadable'}` },
      lines: [],
    };
  }
  if (bounded.text.includes('\0')) {
    return {
      ok: true,
      protected: false,
      kind: item?.kind || 'file',
      title: `${label} · ${base}`,
      subtitle: 'binary metadata only',
      lines: [
        `Path:   ${targetPath}`,
        `Size:   ${formatPreviewBytes(bounded.sizeBytes)}`,
        '',
        'Binary file content intentionally omitted.',
      ],
    };
  }
  const safeText = redactHookDisplayText(bounded.text);
  const previewLines = safeText.split(/\r?\n/).slice(0, 400);
  if (bounded.truncated) {
    previewLines.push('', '[preview truncated at 256 KiB cap]');
  }
  return {
    ok: true,
    protected: false,
    kind: item?.kind || 'file',
    title: `${label} · ${base}`,
    subtitle: `${item?.kind || 'file'} · redacted`,
    lines: previewLines,
  };
}
