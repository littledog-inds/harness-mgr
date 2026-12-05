import fs from 'node:fs';
import path from 'node:path';
import { execCapture } from './scanner.js';
import { getEffectiveCatalog } from './catalog.js';
import { loadConfig } from './config.js';
import { DESKTOP_CATALOG } from './desktop.js';
import { IS_WIN, IS_LINUX } from './platform.js';

// Never track generic system runtimes/shells/launchers as a harness process (prevents miscounting unrelated procs)
const IGNORED_PROCESS_NAMES = new Set([
  'node', 'node.exe', 'nodejs',
  'python', 'python.exe', 'python3', 'python3.exe', 'pythonw', 'pythonw.exe',
  'java', 'java.exe', 'javaw', 'javaw.exe', 'dotnet', 'dotnet.exe',
  'ruby', 'ruby.exe', 'perl', 'perl.exe', 'php', 'php.exe', 'swift', 'swift.exe',
  'go', 'go.exe', 'cargo', 'cargo.exe', 'rustc', 'rustc.exe', 'uv', 'uv.exe', 'uvx', 'uvx.exe',
  'npm', 'npm.exe', 'npx', 'npx.exe', 'pnpm', 'pnpm.exe', 'yarn', 'yarn.exe',
  'cmd', 'cmd.exe', 'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe',
  'bash', 'sh', 'zsh', 'fish', 'env', 'git', 'git.exe', 'docker', 'docker.exe', 'podman',
  'bun', 'bun.exe', 'deno', 'deno.exe',
  'flatpak', 'explorer', 'explorer.exe', 'wt', 'wt.exe',
]);

// Extra process-name aliases ONLY for Store/MSIX or renamed executables that aren't derivable from exePaths/commands
const EXTRA_DESKTOP_ALIASES = {
  'codex-desktop': ['codex.exe', 'openai.codex.exe'],
  'chatgpt-desktop': ['chatgpt.exe'],
  'warp-terminal': ['warp.exe', 'warp-terminal'],
};

const SCRIPT_SHIM_EXT_RE = /\.(?:cmd|bat|ps1|js|mjs|cjs|ts|py|sh)$/i;

function addProcessNameVariants(set, rawName) {
  if (!rawName || typeof rawName !== 'string') return;
  const base = path.basename(rawName.trim());
  if (!base || SCRIPT_SHIM_EXT_RE.test(base)) return;
  const lower = base.toLowerCase();
  const stem = lower.endsWith('.exe') ? lower.slice(0, -4) : lower;
  if (!stem || IGNORED_PROCESS_NAMES.has(lower) || IGNORED_PROCESS_NAMES.has(stem)) return;
  set.add(lower);
  if (lower.endsWith('.exe')) {
    set.add(stem);
  } else {
    set.add(`${stem}.exe`);
  }
}

/**
 * Dynamically build process-name match maps from:
 * - Every built-in harness in HARNESS_CATALOG + user `customHarnesses` in config.json
 * - Every companion desktop app in DESKTOP_CATALOG (plus any scanned runtime exe paths)
 * Zero hardcoded harness lists — adding a harness or customHarness automatically enables RAM tracking.
 */
export function buildDynamicProcessRegistry(harnesses = null, desktopApps = null) {
  const harnessList = Array.isArray(harnesses) && harnesses.length > 0
    ? harnesses
    : getEffectiveCatalog(loadConfig().customHarnesses);
  const desktopList = Array.isArray(desktopApps) && desktopApps.length > 0
    ? desktopApps
    : DESKTOP_CATALOG;

  const harnessNames = new Map();
  for (const h of harnessList) {
    const names = new Set();
    for (const cmd of h.commands || []) {
      addProcessNameVariants(names, cmd);
    }
    if (h.activePath) {
      addProcessNameVariants(names, h.activePath);
    }
    for (const extra of h.processNames || []) {
      addProcessNameVariants(names, extra);
    }
    if (names.size > 0) harnessNames.set(h.id, [...names]);
  }

  const desktopNames = new Map();
  for (const app of desktopList) {
    const names = new Set();
    for (const p of app.exePaths || []) {
      addProcessNameVariants(names, p);
    }
    if (app.launchAction?.exePath) {
      addProcessNameVariants(names, app.launchAction.exePath);
    }
    for (const alias of EXTRA_DESKTOP_ALIASES[app.id] || []) {
      addProcessNameVariants(names, alias);
    }
    for (const extra of app.processNames || []) {
      addProcessNameVariants(names, extra);
    }
    if (names.size > 0) desktopNames.set(app.id, [...names]);
  }

  return { harnessNames, desktopNames };
}

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function parseTasklistMemBytes(raw) {
  const digits = String(raw || '').replace(/[^\d]/g, '');
  if (!digits) return 0;
  return Number(digits) * 1024;
}

async function readWindowsProcesses() {
  const res = await execCapture('tasklist.exe', ['/FO', 'CSV', '/NH'], { timeoutMs: 4000 });
  if (res.code !== 0 || !res.stdout) return [];
  const rows = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('"')) continue;
    const cols = parseCsvLine(trimmed);
    if (cols.length < 5) continue;
    const name = cols[0].trim();
    const pid = Number(cols[1]);
    const ramBytes = parseTasklistMemBytes(cols[4]);
    if (name && Number.isFinite(pid)) {
      rows.push({ name, lower: name.toLowerCase(), pid, ramBytes });
    }
  }
  return rows;
}

function readLinuxProcesses() {
  const rows = [];
  try {
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const comm = fs.readFileSync(`/proc/${entry}/comm`, 'utf8').trim();
        const lower = comm.toLowerCase();
        // Disambiguate `zed` on Linux: ignore the ZFS Event Daemon (/usr/sbin/zed, /sbin/zed, or unreadable root daemon)
        if (lower === 'zed') {
          let exePath = null;
          try {
            exePath = fs.readlinkSync(`/proc/${entry}/exe`);
          } catch {}
          if (!exePath || /^\/(?:usr\/)?sbin\/zed\b|\/zfs\//i.test(exePath)) {
            continue;
          }
        }
        // Read VmRSS in KiB from /proc/<pid>/status (independent of kernel page size, e.g. 4 KiB vs 64 KiB on ARM64)
        const statusTxt = fs.readFileSync(`/proc/${entry}/status`, 'utf8');
        const rssMatch = statusTxt.match(/^VmRSS:\s*(\d+)\s*kB/m);
        const ramBytes = rssMatch ? Number(rssMatch[1]) * 1024 : 0;
        rows.push({
          name: comm,
          lower,
          pid: Number(entry),
          ramBytes,
        });
      } catch {}
    }
  } catch {}
  return rows;
}

async function readMacProcesses() {
  const res = await execCapture('ps', ['-eo', 'pid=,rss=,comm='], { timeoutMs: 3000 });
  if (res.code !== 0 || !res.stdout) return [];
  const rows = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    const name = m[3].split('/').pop().trim();
    rows.push({
      name,
      lower: name.toLowerCase(),
      pid: Number(m[1]),
      ramBytes: Number(m[2]) * 1024,
    });
  }
  return rows;
}

/**
 * Snapshot live running AI harness processes, companion desktop apps, and WSL2 VM RAM usage.
 */
export async function scanRunningProcesses(opts = {}) {
  const { harnessNames, desktopNames } = buildDynamicProcessRegistry(opts.harnesses, opts.desktopApps);

  const raw = IS_WIN
    ? await readWindowsProcesses()
    : IS_LINUX
      ? readLinuxProcesses()
      : await readMacProcesses();

  const byName = new Map();
  for (const p of raw) {
    const existing = byName.get(p.lower) || { name: p.name, pidCount: 0, ramBytes: 0, pids: [] };
    existing.pidCount++;
    existing.ramBytes += p.ramBytes;
    existing.pids.push(p.pid);
    byName.set(p.lower, existing);
  }

  const byHarness = new Map();
  for (const [id, names] of harnessNames.entries()) {
    let pidCount = 0;
    let ramBytes = 0;
    for (const n of names) {
      const hit = byName.get(n);
      if (hit) {
        pidCount += hit.pidCount;
        ramBytes += hit.ramBytes;
      }
    }
    if (pidCount > 0) byHarness.set(id, { running: true, pidCount, ramBytes });
  }

  const byDesktop = new Map();
  for (const [id, names] of desktopNames.entries()) {
    let pidCount = 0;
    let ramBytes = 0;
    for (const n of names) {
      const hit = byName.get(n);
      if (hit) {
        pidCount += hit.pidCount;
        ramBytes += hit.ramBytes;
      }
    }
    if (pidCount > 0) byDesktop.set(id, { running: true, pidCount, ramBytes });
  }

  const wslHit = byName.get('vmmemwsl') || byName.get('vmmem') || null;
  const wslVm = wslHit
    ? { running: true, pidCount: wslHit.pidCount, ramBytes: wslHit.ramBytes }
    : { running: false, pidCount: 0, ramBytes: 0 };

  // Deduplicated total AI RAM footprint (sum unique matched process names)
  const trackedNames = new Set([
    ...[...harnessNames.values()].flat(),
    ...[...desktopNames.values()].flat(),
  ]);
  const activeProcesses = [];
  let totalAiRamBytes = 0;
  for (const n of trackedNames) {
    const hit = byName.get(n);
    if (hit) {
      totalAiRamBytes += hit.ramBytes;
      activeProcesses.push({ name: hit.name, pidCount: hit.pidCount, ramBytes: hit.ramBytes });
    }
  }
  activeProcesses.sort((a, b) => b.ramBytes - a.ramBytes);

  return {
    available: raw.length > 0,
    byHarness,
    byDesktop,
    wslVm,
    activeProcesses,
    totalAiRamBytes,
  };
}

/**
 * Attach live runtime status (running / pidCount / ramBytes) onto scanned harnesses and desktop apps.
 */
export function attachProcessInfo(harnesses, desktopInfo, procInfo) {
  if (!procInfo) return;
  for (const h of harnesses || []) {
    h.runtime = procInfo.byHarness.get(h.id) || { running: false, pidCount: 0, ramBytes: 0 };
  }
  for (const app of desktopInfo?.apps || []) {
    app.runtime = procInfo.byDesktop.get(app.id) || { running: false, pidCount: 0, ramBytes: 0 };
  }
}
