import fs from 'node:fs';
import path from 'node:path';
import { isPathOrSubtreeWindowsMountInWsl } from '../checked-removal.js';
import { HARNESS_CATALOG } from '../catalog.js';
import { loadConfig } from '../config.js';
import { IS_WIN } from '../platform.js';
import {
  HOME,
  LOCAL_APPDATA,
  getSizeBytes,
  hostDiscoveryDisabledByEnv,
  normalizeDir,
} from './paths.js';

// Harness-private bin dirs (#636): every entry is owned by one harness, so leftovers there are safe to list.
const EXTRA_PRIVATE_BIN_DIRS = [
  path.join(HOME, '.grok', 'bin'),
  path.join(HOME, '.opencode', 'bin'),
  path.join(HOME, '.pi', 'agent', 'bin'),
];
// ~/.herdr is also the user's config root, so it is scanned but keeps the filename-prefix allowlist.
const EXTRA_CLEAN_DIRS = [...EXTRA_PRIVATE_BIN_DIRS, path.join(HOME, '.herdr')];

/**
 * Scan known harness install directories for leftover .old / .old.* / .broken-* artifacts.
 */
export function scanLeftoverArtifacts(opts = {}) {
  const artifacts = [];
  // The host switch also covers this direct scan; explicit fixture directories still run.
  if (!Array.isArray(opts?.checkDirs) && hostDiscoveryDisabledByEnv()) return artifacts;
  const checkDirs = Array.isArray(opts?.checkDirs)
    ? opts.checkDirs
    : IS_WIN
      ? [
          path.join(HOME, '.local', 'bin'),
          ...EXTRA_CLEAN_DIRS,
          path.join(LOCAL_APPDATA, 'agy', 'bin'),
          path.join(LOCAL_APPDATA, 'hermes'),
          path.join(LOCAL_APPDATA, 'Programs', 'OpenAI', 'Codex', 'bin'),
        ]
      : [
          path.join(HOME, '.local', 'bin'),
          ...EXTRA_CLEAN_DIRS,
          path.join(HOME, '.hermes'),
          path.join(HOME, '.local', 'share', 'hermes'),
        ];

  // Restrict shared-directory backup/broken-dir cleanup strictly to built-in catalog harnesses
  // (plus custom harnesses that explicitly declare `cleanupPrefixes`) so an arbitrary custom
  // harness launcher command (e.g. `node`, `java`, `dotnet`) can never delete unrelated backups.
  const cfg = opts?.config && typeof opts.config === 'object' ? opts.config : loadConfig();
  const customCleanup = Array.isArray(cfg.customHarnesses)
    ? cfg.customHarnesses.flatMap((h) => (Array.isArray(h?.cleanupPrefixes) ? h.cleanupPrefixes : []))
    : [];
  const normalizePrefix = (s) => (IS_WIN ? s.toLowerCase() : s);
  const knownPrefixes = new Set(
    [
      ...HARNESS_CATALOG.flatMap((h) => [h.id, ...(h.commands || [])]),
      ...customCleanup,
    ]
      .map((s) => normalizePrefix(String(s || '').trim()))
      .filter(Boolean)
  );
  const knownPrivateDirs = new Set(
    (IS_WIN
      ? [
          ...EXTRA_PRIVATE_BIN_DIRS,
          path.join(LOCAL_APPDATA, 'agy', 'bin'),
          path.join(LOCAL_APPDATA, 'hermes'),
          path.join(LOCAL_APPDATA, 'Programs', 'OpenAI', 'Codex', 'bin'),
        ]
      : [
          ...EXTRA_PRIVATE_BIN_DIRS,
          path.join(HOME, '.hermes'),
          path.join(HOME, '.local', 'share', 'hermes'),
        ]
    )
      .map((d) => normalizeDir(d))
      .filter(Boolean)
  );
  const isHarnessOwnedArtifact = (name, dir) => {
    // Only exact known harness-private directories bypass the filename prefix allowlist
    if (knownPrivateDirs.has(normalizeDir(dir))) {
      return true;
    }
    const base = normalizePrefix(
      name
        .replace(/\.broken-[0-9-]+$/i, '')
        .replace(/(?:\.\d+)?\.old(?:\.[0-9.]+)?$/i, '')
        .replace(/\.exe(?:\.old\..*)?$/i, '')
    );
    return knownPrefixes.has(base);
  };

  const wslMode = typeof opts?.isWsl === 'boolean' ? opts.isWsl : process.env.HM_WSL_BRIDGED === '1';
  for (const dir of checkDirs) {
    try {
      if (wslMode && isPathOrSubtreeWindowsMountInWsl(dir, { isWsl: true, mountsText: opts?.mountsText, checkSubtree: false })) continue;
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const name = entry.name;
        const isOldBinary = /\.old(\.[0-9.]+)?$/i.test(name) || /\.exe\.old\./i.test(name);
        const isBrokenDir = /\.broken-[0-9-]+$/i.test(name);
        if ((isOldBinary || isBrokenDir) && isHarnessOwnedArtifact(name, dir)) {
          const fullPath = path.join(dir, name);
          if (wslMode && isPathOrSubtreeWindowsMountInWsl(fullPath, { isWsl: true, mountsText: opts?.mountsText })) continue;
          let mtimeMs = 0;
          try { mtimeMs = fs.lstatSync(fullPath).mtimeMs || 0; } catch { /* unreadable mtime falls back to planBackupCleanup */ }
          artifacts.push({
            path: fullPath,
            name,
            type: isBrokenDir ? 'broken-dir' : 'old-binary',
            isDirectory: entry.isDirectory(),
            sizeBytes: getSizeBytes(fullPath),
            ...(mtimeMs > 0 ? { mtimeMs } : {}),
          });
        }
      }
    } catch {
      // Unreadable install directory is skipped during best-effort leftover scan.
    }
  }

  return artifacts.sort((a, b) => b.sizeBytes - a.sizeBytes);
}
