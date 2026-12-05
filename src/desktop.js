import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { execCapture } from './scanner.js';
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
async function probeWindowsDesktopMeta(appxNames, exePaths) {
  const wantedAppx = JSON.stringify(appxNames);
  const wantedExes = JSON.stringify(exePaths);

  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$wantedAppx = ConvertFrom-Json '${wantedAppx.replace(/'/g, "''")}'
$wantedExes = ConvertFrom-Json '${wantedExes.replace(/'/g, "''")}'
$appxOut = @()
$appxOk = $false
try {
  $pkgs = Get-AppxPackage | Where-Object { $wantedAppx -contains $_.Name }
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

  const res = await execCapture('pwsh', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    timeoutMs: 6000,
  });

  if (res.code !== 0 || !res.stdout.trim()) {
    return { appxOk: false, appx: [], exeVersions: {} };
  }

  try {
    const parsed = JSON.parse(res.stdout.trim());
    return {
      appxOk: Boolean(parsed.appxOk),
      appx: Array.isArray(parsed.appx) ? parsed.appx : parsed.appx ? [parsed.appx] : [],
      exeVersions: parsed.exeVersions && typeof parsed.exeVersions === 'object' ? parsed.exeVersions : {},
    };
  } catch {
    return { appxOk: false, appx: [], exeVersions: {} };
  }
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
    bins: [path.join(HOME, '.local', 'bin', 'zed'), '/usr/bin/zed', '/usr/bin/zeditor', '/usr/local/bin/zed'],
    desktopRe: /(?:^|[-.])zed(?:\.desktop|$)|^zed\b/i,
  },
  'lm-studio': {
    bins: ['/usr/bin/lm-studio', '/opt/LM Studio/lm-studio', path.join(HOME, 'Applications', 'LM-Studio.AppImage')],
    desktopRe: /lm[- ]?studio/i,
  },
};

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
          const rawTokens = rawExecLine ? rawExecLine.split(/\s+/).filter((t) => t && !/^%[a-zA-Z]$/.test(t)) : [];
          const rawExec = rawTokens[0] ? rawTokens[0].replace(/^"|"$/g, '') : null;
          entries.push({
            file: f,
            path: full,
            name: nameMatch ? nameMatch[1].trim() : f,
            execBin: rawExec,
            execHasArgs: rawTokens.length > 1,
            source: dir.includes('flatpak') ? 'Flatpak' : dir.includes('snap') ? 'Snap' : 'Desktop (.desktop)',
          });
        } catch {}
      }
    } catch {}
  }
  return entries;
}

function hasLinuxCommandOnPath(cmdName) {
  const dirs = (process.env.PATH || '').split(':').filter(Boolean);
  for (const dir of dirs) {
    try {
      const p = path.join(dir, cmdName);
      if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        fs.accessSync(p, fs.constants.X_OK);
        return true;
      }
    } catch {}
  }
  return false;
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
            foundBin = b;
            inspectBin = b;
            source = b.includes('snap') ? 'Snap' : b.endsWith('.AppImage') ? 'AppImage' : 'Linux binary';
            break;
          }
        } catch {}
      }
      if (!foundBin && spec.desktopRe) {
        const hit = desktopEntries.find((e) => spec.desktopRe.test(e.file) || spec.desktopRe.test(e.name));
        if (hit) {
          desktopEntryPath = hit.path;
          const execBase = hit.execBin ? path.basename(hit.execBin).toLowerCase() : '';
          const isWrapperExec = ['flatpak', 'snap', 'env', 'sh', 'bash', 'xdg-open'].includes(execBase);
          const verifiedExe = !isWrapperExec && hit.execBin && fs.existsSync(hit.execBin) ? hit.execBin : null;
          const hasDirectNoArgsExe = Boolean(verifiedExe && !hit.execHasArgs);
          needsDesktopLauncher = !hasDirectNoArgsExe;
          // Keep verified absolute executable for ELF arch & version inspection even when launching via .desktop
          inspectBin = verifiedExe;
          foundBin = verifiedExe || hit.path;
          source = hit.source;
        }
      }
    }

    if (foundBin) {
      const elfArch = inspectBin && !inspectBin.endsWith('.desktop') ? readElfArch(inspectBin) : null;
      const archEval = evaluateArchMatch(elfArch || hostArch, hostArch);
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
      child = spawn(action.exePath, [], { detached: true, stdio: 'ignore', windowsHide: false });
    } else if (action.type === 'msix') {
      child = spawn('explorer.exe', [`shell:AppsFolder\\${action.aumid}`], {
        detached: true,
        stdio: 'ignore',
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
