// #835: contract test ensuring every user-facing HM_* environment variable in bin/ and src/
// is documented in docs/configuration.md and vice versa.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Internal subprocess-IPC / helper-script-only HM_* env vars that are NOT user-facing.
 * Each entry must stay present in bin/ or src/ (stale entries fail the contract test).
 */
export const INTERNAL_ENV_ALLOWLIST = Object.freeze({
  HM_ACL_DST: 'Internal PowerShell helper parameter for Windows ACL-preserving advisor staging path (src/advisor-harnesses.js)',
  HM_ACL_SRC: 'Internal PowerShell helper parameter for Windows ACL-preserving advisor source path (src/advisor-harnesses.js)',
  HM_ADD_PATH_DIR: 'Internal PowerShell helper parameter for adding a directory to Windows User PATH (src/updater.js)',
  HM_AUTO_WORKER_GUARD: 'Internal detached CLI auto-backup worker lock-guard file path passed to child (src/cli/backup-auto.js)',
  HM_BACKUP_LINK: 'Internal PowerShell helper parameter for Windows junction target inspection during backup (src/backup.js)',
  HM_COORD_DEEPEST: 'Internal PowerShell helper parameter for Windows cache coordination directory chain verification (src/windows-coord-parent.js)',
  HM_COORD_PRIVATE_DIRS: 'Internal PowerShell helper parameter for Windows cache coordination private directory count (src/windows-coord-parent.js)',
  HM_HANDOFF_ARGS_JSON: 'Internal PowerShell helper parameter carrying validated allowlisted winget upgrade argv JSON (src/node-win-handoff.js)',
  HM_HANDOFF_CMD: 'Internal PowerShell helper parameter carrying validated allowlisted upgrade command name (src/node-win-handoff.js)',
  HM_HANDOFF_GATE_FILE: 'Internal PowerShell helper parameter carrying parent-acknowledged handoff gate file path (src/node-win-handoff.js)',
  HM_HANDOFF_GATE_TOKEN: 'Internal PowerShell helper parameter carrying single-use handoff gate token (src/node-win-handoff.js)',
  HM_HANDOFF_HM_ENTRY: 'Internal PowerShell helper parameter carrying known hm entry script path for safe relaunch (src/node-win-handoff.js)',
  HM_HANDOFF_NO_INPUT: 'Internal PowerShell helper parameter disabling interactive closing prompt in unattended runs (src/node-win-handoff.js)',
  HM_HANDOFF_NODE_EXE: 'Internal PowerShell helper parameter carrying absolute upgraded node.exe path for safe relaunch (src/node-win-handoff.js)',
  HM_HANDOFF_PARENT_PID: 'Internal PowerShell helper parameter carrying hm parent PID to Wait-Process before Windows MSI upgrade (src/node-win-handoff.js)',
  HM_HANDOFF_PS_EXE: 'Internal PowerShell helper parameter carrying trusted absolute PowerShell executable path for interactive console launch (src/node-win-handoff.js)',
  HM_HANDOFF_RELAUNCH: 'Internal PowerShell helper parameter controlling optional hm relaunch after Windows Node.js upgrade (src/node-win-handoff.js)',
  HM_HANDOFF_RELAUNCH_CWD: 'Internal PowerShell helper parameter preserving original working directory for relaunched hm session (src/node-win-handoff.js)',
  HM_HANDOFF_WINGET_EXE: 'Internal PowerShell helper parameter carrying trusted absolute winget.exe executable path outside CWD (src/node-win-handoff.js)',
  HM_HELD: 'Internal PowerShell helper parameter for verified directory removal staging path (src/remove-verified-entry.js)',
  HM_JOB_PARENT_PID: 'Internal handoff launcher IPC parameter carrying parent PID (src/tui/handoff.js)',
  HM_JOB_SPEC: 'Internal handoff launcher IPC parameter carrying base64 job spec (src/tui/handoff.js)',
  HM_JOB_STATUS_FILE: 'Internal handoff launcher IPC parameter carrying status file path (src/tui/handoff.js)',
  HM_NEW: 'Internal PowerShell helper parameter for atomic replace source path (src/doctor/replace-existing.js)',
  HM_NEW_USER_PATH: 'Internal PowerShell helper parameter for Windows User PATH value (src/doctor-fixers.js)',
  HM_NEW_USER_PATH_KIND: 'Internal PowerShell helper parameter for Windows User PATH registry value kind (src/doctor-fixers.js)',
  HM_OLD: 'Internal PowerShell helper parameter for atomic replace backup path (src/doctor/replace-existing.js)',
  HM_OWNER_CHECK_PATHS: 'Internal PowerShell helper parameter for Windows ACL owner-chain verification (src/remote/win-security.js)',
  HM_PIPE_NAME: 'Internal PowerShell helper parameter for Windows named-pipe PID/owner verification (src/remote/win-security.js)',
  HM_PROBE_APPX_JSON: 'Internal PowerShell helper parameter for Windows MSIX/AppX desktop probe (src/desktop/probe-win.js)',
  HM_PROBE_EXES_JSON: 'Internal PowerShell helper parameter for Windows executable desktop probe (src/desktop/probe-win.js)',
  HM_PUBLISH_PATH: 'Internal PowerShell helper parameter for no-replace atomic publish destination (src/publish-no-replace.js)',
  HM_REMOTE_LAUNCH_NONCE: 'Internal headless remote-spawn handshake nonce (src/remote/headless.js, src/cli/remote.js)',
  HM_REMOVE_PATH_DIR: 'Internal PowerShell helper parameter for removing a directory from Windows User PATH (src/updater.js)',
  HM_RESTORE_LINK: 'Internal PowerShell helper parameter for Windows junction restore verification (src/backup-restore-path.js)',
  HM_SANDBOX_FOREGROUND: 'Internal foreground sandbox child marker (src/remote/sandbox.js)',
  HM_SANDBOX_NATIVE_PM_DIR: 'Internal confined native Linux package-manager shim directory inside HM_SANDBOX_ROOT (src/linux-packages.js)',
  HM_SANDBOX_OS_PKG_OWNERS: 'Internal confined sandbox OS package-ownership manifest path inside HM_SANDBOX_ROOT (src/sandbox-probes.js)',
  HM_SANDBOX_OWNER: 'Internal sandbox ownership marker token (src/remote/sandbox.js)',
  HM_SANDBOX_SESSION_DIR: 'Internal sandbox session directory path passed to child (src/remote/sandbox.js)',
  HM_SOAK_OWNER: 'Internal soak-session ownership token (src/remote/soak-session.js)',
  HM_SOAK_PARENT_PID: 'Internal soak-session parent PID watchdog value (src/remote/soak-session.js)',
  HM_SOURCE: 'Internal PowerShell helper parameter for verified directory removal source path (src/remove-verified-entry.js)',
  HM_STAGE_PATH: 'Internal PowerShell helper parameter for no-replace atomic publish staging path (src/publish-no-replace.js)',
  HM_SUP_ARGV: 'Internal POSIX harness probe supervisor argv JSON payload (src/doctor/harness-verify.js)',
  HM_SUP_ENV: 'Internal POSIX harness probe supervisor env JSON payload (src/doctor/harness-verify.js)',
  HM_TARGET: 'Internal PowerShell helper parameter for atomic replace destination path (src/doctor/replace-existing.js)',
});

/**
 * Strip JavaScript single-line and block comments while keeping string and template literals
 * intact so embedded PowerShell `$env:HM_*` parameters are preserved.
 *
 * @param {string} src
 * @returns {string}
 */
function stripJsCommentsPreserveStrings(src) {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i++;
      while (i < src.length) {
        const c = src[i];
        out += c;
        if (c === '\\' && i + 1 < src.length) {
          out += src[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i++;
      }
      i = Math.min(src.length, i + 2);
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

const ENV_OBJ_PART = '(?:process\\.env|(?:[A-Za-z_$][\\w$]*[Ee]nv|env))';
const ENV_ACCESS_RE = new RegExp(
  `\\b${ENV_OBJ_PART}\\??\\.(HM_[A-Z0-9_]+)\\b|` +
    `\\b${ENV_OBJ_PART}\\s*\\[\\s*['"](HM_[A-Z0-9_]+)['"]\\s*\\]|` +
    `\\bObject\\.hasOwn\\s*\\(\\s*${ENV_OBJ_PART}\\s*,\\s*['"](HM_[A-Z0-9_]+)['"]\\s*\\)|` +
    `\\$env:(HM_[A-Z0-9_]+)\\b`,
  'g'
);

/**
 * Extract all `HM_*` environment variables read or passed via env access in one JS source string.
 *
 * @param {string} source
 * @returns {Set<string>}
 */
export function extractCodeEnvVarsFromSource(source) {
  const cleaned = stripJsCommentsPreserveStrings(source);
  const found = new Set();
  for (const m of cleaned.matchAll(ENV_ACCESS_RE)) {
    const name = m[1] || m[2] || m[3] || m[4];
    if (name) found.add(name);
  }
  return found;
}

/**
 * Scan `bin/` and `src/` under `repoRoot` and return `Map<varName, string[]>` of relative files.
 *
 * @param {string} [repoRoot]
 * @returns {Map<string, string[]>}
 */
export function collectCodeEnvVars(repoRoot = REPO_ROOT) {
  const found = new Map();
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.mjs'))) {
        const rel = path.relative(repoRoot, full).split(path.sep).join('/');
        const vars = extractCodeEnvVarsFromSource(fs.readFileSync(full, 'utf8'));
        for (const name of vars) {
          if (!found.has(name)) found.set(name, []);
          found.get(name).push(rel);
        }
      }
    }
  }
  for (const dir of ['bin', 'src']) {
    const abs = path.join(repoRoot, dir);
    if (fs.existsSync(abs)) walk(abs);
  }
  return found;
}

/**
 * Extract `HM_*` env var names from `docs/configuration.md`:
 * - `tableVars`: variables defined in column 1 of `## Environment variables and precedence`
 * - `allDocVars`: every `HM_*` token outside fenced code blocks anywhere in `docs/configuration.md`
 *
 * @param {string} markdown
 * @returns {{ tableVars: Set<string>, allDocVars: Set<string> }}
 */
export function extractDocumentedEnvVars(markdown) {
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  const tableVars = new Set();
  const allDocVars = new Set();

  let inFence = false;
  let inEnvSection = false;
  for (const line of lines) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    if (/^##\s+Environment variables\b/i.test(line)) {
      inEnvSection = true;
      continue;
    }
    if (inEnvSection && /^##\s+/.test(line)) {
      inEnvSection = false;
    }

    for (const m of line.matchAll(/\b(HM_[A-Z0-9_]+)\b/g)) {
      allDocVars.add(m[1]);
    }

    if (inEnvSection && line.trim().startsWith('|')) {
      const colMatch = /^\s*\|\s*((?:\\.|[^|\\])*)\|/.exec(line);
      const firstCol = colMatch ? colMatch[1] : '';
      for (const m of firstCol.matchAll(/`(HM_[A-Z0-9_]+)(?:=[^`]*)?`/g)) {
        tableVars.add(m[1]);
      }
    }
  }

  return { tableVars, allDocVars };
}

test('#835: every user-facing HM_* env var in bin/ and src/ is documented in docs/configuration.md and vice versa', () => {
  const codeVars = collectCodeEnvVars(REPO_ROOT);
  const configDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'configuration.md'), 'utf8');
  const { tableVars, allDocVars } = extractDocumentedEnvVars(configDoc);
  const allowlistKeys = new Set(Object.keys(INTERNAL_ENV_ALLOWLIST));

  // Sanity: we scanned real vars from both code and docs
  assert.ok(codeVars.size >= 40, `expected >= 40 HM_* vars in bin/ and src/, found ${codeVars.size}`);
  assert.ok(tableVars.size >= 20, `expected >= 20 HM_* vars in docs/configuration.md table, found ${tableVars.size}`);

  // 1. Every non-allowlisted HM_* var in code must have a row in docs/configuration.md env table
  const undocumented = [];
  for (const [name, files] of [...codeVars.entries()].sort()) {
    if (allowlistKeys.has(name)) continue;
    if (!tableVars.has(name)) {
      undocumented.push(`${name} (${files.join(', ')})`);
    }
  }
  assert.deepEqual(
    undocumented,
    [],
    `user-facing HM_* env vars missing from docs/configuration.md Environment variables table:\n${undocumented.join('\n')}`
  );

  // 2. Every HM_* var documented anywhere in docs/configuration.md must exist in bin/ or src/
  const staleDocVars = [...allDocVars].filter((name) => !codeVars.has(name)).sort();
  assert.deepEqual(
    staleDocVars,
    [],
    `stale HM_* env vars in docs/configuration.md not found in bin/ or src/:\n${staleDocVars.join('\n')}`
  );

  // 3. Every HM_* mentioned anywhere in docs/configuration.md must also appear in the env table
  const missingFromTable = [...allDocVars].filter((name) => !tableVars.has(name)).sort();
  assert.deepEqual(
    missingFromTable,
    [],
    `HM_* env vars referenced in docs/configuration.md prose but missing from the Environment variables table:\n${missingFromTable.join('\n')}`
  );

  // 4. Every INTERNAL_ENV_ALLOWLIST entry must still exist in bin/ or src/, carry a reason, and not overlap docs
  const staleAllowlist = [];
  const overlappingAllowlist = [];
  for (const [name, reason] of Object.entries(INTERNAL_ENV_ALLOWLIST)) {
    assert.ok(typeof reason === 'string' && reason.trim().length > 10, `allowlist reason required for ${name}`);
    if (!codeVars.has(name)) staleAllowlist.push(name);
    if (tableVars.has(name)) overlappingAllowlist.push(name);
  }
  assert.deepEqual(
    staleAllowlist,
    [],
    `stale INTERNAL_ENV_ALLOWLIST entries no longer present in bin/ or src/:\n${staleAllowlist.join('\n')}`
  );
  assert.deepEqual(
    overlappingAllowlist,
    [],
    `INTERNAL_ENV_ALLOWLIST entries also documented as user-facing in docs/configuration.md:\n${overlappingAllowlist.join('\n')}`
  );
});

test('#835: HM_* env var extractors handle comments, bracket access, PowerShell $env:, and table parsing', () => {
  const sampleJs = `
    // process.env.HM_COMMENTED_OUT
    /* env.HM_BLOCK_COMMENT */
    const a = process.env.HM_ALPHA;
    const b = customEnv?.HM_BETA;
    const c = process.env['HM_GAMMA'];
    const d = Object.hasOwn(env, 'HM_DELTA');
    const ps = "$env:HM_PS_HELPER";
  `;
  const extracted = [...extractCodeEnvVarsFromSource(sampleJs)].sort();
  assert.deepEqual(extracted, ['HM_ALPHA', 'HM_BETA', 'HM_DELTA', 'HM_GAMMA', 'HM_PS_HELPER']);

  const sampleDoc = [
    '# Configuration',
    'Mentions `HM_EXTRA` in prose.',
    '```sh',
    'HM_IN_FENCE=1 hm status',
    '```',
    '## Environment variables and precedence',
    '| Variable | Effect |',
    '|---|---|',
    '| `NO_COLOR`, `HM_NO_COLOR` | Disable color |',
    '| `HM_ALPHA=1` | Alpha |',
    '| `HM_FLAG=0\\|1` | Escaped pipe value |',
    '## Next section',
    '| `HM_OTHER_SECTION` | Not in env table |',
  ].join('\n');
  const parsed = extractDocumentedEnvVars(sampleDoc);
  assert.deepEqual([...parsed.tableVars].sort(), ['HM_ALPHA', 'HM_FLAG', 'HM_NO_COLOR']);
  assert.deepEqual([...parsed.allDocVars].sort(), ['HM_ALPHA', 'HM_EXTRA', 'HM_FLAG', 'HM_NO_COLOR', 'HM_OTHER_SECTION']);
});
