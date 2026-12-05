import fs from 'node:fs';
import path from 'node:path';
import { execCapture, parseVersionString } from './scanner.js';
import { HARNESS_CATALOG } from './catalog.js';
import { compareSemver } from './versions.js';
import { IS_WIN, getCacheDir } from './platform.js';

const CACHE_DIR = getCacheDir();
const WSL_CACHE_FILE = path.join(CACHE_DIR, 'wsl-cache.json');

export function loadWslCache() {
  try {
    if (!fs.existsSync(WSL_CACHE_FILE)) return {};
    const parsed = JSON.parse(fs.readFileSync(WSL_CACHE_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function saveWslDistroCache(distroName, scanResult) {
  if (!distroName || !scanResult?.scanned) return;
  const cache = loadWslCache();
  cache[distroName] = {
    distro: distroName,
    scanned: true,
    cached: true,
    scannedAt: scanResult.scannedAt || Date.now(),
    harnesses: scanResult.harnesses || [],
  };
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(WSL_CACHE_FILE, JSON.stringify(cache, null, 2) + '\n', 'utf8');
  } catch {}
}

export function formatRelativeAge(ts) {
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

/**
 * Compute update status for a WSL harness against the host's latest online version metadata.
 */
export function getWslHarnessStatus(wslHarness, hostMatch) {
  if (!hostMatch) return 'unknown';
  if (hostMatch.latestSource?.type === 'none') return 'managed';
  const latest = hostMatch.latestVersion;
  if (!latest) return 'unknown';
  const cmp = compareSemver(wslHarness.installedVersion, latest);
  if (cmp === null) return 'unknown';
  if (cmp < 0) return 'outdated';
  if (cmp === 0) return 'up-to-date';
  return 'ahead';
}

/**
 * List WSL distributions and their state WITHOUT starting stopped distros.
 */
export async function listWslDistros() {
  if (!IS_WIN) {
    return { available: false, error: 'Running natively on Linux/non-Windows', distros: [] };
  }
  const res = await execCapture('wsl.exe', ['--list', '--verbose'], { timeoutMs: 4000, encoding: 'utf16le' });
  if (res.code !== 0) {
    return { available: false, error: (res.stderr || res.stdout || res.error || 'WSL unavailable').trim(), distros: [] };
  }

  const text = res.stdout.replace(/^\uFEFF/, '').replace(/\0/g, '');
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const distros = [];

  for (const line of lines.slice(1)) {
    const isDefault = line.startsWith('*');
    const cleaned = line.replace(/^\*\s*/, '').trim();
    const parts = cleaned.split(/\s{2,}/);
    if (parts.length >= 3) {
      distros.push({
        name: parts[0].trim(),
        state: parts[1].trim(),
        version: parts[2].trim(),
        isDefault,
      });
    }
  }

  return { available: true, error: null, distros };
}

/**
 * Scan a specific WSL distro (e.g., Ubuntu-26.04) for installed AI harnesses in one batched shell call.
 */
export async function scanWslDistro(distroName) {
  const allCmds = [...new Set(HARNESS_CATALOG.flatMap((h) => h.commands))];

  // Single lightweight bash probe: adds common Linux + version-manager bin dirs, skips /mnt/* Windows mounts
  const bashScript = [
    'extra_paths="$HOME/.local/bin:$HOME/.bun/bin:$HOME/.npm-global/bin:$HOME/.cargo/bin:$HOME/.volta/bin:$HOME/.local/share/mise/shims:$HOME/.asdf/shims:$HOME/.local/share/fnm/aliases/default/bin:$HOME/.nvm/current/bin:/usr/local/bin"',
    'if [ -d "$HOME/.nvm/versions/node" ]; then',
    '  nvm_latest=$(ls -1d "$HOME/.nvm/versions/node"/*/bin 2>/dev/null | sort -V | tail -n 1 || true)',
    '  if [ -n "$nvm_latest" ]; then extra_paths="$nvm_latest:$extra_paths"; fi',
    'fi',
    'export PATH="$extra_paths:$PATH"',
    `for cmd in ${allCmds.join(' ')}; do`,
    '  p=$(command -v "$cmd" 2>/dev/null || true)',
    '  if [ -n "$p" ]; then',
    '    # Skip Windows-mounted binaries (/mnt/c/...) so we only report native WSL installs',
    '    case "$p" in /mnt/[a-z]/*) continue ;; esac',
    '    v=$(timeout 3 "$p" --version 2>&1 | head -n 2 | tr "\\n" " " || true)',
    '    printf "%s\\t%s\\t%s\\n" "$cmd" "$p" "$v"',
    '  fi',
    'done',
  ].join('\n');

  const res = await execCapture('wsl.exe', ['-d', distroName, '--', 'bash', '-lc', bashScript], {
    timeoutMs: 15000,
  });

  // Never cache a timed-out or failed scan as a complete inventory (would overwrite valid cached data with partial rows)
  if (res.timedOut || res.code !== 0) {
    return {
      distro: distroName,
      scanned: false,
      cached: false,
      error: res.timedOut
        ? `WSL scan timed out for ${distroName}`
        : (res.stderr || res.error || 'Failed to scan WSL distro').replace(/\0/g, '').trim(),
      harnesses: [],
    };
  }

  const foundByCmd = new Map();
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [cmd, binPath, rawVer] = line.split('\t');
    if (cmd && binPath) {
      foundByCmd.set(cmd, {
        command: cmd,
        path: binPath,
        version: parseVersionString(rawVer) || 'unknown',
        raw: (rawVer || '').trim(),
      });
    }
  }

  const harnesses = [];
  for (const entry of HARNESS_CATALOG) {
    for (const cmd of entry.commands) {
      if (foundByCmd.has(cmd)) {
        const hit = foundByCmd.get(cmd);
        harnesses.push({
          ...entry,
          distro: distroName,
          installed: true,
          activeCommand: cmd,
          activePath: hit.path,
          installedVersion: hit.version,
          source: `WSL (${distroName})`,
          updateLabel: entry.wslInstall || `${cmd} update`,
        });
        break;
      }
    }
  }

  const result = {
    distro: distroName,
    scanned: true,
    cached: false,
    scannedAt: Date.now(),
    error: null,
    harnesses,
  };
  saveWslDistroCache(distroName, result);
  return result;
}

/**
 * Terminate a single running WSL distro to free RAM.
 */
export async function terminateWslDistro(distroName) {
  if (!distroName) return { ok: false, error: 'No distro specified' };
  const res = await execCapture('wsl.exe', ['--terminate', distroName], { timeoutMs: 8000 });
  if (res.code !== 0) {
    return { ok: false, error: (res.stderr || res.stdout || res.error || 'Failed to terminate distro').replace(/\0/g, '').trim() };
  }
  return { ok: true };
}

/**
 * Shut down all WSL2 distros and the WSL2 lightweight VM to reclaim RAM immediately.
 */
export async function shutdownWsl() {
  const res = await execCapture('wsl.exe', ['--shutdown'], { timeoutMs: 10000 });
  if (res.code !== 0) {
    return { ok: false, error: (res.stderr || res.stdout || res.error || 'Failed to shut down WSL').replace(/\0/g, '').trim() };
  }
  return { ok: true };
}
