import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactSensitiveOutput } from '../redaction.js';
import { buildRedactedDoctorHandoffPrompt } from '../doctor-tier3.js';
import {
  TROUBLESHOOT_CONTEXT_MAX_BYTES,
  TROUBLESHOOT_MCP_SERVER_NAME,
} from '../troubleshoot-session.js';
import { buildOriginWorkspaceMaskers } from '../troubleshoot-context.js';
import { formatTomlString } from '../parsers/toml.js';
import {
  buildSafeCmdBatchArgs,
  resolveWindowsCmdExe,
  resolveWindowsCommand,
  resolveWindowsNpmNodeShim,
  resolveWindowsPowerShellExe,
} from '../updater.js';

export { redactSensitiveOutput, buildRedactedDoctorHandoffPrompt };
import {
  UNSAFE_PATH_CTRL_RE,
  resolveApprovedWinTarget,
  collectExcludedWinDirs,
  isWindowsPathInsideExcludedCwd,
  buildFilteredWinResolveOpts,
  resolveApprovedPosixTarget,
  collectExcludedPosixDirs,
  isPosixPathInsideExcludedCwd,
  isExecutablePosixFile,
  resolvePosixCommandOutsideCwd,
} from '../safe-env.js';

export {
  buildSafeHandoffEnv,
  resolveSafeExternalCommand,
} from '../safe-env.js';

const TROUBLESHOOT_AGENT_DEFS = Object.freeze([
  { id: 'claude', defaultName: 'Claude Code', defaultCmd: 'claude', promptMode: 'positional', mcpMode: 'mcp-config-flag' },
  { id: 'codex', defaultName: 'OpenAI Codex CLI', defaultCmd: 'codex', promptMode: 'positional', mcpMode: 'codex-config-override' },
  { id: 'opencode', defaultName: 'OpenCode', defaultCmd: 'opencode', promptMode: 'flag', promptFlag: '--prompt', mcpMode: 'global-cwd' },
  { id: 'agy', defaultName: 'Antigravity CLI', defaultCmd: 'agy', promptMode: 'flag', promptFlag: '--prompt-interactive', mcpMode: 'global-cwd' },
  { id: 'hermes', defaultName: 'Hermes Agent', defaultCmd: 'hermes', promptMode: 'interactive', mcpMode: 'global-cwd' },
  { id: 'gemini', defaultName: 'Gemini CLI', defaultCmd: 'gemini', promptMode: 'flag', promptFlag: '--prompt-interactive', mcpMode: 'global-cwd' },
  { id: 'aider', defaultName: 'Aider', defaultCmd: 'aider', promptMode: 'interactive', mcpMode: 'cli-fallback' },
  { id: 'pi', defaultName: 'Pi Coding Agent', defaultCmd: 'pi', promptMode: 'interactive', mcpMode: 'cli-fallback' },
]);

const TROUBLESHOOT_AGENT_MAP = new Map(TROUBLESHOOT_AGENT_DEFS.map((d, idx) => [d.id, { ...d, rank: idx }]));
const HERDR_PLAIN_WINDOWS_TOKEN_RE = /^[A-Za-z0-9_@+=:,./\\-]+$/;
const HM_BIN_PATH = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));

/**
 * Format a string literal for a TOML `-c key="value"` override (escapes `\` before `"`).
 *
 * @param {string} val
 * @returns {string}
 */
const tomlQuoteString = (val) => formatTomlString(val);

/**
 * Resolve effective `--allow-write` for one-shot troubleshooting MCP servers.
 * Defaults to `config.troubleshootAllowWrite !== false`, forced `false` in remote read-only mode.
 *
 * @param {{ config?: Record<string, any> | null, remoteReadOnly?: boolean, allowMutations?: boolean }} [opts]
 * @returns {boolean}
 */
export function resolveEffectiveTroubleshootAllowWrite({ config, remoteReadOnly = false, allowMutations = true } = {}) {
  if (remoteReadOnly || allowMutations === false) return false;
  return config?.troubleshootAllowWrite !== false;
}

/**
 * Build safe one-shot MCP CLI flags for a troubleshooting agent when a sandbox session is active.
 * Never emits flags for `cmd-batch`, and omits `--mcp-config` / `-c` on Windows `herdr` when
 * paths contain characters (spaces, quotes) incompatible with `buildHerdrPaneCommand`.
 *
 * @param {{ id: string, mcpMode?: string, resolution?: string, useCmdBatch?: boolean }} agent
 * @param {{ sessionDir?: string, mcpConfigPath?: string, allowWrite?: boolean } | null | undefined} session
 * @param {{ platform?: string, muxBackend?: string | null, nodeExecPath?: string, hmBinPath?: string, enableCodexMcpConfig?: boolean }} [opts]
 * @returns {string[]}
 */
export function buildAgentMcpArgs(agent, session, opts = {}) {
  if (!agent || !session?.sessionDir || agent.resolution === 'cmd-batch' || agent.useCmdBatch) {
    return [];
  }
  const platform = opts.platform || process.platform;
  const isWinHerdr = platform === 'win32' && opts.muxBackend === 'herdr';
  const def = TROUBLESHOOT_AGENT_MAP.get(agent.id);
  const mcpMode = agent.mcpMode || def?.mcpMode || 'cli-fallback';

  if (mcpMode === 'mcp-config-flag' && typeof session.mcpConfigPath === 'string' && session.mcpConfigPath.trim()) {
    const cfgPath = session.mcpConfigPath.trim();
    if (isWinHerdr && !HERDR_PLAIN_WINDOWS_TOKEN_RE.test(cfgPath)) {
      return [];
    }
    return ['--mcp-config', cfgPath];
  }

  if (mcpMode === 'codex-config-override' && opts.enableCodexMcpConfig !== false) {
    // Windows herdr pane shells cannot safely quote TOML values with quotes/brackets/spaces.
    if (isWinHerdr) return [];
    const nodeExec = typeof opts.nodeExecPath === 'string' && opts.nodeExecPath.trim() ? opts.nodeExecPath.trim() : process.execPath;
    const hmBin = typeof opts.hmBinPath === 'string' && opts.hmBinPath.trim() ? opts.hmBinPath.trim() : HM_BIN_PATH;
    const mcpArgs = [hmBin, 'mcp-server', '--session', session.sessionDir];
    if (session.allowWrite === true) mcpArgs.push('--allow-write');
    const argsToml = `[${mcpArgs.map(tomlQuoteString).join(', ')}]`;
    return [
      '-c',
      `mcp_servers.${TROUBLESHOOT_MCP_SERVER_NAME}.command=${tomlQuoteString(nodeExec)}`,
      '-c',
      `mcp_servers.${TROUBLESHOOT_MCP_SERVER_NAME}.args=${argsToml}`,
    ];
  }

  return [];
}

/**
 * Build a single-line initial prompt for an isolated troubleshooting sandbox session.
 * Never embeds untrusted output or secrets.
 *
 * @param {{ ok?: boolean, cancelled?: boolean, exitCode?: number | null, signal?: string | null, clipboardCopied?: boolean, platform?: string }} [opts]
 * @returns {string}
 */
export function buildSandboxTroubleshootPrompt({
  ok = undefined,
  cancelled = false,
  exitCode = null,
  signal = null,
  clipboardCopied = true,
  platform = process.platform,
} = {}) {
  const statusStr = formatBundleStatus({ ok, cancelled, exitCode, signal });
  const pasteKey = getPasteShortcutLabel(platform);
  const clipNote = clipboardCopied ? ` (also copied for ${pasteKey})` : '';
  const raw =
    `Help troubleshoot a Harness Manager (hm) issue (status: ${statusStr}). ` +
    `Read AGENTS.md and context.md in this isolated workspace${clipNote}, and use hm MCP tools or hm troubleshoot-report.`;
  return sanitizeShortPrompt(raw, 220);
}

const OVERSIZED_MODAL_REDACT_MARKER =
  '[... oversized output omitted (> 512 KiB): safe structural secret redaction cannot be guaranteed ...]';

/**
 * Wrap a redacted diagnostic bundle with isolated sandbox instructions for clipboard-only
 * harnesses (e.g. Aider, Pi, Hermes, or Windows `.cmd` shims) that do not receive a CLI
 * prompt argument or automatically load `AGENTS.md`.
 * Applies the same fail-closed >512 KiB redaction and origin-workspace masking as session files.
 *
 * @param {string} bundle
 * @param {{ allowWrite?: boolean, trigger?: string, triggerScope?: string, originCwd?: string | null, homeDir?: string }} [opts]
 * @returns {string}
 */
export function buildSandboxClipboardBundle(
  bundle,
  { allowWrite = true, trigger = 'doctor-item', triggerScope = 'host', originCwd = null, homeDir } = {}
) {
  const writeNote = allowWrite
    ? 'Write tools (`hm_backup_create`, `hm_doctor_fix`) are enabled via `hm_troubleshoot` MCP.'
    : 'Read-only MCP mode: inspect and guide fixes without mutating via `hm_doctor_fix`.';
  const header = [
    '## Harness Manager (`hm`) Troubleshooting Sandbox',
    'You are running in an isolated temporary scratch workspace (NOT the user\'s project repository).',
    `- Full redacted diagnostics are in \`context.md\` and \`context.json\` (trigger: \`${trigger}\`, scope: \`${triggerScope}\`). ${writeNote}`,
    '- Read `AGENTS.md` for full instructions. Return results via `hm_troubleshoot` MCP (`hm_session_context`, `hm_doctor_recheck`, `hm_session_draft_bug`, `hm_session_report_fix`) or CLI fallback:',
    '  - `hm troubleshoot-report recheck --json-stdin`',
    '  - `hm troubleshoot-report bug --json-stdin`',
    '  - `hm troubleshoot-report fix --json-stdin`',
    '- NEVER run `gh issue create`, `hm bug-report --gh`, or `hm bug-report --open` directly, and never print raw secrets.',
  ].join('\n');
  const rawBody = typeof bundle === 'string' ? bundle.trim() : '';
  if (!rawBody) return header;
  const maskers = buildOriginWorkspaceMaskers(originCwd, homeDir);
  const maskText = (text) => maskers.reduce((acc, re) => acc.replace(re, '<workspace>'), text);
  const preMasked = maskers.length > 0 ? maskText(rawBody) : rawBody;
  const safeBody =
    preMasked.length > TROUBLESHOOT_CONTEXT_MAX_BYTES
      ? OVERSIZED_MODAL_REDACT_MARKER
      : maskText(redactSensitiveOutput(preMasked, { homeDir, maxInputChars: TROUBLESHOOT_CONTEXT_MAX_BYTES }));
  return `${header}\n\n${safeBody}`;
}

/**
 * Build final launch args for a troubleshooting agent (prefixArgs + optional MCP args + prompt args).
 *
 * @param {any} def
 * @param {string[]} prefixArgs
 * @param {string} resolution
 * @param {boolean} usesClipboardOnly
 * @param {string} prompt
 * @param {Record<string, any>} [launchOpts]
 * @returns {string[]}
 */
function assembleAgentArgs(def, prefixArgs, resolution, usesClipboardOnly, prompt = '', launchOpts = {}) {
  if (resolution === 'cmd-batch') {
    return [...prefixArgs];
  }
  const mcpArgs = launchOpts?.session
    ? buildAgentMcpArgs({ id: def.id, mcpMode: def.mcpMode, resolution }, launchOpts.session, launchOpts)
    : [];
  if (usesClipboardOnly) {
    return [...prefixArgs, ...mcpArgs];
  }
  const cleanPrompt = sanitizeShortPrompt(prompt, 240);
  if (!cleanPrompt) {
    return [...prefixArgs, ...mcpArgs];
  }
  if (def.promptMode === 'positional') {
    // Claude defines `--mcp-config <configs...>` as variadic: `--` stops it from consuming the prompt as a second config.
    if (mcpArgs.length > 0 && def.mcpMode === 'mcp-config-flag') {
      return [...prefixArgs, ...mcpArgs, '--', cleanPrompt];
    }
    return [...prefixArgs, ...mcpArgs, cleanPrompt];
  }
  if (def.promptMode === 'flag' && typeof def.promptFlag === 'string' && def.promptFlag) {
    return [...prefixArgs, ...mcpArgs, def.promptFlag, cleanPrompt];
  }
  return [...prefixArgs, ...mcpArgs];
}

function formatBundleStatus({ ok, cancelled, exitCode, signal = null }) {
  if (cancelled) return 'cancelled';
  if (signal) return `failed (signal ${signal})`;
  if (ok === true) {
    return Number.isInteger(exitCode) ? `succeeded (exit code ${exitCode})` : 'succeeded';
  }
  if (ok === false) {
    return Number.isInteger(exitCode) ? `failed (exit code ${exitCode})` : 'failed';
  }
  if (Number.isInteger(exitCode)) {
    return exitCode === 0 ? 'succeeded (exit code 0)' : `failed (exit code ${exitCode})`;
  }
  return 'error / diagnostic';
}

function chooseSafeMarkdownFence(text) {
  let longest = 0;
  let cur = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '`') {
      cur++;
      if (cur > longest) longest = cur;
    } else {
      cur = 0;
    }
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

function normalizeRedactedLines(lines, homeDir, truncatedHead = false) {
  const rawJoined = Array.isArray(lines)
    ? lines.map((entry) => String(entry ?? '')).join('\n')
    : typeof lines === 'string'
      ? lines
      : '';
  if (!rawJoined) return [];
  if (rawJoined.length > TROUBLESHOOT_CONTEXT_MAX_BYTES) {
    return [OVERSIZED_MODAL_REDACT_MARKER];
  }
  const flat = redactSensitiveOutput(rawJoined, {
    homeDir,
    truncatedHead,
    maxInputChars: TROUBLESHOOT_CONTEXT_MAX_BYTES,
  }).split('\n');
  while (flat.length > 0 && flat[flat.length - 1] === '') {
    flat.pop();
  }
  return flat;
}

/**
 * Produce a clean, structured, redacted Markdown troubleshooting bundle ready to copy
 * into the clipboard or hand off to an installed AI coding agent.
 */
export function buildTroubleshootingBundle({
  title = 'Harness Manager Output',
  commandLabel = null,
  ok = undefined,
  cancelled = false,
  exitCode = null,
  signal = null,
  truncatedHead = false,
  lines = [],
  appVersion = 'unknown',
  platform = process.platform,
  arch = process.arch,
  nodeVersion = process.version,
  homeDir = undefined,
  maxLines = 150,
} = {}) {
  const safeMaxLines = Math.max(1, Math.min(500, Math.floor(Number(maxLines) || 150)));
  const cleanTitle = redactSensitiveOutput(title || 'Harness Manager Output', { homeDir })
    .replace(/\n+/g, ' ')
    .trim();
  const cleanCmd = commandLabel
    ? redactSensitiveOutput(commandLabel, { homeDir }).replace(/\n+/g, ' ').trim()
    : '';
  const statusStr = formatBundleStatus({ ok, cancelled, exitCode, signal });

  const allLines = normalizeRedactedLines(lines, homeDir, truncatedHead);
  const trimmed = allLines.length > safeMaxLines ? allLines.slice(-safeMaxLines) : allLines;
  const outputBody = trimmed.length > 0 ? trimmed.join('\n') : '(no output captured)';
  const fence = chooseSafeMarkdownFence(outputBody);
  const outputHeading =
    allLines.length > safeMaxLines
      ? `### Output (last ${trimmed.length} of ${allLines.length} lines)`
      : `### Output (${trimmed.length} ${trimmed.length === 1 ? 'line' : 'lines'})`;

  const out = [
    'Help troubleshoot this Harness Manager (hm) issue:',
    '',
    `- **Title:** ${cleanTitle}`,
  ];
  if (cleanCmd) {
    out.push(`- **Command:** \`${cleanCmd.replace(/`/g, "'")}\``);
  }
  out.push(
    `- **Status:** ${statusStr}`,
    `- **Environment:** hm v${appVersion || 'unknown'} | ${platform} (${arch}) | Node ${nodeVersion}`,
    '',
    outputHeading,
    `${fence}text`,
    outputBody,
    fence,
    '',
    'Please diagnose the root cause and suggest the safest fix.'
  );
  return out.join('\n');
}

function sanitizeShortPrompt(prompt, maxLen = 220) {
  if (typeof prompt !== 'string') return '';
  const singleLine = prompt.replace(/[\0\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!singleLine) return '';
  if (singleLine.length <= maxLen) return singleLine;
  return singleLine.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…';
}

/**
 * Return the platform-appropriate paste shortcut label (`Cmd+V` on macOS, `Ctrl+V` elsewhere).
 */
export function getPasteShortcutLabel(platform = process.platform) {
  return platform === 'darwin' ? 'Cmd+V' : 'Ctrl+V';
}

/**
 * Build a fixed, single-line initial prompt with trusted status metadata only.
 * Never embeds untrusted command output or remote text into the auto-submitted CLI argument,
 * leaving diagnostic content for the user to review and paste separately.
 */
export function buildShortTroubleshootPrompt({
  ok = undefined,
  cancelled = false,
  exitCode = null,
  signal = null,
  clipboardCopied = true,
  platform = process.platform,
} = {}) {
  const statusStr = formatBundleStatus({ ok, cancelled, exitCode, signal });
  const pasteKey = getPasteShortcutLabel(platform);
  const pasteAction =
    platform === 'darwin' || platform === 'win32' ? pasteKey : `${pasteKey} (or Ctrl+Shift+V)`;
  const tail = clipboardCopied
    ? `The redacted bundle is in my clipboard — ask me to review and press ${pasteAction} to paste it before diagnosing.`
    : 'Ask me to paste the redacted diagnostic details next.';
  const raw = `Help troubleshoot a Harness Manager (hm) issue (status: ${statusStr}). ${tail}`;
  return sanitizeShortPrompt(raw, 220);
}

/**
 * Return installed interactive AI coding harnesses eligible for troubleshooting handoff,
 * using safe executable resolution (`resolveWindowsCommand` + `resolveWindowsNpmNodeShim`,
 * strictly `shell: false`, never bare `cmd.exe`, never shell interpolation).
 */
export function listTroubleshootingAgents(harnesses = [], opts = {}) {
  if (!Array.isArray(harnesses) || harnesses.length === 0) return [];
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  const fsOps = opts.fs || fs;
  const env = opts.env || process.env;
  const nodeExecPath = opts.nodeExecPath || process.execPath;
  const resolveOpts = { platform, fs: fsOps, env, processCwd: opts.processCwd, cwd: opts.cwd };

  const seen = new Set();
  const matched = [];
  for (const h of harnesses) {
    if (!h || h.installed !== true || typeof h.id !== 'string') continue;
    const id = h.id.trim().toLowerCase();
    if (!TROUBLESHOOT_AGENT_MAP.has(id) || seen.has(id)) continue;
    seen.add(id);
    matched.push({ harness: h, def: TROUBLESHOOT_AGENT_MAP.get(id) });
  }

  matched.sort((a, b) => a.def.rank - b.def.rank);

  if (matched.length === 0) return [];
  const excludedInfo = isWin
    ? collectExcludedWinDirs(resolveOpts, fsOps)
    : collectExcludedPosixDirs(resolveOpts, fsOps);
  const filteredWinOpts = isWin ? buildFilteredWinResolveOpts(resolveOpts, fsOps, excludedInfo) : null;

  const agents = [];
  for (const { harness, def } of matched) {
    const rawPath =
      typeof harness.activePath === 'string' && harness.activePath.trim() && !UNSAFE_PATH_CTRL_RE.test(harness.activePath)
        ? harness.activePath.trim()
        : null;

    let cmd = null;
    let prefixArgs = [];
    let usesClipboardOnly = def.promptMode === 'interactive';
    let resolution = 'native';

    if (isWin) {
      let target = rawPath || def.defaultCmd;
      let optsForResolve = resolveOpts;
      if (rawPath && isWindowsPathInsideExcludedCwd(rawPath, resolveOpts, fsOps, excludedInfo)) {
        target = def.defaultCmd;
        optsForResolve = filteredWinOpts;
      } else if (!rawPath) {
        optsForResolve = filteredWinOpts;
      }
      let resolved = resolveWindowsCommand(target, optsForResolve);
      if (
        (resolved.blockedCwdShadow ||
          !resolved.path ||
          UNSAFE_PATH_CTRL_RE.test(resolved.path) ||
          isWindowsPathInsideExcludedCwd(resolved.path, resolveOpts, fsOps, excludedInfo)) &&
        target !== def.defaultCmd
      ) {
        resolved = resolveWindowsCommand(def.defaultCmd, filteredWinOpts);
      }
      if (
        resolved.blockedCwdShadow ||
        !resolved.path ||
        UNSAFE_PATH_CTRL_RE.test(resolved.path) ||
        isWindowsPathInsideExcludedCwd(resolved.path, resolveOpts, fsOps, excludedInfo)
      ) {
        continue;
      }
      const approvedWinPath = resolveApprovedWinTarget(resolved.path, fsOps);
      if (
        UNSAFE_PATH_CTRL_RE.test(approvedWinPath) ||
        isWindowsPathInsideExcludedCwd(approvedWinPath, resolveOpts, fsOps, excludedInfo)
      ) {
        continue;
      }
      let st = null;
      try {
        st = fsOps.statSync(approvedWinPath);
      } catch {
        st = null;
      }
      if (!st || !st.isFile()) {
        continue;
      }
      const lowerPath = approvedWinPath.toLowerCase();
      if (resolved.isBatch) {
        const shimScript = resolveWindowsNpmNodeShim(approvedWinPath, fsOps);
        if (shimScript) {
          const approvedScript = resolveApprovedWinTarget(shimScript, fsOps);
          // Check both lexical and canonical realpath of the final script so linked project packages cannot execute
          if (
            isWindowsPathInsideExcludedCwd(shimScript, resolveOpts, fsOps, excludedInfo) ||
            isWindowsPathInsideExcludedCwd(approvedScript, resolveOpts, fsOps, excludedInfo)
          ) {
            continue;
          }
          cmd = nodeExecPath;
          prefixArgs = [approvedScript];
          resolution = 'node-shim';
        } else {
          // Non-Node .cmd/.bat paths containing literal '%' cannot be safely passed literally via cmd.exe /c
          if (approvedWinPath.includes('%')) continue;
          const cmdExe = resolveWindowsCmdExe(resolveOpts);
          if (!cmdExe) continue;
          cmd = cmdExe;
          const baseBatchArgs = buildSafeCmdBatchArgs(approvedWinPath, []);
          // Disable delayed expansion (/v:off) so literal '!' in valid paths is never expanded
          prefixArgs = baseBatchArgs[0] === '/d' ? ['/d', '/v:off', ...baseBatchArgs.slice(1)] : ['/d', '/v:off', ...baseBatchArgs];
          usesClipboardOnly = true;
          resolution = 'cmd-batch';
        }
      } else if (lowerPath.endsWith('.ps1')) {
        const psExe = resolveWindowsPowerShellExe(resolveOpts);
        if (!psExe) continue;
        cmd = psExe;
        // Respect the user's PowerShell ExecutionPolicy (no -ExecutionPolicy Bypass override)
        prefixArgs = ['-NoProfile', '-File', approvedWinPath];
        resolution = 'powershell';
      } else if (lowerPath.endsWith('.exe') || lowerPath.endsWith('.com')) {
        // Canonical target is verified outside the checkout; preserve the approved launcher path for multicall symlinks
        cmd = path.win32.resolve(resolved.path);
      } else {
        continue;
      }
    } else {
      let candidatePosix = null;
      if (rawPath && rawPath.startsWith('/')) {
        if (
          isExecutablePosixFile(rawPath, fsOps) &&
          !isPosixPathInsideExcludedCwd(rawPath, resolveOpts, fsOps, excludedInfo)
        ) {
          candidatePosix = path.posix.resolve(rawPath);
        } else {
          candidatePosix = resolvePosixCommandOutsideCwd(def.defaultCmd, resolveOpts, fsOps, excludedInfo);
        }
      } else {
        candidatePosix = resolvePosixCommandOutsideCwd(def.defaultCmd, resolveOpts, fsOps, excludedInfo);
      }
      if (!candidatePosix) {
        continue;
      }
      const canonicalTarget = resolveApprovedPosixTarget(candidatePosix, fsOps);
      // Verify both the launcher path and its canonical target are executable and outside the checkout,
      // while preserving the approved launcher name as argv[0] for multicall shims (e.g. mise/asdf).
      if (
        !isExecutablePosixFile(canonicalTarget, fsOps) ||
        isPosixPathInsideExcludedCwd(candidatePosix, resolveOpts, fsOps, excludedInfo) ||
        isPosixPathInsideExcludedCwd(canonicalTarget, resolveOpts, fsOps, excludedInfo)
      ) {
        continue;
      }
      cmd = candidatePosix;
    }

    const argsBuilder = (prompt = '', launchOpts = {}) =>
      assembleAgentArgs(def, prefixArgs, resolution, usesClipboardOnly, prompt, launchOpts);

    agents.push({
      id: def.id,
      name: typeof harness.name === 'string' && harness.name.trim() ? harness.name.trim() : def.defaultName,
      activePath: rawPath || cmd,
      cmd,
      argsBuilder,
      promptMode: def.promptMode,
      promptFlag: def.promptFlag || null,
      mcpMode: def.mcpMode || 'cli-fallback',
      usesClipboardOnly,
      useCmdBatch: resolution === 'cmd-batch',
      resolution,
    });
  }

  return agents;
}
