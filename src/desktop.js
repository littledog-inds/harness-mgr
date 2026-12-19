import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { resolveWindowsCommand, resolveWindowsPowerShellExe, resolveWindowsTaskkillExe } from './updater.js';
import { captureSubprocess } from './subprocess.js';
import { getHostArch, getReadNonBlockFlags, readPeArch, readElfArch, readMachOArch, normalizeAppxArch, evaluateArchMatch } from './arch.js';
import { IS_WIN, IS_MAC, IS_WSL, resolveWindowsExplorerExe } from './platform.js';
import { getPosixCommandPathDirs } from './inventory-cache.js';
import { attachCliCompanions, isCliCompanion, withCliCompanions } from './desktop-cli-companions.js';
import { mergeRegistryDesktopApps } from './desktop-registry.js';
import {
  REX_DOCS_URL,
  detectSuperlogicalRexCompanion,
  detectSuperlogicalRexCompanionAsync,
  probeWindowsRexCompanionVersionAsync,
  resolveRexWindowsClientPaths,
} from './desktop-rex.js';
import { isUncPathEntry, resolveScopedRexFs } from './rex-sandbox.js';
import { getReproOverlayDesktopApps } from './repro/overlay.js';

const HOME = os.homedir();
const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const PROGRAM_FILES = process.env.ProgramFiles || 'C:\\Program Files';

/**
 * Curated catalog of companion AI desktop apps & AI-native IDEs across Windows, macOS, and Linux.
 * `attachCliCompanions` adds each editor's CLI command (`code`, `cursor`, `zed`...) to `companionBinaries` (#637).
 */
export const DESKTOP_CATALOG = attachCliCompanions([
  {
    id: 'claude-desktop',
    name: 'Claude Desktop',
    vendor: 'Anthropic',
    category: 'Desktop App',
    harnessId: 'claude',
    appxNames: ['Claude'],
    macAppNames: ['Claude.app'],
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
    macAppNames: ['Codex.app', 'OpenAI Codex.app'],
    macBundleIds: ['com.openai.codex', 'com.openai.codex.*'],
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
    appxNames: [
      'OpenAI.ChatGPT-Desktop',
      'OpenAI.ChatGPT',
      'OpenAI.ChatGPTDesktop',
      'OpenAI.ChatGPT-Desktop-Beta',
    ],
    // The unified Windows app (WinGet `OpenAI.ChatGPT`) ships under the Codex package name.
    sharedAppx: { name: 'OpenAI.Codex', exeName: 'ChatGPT.exe', displayName: 'ChatGPT' },
    macAppNames: ['ChatGPT.app'],
    processNames: ['ChatGPT.exe'],
    exePaths: [],
    homepage: 'https://openai.com/chatgpt/download',
    description: 'OpenAI ChatGPT native desktop app.',
  },
  {
    id: 'opencode-desktop',
    name: 'OpenCode Desktop',
    vendor: 'Anomaly / SST',
    category: 'Desktop App',
    harnessId: 'opencode',
    appxNames: [],
    macAppNames: ['OpenCode.app'],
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
    macAppNames: ['Antigravity.app'],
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
    macAppNames: ['Cursor.app'],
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
    macAppNames: ['Windsurf.app'],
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
    macAppNames: ['Visual Studio Code.app', 'Visual Studio Code - Insiders.app'],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe'),
      path.join(PROGRAM_FILES, 'Microsoft VS Code', 'Code.exe'),
      path.join(LOCAL_APPDATA, 'Programs', 'Microsoft VS Code Insiders', 'Code - Insiders.exe'),
      path.join(PROGRAM_FILES, 'Microsoft VS Code Insiders', 'Code - Insiders.exe'),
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
    macAppNames: ['Hermes.app', 'Hermes Desktop.app'],
    macBundleIds: [
      'com.nousresearch.hermes',
      'com.nousresearch.hermes.*',
      'ai.nousresearch.hermes',
      'ai.nousresearch.hermes.*',
    ],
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
    macAppNames: ['Goose.app'],
    macBundleIds: [
      'com.electron.goose',
      'com.block.goose',
      'com.block.goose.*',
      'xyz.block.goose',
      'xyz.block.goose.*',
      'com.squareup.goose',
    ],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', 'Goose', 'Goose.exe'),
      path.join(LOCAL_APPDATA, 'Goose', 'Goose.exe'),
    ],
    homepage: 'https://goose-docs.ai/',
    description: 'Block Goose desktop companion app with built-in MCP extensions.',
  },
  {
    id: 'warp-terminal',
    name: 'Warp',
    vendor: 'Warp',
    category: 'AI Terminal',
    harnessId: null,
    appxNames: [],
    macAppNames: ['Warp.app'],
    macBundleIds: ['dev.warp.Warp-Stable', 'dev.warp.Warp-Preview', 'dev.warp.Warp', 'dev.warp.Warp-*'],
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
    macAppNames: ['Herdr.app', 'Herdr Desktop.app'],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', 'Herdr', 'Herdr.exe'),
      path.join(LOCAL_APPDATA, 'Programs', 'Herdr', 'Herdr Desktop.exe'),
      path.join(LOCAL_APPDATA, 'Programs', 'herdr-app', 'Herdr.exe'),
    ],
    arm64NativeStatus: 'x64-only',
    arm64Note: 'Herdr Desktop currently targets Windows x64; native ARM64 builds are tracked in herdrdev/herdr-app.',
    arm64NotePlatforms: ['win32'],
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
    macAppNames: ['Zed.app', 'Zed Preview.app'],
    macBundleIds: ['dev.zed.Zed', 'dev.zed.Zed-*'],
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
    macAppNames: ['LM Studio.app'],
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
    macAppNames: ['Kiro.app'],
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
    macAppNames: ['Void.app'],
    macBundleIds: ['com.voideditor.code', 'com.voideditor.Void', 'com.voideditor.*', 'dev.voideditor.void', 'com.glass.void'],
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
    macAppNames: ['Trae.app'],
    processNames: ['Trae.exe', 'trae'],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', 'Trae', 'Trae.exe'),
      path.join(PROGRAM_FILES, 'Trae', 'Trae.exe'),
    ],
    arm64NativeStatus: 'x64-only',
    arm64Note: 'Trae IDE currently ships Windows x64 builds (runs under Prism emulation); native Windows ARM64 is not published upstream yet.',
    arm64NotePlatforms: ['win32'],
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
    macAppNames: ['PearAI.app'],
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
    macAppNames: ['Ollama.app'],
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
    macAppNames: ['Jan.app'],
    macBundleIds: ['jan.ai.app', 'jan.ai.app.*', 'ai.jan.app', 'xyz.janhq.jan', 'com.janhq.jan', 'ai.menlo.jan'],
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
    macAppNames: ['AnythingLLM.app'],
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
    macAppNames: ['Cherry Studio.app'],
    processNames: ['Cherry Studio.exe', 'cherry-studio'],
    exePaths: [
      path.join(LOCAL_APPDATA, 'Programs', 'Cherry Studio', 'Cherry Studio.exe'),
      path.join(PROGRAM_FILES, 'Cherry Studio', 'Cherry Studio.exe'),
    ],
    homepage: 'https://cherry-ai.com',
    description: 'Open-source multi-provider desktop AI client with native MCP servers, knowledge bases, and coding assistants.',
  },
  {
    id: 'ghostty',
    name: 'Ghostty',
    vendor: 'Ghostty',
    category: 'Terminal',
    harnessId: null,
    appxNames: [],
    macAppNames: ['Ghostty.app'],
    macBundleIds: ['com.mitchellh.ghostty', 'com.mitchellh.ghostty.*'],
    processNames: ['ghostty', 'ghostty.exe'],
    exePaths: [
      path.join(PROGRAM_FILES, 'Ghostty', 'ghostty.exe'),
      path.join(LOCAL_APPDATA, 'Programs', 'Ghostty', 'ghostty.exe'),
      path.join(LOCAL_APPDATA, 'Ghostty', 'ghostty.exe'),
    ],
    homepage: 'https://ghostty.org',
    description: 'Fast, native, feature-rich GPU-accelerated terminal emulator with platform-native UI.',
  },
  {
    id: 'superlogical-rex',
    name: 'Superlogical Rex',
    vendor: 'Superlogical',
    category: 'Terminal',
    harnessId: null,
    appxNames: [],
    macAppNames: ['Rex.app', 'Superlogical Rex.app'],
    macBundleIds: ['com.superlogical.rex', 'com.superlogical.rex.*'],
    processNames: ['superlogical-rex', 'rex-server'],
    winOnlyProcessNames: ['rexapp.exe', 'rex.exe', 'rex-server.exe'],
    skipExeProcessDerivation: true,
    // Companion daemon (#273, #1018). Its process name is path-anchored: a process named `rex-server` counts
    // only when its executable is one of these install paths or sits under a `Superlogical/Rex` directory.
    companionBinaries: [
      {
        id: 'rex-server',
        name: 'rex-server',
        processNames: ['rex-server', 'rex-server.exe'],
        anchorDirSegments: ['superlogical', 'rex'],
        winPaths: [
          path.join(LOCAL_APPDATA, 'Superlogical', 'Rex', 'bin', 'rex-server.exe'),
          path.join(LOCAL_APPDATA, 'Superlogical', 'Rex', 'rex-server.exe'),
          path.join(PROGRAM_FILES, 'Superlogical', 'Rex', 'bin', 'rex-server.exe'),
          path.join(PROGRAM_FILES, 'Superlogical', 'Rex', 'rex-server.exe'),
          path.join(LOCAL_APPDATA, 'Programs', 'Superlogical', 'Rex', 'bin', 'rex-server.exe'),
          path.join(LOCAL_APPDATA, 'Programs', 'Superlogical', 'Rex', 'rex-server.exe'),
        ],
        homeRelPaths: [path.join('.local', 'bin', 'rex-server')],
        posixPaths: ['/usr/local/bin/rex-server'],
      },
    ],
    exePaths: resolveRexWindowsClientPaths({ programFiles: PROGRAM_FILES, localAppData: LOCAL_APPDATA, home: HOME }),
    homepage: 'https://superlogical.com/rex',
    docsUrl: REX_DOCS_URL,
    description: 'Persistent terminal and session multiplexer built on libghostty for long-running shells and AI coding agents.',
  },
]);

const PLACEHOLDER_VERSION_RE = /^0+(?:\.0+)*$/;

function sanitizeVersion(raw) {
  if (!raw) return null;
  // Strip ANSI escape sequences and ASCII/C1 control chars so untrusted bundle metadata cannot corrupt terminal output
  const sanitized = String(raw)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
    .trim();
  return sanitized ? sanitized.replace(/^v(?=\d)/i, '').slice(0, 64) : null;
}

function cleanVersion(raw) {
  const ver = sanitizeVersion(raw);
  return ver && !PLACEHOLDER_VERSION_RE.test(ver) ? ver : null;
}

function readDesktopStampVersion(stampPath, fsOps = fs) {
  if (!stampPath) return null;
  try {
    if (!fsOps.existsSync(stampPath)) return null;
    const stamp = JSON.parse(fsOps.readFileSync(stampPath, 'utf8'));
    const ver = cleanVersion(stamp?.version);
    if (ver) return ver;
    const date = stamp?.builtAt ? sanitizeVersion(String(stamp.builtAt).slice(0, 10)) : null;
    if (date) return `built ${date}`;
    const commit = cleanVersion(stamp?.commit);
    return commit ? `commit ${commit.slice(0, 8)}` : null;
  } catch { /* ignore unreadable or malformed local build stamp */ return null; }
}

function buildStampDesktopApp(entry, stampPath, hostArch, fsOps) {
  const builtVer = readDesktopStampVersion(stampPath, fsOps) || 'built';
  const archEval = evaluateArchMatch(hostArch, hostArch);
  return {
    ...entry,
    installed: true,
    version: builtVer,
    source: 'Local build',
    installPath: path.dirname(stampPath),
    arch: archEval.arch,
    hostArch: archEval.hostArch,
    archStatus: archEval.status,
    archMismatch: false,
    archLabel: archEval.label,
    archNote: null,
    arm64Note: null,
    launchAction: entry.launchCmd
      ? { type: 'cmd', cmd: entry.launchCmd.cmd, args: entry.launchCmd.args, label: entry.launchCmd.label }
      : null,
  };
}

/**
 * Pure-Node fallback version reader for Electron/VS Code-based apps (no PowerShell needed).
 */
function readElectronFallbackVersion(exePath, fsOps = fs) {
  const dir = path.dirname(exePath);
  const candidates = [
    path.join(dir, 'resources', 'app', 'package.json'),
    path.join(dir, 'version'),
  ];
  for (const file of candidates) {
    try {
      if (!fsOps.existsSync(file)) continue;
      if (file.endsWith('.json')) {
        const pkg = JSON.parse(fsOps.readFileSync(file, 'utf8'));
        const ver = cleanVersion(pkg?.version);
        if (ver) return ver;
      } else {
        const txt = fsOps.readFileSync(file, 'utf8').trim().split(/\r?\n/)[0];
        const ver = txt && /\d+\.\d+/.test(txt) ? cleanVersion(txt) : null;
        if (ver) return ver;
      }
    } catch { /* version file missing or unreadable; try next candidate */ }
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
 * Candidate install paths of a catalog companion binary for one platform.
 * POSIX home-relative paths resolve against `opts.home`, so tests and WSL probes can inject a home.
 */
export function resolveCompanionCandidatePaths(companion, opts = {}) {
  const platform = opts.platform || process.platform;
  const onlyStrings = (list) => (Array.isArray(list) ? list.filter((p) => typeof p === 'string' && p) : []);
  if (platform === 'win32') return onlyStrings(companion?.winPaths);
  const home = typeof opts.home === 'string' && opts.home ? opts.home : HOME;
  return [
    ...onlyStrings(companion?.homeRelPaths).map((rel) => path.join(home, rel)),
    ...onlyStrings(companion?.posixPaths),
  ];
}

/**
 * Lower-cased process names that need a path check before RAM attribution (#273).
 */
export function getPathAnchoredProcessNames(catalog = DESKTOP_CATALOG) {
  const names = new Set();
  for (const entry of Array.isArray(catalog) ? catalog : []) {
    for (const companion of entry?.companionBinaries || []) {
      for (const n of companion?.processNames || []) {
        if (typeof n === 'string' && n.trim()) names.add(n.trim().toLowerCase());
      }
    }
  }
  return names;
}

function findCompanionByProcessName(lowerName, catalog) {
  for (const entry of Array.isArray(catalog) ? catalog : []) {
    for (const companion of entry?.companionBinaries || []) {
      if ((companion?.processNames || []).some((n) => String(n).toLowerCase() === lowerName)) return companion;
    }
  }
  return null;
}

/**
 * Decide if a running process really is a catalog companion binary (for example `rex-server`).
 * The executable path must be absolute, keep the companion's file name, and either equal a known
 * install path (also after symlink resolution) or sit under the vendor directory segments.
 * A name that no companion claims returns true. A missing or relative path returns false.
 */
export function isCompanionProcessPathAnchored(processName, rawPath, opts = {}) {
  const lowerName = String(processName || '').trim().toLowerCase();
  const catalog = Array.isArray(opts.catalog) ? opts.catalog : DESKTOP_CATALOG;
  const companion = findCompanionByProcessName(lowerName, catalog);
  const verifiedPaths = Array.isArray(opts.verifiedPaths) ? opts.verifiedPaths.filter((p) => typeof p === 'string' && p.trim()) : [];
  if (!companion && verifiedPaths.length === 0) return true;
  if (typeof rawPath !== 'string') return false;
  const norm = rawPath.replace(/ \(deleted\)$/, '').trim().replace(/\\/g, '/');
  if (!norm.startsWith('/') && !/^[a-z]:\//i.test(norm)) return false;
  const segments = norm.split('/');
  if (segments.includes('..') || segments.includes('.')) return false;
  const base = segments[segments.length - 1].toLowerCase();
  const matchesName = Boolean(companion?.processNames?.some((n) => String(n).toLowerCase() === base)) || (verifiedPaths.length > 0 && base === lowerName);
  if (!matchesName) return false;

  const platform = opts.platform || process.platform;
  const foldCase = platform === 'win32' || platform === 'darwin';
  const fold = (p) => (foldCase ? p.toLowerCase() : p);
  const wanted = fold(norm);
  const fsOps = opts.fs || fs;
  const candidates = [...verifiedPaths, ...(companion ? resolveCompanionCandidatePaths(companion, { platform, home: opts.home }) : [])];
  for (const candidate of candidates) {
    if (fold(candidate.replace(/\\/g, '/')) === wanted) return true;
    if (typeof fsOps.realpathSync !== 'function') continue;
    try {
      if (fold(String(fsOps.realpathSync(candidate)).replace(/\\/g, '/')) === wanted) return true;
    } catch { /* ignore unreadable candidate realpath */ }
  }
  if (!companion) return false;

  // Vendor anchor: consecutive directory segments (for example `Superlogical/Rex`) above the binary.
  const anchor = Array.isArray(companion.anchorDirSegments)
    ? companion.anchorDirSegments.map((seg) => String(seg).toLowerCase())
    : [];
  if (anchor.length === 0) return false;
  const dirs = segments.slice(0, -1).map((seg) => seg.toLowerCase());
  for (let i = 0; i + anchor.length <= dirs.length; i++) {
    if (anchor.every((seg, j) => dirs[i + j] === seg)) return true;
  }
  return false;
}

/**
 * Find the companion binaries of one catalog entry on disk (presence, path, architecture).
 * Read-only: an existence check and a `stat` per candidate, then one header read. It never runs the binary, so `version`
 * stays null here; the Windows scan fills it from the PE ProductVersion probe.
 */
export function detectCompanionBinaries(entry, opts = {}) {
  // CLI companions (`code`, `zed`...) are PATH commands, not daemons: `detectCliCompanions` checks them.
  const companions = Array.isArray(entry?.companionBinaries) ? entry.companionBinaries.filter((comp) => !isCliCompanion(comp)) : [];
  if (companions.length === 0) return [];
  const platform = opts.platform || process.platform;
  const fsOps = opts.fs || fs;
  const hostArch = opts.hostArch || getHostArch();
  const readArchFn =
    platform === 'win32'
      ? typeof opts.readPeArch === 'function' ? opts.readPeArch : readPeArch
      : platform === 'darwin'
        ? typeof opts.readMachOArch === 'function' ? opts.readMachOArch : readMachOArch
        : typeof opts.readElfArch === 'function' ? opts.readElfArch : readElfArch;
  const archOpts = { platform };
  if (typeof opts.linuxX64EmulationSupported === 'boolean') {
    archOpts.linuxX64EmulationSupported = opts.linuxX64EmulationSupported;
  }

  const out = [];
  for (const companion of companions) {
    if (entry?.id === 'superlogical-rex' && companion?.id === 'rex-server') {
      out.push(detectSuperlogicalRexCompanion(companion, entry, opts));
      continue;
    }
    let found = null;
    for (const candidate of resolveCompanionCandidatePaths(companion, { platform, home: opts.home })) {
      if (opts.signal?.aborted) return out;
      if (isUncPathEntry(candidate)) continue;
      try {
        // Same presence gate as the other scanners: `existsSync`, then `statSync().isFile()`.
        if (!fsOps.existsSync(candidate)) continue;
        const st = fsOps.statSync(candidate);
        if (!st.isFile()) continue;
        if (platform !== 'win32' && typeof st.mode === 'number' && (st.mode & 0o111) === 0) continue;
        found = candidate;
        break;
      } catch { /* companion binary absent or unreadable; try next */ }
    }
    let rawArch = null;
    if (found) {
      try { rawArch = readArchFn(found) || null; } catch { /* binary arch unreadable; keep null */ }
    }
    const archEval = evaluateArchMatch(rawArch, hostArch, archOpts);
    out.push({
      id: companion.id,
      name: companion.name || companion.id,
      installed: Boolean(found),
      path: found,
      version: null,
      arch: archEval.arch,
      hostArch: archEval.hostArch,
      archStatus: archEval.status,
      archMismatch: archEval.mismatch,
      archLabel: archEval.label,
    });
  }
  return out;
}

/**
 * Attach detected companions to a scanned app. When only the companion is on disk (a headless
 * server install on Linux/WSL, or a server-only Windows install), report the app as installed
 * with `headless: true` and no launch action.
 */
function applyCompanionBinaries(app, companions, platform) {
  if (!Array.isArray(companions) || companions.length === 0) return app;
  const withCompanions = { ...app, companions };
  const primary = companions.find((comp) => comp.installed);
  if (app.installed || !primary) return withCompanions;
  const archNote = primary.archNote || buildDesktopArchNote(app, {
    arch: primary.arch, hostArch: primary.hostArch, status: primary.archStatus, mismatch: primary.archMismatch, label: primary.archLabel,
  }, { platform });
  return {
    ...withCompanions,
    installed: true,
    headless: true,
    version: primary.version || 'installed',
    source: 'Headless server',
    installPath: primary.path,
    arch: primary.arch,
    hostArch: primary.hostArch,
    archStatus: primary.archStatus,
    archMismatch: primary.archMismatch,
    archLabel: primary.archLabel,
    archNote,
    arm64Note: archNote,
    launchAction: null,
  };
}

function withCompanionBinaries(apps, detectOpts) {
  return apps.map((app) =>
    applyCompanionBinaries(app, detectCompanionBinaries(app, detectOpts), detectOpts.platform)
  );
}

async function withCompanionBinariesAsync(apps, detectOpts) {
  const out = [];
  for (const app of apps) {
    if (detectOpts.signal?.aborted) return out;
    const rawComps = Array.isArray(app?.companionBinaries) ? app.companionBinaries.filter((c) => !isCliCompanion(c)) : [];
    const hasRex = app?.id === 'superlogical-rex' && rawComps.some((c) => c?.id === 'rex-server');
    const companions = hasRex
      ? await Promise.all(rawComps.map((c) => (c?.id === 'rex-server' ? detectSuperlogicalRexCompanionAsync(c, app, detectOpts) : detectCompanionBinaries({ ...app, companionBinaries: [c] }, detectOpts)[0])))
      : detectCompanionBinaries(app, detectOpts);
    out.push(applyCompanionBinaries(app, companions, detectOpts.platform));
  }
  return out;
}

const LINUX_DESKTOP_ENTRY_YIELD_BATCH = 16;
const LINUX_CATALOG_YIELD_BATCH = 4;
const MAC_DIR_YIELD_BATCH = 16;
const MAC_CATALOG_YIELD_BATCH = 4;
const WIN_CATALOG_YIELD_BATCH = 8;

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

function createAbortedDesktopResult() {
  return {
    apps: [],
    installed: [],
    appxAvailable: false,
    aborted: true,
  };
}

const MAX_CAPTURE_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_CAPTURE_STDERR_BYTES = 65536;

/**
 * Run a short probe command with timeout, bounded stdout/stderr capture, and AbortSignal cancellation.
 * Always removes abort listeners and clears timers on settlement, and terminates the child process
 * (entire process tree on real spawns) when aborted or timed out.
 */
export function execCaptureAbortable(cmd, args = [], opts = {}) {
  return captureSubprocess(cmd, args, {
    maxStdoutBytes: MAX_CAPTURE_STDOUT_BYTES,
    maxStderrBytes: MAX_CAPTURE_STDERR_BYTES,
    resolveWindowsTaskkillExe,
    ...opts,
  });
}

/**
 * Execute either an injected `execCapture` function or the default `execCaptureAbortable`,
 * ensuring `opts.signal` pre-aborts immediately, propagates to the subprocess/mock, and
 * removes its abort listener on settlement without unhandled rejections.
 */
export async function runExecCapture(execFn, cmd, args = [], opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) {
    return { ok: false, code: -1, signal: null, stdout: '', stderr: '', timedOut: false, aborted: true, error: 'aborted' };
  }
  if (typeof execFn !== 'function') {
    return execCaptureAbortable(cmd, args, opts);
  }
  const callOpts = {
    timeoutMs: opts.timeoutMs,
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(signal ? { signal } : {}),
  };
  let execPromise;
  try {
    execPromise = Promise.resolve(execFn(cmd, args, callOpts));
  } catch (err) {
    if (signal?.aborted) {
      return { code: -1, stdout: '', stderr: '', timedOut: false, aborted: true, error: 'aborted' };
    }
    throw err;
  }
  if (!signal) {
    return execPromise;
  }
  // Prevent unhandled rejection if aborted before an injected execCapture settles
  execPromise.catch(() => {});
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      try {
        signal.removeEventListener?.('abort', onAbort);
      } catch { /* best-effort listener cleanup */ }
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ code: -1, stdout: '', stderr: '', timedOut: false, aborted: true, error: 'aborted' });
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener?.('abort', onAbort, { once: true });
    execPromise.then(
      (res) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
    );
  });
}

/**
 * Single batched PowerShell probe to query MSIX packages + PE VersionInfo.ProductVersion
 * for detected desktop executables. Gracefully degrades if Appx is restricted.
 * @feature subprocess
 * @boundary Runs one batched PowerShell query for MSIX package and executable version metadata.
 */
export async function probeWindowsDesktopMeta(appxNames, exePaths, opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) {
    return { appxOk: false, appx: [], exeVersions: {}, aborted: true };
  }
  const customExecFn = typeof opts.execCapture === 'function' ? opts.execCapture : null;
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
  const totalBudgetMs =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? Math.trunc(opts.timeoutMs) : 6000;
  const nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
  const deadline = nowFn() + totalBudgetMs;
  const remainingBudgetMs = () => Math.max(0, Math.trunc(deadline - nowFn()));
  let primaryMeta = null;
  let primaryTimedOut = false;

  if (
    resolvedPwsh &&
    !resolvedPwsh.blockedCwdShadow &&
    !resolvedPwsh.isBatch &&
    typeof resolvedPwsh.path === 'string' &&
    path.isAbsolute(resolvedPwsh.path)
  ) {
    if (signal?.aborted) {
      return { appxOk: false, appx: [], exeVersions: {}, aborted: true };
    }
    const pwshBudgetMs = remainingBudgetMs();
    if (pwshBudgetMs > 0) {
      const res = await runExecCapture(customExecFn, resolvedPwsh.path, psArgs, {
        timeoutMs: pwshBudgetMs,
        env: psEnv,
        signal,
        spawn: opts.spawn,
        platform: opts.platform,
        resolveWindowsTaskkillExe: opts.resolveWindowsTaskkillExe,
      });
      if (signal?.aborted || res?.aborted) {
        return { appxOk: false, appx: [], exeVersions: {}, aborted: true };
      }
      primaryTimedOut = Boolean(res?.timedOut);
      primaryMeta = parseMeta(res);
    }
  }

  const needsAppxFallback = Boolean(
    Array.isArray(appxNames) && appxNames.length > 0 && primaryMeta && !primaryMeta.appxOk
  );
  const fallbackBudgetMs = primaryTimedOut ? 0 : remainingBudgetMs();
  if ((!primaryMeta || needsAppxFallback) && fallbackBudgetMs > 0) {
    if (signal?.aborted) {
      return { appxOk: false, appx: [], exeVersions: {}, aborted: true };
    }
    const resolveWinPs =
      typeof opts.resolveWindowsPowerShellExe === 'function'
        ? opts.resolveWindowsPowerShellExe
        : resolveWindowsPowerShellExe;
    const winPsExe = resolveWinPs();
    if (winPsExe && path.isAbsolute(winPsExe)) {
      const fallbackRes = await runExecCapture(customExecFn, winPsExe, psArgs, {
        timeoutMs: fallbackBudgetMs,
        env: psEnv,
        signal,
        spawn: opts.spawn,
        platform: opts.platform,
        resolveWindowsTaskkillExe: opts.resolveWindowsTaskkillExe,
      });
      if (signal?.aborted || fallbackRes?.aborted) {
        return { appxOk: false, appx: [], exeVersions: {}, aborted: true };
      }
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
  vscode: {
    bins: ['/usr/bin/code', '/usr/share/code/code', '/snap/bin/code'],
    desktopRe: /^code\.desktop$|visual-studio-code\.desktop$|^com\.visualstudio\.code\.desktop$/i,
    // Checked only when no stable binary or launcher is found (#637): an Insiders-only install is still VS Code.
    edition: {
      bins: ['/usr/bin/code-insiders', '/usr/share/code-insiders/code-insiders', '/snap/bin/code-insiders'],
      desktopRe: /^code-insiders\.desktop$|visual-studio-code-insiders\.desktop$|^com\.visualstudio\.code\.insiders\.desktop$/i,
    },
  },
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
    bins: ['/usr/local/bin/ollama', '/usr/bin/ollama', path.join(HOME, '.local', 'bin', 'ollama'), '/home/linuxbrew/.linuxbrew/bin/ollama'],
    desktopRe: /^ollama(?:\.desktop)?$/i,
  },
  jan: {
    bins: ['/usr/bin/jan', '/opt/Jan/jan', path.join(HOME, 'Applications', 'Jan.AppImage')],
    desktopRe: /^jan(?:\.desktop)?$|^ai\.jan\.jan\.desktop$/i,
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
  ghostty: {
    bins: [
      '/usr/bin/ghostty',
      '/usr/local/bin/ghostty',
      '/snap/bin/ghostty',
      path.join(HOME, '.local', 'bin', 'ghostty'),
    ],
    desktopRe: /(?:^|[-.])ghostty(?:\.desktop|$)|^ghostty\b/i,
  },
  'superlogical-rex': {
    bins: [
      '/opt/Superlogical/Rex/rex',
      '/opt/superlogical/rex/rex',
      '/usr/bin/superlogical-rex',
    ],
    desktopRe: /(?:^|[-.])superlogical[-.]?rex(?:\.desktop|$)|^com\.superlogical\.rex(?:\.desktop|$)|^superlogical rex$/i,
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

function getLinuxDesktopDirs(opts = {}) {
  const home = opts.home || HOME;
  return Array.isArray(opts.dirs)
    ? opts.dirs
    : [
        path.join(home, '.local', 'share', 'applications'),
        '/usr/local/share/applications',
        '/usr/share/applications',
        path.join(home, '.local', 'share', 'flatpak', 'exports', 'share', 'applications'),
        '/var/lib/flatpak/exports/share/applications',
        '/var/lib/snapd/desktop/applications',
      ];
}

const MAX_DESKTOP_ENTRY_BYTES = 256 * 1024;
const DESKTOP_URL_HANDLER_FILE_RE = /(?:^|[-_.\s])(?:url|uri|scheme)[-_.\s]*handler(?:\.desktop|$|\b)/i;
const DESKTOP_URL_HANDLER_NAME_RE = /\b(?:url|uri|scheme)\s+handler\b/i;
const CLAUDE_CLI_NAME_RE = /\bclaude[-_\s]*(?:code|cli)\b/i;
const CLAUDE_CLI_SCHEME_RE = /\bx-scheme-handler\/claude-(?:cli|code)\b/i;
const CLAUDE_DESKTOP_GUI_HINT_RE = /\bclaude-desktop\b|com\.anthropic\.claude|\.asar\b|\belectron\b/i;
const SHELL_WRAPPER_BINS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const DESKTOP_WRAPPER_BINS = new Set(['flatpak', 'snap', 'env', 'xdg-open', ...SHELL_WRAPPER_BINS]);

function extractDesktopEntrySection(txt) {
  const lines = String(txt || '').split(/\r?\n/);
  let inEntry = false;
  let sawHeader = false;
  const sectionLines = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      sawHeader = true;
      if (trimmed === '[Desktop Entry]') {
        inEntry = true;
        continue;
      }
      if (inEntry) break;
      continue;
    }
    if (inEntry || !sawHeader) {
      sectionLines.push(line);
    }
  }
  return sectionLines.join('\n');
}

function isClaudeCliExecToken(token) {
  if (typeof token !== 'string' || !token.trim() || token.startsWith('-')) return false;
  const base = path.posix.basename(token.trim().replace(/\\/g, '/')).toLowerCase();
  return base === 'claude' || base === 'claude-code';
}

function isShellWrapperInvocation(execBase, execArgs) {
  if (SHELL_WRAPPER_BINS.has(execBase)) return true;
  if (execBase === 'env' && Array.isArray(execArgs)) {
    for (const arg of execArgs) {
      if (typeof arg !== 'string' || !arg.trim()) continue;
      const trimmed = arg.trim();
      if (trimmed.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(trimmed)) {
        continue;
      }
      const base = path.posix.basename(trimmed.replace(/\\/g, '/')).toLowerCase();
      return SHELL_WRAPPER_BINS.has(base);
    }
  }
  return false;
}

function isExcludedClaudeDesktopEntry(hit, execBase, isWrapperExec) {
  if (!hit) return true;
  if (hit.noDisplay === true || hit.terminal === true) return true;
  if (DESKTOP_URL_HANDLER_FILE_RE.test(hit.file || '') || DESKTOP_URL_HANDLER_NAME_RE.test(hit.name || '')) {
    return true;
  }
  if (CLAUDE_CLI_NAME_RE.test(hit.file || '') || CLAUDE_CLI_NAME_RE.test(hit.name || '')) return true;
  if (CLAUDE_CLI_SCHEME_RE.test(hit.mimeType || '')) return true;
  if (execBase === 'claude' || execBase === 'claude-code' || execBase === 'xdg-open') return true;
  const execArgs = Array.isArray(hit.execArgs) ? hit.execArgs : [];
  if (isShellWrapperInvocation(execBase, execArgs)) {
    const payload = execArgs.join(' ');
    if (!CLAUDE_DESKTOP_GUI_HINT_RE.test(payload)) {
      return true;
    }
  }
  if (isWrapperExec && execArgs.some((arg) => isClaudeCliExecToken(arg))) {
    return true;
  }
  return false;
}

function dedupeLinuxDesktopEntriesById(desktopEntries) {
  const seen = new Set();
  const deduped = [];
  for (const entry of desktopEntries) {
    if (!entry) continue;
    const key = typeof entry.file === 'string' && entry.file ? entry.file : entry.path;
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    deduped.push(entry);
  }
  return deduped;
}

/**
 * Build an explanatory architecture note for a desktop app when `archEval.mismatch` is true
 * and the catalog entry defines `arm64Note` / `arm64NativeStatus` / `archNote`.
 */
export function buildDesktopArchNote(entry, archEval, opts = {}) {
  if (!archEval?.mismatch || archEval.status === 'incompatible') return null;
  const platform = opts.platform || null;
  const hostArch = archEval.hostArch;
  const platformAllowsArm64Note =
    !Array.isArray(entry?.arm64NotePlatforms) || !platform || entry.arm64NotePlatforms.includes(platform);

  if (hostArch === 'arm64' && platformAllowsArm64Note) {
    if (typeof entry?.arm64Note === 'string' && entry.arm64Note.trim()) {
      return entry.arm64Note.trim();
    }
    if (entry?.arm64NativeStatus === 'x64-only') {
      return 'No native ARM64 build is published upstream yet (running under emulation).';
    }
  }
  if (typeof entry?.archNote === 'string' && entry.archNote.trim()) {
    return entry.archNote.trim();
  }
  return null;
}

function parseLinuxDesktopEntryFile(dir, fileName, fsOps) {
  if (!fileName.endsWith('.desktop')) return null;
  const full = path.join(dir, fileName);
  try {
    const rawBuf = readBoundedFileBuffer(full, MAX_DESKTOP_ENTRY_BYTES, fsOps);
    if (!rawBuf) return null;
    const section = extractDesktopEntrySection(rawBuf.toString('utf8'));
    const execMatch = section.match(/^Exec=(.+)$/m);
    const nameMatch = section.match(/^Name=(.+)$/m);
    const mimeMatch = section.match(/^MimeType=(.+)$/m);
    const rawExecLine = execMatch ? execMatch[1].trim() : '';
    const { execBin, execHasArgs, args } = parseDesktopExecLine(rawExecLine);
    const noDisplay = /^NoDisplay\s*=\s*true\b/mi.test(section);
    const hidden = /^Hidden\s*=\s*true\b/mi.test(section);
    const terminal = /^Terminal\s*=\s*true\b/mi.test(section);
    const hasLauncherSettings =
      /^Path=\S/m.test(section) ||
      terminal ||
      /^DBusActivatable=true\b/mi.test(section) ||
      /^PrefersNonDefaultGPU=true\b/mi.test(section);
    return {
      file: fileName,
      path: full,
      name: nameMatch ? nameMatch[1].trim() : fileName,
      execBin,
      execArgs: args,
      execHasArgs: execHasArgs || hasLauncherSettings,
      noDisplay,
      hidden,
      terminal,
      mimeType: mimeMatch ? mimeMatch[1].trim() : '',
      source: dir.includes('flatpak') ? 'Flatpak' : dir.includes('snap') ? 'Snap' : 'Desktop (.desktop)',
    };
  } catch {
    return null;
  }
}

function scanLinuxDesktopEntries(opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return [];
  const fsOps = opts.fs || fs;
  const dirs = getLinuxDesktopDirs(opts);
  const entries = [];
  for (const dir of dirs) {
    if (signal?.aborted) return [];
    try {
      if (!fsOps.existsSync(dir)) continue;
      for (const f of fsOps.readdirSync(dir)) {
        if (signal?.aborted) return [];
        const parsed = parseLinuxDesktopEntryFile(dir, f, fsOps);
        if (parsed) entries.push(parsed);
      }
    } catch { /* desktop entry dir absent or unreadable; skip */ }
  }
  return entries;
}

async function scanLinuxDesktopEntriesAsync(opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return [];
  const fsOps = opts.fs || fs;
  const dirs = getLinuxDesktopDirs(opts);
  const entries = [];
  let workUnits = 0;
  for (const dir of dirs) {
    if (signal?.aborted) return [];
    if (workUnits > 0 && workUnits % LINUX_DESKTOP_ENTRY_YIELD_BATCH === 0) {
      await yieldToEventLoop();
      if (signal?.aborted) return [];
    }
    workUnits++;
    try {
      if (!fsOps.existsSync(dir)) continue;
      const files = fsOps.readdirSync(dir);
      for (const f of files) {
        if (signal?.aborted) return [];
        if (workUnits > 0 && workUnits % LINUX_DESKTOP_ENTRY_YIELD_BATCH === 0) {
          await yieldToEventLoop();
          if (signal?.aborted) return [];
        }
        workUnits++;
        const parsed = parseLinuxDesktopEntryFile(dir, f, fsOps);
        if (parsed) entries.push(parsed);
      }
    } catch { /* desktop entry dir absent or unreadable; skip */ }
  }
  return signal?.aborted ? [] : entries;
}

function resolveLinuxCommandOnPath(cmdName, pathEnv = process.env.PATH || '', fsOps = fs, opts = {}) {
  if (!cmdName || typeof cmdName !== 'string') return null;
  for (const dir of getPosixCommandPathDirs(pathEnv, opts)) {
    try {
      const p = path.posix.join(dir, cmdName);
      if (fsOps.existsSync(p) && fsOps.statSync(p).isFile()) {
        fsOps.accessSync(p, fs.constants.X_OK);
        return p;
      }
    } catch { /* candidate binary absent or not executable; try next */ }
  }
  return null;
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
 * @feature subprocess
 * @boundary Runs a candidate zed binary with shell: false to tell the editor apart from the ZFS Event Daemon.
 */
export function isLinuxZedEditorBinary(binPath, opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return false;
  if (!binPath || typeof binPath !== 'string') return false;
  const fsOps = opts.fs || fs;
  const runSync = opts.spawnSync || spawnSync;
  const home = opts.home || HOME;

  let realPath = binPath;
  try {
    realPath = fsOps.realpathSync(binPath);
  } catch { /* fall back to original binPath when realpath fails */ }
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
      try { fsOps.closeSync(fd); } catch { /* best-effort fd close */ }
    }
  } catch { /* wrapper script unreadable; continue with remaining Zed heuristics */ }

  // Metadata-only callers (the read-only MCP server) never execute the binary. With no positive
  // evidence left to gather, an ambiguous `zed` path fails closed and is reported as not Zed Editor.
  if (opts.noExec === true) return false;
  // Probe `zed --version` (Zed Editor outputs "Zed <version>"; ZFS Event Daemon rejects `--version` or prints ZFS/Usage)
  if (signal?.aborted) return false;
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
  } catch { /* --version probe unavailable; fall through to marker checks */ }

  // Reject if `--version` explicitly behaved like ZFS Event Daemon getopt usage failure
  if (versionRejectedByUsage || signal?.aborted) return false;

  // Require Zed-Editor-specific desktop entry or installation marker evidence
  const entries = Array.isArray(opts.desktopEntries)
    ? opts.desktopEntries
    : scanLinuxDesktopEntries({ signal, fs: fsOps, home });
  if (signal?.aborted) return false;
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
    if (signal?.aborted) return false;
    try {
      if (fsOps.existsSync(marker)) return true;
    } catch { /* marker path unreadable; try next */ }
  }

  return false;
}

export function selectLinuxDesktopEntry(entryId, spec, desktopEntries = [], opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return null;
  if (!spec?.desktopRe || !Array.isArray(desktopEntries)) return null;
  const fsOps = opts.fs || fs;
  const verifyZedBinary = typeof opts.verifyZedBinary === 'function' ? opts.verifyZedBinary : isLinuxZedEditorBinary;

  const effectiveEntries = dedupeLinuxDesktopEntriesById(desktopEntries);
  for (const hit of effectiveEntries) {
    if (signal?.aborted) return null;
    if (!hit) continue;
    if (hit.hidden === true) {
      continue;
    }
    if (entryId === 'zed-editor' && (/\bzfs\b/i.test(hit.name || '') || /\bzfs\b/i.test(hit.file || ''))) {
      continue;
    }
    if (!spec.desktopRe.test(hit.file || '') && !spec.desktopRe.test(hit.name || '')) {
      continue;
    }

    const execBase = hit.execBin ? path.posix.basename(String(hit.execBin).replace(/\\/g, '/')).toLowerCase() : '';
    const isWrapperExec = DESKTOP_WRAPPER_BINS.has(execBase);
    if (entryId === 'claude-desktop' && isExcludedClaudeDesktopEntry(hit, execBase, isWrapperExec)) {
      continue;
    }
    let existsExec = false;
    if (!isWrapperExec && hit.execBin) {
      try {
        existsExec = Boolean(fsOps.existsSync(hit.execBin));
      } catch { /* desktop Exec binary unreadable; treat as unverified */ }
    }
    const verifiedExe = existsExec ? hit.execBin : null;

    if (entryId === 'zed-editor' && !isWrapperExec && hit.execBin) {
      const normExec = String(hit.execBin).replace(/\\/g, '/');
      const zedCheckTarget =
        verifiedExe ||
        (normExec.startsWith('/') ? normExec : resolveLinuxCommandOnPath(normExec, opts.pathEnv, fsOps, { isWsl: opts.isWsl, cwd: opts.cwd }));
      if (
        zedCheckTarget &&
        !verifyZedBinary(zedCheckTarget, {
          fs: fsOps,
          spawnSync: opts.spawnSync,
          noExec: opts.noExec,
          home: opts.home,
          desktopEntries: desktopEntries.filter((other) => other !== hit),
          signal,
        })
      ) {
        if (signal?.aborted) return null;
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
export function evaluateLinuxDesktopArch(inspectBin, hostArch = getHostArch(), readElfFn = readElfArch, opts = {}) {
  const elfArch = inspectBin && !inspectBin.endsWith('.desktop') ? readElfFn(inspectBin) : null;
  return evaluateArchMatch(elfArch || null, hostArch, { ...opts, platform: 'linux' });
}

async function scanLinuxDesktopApps(opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return createAbortedDesktopResult();

  const fsOps = opts.fs || fs;
  const home = opts.home || HOME;
  const hostArch = opts.hostArch || getHostArch();
  const readElfFn = typeof opts.readElfArch === 'function' ? opts.readElfArch : readElfArch;
  const desktopEntries = await scanLinuxDesktopEntriesAsync({ signal, fs: fsOps, home, dirs: opts.desktopDirs });
  if (signal?.aborted) return createAbortedDesktopResult();

  const pathEnv = opts.pathEnv !== undefined ? opts.pathEnv : process.env.PATH || '';
  const isWsl = typeof opts.isWsl === 'boolean' ? opts.isWsl : IS_WSL;
  const gtkLaunchPath = resolveLinuxCommandOnPath('gtk-launch', pathEnv, fsOps, { isWsl, cwd: opts.cwd });
  const gioPath = resolveLinuxCommandOnPath('gio', pathEnv, fsOps, { isWsl, cwd: opts.cwd });
  const hasGtkLaunch = Boolean(gtkLaunchPath);
  const hasGio = Boolean(gioPath);
  const catalog = Array.isArray(opts.catalog) ? opts.catalog : DESKTOP_CATALOG;

  const apps = [];
  for (let i = 0; i < catalog.length; i++) {
    if (signal?.aborted) return createAbortedDesktopResult();
    if (i > 0 && i % LINUX_CATALOG_YIELD_BATCH === 0) {
      await yieldToEventLoop();
      if (signal?.aborted) return createAbortedDesktopResult();
    }
    const entry = catalog[i];
    // Registry-defined apps (#637) carry their own spec.
    const spec = entry.linuxSpec || LINUX_DESKTOP_SPECS[entry.id];
    let foundBin = null;
    let inspectBin = null;
    let desktopEntryPath = null;
    let needsDesktopLauncher = false;
    let source = null;

    // The spec, then its edition fallback (VS Code Insiders) when the stable app is not found.
    for (const layer of spec ? [spec, spec.edition].filter(Boolean) : []) {
      if (foundBin) break;
      for (const b of layer.bins || []) {
        if (signal?.aborted) return createAbortedDesktopResult();
        try {
          if (fsOps.existsSync(b) && fsOps.statSync(b).isFile()) {
            if (
              entry.id === 'zed-editor' &&
              !isLinuxZedEditorBinary(b, {
                desktopEntries,
                fs: fsOps,
                spawnSync: opts.spawnSync,
                noExec: opts.noExec,
                home,
                signal,
              })
            ) {
              if (signal?.aborted) return createAbortedDesktopResult();
              continue;
            }
            foundBin = b;
            inspectBin = b;
            source = b.includes('snap') ? 'Snap' : b.endsWith('.AppImage') ? 'AppImage' : 'Linux binary';
            break;
          }
        } catch { /* candidate Linux binary absent or unreadable; try next */ }
      }
      if (!foundBin && layer.desktopRe) {
        const selected = selectLinuxDesktopEntry(entry.id, layer, desktopEntries, {
          fs: fsOps,
          spawnSync: opts.spawnSync,
          noExec: opts.noExec,
          home,
          pathEnv,
          isWsl,
          cwd: opts.cwd,
          signal,
        });
        if (signal?.aborted) return createAbortedDesktopResult();
        if (selected) {
          desktopEntryPath = selected.desktopEntryPath;
          needsDesktopLauncher = selected.needsDesktopLauncher;
          inspectBin = selected.inspectBin;
          foundBin = selected.foundBin;
          source = selected.source;
        }
      }
    }

    if (signal?.aborted) return createAbortedDesktopResult();

    if (foundBin) {
      const archEval = evaluateLinuxDesktopArch(
        inspectBin,
        hostArch,
        readElfFn,
        typeof opts.linuxX64EmulationSupported === 'boolean'
          ? { linuxX64EmulationSupported: opts.linuxX64EmulationSupported }
          : {}
      );
      const fallbackVer = inspectBin ? readElectronFallbackVersion(inspectBin, fsOps) : null;
      const useDesktopLauncher = Boolean(desktopEntryPath && needsDesktopLauncher);
      let launchAction = null;
      if (useDesktopLauncher) {
        // Prefer `gio launch` with the exact discovered .desktop path (works even when Flatpak/Snap dirs
        // aren't in XDG_DATA_DIRS); fall back to `gtk-launch` by desktop ID.
        if (hasGio) {
          launchAction = { type: 'cmd', cmd: isWsl ? gioPath : 'gio', args: ['launch', desktopEntryPath], label: `Launch ${entry.name}` };
        } else if (hasGtkLaunch) {
          launchAction = { type: 'cmd', cmd: isWsl ? gtkLaunchPath : 'gtk-launch', args: [path.basename(desktopEntryPath, '.desktop')], label: `Launch ${entry.name}` };
        }
      } else if (inspectBin && !inspectBin.endsWith('.desktop')) {
        launchAction = { type: 'exe', exePath: inspectBin, label: `Launch ${entry.name}` };
      }
      const archNote = buildDesktopArchNote(entry, archEval, { platform: 'linux' });
      apps.push({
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
        archNote,
        arm64Note: archNote,
        launchAction,
      });
      continue;
    }

    // Hermes desktop local build stamp on Linux (~/.hermes/desktop-build-stamp.json)
    const linuxStamp = entry.id === 'hermes-desktop' ? path.join(home, '.hermes', 'desktop-build-stamp.json') : null;
    if (linuxStamp && fsOps.existsSync(linuxStamp)) {
      apps.push(buildStampDesktopApp(entry, linuxStamp, hostArch, fsOps));
      continue;
    }

    apps.push({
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
      archNote: null,
      arm64Note: null,
      launchAction: null,
    });
  }

  const finalApps = await withCompanionBinariesAsync(apps, {
    platform: 'linux', fs: fsOps, home, hostArch, readElfArch: readElfFn,
    linuxX64EmulationSupported: opts.linuxX64EmulationSupported,
    pathEnv, isWsl, cwd: opts.cwd, env: opts.env, sandboxRoot: opts.sandboxRoot, spawnSync: opts.spawnSync, noExec: opts.noExec, signal,
  });
  if (signal?.aborted) return createAbortedDesktopResult();

  return {
    apps: finalApps,
    installed: finalApps.filter((a) => a.installed),
    appxAvailable: true,
  };
}

const MAX_PLIST_BYTES = 2 * 1024 * 1024;
const MAX_BPLIST_OBJECTS = 100000;
const MAX_BPLIST_PAIRS = 4096;
const MAX_BPLIST_DECODED_CHARS = 256 * 1024;
const MAX_ELECTRON_PKG_BYTES = 512 * 1024;

function decodeXmlEntities(text) {
  if (typeof text !== 'string' || !text.includes('&')) return text || '';
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (match, entity) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const cp = Number.parseInt(entity.slice(2), 16);
      if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) return String.fromCodePoint(cp);
      return match;
    }
    if (entity.startsWith('#')) {
      const cp = Number.parseInt(entity.slice(1), 10);
      if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) return String.fromCodePoint(cp);
      return match;
    }
    return match;
  });
}

function readXmlElementText(xml, startIdx, closeTagLower) {
  let i = startIdx;
  let out = '';
  const len = xml.length;
  while (i < len) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) return null;
    if (lt > i) {
      out += decodeXmlEntities(xml.slice(i, lt));
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const cdataEnd = xml.indexOf(']]>', lt + 9);
      if (cdataEnd === -1) return null;
      // Preserve CDATA text verbatim without XML entity decoding
      out += xml.slice(lt + 9, cdataEnd);
      i = cdataEnd + 3;
      continue;
    }
    if (xml.startsWith('<!--', lt)) {
      const commentEnd = xml.indexOf('-->', lt + 4);
      if (commentEnd === -1) return null;
      i = commentEnd + 3;
      continue;
    }
    const gt = xml.indexOf('>', lt + 1);
    if (gt === -1) return null;
    const rawTag = xml.slice(lt + 1, gt).trim().toLowerCase();
    if (rawTag === closeTagLower) {
      return { text: out, nextIdx: gt + 1 };
    }
    return null;
  }
  return null;
}

/**
 * Linear, ReDoS-safe parser for top-level `<dict>` scalar entries in an Apple XML Info.plist.
 */
export function parseXmlPlist(xmlText) {
  if (typeof xmlText !== 'string' || !xmlText.includes('<dict')) return null;
  const result = {};
  let sawTopDict = false;
  let dictDepth = 0;
  let arrayDepth = 0;
  let pendingKey = null;
  let i = 0;
  const len = xmlText.length;

  while (i < len) {
    const lt = xmlText.indexOf('<', i);
    if (lt === -1) break;

    if (xmlText.startsWith('<!--', lt)) {
      const end = xmlText.indexOf('-->', lt + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    if (xmlText.startsWith('<![CDATA[', lt)) {
      const end = xmlText.indexOf(']]>', lt + 9);
      if (end === -1) break;
      i = end + 3;
      continue;
    }

    const gt = xmlText.indexOf('>', lt + 1);
    if (gt === -1) break;
    i = gt + 1;

    const rawTag = xmlText.slice(lt + 1, gt).trim();
    if (!rawTag || rawTag.startsWith('?') || rawTag.startsWith('!')) continue;

    const isClose = rawTag.startsWith('/');
    const isSelfClose = !isClose && rawTag.endsWith('/');
    const namePart = (isClose ? rawTag.slice(1) : isSelfClose ? rawTag.slice(0, -1) : rawTag)
      .trim()
      .split(/\s+/)[0]
      .toLowerCase();

    if (namePart === 'dict') {
      if (isClose) {
        if (dictDepth > 0) dictDepth--;
      } else if (!isSelfClose) {
        if (dictDepth === 1 && arrayDepth === 0) pendingKey = null;
        dictDepth++;
        if (dictDepth === 1 && arrayDepth === 0) sawTopDict = true;
      } else if (dictDepth === 1 && arrayDepth === 0) {
        pendingKey = null;
      }
      continue;
    }

    if (namePart === 'array') {
      if (isClose) {
        if (arrayDepth > 0) arrayDepth--;
      } else if (!isSelfClose) {
        if (dictDepth === 1 && arrayDepth === 0) pendingKey = null;
        arrayDepth++;
      } else if (dictDepth === 1 && arrayDepth === 0) {
        pendingKey = null;
      }
      continue;
    }

    if (dictDepth !== 1 || arrayDepth !== 0 || isClose) continue;

    if (namePart === 'key') {
      if (isSelfClose) {
        pendingKey = null;
        continue;
      }
      const parsed = readXmlElementText(xmlText, i, '/key');
      if (!parsed) return null;
      i = parsed.nextIdx;
      const keyName = parsed.text.trim();
      pendingKey = keyName || null;
      continue;
    }

    if (pendingKey !== null) {
      if (namePart === 'string' || namePart === 'integer' || namePart === 'real') {
        if (isSelfClose) {
          result[pendingKey] = '';
          pendingKey = null;
          continue;
        }
        const parsed = readXmlElementText(xmlText, i, `/${namePart}`);
        if (!parsed) return null;
        i = parsed.nextIdx;
        result[pendingKey] = parsed.text.trim();
        pendingKey = null;
        continue;
      }
      // Non-string scalar value (<true/>, <false/>, <data>, <date>): consume key cleanly
      pendingKey = null;
    }
  }

  return sawTopDict ? result : null;
}

function readBplistUIntBE(buf, pos, size) {
  if (pos < 0 || pos + size > buf.length) return null;
  if (size === 1) return buf.readUInt8(pos);
  if (size === 2) return buf.readUInt16BE(pos);
  if (size === 4) return buf.readUInt32BE(pos);
  if (size === 8) {
    const big = buf.readBigUInt64BE(pos);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(big);
  }
  return null;
}

function readBplistLength(buf, pos, info, limit) {
  if (info !== 0x0f) {
    return { count: info, nextPos: pos + 1 };
  }
  if (pos + 2 > limit) return null;
  const intMarker = buf[pos + 1];
  if ((intMarker >> 4) !== 0x1) return null;
  const pow = intMarker & 0x0f;
  if (pow > 3) return null;
  const intSize = 1 << pow;
  if (pos + 2 + intSize > limit) return null;
  const count = readBplistUIntBE(buf, pos + 2, intSize);
  if (count === null) return null;
  return { count, nextPos: pos + 2 + intSize };
}

function readBplistScalar(buf, objIdx, offsetTableOffset, offsetIntSize, numObjects) {
  if (objIdx === null || objIdx < 0 || objIdx >= numObjects) return null;
  const pos = readBplistUIntBE(buf, offsetTableOffset + objIdx * offsetIntSize, offsetIntSize);
  if (pos === null || pos < 8 || pos >= offsetTableOffset) return null;

  const marker = buf[pos];
  const type = marker >> 4;
  const info = marker & 0x0f;

  // ASCII string (0x5)
  if (type === 0x5) {
    const lenInfo = readBplistLength(buf, pos, info, offsetTableOffset);
    if (!lenInfo || lenInfo.count > MAX_BPLIST_DECODED_CHARS || lenInfo.nextPos + lenInfo.count > offsetTableOffset) {
      return null;
    }
    return buf.toString('latin1', lenInfo.nextPos, lenInfo.nextPos + lenInfo.count);
  }

  // UTF-16BE string (0x6)
  if (type === 0x6) {
    const lenInfo = readBplistLength(buf, pos, info, offsetTableOffset);
    if (!lenInfo || lenInfo.count > MAX_BPLIST_DECODED_CHARS) return null;
    const byteLen = lenInfo.count * 2;
    if (lenInfo.nextPos + byteLen > offsetTableOffset) return null;
    const swapped = Buffer.allocUnsafe(byteLen);
    for (let j = 0; j < byteLen; j += 2) {
      swapped[j] = buf[lenInfo.nextPos + j + 1];
      swapped[j + 1] = buf[lenInfo.nextPos + j];
    }
    return swapped.toString('utf16le');
  }

  // Integer (0x1)
  if (type === 0x1) {
    if (info > 3) return null;
    const byteLen = 1 << info;
    if (pos + 1 + byteLen > offsetTableOffset) return null;
    if (byteLen === 8) return buf.readBigInt64BE(pos + 1).toString();
    const n = readBplistUIntBE(buf, pos + 1, byteLen);
    return n === null ? null : String(n);
  }

  return null;
}

/**
 * Pure-Node, bounds-checked reader for top-level string/integer entries of Apple `bplist00` binary plists.
 */
export function parseBinaryPlist(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 40) return null;
  if (buf.subarray(0, 8).toString('ascii') !== 'bplist00') return null;

  const trailerOff = buf.length - 32;
  const offsetIntSize = buf[trailerOff + 6];
  const objectRefSize = buf[trailerOff + 7];
  const validSizes = new Set([1, 2, 4, 8]);
  if (!validSizes.has(offsetIntSize) || !validSizes.has(objectRefSize)) return null;

  const numObjects = readBplistUIntBE(buf, trailerOff + 8, 8);
  const topObject = readBplistUIntBE(buf, trailerOff + 16, 8);
  const offsetTableOffset = readBplistUIntBE(buf, trailerOff + 24, 8);
  if (
    numObjects === null ||
    topObject === null ||
    offsetTableOffset === null ||
    numObjects < 1 ||
    numObjects > MAX_BPLIST_OBJECTS ||
    topObject >= numObjects ||
    offsetTableOffset < 8 ||
    offsetTableOffset + numObjects * offsetIntSize > trailerOff
  ) {
    return null;
  }

  const topPos = readBplistUIntBE(buf, offsetTableOffset + topObject * offsetIntSize, offsetIntSize);
  if (topPos === null || topPos < 8 || topPos >= offsetTableOffset) return null;

  const marker = buf[topPos];
  if ((marker >> 4) !== 0xd) return null; // Top object must be a dict
  const lenInfo = readBplistLength(buf, topPos, marker & 0x0f, offsetTableOffset);
  if (!lenInfo) return null;

  const pairCount = lenInfo.count;
  const refsBytes = pairCount * 2 * objectRefSize;
  if (pairCount > numObjects || pairCount > MAX_BPLIST_PAIRS || lenInfo.nextPos + refsBytes > offsetTableOffset) {
    return null;
  }

  const scalarCache = new Map();
  let totalDecodedChars = 0;
  const getCachedScalar = (objIdx) => {
    if (objIdx === null) return null;
    if (scalarCache.has(objIdx)) return scalarCache.get(objIdx);
    const rawVal = readBplistScalar(buf, objIdx, offsetTableOffset, offsetIntSize, numObjects);
    const val = typeof rawVal === 'string' ? rawVal.trim() : rawVal;
    if (typeof val === 'string') {
      totalDecodedChars += val.length;
      if (totalDecodedChars > MAX_BPLIST_DECODED_CHARS) return undefined;
    }
    scalarCache.set(objIdx, val);
    return val;
  };

  const result = {};
  for (let i = 0; i < pairCount; i++) {
    const keyRef = readBplistUIntBE(buf, lenInfo.nextPos + i * objectRefSize, objectRefSize);
    const valRef = readBplistUIntBE(buf, lenInfo.nextPos + (pairCount + i) * objectRefSize, objectRefSize);
    const key = getCachedScalar(keyRef);
    if (key === undefined) return null;
    if (typeof key !== 'string' || !key) continue;
    const val = getCachedScalar(valRef);
    if (val === undefined) return null;
    if (typeof val === 'string') {
      result[key] = val;
    }
  }
  return result;
}

function readBoundedFileBuffer(filePath, maxBytes, fsOps = fs) {
  if (typeof fsOps.openSync === 'function' && typeof fsOps.fstatSync === 'function' && typeof fsOps.readSync === 'function') {
    let fd = null;
    try {
      fd = fsOps.openSync(filePath, getReadNonBlockFlags(fsOps));
      const stat = fsOps.fstatSync(fd);
      if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) return null;
      const buf = Buffer.allocUnsafe(stat.size);
      let offset = 0;
      while (offset < stat.size) {
        const n = fsOps.readSync(fd, buf, offset, stat.size - offset, offset);
        if (n <= 0) break;
        offset += n;
      }
      return buf.subarray(0, offset);
    } catch {
      return null;
    } finally {
      if (fd !== null) {
        try {
          fsOps.closeSync(fd);
        } catch { /* best-effort fd close */ }
      }
    }
  }
  try {
    const raw = fsOps.readFileSync(filePath);
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf8');
    if (buf.length <= 0 || buf.length > maxBytes) return null;
    return buf;
  } catch {
    return null;
  }
}

/**
 * Parse a macOS `.app/Contents/Info.plist` file (supports XML and binary `bplist00` natively,
 * with a safe `/usr/bin/plutil` fallback on macOS for exotic formats).
 * @feature subprocess
 * @boundary Runs the system plist converter with shell: false when a macOS Info.plist cannot be parsed natively.
 */
export function parseInfoPlist(plistPath, opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return null;
  if (!plistPath || typeof plistPath !== 'string') return null;
  const fsOps = opts.fs || fs;
  const platform = opts.platform || process.platform;
  const runSync = typeof opts.spawnSync === 'function' ? opts.spawnSync : spawnSync;

  const buf = readBoundedFileBuffer(plistPath, MAX_PLIST_BYTES, fsOps);
  if (!buf || signal?.aborted) return null;

  let dict = null;
  let fromBoundedBytes = false;
  if (buf.length >= 8 && buf.subarray(0, 8).toString('ascii') === 'bplist00') {
    dict = parseBinaryPlist(buf);
    if (dict) fromBoundedBytes = true;
  } else {
    dict = parseXmlPlist(buf.toString('utf8'));
    if (dict) fromBoundedBytes = true;
  }

  if (!dict && platform === 'darwin' && !signal?.aborted) {
    try {
      if (fsOps.existsSync('/usr/bin/plutil')) {
        const res = opts.strictSingleRead
          ? runSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '--', '-'], {
              input: buf,
              encoding: 'utf8',
              timeout: 2000,
              shell: false,
              stdio: ['pipe', 'pipe', 'ignore'],
            })
          : runSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '--', plistPath], {
              encoding: 'utf8',
              timeout: 2000,
              shell: false,
              stdio: ['ignore', 'pipe', 'ignore'],
            });
        if (!res?.error && res?.status === 0 && res.stdout) {
          dict = parseXmlPlist(res.stdout);
          if (dict && opts.strictSingleRead) fromBoundedBytes = true;
        }
      }
    } catch { /* plutil unavailable or failed; return null plist */ }
  }

  if (!dict || typeof dict !== 'object') return null;

  const rawShort = sanitizeVersion(dict.CFBundleShortVersionString);
  const rawBundle = sanitizeVersion(dict.CFBundleVersion);
  const shortVersion = rawShort && !PLACEHOLDER_VERSION_RE.test(rawShort) ? rawShort : null;
  const bundleVersion = rawBundle && !PLACEHOLDER_VERSION_RE.test(rawBundle) ? rawBundle : null;
  const placeholderVersion = Boolean(!shortVersion && !bundleVersion && (rawShort || rawBundle));
  const executable =
    typeof dict.CFBundleExecutable === 'string' && dict.CFBundleExecutable.trim()
      ? dict.CFBundleExecutable.trim()
      : null;
  const bundleId =
    typeof dict.CFBundleIdentifier === 'string' && dict.CFBundleIdentifier.trim()
      ? dict.CFBundleIdentifier.trim()
      : null;

  return {
    version: shortVersion || bundleVersion || null,
    shortVersion,
    bundleVersion,
    placeholderVersion,
    executable,
    bundleId,
    fromBoundedBytes,
  };
}

/**
 * Check whether a macOS `.app` bundle's `CFBundleIdentifier` matches an entry's allowlist.
 * Returns true when no allowlist is configured (unambiguous `.app` names); fails closed when an
 * allowlist is configured and `bundleId` is missing or does not match.
 */
export function matchesMacBundleIdAllowlist(bundleId, allowlist) {
  if (!Array.isArray(allowlist) || allowlist.length === 0) return true;
  if (typeof bundleId !== 'string' || !bundleId.trim()) return false;
  const idLower = bundleId.trim().toLowerCase();
  for (const rawPattern of allowlist) {
    const pat = String(rawPattern || '').trim().toLowerCase();
    if (!pat) continue;
    if (pat.endsWith('.*') || pat.endsWith('-*')) {
      const prefix = pat.slice(0, -1);
      if (idLower.startsWith(prefix) && idLower.length > prefix.length) return true;
    } else if (idLower === pat) {
      return true;
    }
  }
  return false;
}

/**
 * Verify a macOS `.app` bundle's `CFBundleIdentifier` against an allowlist using TOCTOU-safe
 * single-FD `Info.plist` reading (`parseInfoPlist`).
 */
export function verifyMacAppBundleIdentity(appPath, entryOrAllowlist, opts = {}) {
  const signal = opts?.signal || null;
  if (signal?.aborted) {
    return { allowed: false, bundleId: null, verified: false, aborted: true };
  }
  const allowlist = Array.isArray(entryOrAllowlist) ? entryOrAllowlist : entryOrAllowlist?.macBundleIds;
  if (!Array.isArray(allowlist) || allowlist.length === 0) {
    return { allowed: true, bundleId: opts?.plistMeta?.bundleId || null, verified: false };
  }
  let plistMeta = opts?.plistMeta;
  if (plistMeta === undefined) {
    if (!appPath || typeof appPath !== 'string') {
      return { allowed: false, bundleId: null, verified: true };
    }
    const plistPath = path.join(appPath, 'Contents', 'Info.plist');
    plistMeta = parseInfoPlist(plistPath, {
      fs: opts?.fs || fs,
      platform: opts?.platform || 'darwin',
      spawnSync: opts?.spawnSync,
      strictSingleRead: true,
      signal,
    });
  }
  if (!plistMeta || plistMeta.fromBoundedBytes !== true) {
    return { allowed: false, bundleId: null, verified: true };
  }
  const bundleId = plistMeta.bundleId || null;
  return {
    allowed: matchesMacBundleIdAllowlist(bundleId, allowlist),
    bundleId,
    verified: true,
  };
}

function isSafeSinglePathSegment(name) {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return false;
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) return false;
  return path.basename(trimmed) === trimmed;
}

function resolveMacBundleExecutable(appPath, executableName, fsOps = fs) {
  const macOsDir = path.join(appPath, 'Contents', 'MacOS');
  const resolvedMacOsDir = path.resolve(macOsDir);

  const tryCandidate = (name) => {
    if (!isSafeSinglePathSegment(name)) return null;
    const candidate = path.join(macOsDir, name);
    const rel = path.relative(resolvedMacOsDir, path.resolve(candidate));
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return null;
    }
    try {
      if (fsOps.existsSync(candidate) && fsOps.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch { /* candidate executable absent or unreadable */ }
    return null;
  };

  if (executableName) {
    const direct = tryCandidate(executableName);
    if (direct) return direct;
  }

  // Fallback to bundle stem (e.g. Claude.app -> Contents/MacOS/Claude) or Electron
  const stem = path.basename(appPath).replace(/\.app$/i, '');
  const byStem = tryCandidate(stem);
  if (byStem) return byStem;

  const byElectron = tryCandidate('Electron');
  if (byElectron) return byElectron;

  try {
    if (fsOps.existsSync(macOsDir)) {
      const files = fsOps.readdirSync(macOsDir).filter((f) => {
        if (!isSafeSinglePathSegment(f)) return false;
        try {
          return fsOps.statSync(path.join(macOsDir, f)).isFile();
        } catch {
          return false;
        }
      });
      if (files.length === 1) {
        return path.join(macOsDir, files[0]);
      }
    }
  } catch { /* Contents/MacOS dir absent or unreadable */ }

  return null;
}

function readMacElectronFallbackVersion(appPath, fsOps = fs) {
  const pkgPath = path.join(appPath, 'Contents', 'Resources', 'app', 'package.json');
  const buf = readBoundedFileBuffer(pkgPath, MAX_ELECTRON_PKG_BYTES, fsOps);
  if (!buf) return null;
  try {
    const pkg = JSON.parse(buf.toString('utf8'));
    if (pkg?.version) return cleanVersion(pkg.version);
  } catch { /* malformed package.json; return null version */ }
  return null;
}

function hasMacBundleEvidence(appPath, fsOps = fs) {
  try {
    const plistStat = fsOps.statSync(path.join(appPath, 'Contents', 'Info.plist'));
    if (plistStat.isFile()) return true;
  } catch { /* Info.plist absent; fall back to Contents/MacOS check */ }
  try {
    const macOsDir = path.join(appPath, 'Contents', 'MacOS');
    if (fsOps.statSync(macOsDir).isDirectory()) {
      for (const f of fsOps.readdirSync(macOsDir)) {
        if (!isSafeSinglePathSegment(f)) continue;
        try {
          if (fsOps.statSync(path.join(macOsDir, f)).isFile()) return true;
        } catch { /* bundle entry unreadable; try next */ }
      }
    }
  } catch { /* Contents/MacOS absent or unreadable */ }
  return false;
}

function classifyMacAppSource(appDir, home) {
  const normDir = String(appDir || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const normHomeApps = path.join(home, 'Applications').replace(/\\/g, '/').replace(/\/+$/, '');
  if (normDir === '/Applications') return '/Applications';
  if (normDir === normHomeApps) return '~/Applications';
  return 'macOS App';
}

function indexMacAppDirent(dir, dirent, source, fsOps, index) {
  if (!dirent?.name?.toLowerCase().endsWith('.app')) return;
  const fullPath = path.join(dir, dirent.name);
  let isDir = dirent.isDirectory();
  if (!isDir && dirent.isSymbolicLink()) {
    try {
      isDir = fsOps.statSync(fullPath).isDirectory();
    } catch {
      isDir = false;
    }
  }
  if (isDir && hasMacBundleEvidence(fullPath, fsOps)) {
    index.set(dirent.name.toLowerCase(), { name: dirent.name, fullPath, source });
  }
}

function evaluateMacCatalogEntry(entry, ctx) {
  const {
    dirIndexes,
    fsOps,
    home,
    hostArch,
    macPlatform,
    readMachOFn,
    openBin,
    ollamaBins,
    spawnSync: spawnSyncOpt,
    signal,
  } = ctx;

  if (signal?.aborted) return null;
  let foundApp = null;
  let foundMeta = null;
  let foundExec = null;
  let fallbackCandidate = null;

  const needsBundleVerification = Array.isArray(entry.macBundleIds) && entry.macBundleIds.length > 0;

  for (const index of dirIndexes) {
    if (signal?.aborted) return null;
    for (const appName of entry.macAppNames || []) {
      if (signal?.aborted) return null;
      const hit = index.get(appName.toLowerCase());
      if (!hit) continue;
      const plistPath = path.join(hit.fullPath, 'Contents', 'Info.plist');
      const plistMeta = parseInfoPlist(plistPath, {
        fs: fsOps,
        platform: macPlatform,
        spawnSync: spawnSyncOpt,
        strictSingleRead: needsBundleVerification,
        signal,
      });
      if (signal?.aborted) return null;
      if (needsBundleVerification) {
        const identity = verifyMacAppBundleIdentity(hit.fullPath, entry.macBundleIds, { plistMeta, signal });
        if (signal?.aborted) return null;
        if (!identity.allowed) continue;
      }
      const execPath = resolveMacBundleExecutable(hit.fullPath, plistMeta?.executable || null, fsOps);
      if (execPath) {
        foundApp = hit;
        foundMeta = plistMeta;
        foundExec = execPath;
        break;
      }
      if (!fallbackCandidate) {
        fallbackCandidate = { hit, plistMeta };
      }
    }
    if (foundApp) break;
  }

  if (signal?.aborted) return null;

  if (!foundApp && fallbackCandidate) {
    foundApp = fallbackCandidate.hit;
    foundMeta = fallbackCandidate.plistMeta;
    foundExec = null;
  }

  const macStamp = entry.id === 'hermes-desktop' ? path.join(home, '.hermes', 'desktop-build-stamp.json') : null;

  if (foundApp) {
    const machArch = foundExec ? readMachOFn(foundExec) : null;
    const archEval = evaluateArchMatch(machArch, hostArch, { platform: macPlatform });
    const version =
      foundMeta?.version ||
      readMacElectronFallbackVersion(foundApp.fullPath, fsOps) ||
      readDesktopStampVersion(macStamp, fsOps) ||
      (foundMeta?.placeholderVersion ? null : 'installed');

    const archNote = buildDesktopArchNote(entry, archEval, { platform: macPlatform });
    return {
      ...entry,
      installed: true,
      version,
      source: foundApp.source,
      installPath: foundApp.fullPath,
      bundleId: foundMeta?.bundleId || null,
      bundleExecutable: foundExec,
      arch: archEval.arch,
      hostArch: archEval.hostArch,
      archStatus: archEval.status,
      archMismatch: archEval.mismatch,
      archLabel: archEval.label,
      archNote,
      arm64Note: archNote,
      launchAction: foundExec
        ? {
            type: 'cmd',
            cmd: openBin,
            args: ['-a', foundApp.fullPath],
            label: `Launch ${entry.name}`,
          }
        : null,
    };
  }

  // Standalone macOS Ollama runtime fallback (Homebrew / CLI-only installs without Ollama.app)
  if (entry.id === 'ollama') {
    const bins = Array.isArray(ollamaBins)
      ? ollamaBins
      : ['/opt/homebrew/bin/ollama', '/usr/local/bin/ollama', path.join(home, '.local', 'bin', 'ollama')];
    for (const bin of bins) {
      if (signal?.aborted) return null;
      try {
        if (!fsOps.existsSync(bin) || !fsOps.statSync(bin).isFile()) continue;
        const machArch = readMachOFn(bin);
        const archEval = evaluateArchMatch(machArch, hostArch, { platform: macPlatform });
        const normBin = bin.replace(/\\/g, '/');
        let resolvedBin = normBin;
        try {
          resolvedBin = fsOps.realpathSync(bin).replace(/\\/g, '/');
        } catch { /* fall back to original bin path when realpath fails */ }
        const isHomebrew =
          normBin.startsWith('/opt/homebrew/') ||
          resolvedBin.includes('/Cellar/') ||
          resolvedBin.includes('/homebrew/');
        const binSource = isHomebrew ? 'Homebrew' : 'macOS binary';
        const archNote = buildDesktopArchNote(entry, archEval, { platform: macPlatform });
        return {
          ...entry,
          installed: true,
          version: 'installed',
          source: binSource,
          installPath: bin,
          arch: archEval.arch,
          hostArch: archEval.hostArch,
          archStatus: archEval.status,
          archMismatch: archEval.mismatch,
          archLabel: archEval.label,
          archNote,
          arm64Note: archNote,
          launchAction: null,
        };
      } catch { /* CLI binary absent or unreadable; try next candidate */ }
    }
  }

  // Hermes desktop local build stamp on macOS (~/.hermes/desktop-build-stamp.json)
  if (macStamp && fsOps.existsSync(macStamp)) {
    return buildStampDesktopApp(entry, macStamp, hostArch, fsOps);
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
    archNote: null,
    arm64Note: null,
    launchAction: null,
  };
}

/**
 * Scan macOS `/Applications` and `~/Applications` for companion AI `.app` bundles,
 * parsing `Contents/Info.plist` for version/executable and inspecting Mach-O architecture.
 */
export function scanMacDesktopApps(opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return createAbortedDesktopResult();

  const fsOps = opts.fs || fs;
  const home = opts.home || HOME;
  const hostArch = opts.hostArch || getHostArch();
  const readMachOFn = typeof opts.readMachOArch === 'function' ? opts.readMachOArch : readMachOArch;
  const appDirs = Array.isArray(opts.appDirs)
    ? opts.appDirs
    : ['/Applications', path.join(home, 'Applications')];
  const openBin = typeof opts.openBin === 'string' && opts.openBin ? opts.openBin : '/usr/bin/open';
  const catalog = Array.isArray(opts.catalog) ? opts.catalog : DESKTOP_CATALOG;

  const dirIndexes = [];
  for (const dir of appDirs) {
    if (signal?.aborted) return createAbortedDesktopResult();
    const index = new Map();
    const source = classifyMacAppSource(dir, home);
    try {
      if (!fsOps.existsSync(dir)) continue;
      for (const dirent of fsOps.readdirSync(dir, { withFileTypes: true })) {
        if (signal?.aborted) return createAbortedDesktopResult();
        indexMacAppDirent(dir, dirent, source, fsOps, index);
      }
    } catch { /* Applications dir absent or unreadable; skip */ }
    if (index.size > 0) dirIndexes.push(index);
  }

  if (signal?.aborted) return createAbortedDesktopResult();
  const ctx = {
    dirIndexes,
    fsOps,
    home,
    hostArch,
    macPlatform: opts.platform || 'darwin',
    readMachOFn,
    openBin,
    ollamaBins: opts.ollamaBins,
    spawnSync: opts.spawnSync,
    signal,
  };

  const apps = [];
  for (const entry of catalog) {
    if (signal?.aborted) return createAbortedDesktopResult();
    const evaluated = evaluateMacCatalogEntry(entry, ctx);
    if (!evaluated || signal?.aborted) return createAbortedDesktopResult();
    apps.push(evaluated);
  }

  const macPathEnv = opts.pathEnv !== undefined ? opts.pathEnv : opts.fs ? '' : process.env.PATH || '';
  const finalApps = withCompanionBinaries(apps, {
    platform: ctx.macPlatform, fs: fsOps, home, hostArch, readMachOArch: readMachOFn,
    pathEnv: macPathEnv, env: opts.env, sandboxRoot: opts.sandboxRoot, spawnSync: opts.spawnSync, noExec: opts.noExec, signal,
  });
  if (signal?.aborted) return createAbortedDesktopResult();

  return {
    apps: finalApps,
    installed: finalApps.filter((a) => a.installed),
    appxAvailable: true,
  };
}

async function scanMacDesktopAppsAsync(opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return createAbortedDesktopResult();

  const fsOps = opts.fs || fs;
  const home = opts.home || HOME;
  const hostArch = opts.hostArch || getHostArch();
  const readMachOFn = typeof opts.readMachOArch === 'function' ? opts.readMachOArch : readMachOArch;
  const appDirs = Array.isArray(opts.appDirs)
    ? opts.appDirs
    : ['/Applications', path.join(home, 'Applications')];
  const openBin = typeof opts.openBin === 'string' && opts.openBin ? opts.openBin : '/usr/bin/open';
  const catalog = Array.isArray(opts.catalog) ? opts.catalog : DESKTOP_CATALOG;

  const dirIndexes = [];
  let workUnits = 0;
  for (const dir of appDirs) {
    if (signal?.aborted) return createAbortedDesktopResult();
    if (workUnits > 0 && workUnits % MAC_DIR_YIELD_BATCH === 0) {
      await yieldToEventLoop();
      if (signal?.aborted) return createAbortedDesktopResult();
    }
    workUnits++;
    const index = new Map();
    const source = classifyMacAppSource(dir, home);
    try {
      if (!fsOps.existsSync(dir)) continue;
      const dirents = fsOps.readdirSync(dir, { withFileTypes: true });
      for (const dirent of dirents) {
        if (signal?.aborted) return createAbortedDesktopResult();
        if (workUnits > 0 && workUnits % MAC_DIR_YIELD_BATCH === 0) {
          await yieldToEventLoop();
          if (signal?.aborted) return createAbortedDesktopResult();
        }
        workUnits++;
        indexMacAppDirent(dir, dirent, source, fsOps, index);
      }
    } catch { /* Applications dir absent or unreadable; skip */ }
    if (index.size > 0) dirIndexes.push(index);
  }

  if (signal?.aborted) return createAbortedDesktopResult();
  const ctx = {
    dirIndexes,
    fsOps,
    home,
    hostArch,
    macPlatform: opts.platform || 'darwin',
    readMachOFn,
    openBin,
    ollamaBins: opts.ollamaBins,
    spawnSync: opts.spawnSync,
    signal,
  };

  const apps = [];
  for (let i = 0; i < catalog.length; i++) {
    if (signal?.aborted) return createAbortedDesktopResult();
    if (i > 0 && i % MAC_CATALOG_YIELD_BATCH === 0) {
      await yieldToEventLoop();
      if (signal?.aborted) return createAbortedDesktopResult();
    }
    const evaluated = evaluateMacCatalogEntry(catalog[i], ctx);
    if (!evaluated || signal?.aborted) return createAbortedDesktopResult();
    apps.push(evaluated);
  }

  const macPathEnv = opts.pathEnv !== undefined ? opts.pathEnv : opts.fs ? '' : process.env.PATH || '';
  const finalApps = await withCompanionBinariesAsync(apps, {
    platform: ctx.macPlatform, fs: fsOps, home, hostArch, readMachOArch: readMachOFn,
    pathEnv: macPathEnv, env: opts.env, sandboxRoot: opts.sandboxRoot, spawnSync: opts.spawnSync, noExec: opts.noExec, signal,
  });
  if (signal?.aborted) return createAbortedDesktopResult();

  return {
    apps: finalApps,
    installed: finalApps.filter((a) => a.installed),
    appxAvailable: true,
  };
}

const MAX_APPX_MANIFEST_BYTES = 1024 * 1024;

/**
 * Match an MSIX package shared between two products: it carries this product's executable
 * (`app/<exeName>`) or names it in `AppxManifest.xml`. Returns the package, with `AppId`
 * pointed at the matching `<Application>` when the manifest has one, or null.
 */
function matchSharedAppx(pkg, shared, fsOps) {
  const root = pkg?.InstallLocation;
  if (!root) return null;
  let hasExe = false;
  try {
    hasExe = fsOps.existsSync(path.join(root, 'app', shared.exeName));
  } catch { /* Appx executable probe failed; treat as absent */ }
  const buf = readBoundedFileBuffer(path.join(root, 'AppxManifest.xml'), MAX_APPX_MANIFEST_BYTES, fsOps);
  // One forward pass drops comments and CDATA, so a `<!--` inside either never opens another.
  const xml = (buf ? buf.toString('utf8') : '').split(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/).join('');
  const exeName = shared.exeName.toLowerCase();
  const appTag = (xml.match(/<Application\s[^>]*>/gi) || []).find(
    (tag) => /\sExecutable\s*=\s*"([^"]*)"/i.exec(tag)?.[1].split(/[\\/]/).pop().toLowerCase() === exeName
  );
  const lower = xml.toLowerCase();
  const displayName = shared.displayName.toLowerCase();
  const named =
    lower.includes(`<displayname>${displayName}</displayname>`) || lower.includes(`displayname="${displayName}"`);
  if (!hasExe && !appTag && !named) return null;
  const appId = appTag && /\sId\s*=\s*"([^"]+)"/i.exec(appTag)?.[1];
  return appId ? { ...pkg, AppId: appId } : pkg;
}

/**
 * Scan the host for companion AI desktop apps & IDEs (Windows MSIX/exe, macOS .app bundles, Linux .desktop/binaries).
 * Without `opts.catalog`, the scan covers DESKTOP_CATALOG plus the registry apps it does not list (#637);
 * every installed app then gets its CLI companions checked (`cliCompanions`).
 *
 * @param {Record<string, any>} [opts]
 */
export async function scanDesktopApps(opts = {}) {
  if ((opts?.env || process.env)?.HM_REPRO_OVERLAY || (opts?.env || process.env)?.HM_SANDBOX_ROOT) { const ov = getReproOverlayDesktopApps(opts); if (ov) return ov; }
  let catalog = opts.catalog;
  if (!Array.isArray(catalog)) {
    let registryApps = opts.registryApps;
    if (!Array.isArray(registryApps)) {
      try {
        // Read-only: a scan (also under `--dry-run`) never rewrites the registry cache.
        registryApps = (await import('./registry.js')).getActiveRegistry({ readOnly: true })?.apps || [];
      } catch {
        registryApps = [];
      }
    }
    catalog = mergeRegistryDesktopApps(DESKTOP_CATALOG, registryApps);
  }
  const res = await scanDesktopAppsForCatalog({ ...opts, catalog });
  if (res.aborted || opts.cliCompanions === false) return res;
  const platform = opts.platform || (IS_MAC ? 'darwin' : IS_WIN ? 'win32' : process.platform);
  let resolveCommand = opts.resolveCommand;
  if (typeof resolveCommand !== 'function') {
    const { resolveCommandOnPath } = await import('./ecosystem/shared.js');
    resolveCommand = (cmd) =>
      resolveCommandOnPath(cmd, {
        ...(opts.pathEnv !== undefined ? { pathEnv: opts.pathEnv } : {}),
        ...(typeof opts.isWsl === 'boolean' ? { isWsl: opts.isWsl } : {}),
      });
  }
  // On Linux a PATH `zed` can be the ZFS event daemon: accept it only when it is the editor.
  const verifyCommand = (comp, cmd, p) =>
    platform !== 'linux' || cmd !== 'zed' || isLinuxZedEditorBinary(p, { fs: opts.fs, home: opts.home, spawnSync: opts.spawnSync, noExec: opts.noExec, signal: opts.signal });
  const apps = withCliCompanions(res.apps, { platform, home: opts.home, fs: opts.fs, resolveCommand, verifyCommand });
  return { ...res, apps, installed: apps.filter((a) => a.installed) };
}

async function scanDesktopAppsForCatalog(opts) {
  const signal = opts.signal || null;
  if (signal?.aborted) {
    return createAbortedDesktopResult();
  }

  const platform = opts.platform || (IS_MAC ? 'darwin' : IS_WIN ? 'win32' : process.platform);
  if (platform === 'darwin') {
    return scanMacDesktopAppsAsync(opts);
  }
  if (platform !== 'win32') {
    return scanLinuxDesktopApps(opts);
  }

  const { fsOps } = resolveScopedRexFs(opts, 'win32');
  const catalog = Array.isArray(opts.catalog) ? opts.catalog : DESKTOP_CATALOG;
  const readPeFn = typeof opts.readPeArch === 'function' ? opts.readPeArch : readPeArch;

  // Step 1: fast filesystem check for direct .exe installs
  const foundExeById = new Map();
  const companionsById = new Map();
  const allFoundExes = [];
  const allAppxNames = [];
  const hostArch = opts.hostArch || getHostArch();

  for (let i = 0; i < catalog.length; i++) {
    if (signal?.aborted) return createAbortedDesktopResult();
    if (i > 0 && i % WIN_CATALOG_YIELD_BATCH === 0) {
      await yieldToEventLoop();
      if (signal?.aborted) return createAbortedDesktopResult();
    }
    const app = catalog[i];
    for (const name of app.appxNames || []) allAppxNames.push(name);
    if (app.sharedAppx && !allAppxNames.includes(app.sharedAppx.name)) allAppxNames.push(app.sharedAppx.name);
    const exeCandidates =
      app.id === 'superlogical-rex' && (opts.programFiles || opts.localAppData)
        ? resolveRexWindowsClientPaths({ programFiles: opts.programFiles, localAppData: opts.localAppData, home: opts.home })
        : app.exePaths || [];
    for (const candidate of exeCandidates) {
      if (signal?.aborted) return createAbortedDesktopResult();
      if (isUncPathEntry(candidate)) continue;
      try {
        if (fsOps.existsSync(candidate) && fsOps.statSync(candidate).isFile()) {
          foundExeById.set(app.id, candidate);
          allFoundExes.push(candidate);
          break;
        }
      } catch { /* ignore unreadable exe candidate */ }
    }
    const companions = detectCompanionBinaries(app, {
      platform, fs: fsOps, home: opts.home, programFiles: opts.programFiles, localAppData: opts.localAppData,
      pathEnv: opts.pathEnv !== undefined ? opts.pathEnv : opts.fs ? '' : process.env.PATH || '',
      pathExt: opts.pathExt !== undefined ? opts.pathExt : !opts.env && !opts.fs ? process.env.PATHEXT : undefined, hostArch, readPeArch: readPeFn, env: opts.env, sandboxRoot: opts.sandboxRoot, signal,
    });
    if (companions.length > 0) {
      companionsById.set(app.id, companions);
      for (const comp of companions) {
        if (comp.path) allFoundExes.push(comp.path);
      }
    }
  }

  if (signal?.aborted) return createAbortedDesktopResult();

  // Step 2: single batched PowerShell metadata probe (MSIX + PE ProductVersion)
  const meta = await probeWindowsDesktopMeta(allAppxNames, allFoundExes, {
    signal,
    execCapture: opts.execCapture,
    spawn: opts.spawn,
    resolveWindowsCommand: opts.resolveWindowsCommand,
    resolveWindowsPowerShellExe: opts.resolveWindowsPowerShellExe,
    resolveWindowsTaskkillExe: opts.resolveWindowsTaskkillExe,
    platform,
  });
  if (signal?.aborted || meta?.aborted) {
    return createAbortedDesktopResult();
  }

  const appxByName = new Map();
  for (const pkg of meta.appx) {
    if (pkg?.Name) appxByName.set(pkg.Name.toLowerCase(), pkg);
  }

  // Step 3: assemble structured results
  const apps = [];
  for (let i = 0; i < catalog.length; i++) {
    if (signal?.aborted) return createAbortedDesktopResult();
    if (i > 0 && i % WIN_CATALOG_YIELD_BATCH === 0) {
      await yieldToEventLoop();
      if (signal?.aborted) return createAbortedDesktopResult();
    }
    const entry = catalog[i];
    // Check MSIX match first
    let appxMatch = null;
    for (const name of entry.appxNames || []) {
      const m = appxByName.get(name.toLowerCase());
      if (m) {
        appxMatch = m;
        break;
      }
    }
    if (!appxMatch && entry.sharedAppx) {
      const m = appxByName.get(entry.sharedAppx.name.toLowerCase());
      if (m) appxMatch = matchSharedAppx(m, entry.sharedAppx, fsOps);
    }

    if (appxMatch) {
      const appUserModelId =
        appxMatch.PackageFamilyName && appxMatch.AppId
          ? `${appxMatch.PackageFamilyName}!${appxMatch.AppId}`
          : null;
      const archEval = evaluateArchMatch(normalizeAppxArch(appxMatch.Architecture), hostArch, { platform: 'win32' });
      const archNote = buildDesktopArchNote(entry, archEval, { platform: 'win32' });
      apps.push({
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
        archNote,
        arm64Note: archNote,
        launchAction: appUserModelId
          ? { type: 'msix', aumid: appUserModelId, label: `Launch ${entry.name}` }
          : null,
      });
      continue;
    }

    // Check direct executable match
    const exePath = foundExeById.get(entry.id);
    if (exePath) {
      const psVer = cleanVersion(meta.exeVersions[exePath]);
      const fallbackVer = readElectronFallbackVersion(exePath, fsOps);
      const archEval = evaluateArchMatch(readPeFn(exePath), hostArch, { platform: 'win32' });
      const archNote = buildDesktopArchNote(entry, archEval, { platform: 'win32' });
      apps.push({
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
        archNote,
        arm64Note: archNote,
        launchAction: { type: 'exe', exePath, label: `Launch ${entry.name}` },
      });
      continue;
    }

    // Check desktop stamp (e.g. Hermes Desktop local build)
    if (entry.stampPath && fsOps.existsSync(entry.stampPath)) {
      apps.push(buildStampDesktopApp(entry, entry.stampPath, hostArch, fsOps));
      continue;
    }

    apps.push({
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
      archNote: null,
      arm64Note: null,
      launchAction: null,
    });
  }

  const finalApps = [];
  for (const app of apps) {
    if (signal?.aborted) return createAbortedDesktopResult();
    const companions = [];
    for (const comp of companionsById.get(app.id) || []) {
      const ver =
        (comp.path ? cleanVersion(meta.exeVersions?.[comp.path]) : null) ||
        comp.version ||
        (await probeWindowsRexCompanionVersionAsync(comp, opts));
      companions.push({ ...comp, version: ver });
    }
    finalApps.push(applyCompanionBinaries(app, companions, platform));
  }

  return {
    apps: finalApps,
    installed: finalApps.filter((a) => a.installed),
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
 * @feature subprocess
 * @boundary Spawns a detected desktop app detached from the terminal with shell: false.
 */
export function launchDesktopApp(app, opts = {}) {
  const action = app?.launchAction;
  if (!action) return { ok: false, error: 'No launch action available' };
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  try {
    let child;
    if (action.type === 'exe') {
      child = spawnFn(action.exePath, [], { detached: true, stdio: 'ignore', shell: false, windowsHide: false });
    } else if (action.type === 'msix') {
      const resolver = typeof opts.resolveExplorer === 'function' ? opts.resolveExplorer : resolveWindowsExplorerExe;
      const explorerExe = resolver(opts);
      if (!explorerExe) {
        return { ok: false, error: 'Could not locate a trusted Windows explorer.exe' };
      }
      child = spawnFn(explorerExe, [`shell:AppsFolder\\${action.aumid}`], {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: false,
      });
    } else if (action.type === 'cmd') {
      child = spawnFn(action.cmd, action.args || [], {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: false,
      });
    } else {
      return { ok: false, error: 'Unsupported launch action' };
    }
    child.on?.('error', () => {});
    child.unref?.();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
