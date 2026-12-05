import fs from 'node:fs';
import { execCapture } from './scanner.js';
import { IS_WIN, IS_LINUX } from './platform.js';

const HARNESS_PROCESS_NAMES = {
  claude: ['claude.exe', 'claude'],
  codex: ['codex.exe', 'codex'],
  opencode: ['opencode.exe', 'opencode'],
  agy: ['agy.exe', 'agy'],
  gemini: ['gemini'],
  hermes: ['hermes.exe', 'hermes'],
  herdr: ['herdr.exe', 'herdr'],
  goose: ['goose.exe', 'goose'],
  aider: ['aider.exe', 'aider'],
};

const DESKTOP_PROCESS_NAMES = {
  'claude-desktop': ['claude.exe'],
  'codex-desktop': ['codex.exe', 'openai.codex.exe'],
  'opencode-desktop': ['opencode.exe'],
  'antigravity-ide': ['antigravity.exe', 'antigravity'],
  'cursor-ide': ['cursor.exe', 'cursor'],
  'windsurf-ide': ['windsurf.exe', 'windsurf'],
  vscode: ['code.exe', 'code'],
  'warp-terminal': ['warp.exe', 'warp-terminal'],
  'goose-desktop': ['goose.exe'],
  'herdr-desktop': ['herdr.exe'],
};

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
        // Read VmRSS in KiB from /proc/<pid>/status (independent of kernel page size, e.g. 4 KiB vs 64 KiB on ARM64)
        const statusTxt = fs.readFileSync(`/proc/${entry}/status`, 'utf8');
        const rssMatch = statusTxt.match(/^VmRSS:\s*(\d+)\s*kB/m);
        const ramBytes = rssMatch ? Number(rssMatch[1]) * 1024 : 0;
        rows.push({
          name: comm,
          lower: comm.toLowerCase(),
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
export async function scanRunningProcesses() {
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
  for (const [id, names] of Object.entries(HARNESS_PROCESS_NAMES)) {
    let pidCount = 0;
    let ramBytes = 0;
    for (const n of names) {
      const hit = byName.get(n.toLowerCase());
      if (hit) {
        pidCount += hit.pidCount;
        ramBytes += hit.ramBytes;
      }
    }
    if (pidCount > 0) byHarness.set(id, { running: true, pidCount, ramBytes });
  }

  const byDesktop = new Map();
  for (const [id, names] of Object.entries(DESKTOP_PROCESS_NAMES)) {
    let pidCount = 0;
    let ramBytes = 0;
    for (const n of names) {
      const hit = byName.get(n.toLowerCase());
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

  // Deduplicated total AI + WSL RAM footprint (sum unique matched process names)
  const trackedNames = new Set([
    ...Object.values(HARNESS_PROCESS_NAMES).flat().map((n) => n.toLowerCase()),
    ...Object.values(DESKTOP_PROCESS_NAMES).flat().map((n) => n.toLowerCase()),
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
