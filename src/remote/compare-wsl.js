// Read-only, strictly redacted WSL distro inventory snapshot collector for `hm remote compare --wsl` (#669).

import crypto from 'node:crypto';
import { execCapture } from '../scanner.js';
import { IS_WIN } from '../platform.js';
import { listWslDistros, scanWslDistro, resolveTrustedWslExe } from '../wsl.js';
import { redactPayloadDeep } from '../mcp-server.js';
import {
  INVENTORY_SCHEMA_VERSION,
  MAX_DIFF_CONTENT_BYTES,
  isAuthOrSecretPath,
  redactFileTextForWire,
} from './data-rpc.js';

const SAFE_DISTRO_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SECTION_DELIM = '===HM_WSL_COMPARE_SECTION===';
const FILE_DELIM = '===HM_WSL_COMPARE_FILE===';
const END_SENTINEL = '===HM_WSL_COMPARE_END===';

/**
 * Bounded, read-only Linux probe script collecting non-auth configs, rules, statuslines,
 * skills, utilities, and shell profiles inside a WSL distro without sourcing user rc files.
 *
 * @feature wsl-probe
 * @feature secret-redaction
 * @boundary Probes only allowlisted non-auth dotfiles, global rules, skills, utilities, and shell profiles inside a WSL distro using bounded reads and base64 framing.
 */
export function buildWslCompareProbeScript() {
  return [
    'set -u',
    'emit_file() {',
    '  local cat="$1" key="$2" harness="$3" disp="$4" p="$5"',
    '  [ -f "$p" ] && [ ! -L "$p" ] || return 0',
    `  local sz; sz=$(wc -c < "$p" 2>/dev/null || echo 999999)`,
    `  [ "$sz" -le ${MAX_DIFF_CONTENT_BYTES} ] || return 0`,
    `  printf '%s\\n%s\\t%s\\t%s\\t%s\\n' '${FILE_DELIM}' "$cat" "$key" "$harness" "$disp"`,
    '  base64 "$p" 2>/dev/null | tr -d "\\n"',
    '  printf "\\n"',
    '}',
    `printf '%s\\tUNAME\\n' '${SECTION_DELIM}'`,
    'uname -m 2>/dev/null || echo unknown',
    `printf '%s\\tUTILS\\n' '${SECTION_DELIM}'`,
    'for u in rg fd jq gh git fzf bat delta lazygit gitleaks; do',
    '  if command -v "$u" >/dev/null 2>&1; then',
    '    v=$("$u" --version 2>/dev/null | head -n 1 || true)',
    '    printf "%s\\t%s\\n" "$u" "$v"',
    '  fi',
    'done',
    `printf '%s\\tSKILLS\\n' '${SECTION_DELIM}'`,
    'for d in "$HOME/.claude/skills" "$HOME/.codex/skills" "$HOME/.agents/skills" "$HOME/.gemini/skills"; do',
    '  [ -d "$d" ] || continue',
    '  for s in "$d"/*; do',
    '    [ -d "$s" ] || continue',
    '    ver=""',
    '    if [ -f "$s/SKILL.md" ] && [ ! -L "$s/SKILL.md" ]; then',
    '      ver=$(sed -n "1,25s/^version:[[:space:]]*//p" "$s/SKILL.md" 2>/dev/null | head -n 1 | tr -d "\\r" || true)',
    '    fi',
    '    printf "%s\\t%s\\t%s\\n" "$(basename "$s")" "${d#$HOME/}" "$ver"',
    '  done',
    'done',
    `printf '%s\\tFILES\\n' '${SECTION_DELIM}'`,
    'emit_file configs "claude:~/.claude/settings.json" claude "~/.claude/settings.json" "$HOME/.claude/settings.json"',
    'emit_file configs "codex:~/.codex/config.toml" codex "~/.codex/config.toml" "$HOME/.codex/config.toml"',
    'emit_file configs "gemini:~/.gemini/settings.json" gemini "~/.gemini/settings.json" "$HOME/.gemini/settings.json"',
    'emit_file configs "agy:~/.gemini/config/mcp_config.json" agy "~/.gemini/config/mcp_config.json" "$HOME/.gemini/config/mcp_config.json"',
    'emit_file configs "agy:~/.gemini/antigravity/mcp_config.json" agy "~/.gemini/antigravity/mcp_config.json" "$HOME/.gemini/antigravity/mcp_config.json"',
    'emit_file configs "opencode:~/.config/opencode/opencode.json" opencode "~/.config/opencode/opencode.json" "$HOME/.config/opencode/opencode.json"',
    'emit_file configs "opencode:~/.config/opencode/opencode.jsonc" opencode "~/.config/opencode/opencode.jsonc" "$HOME/.config/opencode/opencode.jsonc"',
    'emit_file configs "hermes:~/.hermes/config.yaml" hermes "~/.hermes/config.yaml" "$HOME/.hermes/config.yaml"',
    'emit_file configs "hm:~/.config/harness-mgr/config.json" hm "~/.config/harness-mgr/config.json" "$HOME/.config/harness-mgr/config.json"',
    'emit_file rules "~/.claude/claude.md" claude "~/.claude/CLAUDE.md" "$HOME/.claude/CLAUDE.md"',
    'emit_file rules "~/.codex/agents.md" codex "~/.codex/AGENTS.md" "$HOME/.codex/AGENTS.md"',
    'emit_file rules "~/.gemini/gemini.md" gemini "~/.gemini/GEMINI.md" "$HOME/.gemini/GEMINI.md"',
    'emit_file shellProfiles "zshrc" zsh "~/.zshrc" "$HOME/.zshrc"',
    'emit_file shellProfiles "bashrc" bash "~/.bashrc" "$HOME/.bashrc"',
    'emit_file shellProfiles "bash_profile" bash "~/.bash_profile" "$HOME/.bash_profile"',
    'emit_file shellProfiles "profile" sh "~/.profile" "$HOME/.profile"',
    'emit_file shellProfiles "fish" fish "~/.config/fish/config.fish" "$HOME/.config/fish/config.fish"',
    `printf '%s\\n' '${END_SENTINEL}'`,
  ].join('\n');
}

function sha16(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 16);
}

function extractWslClaudeStatusline(redactedText, disp, includeContent) {
  try {
    const obj = JSON.parse(redactedText);
    if (!obj?.statusLine) return null;
    const cfg = obj.statusLine;
    const cmd = typeof cfg === 'string' ? cfg : cfg?.command || null;
    const enabled = obj.disableAllHooks !== true && (typeof cfg === 'object' ? cfg.enabled !== false && cfg.disabled !== true : true);
    const managed = Boolean(cmd && /^hm(?:\.cmd|\.exe)?\s+statusline\s+render\b/.test(cmd.trim()));
    const segMatch = managed && cmd ? /--segments(?:=|\s+)([A-Za-z,-]+)/.exec(cmd) : null;
    const segments = segMatch ? segMatch[1].split(',').filter(Boolean) : [];
    const summaryLines = [
      'harness: claude',
      'key: statusLine',
      'format: command',
      `enabled: ${enabled}`,
      `managed: ${managed}`,
      ...(segments.length ? [`segments: ${segments.join(', ')}`] : []),
      ...(cmd ? [`command: ${cmd}`] : []),
    ];
    const summary = `${summaryLines.join('\n')}\n`;
    return {
      key: 'claude:statusLine',
      harness: 'claude',
      name: 'Claude Code (statusLine)',
      configKey: 'statusLine',
      format: 'command',
      segments,
      command: cmd,
      enabled,
      managed,
      broken: false,
      displayPath: disp,
      fingerprint: sha16(summary),
      ...(includeContent ? { content: summary } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Parse and strictly redact output from `buildWslCompareProbeScript()`.
 *
 * @param {string} rawOutput
 * @param {{ distro?: string, harnesses?: any[], lsps?: any[], includeContent?: boolean }} [opts]
 */
export function parseWslCompareProbeOutput(rawOutput, { distro, harnesses = [], lsps = [], includeContent = true } = {}) {
  const sections = { UNAME: [], UTILS: [], SKILLS: [], FILES: [] };
  let active = null;
  for (const line of String(rawOutput || '').replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith(`${SECTION_DELIM}\t`)) {
      active = line.slice(SECTION_DELIM.length + 1).trim();
      continue;
    }
    if (active && Object.hasOwn(sections, active)) {
      sections[active].push(line);
    }
  }

  const arch = (sections.UNAME[0] || 'x64').trim() || 'x64';
  const utilities = [];
  for (const line of sections.UTILS) {
    const [id, verRaw = ''] = line.split('\t');
    if (!id) continue;
    const verMatch = /(\d+\.\d+(?:\.\d+)?)/.exec(verRaw);
    utilities.push({
      key: id.trim().toLowerCase(),
      id: id.trim().toLowerCase(),
      name: id.trim(),
      version: verMatch ? verMatch[1] : null,
      latestVersion: null,
      category: null,
    });
  }

  const scopeAlias = {
    '.claude/skills': 'claude',
    '.codex/skills': 'codex',
    '.agents/skills': 'agents',
    '.gemini/skills': 'gemini',
  };
  const skillMap = new Map();
  for (const line of sections.SKILLS) {
    const [name, rawScope = '', rawVer = ''] = line.split('\t');
    const key = String(name || '').trim().toLowerCase();
    if (!key) continue;
    const scope = scopeAlias[rawScope.trim()] || rawScope.trim();
    const version = rawVer.trim().replace(/^["']|["']$/g, '') || null;
    const cur = skillMap.get(key) || { key, id: name.trim(), name: name.trim(), version, source: null, scopes: [], duplicateStatus: null };
    if (version && !cur.version) cur.version = version;
    if (scope && !cur.scopes.includes(scope)) cur.scopes.push(scope);
    skillMap.set(key, cur);
  }
  const skills = [...skillMap.values()].map((s) => {
    s.scopes.sort();
    return { ...s, fingerprint: null };
  });

  const configs = [];
  const rules = [];
  const shellProfiles = [];
  const statuslines = [];
  const mcps = [];

  const fileLines = sections.FILES;
  for (let i = 0; i < fileLines.length; i += 1) {
    if (fileLines[i] !== FILE_DELIM) continue;
    const header = fileLines[i + 1] || '';
    const b64 = fileLines[i + 2] || '';
    i += 2;
    const [cat, key, harness, disp] = header.split('\t');
    if (!cat || !key || !disp || isAuthOrSecretPath(disp)) continue;
    let decoded = '';
    try {
      decoded = Buffer.from(b64.trim(), 'base64').toString('utf8');
    } catch {
      continue;
    }
    const isShell = cat === 'shellProfiles';
    const redacted = redactFileTextForWire(decoded, { filePath: disp, isShell });
    if (cat === 'configs') {
      configs.push({
        key: key.toLowerCase(),
        harness,
        name: `${harness} (${disp.split('/').pop()})`,
        displayPath: disp,
        format: disp.endsWith('.toml') ? 'toml' : disp.endsWith('.yaml') ? 'yaml' : 'json',
        bytes: redacted.bytes,
        redacted: redacted.redacted,
        fingerprint: redacted.sha256.slice(0, 16),
        ...(includeContent ? { content: redacted.text } : {}),
      });
      // Extract safe redacted Claude statusLine if present in settings.json
      if (harness === 'claude' && disp.endsWith('settings.json')) {
        const sl = extractWslClaudeStatusline(redacted.text, disp, includeContent);
        if (sl) statuslines.push(sl);
      }
    } else if (cat === 'rules') {
      rules.push({
        key: key.toLowerCase(),
        name: disp.split('/').pop() || key,
        harness,
        displayPath: disp,
        scope: 'global',
        bytes: redacted.bytes,
        redacted: redacted.redacted,
        fingerprint: redacted.sha256.slice(0, 16),
        ...(includeContent ? { content: redacted.text } : {}),
      });
    } else if (cat === 'shellProfiles') {
      shellProfiles.push({
        key: key.toLowerCase(),
        name: disp,
        shell: harness,
        displayPath: disp,
        pathAdditions: [],
        aiEnvNames: [],
        maskedAssignments: redacted.redacted ? 1 : 0,
        bytes: redacted.bytes,
        fingerprint: redacted.sha256.slice(0, 16),
        ...(includeContent ? { content: redacted.text } : {}),
      });
    }
  }

  const normHarnesses = (Array.isArray(harnesses) ? harnesses : [])
    .filter((h) => h && h.installed)
    .map((h) => ({
      key: String(h.id || '').toLowerCase(),
      id: String(h.id || '').toLowerCase(),
      name: String(h.name || h.id),
      version: h.installedVersion || h.version || null,
      latestVersion: h.latestVersion || null,
      installType: h.installType || null,
      source: h.source || 'wsl',
    }));

  const normLsps = (Array.isArray(lsps) ? lsps : [])
    .filter((l) => l && l.installed !== false)
    .map((l) => ({
      key: String(l.id || l.name || '').toLowerCase(),
      id: String(l.id || l.name || '').toLowerCase(),
      name: String(l.name || l.id),
      version: l.installedVersion || l.version || null,
      onPath: Boolean(l.onPath ?? true),
      harnesses: Array.isArray(l.harnesses) ? l.harnesses : [],
    }));

  return redactPayloadDeep({
    schemaVersion: INVENTORY_SCHEMA_VERSION,
    capturedAt: new Date().toISOString(),
    redacted: true,
    host: {
      label: `WSL (${distro})`,
      osFamily: 'linux',
      platform: 'linux',
      arch,
      isWsl: true,
      wslDistro: distro,
      appVersion: null,
      environmentId: null,
    },
    harnesses: normHarnesses,
    utilities,
    lsps: normLsps,
    apps: [],
    mcps,
    skills,
    statuslines,
    rules,
    configs,
    shellProfiles,
  });
}

/**
 * Collect a strictly redacted inventory snapshot from a local WSL distro on Windows.
 * Refuses to wake stopped distros unless `allowStart` (`--scan`) is passed.
 *
 * @param {string | null | undefined} requestedDistro
 * @param {{ allowStart?: boolean, includeContent?: boolean, signal?: AbortSignal | null, isWin?: boolean, listWslDistrosFn?: any, scanWslDistroFn?: any, execCaptureFn?: any }} [opts]
 * @feature wsl-probe
 * @feature subprocess
 * @boundary Collects a read-only, strictly redacted WSL distro inventory via wsl.exe with shell: false and --noprofile --norc, never reading protected auth files.
 */
export async function collectWslInventorySnapshot(requestedDistro = null, opts = {}) {
  const isWin = opts.isWin ?? IS_WIN;
  if (!isWin) {
    throw Object.assign(
      new Error('`--wsl` comparison is only available on Windows hosts with WSL installed. Use `--url <remote-url>` to compare with a remote Linux/WSL `hm` instance over LAN.'),
      { code: 'WSL_UNAVAILABLE', exitCode: 2 }
    );
  }
  const listFn = opts.listWslDistrosFn || listWslDistros;
  const scanFn = opts.scanWslDistroFn || scanWslDistro;
  const execFn = opts.execCaptureFn || execCapture;

  const info = await listFn({ signal: opts.signal });
  if (!info?.available || !Array.isArray(info.distros) || info.distros.length === 0) {
    throw Object.assign(new Error(info?.error || 'No WSL distributions found on this host.'), {
      code: 'WSL_UNAVAILABLE',
      exitCode: 1,
    });
  }

  let chosen = null;
  if (requestedDistro && String(requestedDistro).trim()) {
    const name = String(requestedDistro).trim();
    if (!SAFE_DISTRO_NAME_RE.test(name)) {
      throw Object.assign(new Error(`Invalid WSL distro name "${name}".`), { code: 'INVALID_ARG', exitCode: 2 });
    }
    chosen = info.distros.find((d) => d.name.toLowerCase() === name.toLowerCase()) || null;
    if (!chosen) {
      const names = info.distros.map((d) => d.name).join(', ');
      throw Object.assign(new Error(`WSL distro "${name}" not found. Available: ${names}.`), {
        code: 'WSL_DISTRO_NOT_FOUND',
        exitCode: 1,
      });
    }
  } else {
    chosen =
      info.distros.find((d) => d.state === 'Running' && d.isDefault) ||
      info.distros.find((d) => d.state === 'Running') ||
      info.distros.find((d) => d.isDefault) ||
      info.distros[0];
  }

  if (chosen.state !== 'Running' && !opts.allowStart) {
    throw Object.assign(
      new Error(`WSL distro "${chosen.name}" is Stopped. Start it first or pass \`--scan\` to allow probing a stopped distro.`),
      { code: 'WSL_DISTRO_STOPPED', exitCode: 1 }
    );
  }

  const wslExe = resolveTrustedWslExe(opts) || (typeof opts.execCaptureFn === 'function' ? 'wsl.exe' : null);
  if (!wslExe) {
    throw Object.assign(new Error('WSL executable could not be resolved in System32.'), {
      code: 'WSL_UNAVAILABLE',
      exitCode: 1,
    });
  }

  const [wslScan, probeRes] = await Promise.all([
    scanFn(chosen.name, { signal: opts.signal, offline: true }),
    execFn(
      wslExe,
      ['-d', chosen.name, '--', 'env', '-u', 'BASH_ENV', 'bash', '--noprofile', '--norc', '-c', buildWslCompareProbeScript()],
      { timeoutMs: 15_000, signal: opts.signal }
    ),
  ]);

  if (probeRes?.aborted) {
    throw Object.assign(new Error('WSL compare probe aborted.'), { name: 'AbortError', code: 'ABORT_ERR', exitCode: 130 });
  }
  if (probeRes?.timedOut || probeRes?.code !== 0) {
    const detail = (probeRes?.stderr || probeRes?.error || `exit code ${probeRes?.code ?? '?'}`).trim();
    throw Object.assign(new Error(`WSL compare probe failed for "${chosen.name}": ${probeRes?.timedOut ? 'timed out' : detail}`), {
      code: 'WSL_PROBE_FAILED',
      exitCode: 1,
    });
  }
  const rawStdout = String(probeRes?.stdout || '');
  if (!rawStdout.includes(END_SENTINEL)) {
    throw Object.assign(new Error(`WSL compare probe output for "${chosen.name}" was incomplete (missing end sentinel).`), {
      code: 'WSL_PROBE_INCOMPLETE',
      exitCode: 1,
    });
  }

  return parseWslCompareProbeOutput(rawStdout, {
    distro: chosen.name,
    harnesses: wslScan?.harnesses || [],
    lsps: wslScan?.lsps || [],
    includeContent: opts.includeContent !== false,
  });
}
