import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { execCapture } from './scanner.js';
import { resolveWindowsCommand, resolveWindowsPowerShellExe } from './updater.js';
import { getHostArch, readPeArch, readElfArch, normalizeAppxArch, evaluateArchMatch } from './arch.js';
import { IS_WIN } from './platform.js';

const HOME = os.homedir();
const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const PROGRAM_FILES = process.env.ProgramFiles || 'C:\\Program Files';

/**
 * Curated catalog of companion AI desktop apps & AI-native IDEs on Windows.
 */
export const DESKTOP_CATALOG = [
  {
    id: 'claude-desktop',
    name: 'Claude Desktop',
    vendor: 'Anthropic',
    category: 'Desktop App',
    harnessId: 'claude',
    appxNames: ['Claude'],
    exePaths: [
      path.join(LOCAL_APPDATA, 'AnthropicClaude', 'claude.exe'),
    ],
    homepage: 'https://claude.ai/download',
    description: 'Anthropic desktop app with Claude Code, Cowork, and local MCP support.',
  },
  {
    id: 'codex-desktop',
    name: 'OpenAI Codex',
    vendor: 'OpenAI',
    category: 'Desktop App',
    harnessId: 'codex',
    appxNames: ['OpenAI.Codex'],
    exePaths: [],
    homepage: 'https://openai.com/codex',
    description: 'OpenAI native Codex desktop companion app.',
  },
  {
    id: 'chatgpt-desktop',
    name: 'ChatGPT Desktop',
    vendor: 'OpenAI',
    category: 'Desktop App',
    harnessId: 'codex',
    appxNames: ['OpenAI.ChatGPT-Desktop'],
    exePaths: [],
    homepage: 'https://openai.com/chatgpt/download',
    description: 'OpenAI ChatGPT native Windows desktop app.',
  },
  {
    id: 'opencode-desktop',
    name: 'OpenCode Desktop',
    vendor: 'Anomaly / SST',
    category: 'Desktop App',
    harnessId: 'opencode',
    appxNames: [],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', '@opencode-aidesktop', 'OpenCode.exe'),
      path.join(LOCAL_APPDATA, 'Programs', 'OpenCode', 'OpenCode.exe'),
    ],
    homepage: 'https://opencode.ai',
    description: 'OpenCode native desktop client for multi-model coding sessions.',
  },
  {
    id: 'antigravity-ide',
    name: 'Antigravity',
    vendor: 'Google',
    category: 'AI IDE',
    harnessId: 'agy',
    appxNames: [],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', 'antigravity', 'Antigravity.exe'),
      path.join(PROGRAM_FILES, 'Antigravity', 'Antigravity.exe'),
    ],
    homepage: 'https://antigravity.google',
    description: 'Google Antigravity agentic IDE companion to the agy CLI.',
  },
  {
    id: 'cursor-ide',
    name: 'Cursor',
    vendor: 'Cursor',
    category: 'AI IDE',
    harnessId: 'cursor',
    appxNames: [],
    exePaths: [
      path.join(PROGRAM_FILES, 'cursor', 'Cursor.exe'),
      path.join(LOCAL_APPDATA, 'Programs', 'cursor', 'Cursor.exe'),
    ],
    homepage: 'https://cursor.com',
    description: 'AI-native code editor bundling the Cursor CLI.',
  },
  {
    id: 'windsurf-ide',
    name: 'Windsurf',
    vendor: 'Codeium',
    category: 'AI IDE',
    harnessId: null,
    appxNames: [],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', 'Windsurf', 'Windsurf.exe'),
      path.join(PROGRAM_FILES, 'Windsurf', 'Windsurf.exe'),
    ],
    homepage: 'https://windsurf.com',
    description: 'Agentic AI IDE with Cascade workflows.',
  },
  {
    id: 'vscode',
    name: 'VS Code',
    vendor: 'Microsoft',
    category: 'AI IDE',
    harnessId: 'copilot',
    appxNames: [],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe'),
      path.join(PROGRAM_FILES, 'Microsoft VS Code', 'Code.exe'),
    ],
    homepage: 'https://code.visualstudio.com',
    description: 'Visual Studio Code with GitHub Copilot & agent extensions.',
  },
  {
    id: 'hermes-desktop',
    name: 'Hermes Desktop',
    vendor: 'Nous Research',
    category: 'Desktop App',
    harnessId: 'hermes',
    appxNames: [],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', 'Hermes', 'Hermes.exe'),
    ],
    stampPath: path.join(LOCAL_APPDATA, 'hermes', 'desktop-build-stamp.json'),
    launchCmd: { cmd: 'hermes', args: ['desktop'], label: 'hermes desktop' },
    homepage: 'https://github.com/NousResearch/hermes-agent',
    description: 'Hermes Agent desktop UI & local build managed alongside the Hermes CLI.',
  },
  {
    id: 'goose-desktop',
    name: 'Goose Desktop',
    vendor: 'Block',
    category: 'Desktop App',
    harnessId: 'goose',
    appxNames: [],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', 'Goose', 'Goose.exe'),
      path.join(LOCAL_APPDATA, 'Goose', 'Goose.exe'),
    ],
    homepage: 'https://block.github.io/goose/',
    description: 'Block Goose desktop companion app with built-in MCP extensions.',
  },
  {
    id: 'warp-terminal',
    name: 'Warp',
    vendor: 'Warp',
    category: 'AI Terminal',
    harnessId: null,
    appxNames: [],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', 'Warp', 'warp.exe'),
      path.join(PROGRAM_FILES, 'Warp', 'warp.exe'),
    ],
    homepage: 'https://www.warp.dev',
    description: 'Agentic development environment & modern GPU terminal.',
  },
  {
    id: 'herdr-desktop',
    name: 'Herdr Desktop',
    vendor: 'Herdr',
    category: 'Desktop App',
    harnessId: 'herdr',
    appxNames: [],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', 'Herdr', 'Herdr.exe'),
      path.join(LOCAL_APPDATA, 'Programs', 'Herdr', 'Herdr Desktop.exe'),
      path.join(LOCAL_APPDATA, 'Programs', 'herdr-app', 'Herdr.exe'),
    ],
    arm64NativeStatus: 'x64-only',
    arm64Note: 'Herdr Desktop currently targets Windows x64; native ARM64 builds are tracked in herdrdev/herdr-app.',
    homepage: 'https://github.com/herdrdev/herdr-app',
    description: 'Herdr GUI desktop client wrapping persistent Herdr agent workspaces.',
  },
  {
    id: 'zed-editor',
    name: 'Zed Editor',
    vendor: 'Zed Industries',
    category: 'AI IDE',
    harnessId: null,
    appxNames: [],
    processNames: ['Zed.exe', 'zed', 'zeditor', 'zed-editor'],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', 'Zed', 'Zed.exe'),
      path.join(PROGRAM_FILES, 'Zed', 'Zed.exe'),
      path.join(LOCAL_APPDATA, 'Zed', 'Zed.exe'),
    ],
    homepage: 'https://zed.dev',
    description: 'High-performance Rust code editor with native Agent Panel, ACP harness integration, and built-in LSPs.',
  },
  {
    id: 'lm-studio',
    name: 'LM Studio',
    vendor: 'LM Studio',
    category: 'Local LLM',
    harnessId: null,
    appxNames: [],
    processNames: ['LM Studio.exe', 'lm-studio'],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', 'LM Studio', 'LM Studio.exe'),
      path.join(LOCAL_APPDATA, 'LM-Studio', 'LM Studio.exe'),
      path.join(PROGRAM_FILES, 'LM Studio', 'LM Studio.exe'),
    ],
    homepage: 'https://lmstudio.ai',
    description: 'Run local open-weight coding models with an OpenAI-compatible server for local harnesses.',
  },
  {
    id: 'kiro',
    name: 'Kiro',
    vendor: 'AWS',
    category: 'AI IDE',
    harnessId: null,
    appxNames: [],
    processNames: ['Kiro.exe', 'kiro'],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', 'Kiro', 'Kiro.exe'),
      path.join(PROGRAM_FILES, 'Kiro', 'Kiro.exe'),
    ],
    homepage: 'https://kiro.dev',
    description: 'AWS agentic IDE built around spec-driven development, agent hooks, and steering files.',
  },
  {
    id: 'void',
    name: 'Void Editor',
    vendor: 'Void',
    category: 'AI IDE',
    harnessId: null,
    appxNames: [],
    processNames: ['Void.exe', 'void'],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', 'Void', 'Void.exe'),
      path.join(PROGRAM_FILES, 'Void', 'Void.exe'),
    ],
    homepage: 'https://voideditor.com',
    description: 'Open-source VS Code fork for AI-assisted coding with local Ollama and direct API provider support.',
  },
  {
    id: 'trae',
    name: 'Trae IDE',
    vendor: 'ByteDance',
    category: 'AI IDE',
    harnessId: null,
    appxNames: [],
    processNames: ['Trae.exe', 'trae'],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', 'Trae', 'Trae.exe'),
      path.join(PROGRAM_FILES, 'Trae', 'Trae.exe'),
    ],
    homepage: 'https://www.trae.ai',
    description: 'Adaptive AI-native IDE with Builder autonomous multi-file workflows and native MCP integration.',
  },
  {
    id: 'pearai',
    name: 'PearAI',
    vendor: 'PearAI',
    category: 'AI IDE',
    harnessId: null,
    appxNames: [],
    processNames: ['PearAI.exe', 'pearai'],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', 'PearAI', 'PearAI.exe'),
      path.join(PROGRAM_FILES, 'PearAI', 'PearAI.exe'),
    ],
    homepage: 'https://trypear.ai',
    description: 'Open-source AI code editor integrating chat, inline diffs, and curated developer AI tools.',
  },
  {
    id: 'ollama',
    name: 'Ollama',
    vendor: 'Ollama',
    category: 'Local LLM',
    harnessId: null,
    appxNames: [],
    processNames: ['ollama app.exe', 'ollama.exe', 'ollama'],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', 'Ollama', 'ollama app.exe'),
      path.join(LOCAL_APPDATA, 'Programs', 'Ollama', 'ollama.exe'),
      path.join(PROGRAM_FILES, 'Ollama', 'ollama app.exe'),
      path.join(PROGRAM_FILES, 'Ollama', 'ollama.exe'),
    ],
    homepage: 'https://ollama.com',
    description: 'Local open-weight LLM runtime and desktop app powering offline coding harnesses and agents.',
  },
  {
    id: 'jan',
    name: 'Jan',
    vendor: 'Jan',
    category: 'Local LLM',
    harnessId: null,
    appxNames: [],
    processNames: ['Jan.exe', 'jan'],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', 'jan', 'Jan.exe'),
      path.join(LOCAL_APPDATA, 'Programs', 'Jan', 'Jan.exe'),
      path.join(PROGRAM_FILES, 'Jan', 'Jan.exe'),
    ],
    homepage: 'https://jan.ai',
    description: 'Open-source offline-first desktop AI client with local model downloads, MCP support, and OpenAI-compatible API.',
  },
  {
    id: 'anythingllm',
    name: 'AnythingLLM',
    vendor: 'Mintplex Labs',
    category: 'Local LLM',
    harnessId: null,
    appxNames: [],
    processNames: ['AnythingLLMDesktop.exe', 'anythingllm-desktop'],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', 'AnythingLLMDesktop', 'AnythingLLMDesktop.exe'),
      path.join(LOCAL_APPDATA, 'Programs', 'anythingllm-desktop', 'AnythingLLMDesktop.exe'),
      path.join(PROGRAM_FILES, 'AnythingLLMDesktop', 'AnythingLLMDesktop.exe'),
    ],
    homepage: 'https://anythingllm.com',
    description: 'All-in-one desktop AI workspace with built-in RAG, custom agents, MCP compatibility, and local LLM support.',
  },
  {
    id: 'cherry-studio',
    name: 'Cherry Studio',
    vendor: 'CherryHQ',
    category: 'Desktop App',
    harnessId: null,
    appxNames: [],
    processNames: ['Cherry Studio.exe', 'cherry-studio'],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', 'Cherry Studio', 'Cherry Studio.exe'),
      path.join(PROGRAM_FILES, 'Cherry Studio', 'Cherry Studio.exe'),
    ],
    homepage: 'https://cherry-ai.com',
    description: 'Open-source multi-provider desktop AI client with native MCP servers, knowledge bases, and coding assistants.',
  },
];

function cleanVersion(raw) {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  // Strip leading 'v' and trailing '.0' on 4-part Windows versions like 2.4.5.0 -> 2.4.5 when appropriate
  return trimmed.replace(/^v(?=\d)/i, '');
}

/**
 * Pure-Node fallback version reader for Electron/VS Code-based apps (no PowerShell needed).
 */
function readElectronFallbackVersion(exePath) {
  const dir = path.dirname(exePath);
  const candidates = [
    path.join(dir, 'resources', 'app', 'package.json'),
    path.join(dir, 'version'),
  ];
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      if (file.endsWith('.json')) {
        const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (pkg.version) return cleanVersion(pkg.version);
      } else {
        const txt = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/)[0];
        if (txt && /\d+\.\d+/.test(txt)) return cleanVersion(txt);
      }
    } catch {}
  }
  return null;
}

function classifyExeSource(exePath) {
  const lower = exePath.toLowerCase();
  if (lower.includes('\\windowsapps\\')) return 'MSIX Store';
  if (lower.includes('\\appdata\\local\\programs\\')) return 'LocalAppData';
  if (lower.includes('\\program files')) return 'Program Files';
  if (lower.includes('\\appdata\\local\\')) return 'LocalAppData';
  return 'Desktop exe';
}

/**
 * Single batched PowerShell probe to query MSIX packages + PE VersionInfo.ProductVersion
 * for detected desktop executables. Gracefully degrades if Appx is restricted.
 */
export async function probeWindowsDesktopMeta(appxNames, exePaths, opts = {}) {
  const execFn = typeof opts.execCapture === 'function' ? opts.execCapture : execCapture;
  const wantedAppx = JSON.stringify(Array.isArray(appxNames) ? appxNames : []);
  const wantedExes = JSON.stringify(Array.isArray(exePaths) ? exePaths : []);

  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$wantedAppx = @()
$wantedExes = @()
try {
  if ($env:HM_PROBE_APPX_JSON) {
    $parsedAppx = ConvertFrom-Json $env:HM_PROBE_APPX_JSON
    if ($null -ne $parsedAppx) {
      $wantedAppx = if ($parsedAppx -is [System.Array]) { $parsedAppx } else { @($parsedAppx) }
    }
  }
} catch {}
try {
  if ($env:HM_PROBE_EXES_JSON) {
    $parsedExes = ConvertFrom-Json $env:HM_PROBE_EXES_JSON
    if ($null -ne $parsedExes) {
      $wantedExes = if ($parsedExes -is [System.Array]) { $parsedExes } else { @($parsedExes) }
    }
  }
} catch {}
$appxOut = @()
$appxOk = $false
try {
  $pkgs = Get-AppxPackage -ErrorAction Stop | Where-Object { $wantedAppx -contains $_.Name }
  $appxOk = $true
  foreach ($p in $pkgs) {
    $appId = $null
    try {
      $manifest = Get-AppxPackageManifest $p
      $appId = @($manifest.Package.Applications.Application | Select-Object -ExpandProperty Id)[0]
    } catch {}
    $appxOut += [PSCustomObject]@{
      Name = $p.Name
      Version = [string]$p.Version
      Architecture = [string]$p.Architecture
      InstallLocation = $p.InstallLocation
      PackageFamilyName = $p.PackageFamilyName
      AppId = $appId
    }
  }
} catch {}
$exeOut = @{}
foreach ($ep in $wantedExes) {
  try {
    if (Test-Path -LiteralPath $ep) {
      $vi = (Get-Item -LiteralPath $ep).VersionInfo
      $ver = if ($vi.ProductVersion) { $vi.ProductVersion } else { $vi.FileVersion }
      if ($ver) { $exeOut[$ep] = ([string]$ver).Trim() }
    }
  } catch {}
}
[PSCustomObject]@{
  appxOk = $appxOk
  appx = $appxOut
  exeVersions = $exeOut
} | ConvertTo-Json -Depth 4 -Compress
`.trim();

  const parseMeta = (r) => {
    if (!r || r.code !== 0 || !String(r.stdout || '').trim()) return null;
    try {
      const parsed = JSON.parse(String(r.stdout).trim());
      return {
        appxOk: Boolean(parsed.appxOk),
        appx: Array.isArray(parsed.appx) ? parsed.appx : parsed.appx ? [parsed.appx] : [],
        exeVersions: parsed.exeVersions && typeof parsed.exeVersions === 'object' ? parsed.exeVersions : {},
      };
    } catch {
      return null;
    }
  };

  const psArgs = ['-NoProfile', '-NonInteractive', '-Command', psScript];
  const psEnv = {
    ...process.env,
    HM_PROBE_APPX_JSON: wantedAppx,
    HM_PROBE_EXES_JSON: wantedExes,
  };
  const resolveCmd = typeof opts.resolveWindowsCommand === 'function' ? opts.resolveWindowsCommand : resolveWindowsCommand;
  const resolvedPwsh = resolveCmd('pwsh');
  let primaryMeta = null;

  if (
    resolvedPwsh &&
    !resolvedPwsh.blockedCwdShadow &&
    !resolvedPwsh.isBatch &&
    typeof resolvedPwsh.path === 'string' &&
    path.isAbsolute(resolvedPwsh.path)
  ) {
    const res = await execFn(resolvedPwsh.path, psArgs, {
      timeoutMs: 6000,
      env: psEnv,
    });
    primaryMeta = parseMeta(res);
  }

  const needsAppxFallback = Boolean(
    Array.isArray(appxNames) && appxNames.length > 0 && primaryMeta && !primaryMeta.appxOk
  );
  if (!primaryMeta || needsAppxFallback) {
    const resolveWinPs =
      typeof opts.resolveWindowsPowerShellExe === 'function'
        ? opts.resolveWindowsPowerShellExe
        : resolveWindowsPowerShellExe;
    const winPsExe = resolveWinPs();
    if (winPsExe && path.isAbsolute(winPsExe)) {
      const fallbackRes = await execFn(winPsExe, psArgs, {
        timeoutMs: 6000,
        env: psEnv,
      });
      const fallbackMeta = parseMeta(fallbackRes);
      if (fallbackMeta) {
        if (primaryMeta) {
          return {
            appxOk: primaryMeta.appxOk || fallbackMeta.appxOk,
            appx: fallbackMeta.appxOk ? fallbackMeta.appx : primaryMeta.appx,
            exeVersions: { ...fallbackMeta.exeVersions, ...primaryMeta.exeVersions },
          };
        }
        return fallbackMeta;
      }
    }
  }

  return primaryMeta || { appxOk: false, appx: [], exeVersions: {} };
}

const LINUX_DESKTOP_SPECS = {
  'claude-desktop': { bins: ['/usr/bin/claude-desktop', '/opt/Claude/claude-desktop'], desktopRe: /claude/i },
  'opencode-desktop': { bins: ['/usr/bin/opencode-desktop', '/opt/OpenCode/opencode'], desktopRe: /opencode/i },
  'antigravity-ide': { bins: ['/usr/bin/antigravity', '/opt/Antigravity/antigravity'], desktopRe: /antigravity/i },
  'cursor-ide': { bins: ['/usr/bin/cursor', '/opt/cursor/cursor', path.join(HOME, 'Applications', 'cursor.AppImage')], desktopRe: /cursor/i },
  'windsurf-ide': { bins: ['/usr/bin/windsurf', '/opt/Windsurf/windsurf'], desktopRe: /windsurf/i },
  vscode: { bins: ['/usr/bin/code', '/usr/share/code/code', '/snap/bin/code'], desktopRe: /^code\.desktop$|visual-studio-code/i },
  'warp-terminal': { bins: ['/usr/bin/warp-terminal', '/opt/warpdotdev/warp-terminal/warp'], desktopRe: /warp/i },
  'goose-desktop': { bins: ['/usr/bin/goose-desktop', '/opt/Goose/goose'], desktopRe: /goose/i },
  'herdr-desktop': { bins: ['/usr/bin/herdr-app', '/opt/Herdr/herdr'], desktopRe: /herdr/i },
  'zed-editor': {
    bins: [
      path.join(HOME, '.local', 'bin', 'zed'),
      '/usr/bin/zeditor',
      '/opt/zed/bin/zed',
      '/usr/local/bin/zed',
      '/usr/bin/zed',
    ],
    desktopRe: /(?:^|[-.])zed(?:\.desktop|$)|^zed\b/i,
  },
  'lm-studio': {
    bins: ['/usr/bin/lm-studio', '/opt/LM Studio/lm-studio', path.join(HOME, 'Applications', 'LM-Studio.AppImage')],
    desktopRe: /lm[- ]?studio/i,
  },
  kiro: {
    bins: ['/usr/bin/kiro', '/opt/Kiro/kiro', path.join(HOME, 'Applications', 'Kiro.AppImage')],
    desktopRe: /^kiro(?:\.desktop)?$/i,
  },
  void: {
    bins: ['/usr/bin/void', '/opt/Void/void', path.join(HOME, 'Applications', 'Void.AppImage')],
    desktopRe: /^void(?:-editor)?(?:\.desktop)?$|^void editor$/i,
  },
  trae: {
    bins: ['/usr/bin/trae', '/opt/Trae/trae'],
    desktopRe: /^trae(?:\.desktop)?$|^trae ide$/i,
  },
  pearai: {
    bins: ['/usr/bin/pearai', '/opt/PearAI/pearai', path.join(HOME, 'Applications', 'PearAI.AppImage')],
    desktopRe: /pearai/i,
  },
  ollama: {
    bins: ['/usr/local/bin/ollama', '/usr/bin/ollama', path.join(HOME, '.local', 'bin', 'ollama')],
    desktopRe: /^ollama(?:\.desktop)?$/i,
  },
  jan: {
    bins: ['/usr/bin/jan', '/opt/Jan/jan', path.join(HOME, 'Applications', 'Jan.AppImage')],
    desktopRe: /^jan(?:\.desktop)?$/i,
  },
  anythingllm: {
    bins: [
      '/usr/bin/anythingllm-desktop',
      '/opt/AnythingLLMDesktop/anythingllm-desktop',
      path.join(HOME, 'Applications', 'AnythingLLMDesktop.AppImage'),
    ],
    desktopRe: /anythingllm/i,
  },
  'cherry-studio': {
    bins: [
      '/usr/bin/cherry-studio',
      '/opt/Cherry Studio/cherry-studio',
      path.join(HOME, 'Applications', 'Cherry-Studio.AppImage'),
    ],
    desktopRe: /cherry[- ]?studio/i,
  },
};

/**
 * Parse a Linux XDG `.desktop` `Exec=` line, preserving double/single-quoted paths with spaces
 * and stripping standard desktop field codes (`%u`, `%U`, `%f`, `%F`, etc.).
 */
export function parseDesktopExecLine(rawLine) {
  if (typeof rawLine !== 'string') {
    return { execBin: null, execHasArgs: false, args: [] };
  }
  const line = rawLine.trim();
  if (!line) {
    return { execBin: null, execHasArgs: false, args: [] };
  }

  const tokens = [];
  let cur = '';
  let quote = null;
  let inToken = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < line.length) {
        const next = line[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          cur += next;
          i++;
          continue;
        }
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      cur += ch;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === '\\' && i + 1 < line.length && /\s/.test(line[i + 1])) {
      cur += line[i + 1];
      inToken = true;
      i++;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }

    cur += ch;
    inToken = true;
  }

  if (inToken) {
    tokens.push(cur);
  }

  const execBin = tokens.length > 0 && tokens[0] ? tokens[0] : null;
  // Strip only file/URL placeholders (%f/%F/%u/%U); preserve launcher-dependent codes (%k/%c/%i)
  // so selectLinuxDesktopEntry routes them through gio/gtk-launch rather than bypassing the launcher.
  const args = tokens.slice(1).filter((t) => !/^%[fFuU]$/.test(t));
  return {
    execBin,
    execHasArgs: args.length > 0,
    args,
  };
}

function scanLinuxDesktopEntries() {
  const dirs = [
    path.join(HOME, '.local', 'share', 'applications'),
    '/usr/local/share/applications',
    '/usr/share/applications',
    path.join(HOME, '.local', 'share', 'flatpak', 'exports', 'share', 'applications'),
    '/var/lib/flatpak/exports/share/applications',
    '/var/lib/snapd/desktop/applications',
  ];
  const entries = [];
  for (const dir of dirs) {
    try {
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.desktop')) continue;
        const full = path.join(dir, f);
        try {
          const txt = fs.readFileSync(full, 'utf8');
          const execMatch = txt.match(/^Exec=(.+)$/m);
          const nameMatch = txt.match(/^Name=(.+)$/m);
          const rawExecLine = execMatch ? execMatch[1].trim() : '';
          const { execBin, execHasArgs } = parseDesktopExecLine(rawExecLine);
          const hasLauncherSettings =
            /^Path=\S/m.test(txt) ||
            /^Terminal=true\b/mi.test(txt) ||
            /^DBusActivatable=true\b/mi.test(txt) ||
            /^PrefersNonDefaultGPU=true\b/mi.test(txt);
          entries.push({
            file: f,
            path: full,
            name: nameMatch ? nameMatch[1].trim() : f,
            execBin,
            execHasArgs: execHasArgs || hasLauncherSettings,
            source: dir.includes('flatpak') ? 'Flatpak' : dir.includes('snap') ? 'Snap' : 'Desktop (.desktop)',
          });
        } catch {}
      }
    } catch {}
  }
  return entries;
}

function resolveLinuxCommandOnPath(cmdName, pathEnv = process.env.PATH || '', fsOps = fs) {
  if (!cmdName || typeof cmdName !== 'string') return null;
  const dirs = String(pathEnv || '').split(':').filter(Boolean);
  for (const dir of dirs) {
    try {
      const p = path.posix.join(dir, cmdName);
      if (fsOps.existsSync(p) && fsOps.statSync(p).isFile()) {
        fsOps.accessSync(p, fs.constants.X_OK);
        return p;
      }
    } catch {}
  }
  return null;
}

function hasLinuxCommandOnPath(cmdName) {
  return Boolean(resolveLinuxCommandOnPath(cmdName));
}

const ZED_UNAMBIGUOUS_PATH_RE = /(?:^|\/)(?:opt\/zed|zed\.app|lib(?:exec)?\/zed|zed-editor|zeditor)(?:\/|$)/i;
const ZFS_SBIN_ZED_PATH_RE = /^\/(?:usr\/)?sbin\/zed\b/i;
const ZFS_DIR_PATH_RE = /\/zfs\//i;
const ZED_DESKTOP_RE = /(?:^|[-.])zed(?:\.desktop|$)|^zed\b/i;

function isZfsDaemonPath(normalizedPath) {
  return ZFS_SBIN_ZED_PATH_RE.test(normalizedPath) || ZFS_DIR_PATH_RE.test(normalizedPath);
}

function isAmbiguousLinuxZedPath(binPath) {
  if (!binPath || typeof binPath !== 'string') return false;
  const normalized = binPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const base = path.posix.basename(normalized);
  if (base !== 'zed') return false;
  const dir = path.posix.dirname(normalized);
  return dir === '/usr/bin' || dir === '/bin' || dir === '/usr/sbin' || dir === '/sbin';
}

/**
 * Detect usr-merged Linux systems where `/usr/sbin` symlinks to `/usr/bin`.
 */
export function isUsrSbinMerged(fsOps = fs) {
  try {
    return fsOps.realpathSync('/usr/sbin') === fsOps.realpathSync('/usr/bin');
  } catch {
    return false;
  }
}

/**
 * Guard against the ZFS Event Daemon (`/usr/sbin/zed` or `/usr/bin/zed` on usr-merged Linux distros)
 * being misclassified as Zed Editor. Requires Zed-Editor-specific evidence for `/usr/bin/zed`.
 */
export function isLinuxZedEditorBinary(binPath, opts = {}) {
  if (!binPath || typeof binPath !== 'string') return false;
  const fsOps = opts.fs || fs;
  const runSync = opts.spawnSync || spawnSync;
  const home = opts.home || HOME;

  let realPath = binPath;
  try {
    realPath = fsOps.realpathSync(binPath);
  } catch {}
  const normReal = realPath.replace(/\\/g, '/');

  // Explicit ZFS or sbin daemon path is never Zed Editor
  if (isZfsDaemonPath(normReal)) return false;
  // Unambiguous Zed Editor install target (e.g. /opt/zed, zed.app, /usr/libexec/zed-editor, zeditor)
  if (ZED_UNAMBIGUOUS_PATH_RE.test(normReal)) return true;

  // Non-`zed` binaries (e.g. `zeditor`) do not collide with ZFS Event Daemon
  const baseName = path.posix.basename(binPath.replace(/\\/g, '/'));
  if (baseName !== 'zed') return true;

  // Only guard ambiguous `/usr/bin/zed` (or `/bin/zed`, `/usr/sbin/zed`, `/sbin/zed`) paths
  const ambiguous = isAmbiguousLinuxZedPath(binPath) || isAmbiguousLinuxZedPath(normReal);
  if (!ambiguous) return true;

  // Inspect wrapper script header if it is a shell/launcher script
  try {
    const fd = fsOps.openSync(binPath, 'r');
    try {
      const buf = Buffer.alloc(512);
      const n = fsOps.readSync(fd, buf, 0, 512, 0);
      const head = buf.toString('utf8', 0, n);
      if (head.startsWith('#!')) {
        if (/\bzfs\b/i.test(head)) return false;
        if (/zed-editor|zed\.app|\/opt\/zed|zeditor/i.test(head)) return true;
      }
    } finally {
      try { fsOps.closeSync(fd); } catch {}
    }
  } catch {}

  // Probe `zed --version` (Zed Editor outputs "Zed <version>"; ZFS Event Daemon rejects `--version` or prints ZFS/Usage)
  let versionRejectedByUsage = false;
  try {
    const res = runSync(binPath, ['--version'], {
      encoding: 'utf8',
      timeout: 1500,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const combined = `${res?.stdout || ''}\n${res?.stderr || ''}`.trim();
    if (/\bzfs\b|zfs event daemon/i.test(combined)) return false;
    if (!res?.error && res?.status === 0 && /\bZed\b/.test(combined)) {
      return true;
    }
    if (
      !res?.error &&
      res?.status !== 0 &&
      /invalid option|unrecognized option|illegal option|usage:\s*zed\b/i.test(combined)
    ) {
      versionRejectedByUsage = true;
    }
  } catch {}

  // Reject if `--version` explicitly behaved like ZFS Event Daemon getopt usage failure
  if (versionRejectedByUsage) return false;

  // Require Zed-Editor-specific desktop entry or installation marker evidence
  const entries = Array.isArray(opts.desktopEntries) ? opts.desktopEntries : scanLinuxDesktopEntries();
  const hasZedDesktop = entries.some((e) => {
    if (!e || /\bzfs\b/i.test(e.name || '') || /\bzfs\b/i.test(e.file || '')) return false;
    if (e.execBin && isZfsDaemonPath(String(e.execBin).replace(/\\/g, '/'))) return false;
    const matchesNameOrFile = ZED_DESKTOP_RE.test(e.file || '') || ZED_DESKTOP_RE.test(e.name || '');
    if (!matchesNameOrFile) return false;
    // Ignore Flatpak/Snap sandbox entries as proof that host `/usr/bin/zed` is Zed Editor
    if (e.source === 'Flatpak' || e.source === 'Snap') return false;
    return true;
  });
  if (hasZedDesktop) return true;

  const normHome = home.replace(/\\/g, '/');
  const markerPaths = [
    '/opt/zed',
    '/opt/zed.app',
    '/usr/lib/zed',
    '/usr/libexec/zed-editor',
    path.posix.join(normHome, '.local', 'share', 'zed'),
    path.posix.join(normHome, '.local', 'zed.app'),
    path.posix.join(normHome, '.local', 'bin', 'zed'),
  ];
  for (const marker of markerPaths) {
    try {
      if (fsOps.existsSync(marker)) return true;
    } catch {}
  }

  return false;
}

export function selectLinuxDesktopEntry(entryId, spec, desktopEntries = [], opts = {}) {
  if (!spec?.desktopRe || !Array.isArray(desktopEntries)) return null;
  const fsOps = opts.fs || fs;
  const verifyZedBinary = typeof opts.verifyZedBinary === 'function' ? opts.verifyZedBinary : isLinuxZedEditorBinary;

  for (const hit of desktopEntries) {
    if (!hit) continue;
    if (entryId === 'zed-editor' && (/\bzfs\b/i.test(hit.name || '') || /\bzfs\b/i.test(hit.file || ''))) {
      continue;
    }
    if (!spec.desktopRe.test(hit.file || '') && !spec.desktopRe.test(hit.name || '')) {
      continue;
    }

    const execBase = hit.execBin ? path.posix.basename(String(hit.execBin).replace(/\\/g, '/')).toLowerCase() : '';
    const isWrapperExec = ['flatpak', 'snap', 'env', 'sh', 'bash', 'xdg-open'].includes(execBase);
    let existsExec = false;
    if (!isWrapperExec && hit.execBin) {
      try {
        existsExec = Boolean(fsOps.existsSync(hit.execBin));
      } catch {}
    }
    const verifiedExe = existsExec ? hit.execBin : null;

    if (entryId === 'zed-editor' && !isWrapperExec && hit.execBin) {
      const normExec = String(hit.execBin).replace(/\\/g, '/');
      const zedCheckTarget =
        verifiedExe ||
        (normExec.startsWith('/') ? normExec : resolveLinuxCommandOnPath(normExec, opts.pathEnv, fsOps));
      if (
        zedCheckTarget &&
        !verifyZedBinary(zedCheckTarget, {
          fs: fsOps,
          spawnSync: opts.spawnSync,
          home: opts.home,
          desktopEntries: desktopEntries.filter((other) => other !== hit),
        })
      ) {
        // Positively rejected (e.g. ZFS Event Daemon `/usr/sbin/zed` or `/usr/bin/zed`):
        // discard this .desktop entry completely and continue looking for a valid launcher.
        continue;
      }
    }

    const hasDirectNoArgsExe = Boolean(verifiedExe && !hit.execHasArgs);
    return {
      hit,
      desktopEntryPath: hit.path,
      needsDesktopLauncher: !hasDirectNoArgsExe,
      // Keep verified absolute executable for ELF arch & version inspection even when launching via .desktop
      inspectBin: verifiedExe,
      foundBin: verifiedExe || hit.path,
      source: hit.source,
    };
  }
  return null;
}

/**
 * Evaluate Linux desktop app binary architecture without assuming native hostArch
 * when ELF inspection is unavailable (e.g. Flatpak/Snap/.desktop or shell wrappers).
 */
export function evaluateLinuxDesktopArch(inspectBin, hostArch = getHostArch(), readElfFn = readElfArch) {
  const elfArch = inspectBin && !inspectBin.endsWith('.desktop') ? readElfFn(inspectBin) : null;
  return evaluateArchMatch(elfArch || null, hostArch);
}

function scanLinuxDesktopApps() {
  const hostArch = getHostArch();
  const desktopEntries = scanLinuxDesktopEntries();
  const hasGtkLaunch = hasLinuxCommandOnPath('gtk-launch');
  const hasGio = hasLinuxCommandOnPath('gio');

  const apps = DESKTOP_CATALOG.map((entry) => {
    const spec = LINUX_DESKTOP_SPECS[entry.id];
    let foundBin = null;
    let inspectBin = null;
    let desktopEntryPath = null;
    let needsDesktopLauncher = false;
    let source = null;

    if (spec) {
      for (const b of spec.bins || []) {
        try {
          if (fs.existsSync(b) && fs.statSync(b).isFile()) {
            if (entry.id === 'zed-editor' && !isLinuxZedEditorBinary(b, { desktopEntries })) {
              continue;
            }
            foundBin = b;
            inspectBin = b;
            source = b.includes('snap') ? 'Snap' : b.endsWith('.AppImage') ? 'AppImage' : 'Linux binary';
            break;
          }
        } catch {}
      }
      if (!foundBin && spec.desktopRe) {
        const selected = selectLinuxDesktopEntry(entry.id, spec, desktopEntries);
        if (selected) {
          desktopEntryPath = selected.desktopEntryPath;
          needsDesktopLauncher = selected.needsDesktopLauncher;
          inspectBin = selected.inspectBin;
          foundBin = selected.foundBin;
          source = selected.source;
        }
      }
    }

    if (foundBin) {
      const archEval = evaluateLinuxDesktopArch(inspectBin, hostArch);
      const fallbackVer = inspectBin ? readElectronFallbackVersion(inspectBin) : null;
      const useDesktopLauncher = Boolean(desktopEntryPath && needsDesktopLauncher);
      let launchAction = null;
      if (useDesktopLauncher) {
        // Prefer `gio launch` with the exact discovered .desktop path (works even when Flatpak/Snap dirs
        // aren't in XDG_DATA_DIRS); fall back to `gtk-launch` by desktop ID.
        if (hasGio) {
          launchAction = { type: 'cmd', cmd: 'gio', args: ['launch', desktopEntryPath], label: `Launch ${entry.name}` };
        } else if (hasGtkLaunch) {
          launchAction = { type: 'cmd', cmd: 'gtk-launch', args: [path.basename(desktopEntryPath, '.desktop')], label: `Launch ${entry.name}` };
        }
      } else if (inspectBin && !inspectBin.endsWith('.desktop')) {
        launchAction = { type: 'exe', exePath: inspectBin, label: `Launch ${entry.name}` };
      }
      return {
        ...entry,
        installed: true,
        version: fallbackVer || 'installed',
        source: source || 'Linux',
        installPath: foundBin,
        arch: archEval.arch,
        hostArch: archEval.hostArch,
        archStatus: archEval.status,
        archMismatch: archEval.mismatch,
        archLabel: archEval.label,
        launchAction,
      };
    }

    // Hermes desktop local build stamp on Linux (~/.hermes/desktop-build-stamp.json)
    const linuxStamp = entry.id === 'hermes-desktop' ? path.join(HOME, '.hermes', 'desktop-build-stamp.json') : null;
    if (linuxStamp && fs.existsSync(linuxStamp)) {
      let builtVer = 'built';
      try {
        const stamp = JSON.parse(fs.readFileSync(linuxStamp, 'utf8'));
        if (stamp.version) builtVer = cleanVersion(stamp.version);
        else if (stamp.builtAt) builtVer = `built ${String(stamp.builtAt).slice(0, 10)}`;
      } catch {}
      const archEval = evaluateArchMatch(hostArch, hostArch);
      return {
        ...entry,
        installed: true,
        version: builtVer,
        source: 'Local build',
        installPath: path.dirname(linuxStamp),
        arch: archEval.arch,
        hostArch: archEval.hostArch,
        archStatus: archEval.status,
        archMismatch: false,
        archLabel: archEval.label,
        launchAction: entry.launchCmd
          ? { type: 'cmd', cmd: entry.launchCmd.cmd, args: entry.launchCmd.args, label: entry.launchCmd.label }
          : null,
      };
    }

    return {
      ...entry,
      installed: false,
      version: null,
      source: null,
      installPath: null,
      arch: null,
      hostArch,
      archStatus: 'unknown',
      archMismatch: false,
      archLabel: '—',
      launchAction: null,
    };
  });

  return {
    apps,
    installed: apps.filter((a) => a.installed),
    appxAvailable: true,
  };
}

/**
 * Scan the host for companion AI desktop apps & IDEs (Windows MSIX/exe + Linux .desktop/binaries).
 */
export async function scanDesktopApps() {
  if (!IS_WIN) {
    return scanLinuxDesktopApps();
  }
  // Step 1: fast filesystem check for direct .exe installs
  const foundExeById = new Map();
  const allFoundExes = [];
  const allAppxNames = [];

  for (const app of DESKTOP_CATALOG) {
    for (const name of app.appxNames || []) allAppxNames.push(name);
    for (const candidate of app.exePaths || []) {
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          foundExeById.set(app.id, candidate);
          allFoundExes.push(candidate);
          break;
        }
      } catch {}
    }
  }

  // Step 2: single batched PowerShell metadata probe (MSIX + PE ProductVersion)
  const meta = await probeWindowsDesktopMeta(allAppxNames, allFoundExes);
  const appxByName = new Map();
  for (const pkg of meta.appx) {
    if (pkg?.Name) appxByName.set(pkg.Name.toLowerCase(), pkg);
  }

  // Step 3: assemble structured results
  const hostArch = getHostArch();
  const apps = DESKTOP_CATALOG.map((entry) => {
    // Check MSIX match first
    let appxMatch = null;
    for (const name of entry.appxNames || []) {
      const m = appxByName.get(name.toLowerCase());
      if (m) {
        appxMatch = m;
        break;
      }
    }

    if (appxMatch) {
      const appUserModelId =
        appxMatch.PackageFamilyName && appxMatch.AppId
          ? `${appxMatch.PackageFamilyName}!${appxMatch.AppId}`
          : null;
      const archEval = evaluateArchMatch(normalizeAppxArch(appxMatch.Architecture), hostArch);
      return {
        ...entry,
        installed: true,
        version: cleanVersion(appxMatch.Version) || 'unknown',
        source: 'MSIX Store',
        installPath: appxMatch.InstallLocation || appxMatch.PackageFamilyName || 'WindowsApps',
        arch: archEval.arch,
        hostArch: archEval.hostArch,
        archStatus: archEval.status,
        archMismatch: archEval.mismatch,
        archLabel: archEval.label,
        launchAction: appUserModelId
          ? { type: 'msix', aumid: appUserModelId, label: `Launch ${entry.name}` }
          : null,
      };
    }

    // Check direct executable match
    const exePath = foundExeById.get(entry.id);
    if (exePath) {
      const psVer = cleanVersion(meta.exeVersions[exePath]);
      const fallbackVer = readElectronFallbackVersion(exePath);
      const archEval = evaluateArchMatch(readPeArch(exePath), hostArch);
      return {
        ...entry,
        installed: true,
        version: psVer || fallbackVer || 'unknown',
        source: classifyExeSource(exePath),
        installPath: exePath,
        arch: archEval.arch,
        hostArch: archEval.hostArch,
        archStatus: archEval.status,
        archMismatch: archEval.mismatch,
        archLabel: archEval.label,
        launchAction: { type: 'exe', exePath, label: `Launch ${entry.name}` },
      };
    }

    // Check desktop stamp (e.g. Hermes Desktop local build)
    if (entry.stampPath && fs.existsSync(entry.stampPath)) {
      let builtVer = 'built';
      try {
        const stamp = JSON.parse(fs.readFileSync(entry.stampPath, 'utf8'));
        if (stamp.version) builtVer = cleanVersion(stamp.version);
        else if (stamp.builtAt) builtVer = `built ${String(stamp.builtAt).slice(0, 10)}`;
      } catch {}
      const archEval = evaluateArchMatch(hostArch, hostArch);
      return {
        ...entry,
        installed: true,
        version: builtVer,
        source: 'Local build',
        installPath: path.dirname(entry.stampPath),
        arch: archEval.arch,
        hostArch: archEval.hostArch,
        archStatus: archEval.status,
        archMismatch: false,
        archLabel: archEval.label,
        launchAction: entry.launchCmd
          ? { type: 'cmd', cmd: entry.launchCmd.cmd, args: entry.launchCmd.args, label: entry.launchCmd.label }
          : null,
      };
    }

    return {
      ...entry,
      installed: false,
      version: null,
      source: null,
      installPath: null,
      arch: null,
      hostArch,
      archStatus: 'unknown',
      archMismatch: false,
      archLabel: '—',
      launchAction: null,
    };
  });

  return {
    apps,
    installed: apps.filter((a) => a.installed),
    appxAvailable: meta.appxOk,
  };
}

/**
 * Link detected companion desktop apps onto their corresponding CLI harness records.
 */
export function attachDesktopApps(harnesses, desktopResult) {
  const installedApps = desktopResult?.installed || [];
  const byHarness = new Map();
  for (const app of installedApps) {
    if (!app.harnessId) continue;
    if (!byHarness.has(app.harnessId)) byHarness.set(app.harnessId, []);
    byHarness.get(app.harnessId).push(app);
  }
  for (const h of harnesses) {
    const matches = byHarness.get(h.id) || [];
    h.desktopApps = matches;
    h.desktopApp = matches[0] || null;
  }
  return harnesses;
}

/**
 * Launch a detected desktop app detached from the terminal.
 */
export function launchDesktopApp(app) {
  const action = app?.launchAction;
  if (!action) return { ok: false, error: 'No launch action available' };
  try {
    let child;
    if (action.type === 'exe') {
      child = spawn(action.exePath, [], { detached: true, stdio: 'ignore', shell: false, windowsHide: false });
    } else if (action.type === 'msix') {
      child = spawn('explorer.exe', [`shell:AppsFolder\\${action.aumid}`], {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: false,
      });
    } else if (action.type === 'cmd') {
      child = spawn(action.cmd, action.args || [], {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: false,
      });
    } else {
      return { ok: false, error: 'Unsupported launch action' };
    }
    child.on('error', () => {});
    child.unref();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
