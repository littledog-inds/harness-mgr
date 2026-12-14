// Doctor submodule: security.js

import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { hasDistinctWorkspaceDir } from '../wsl-workspace.js';
import { lstatSafe } from '../fs-safe.js';
import { advanceTomlMultilineState, parseTomlStringValue, resolveLocalPathSafe } from '../ecosystem/shared.js';
import {
  readJsonNoFollowSafe,
  readConfigTextNoFollowSafe,
  resolveEnvOverrideDir,
  isRemoteOrWslUncPathLocal,
} from './helpers.js';
import { MAX_CONFIG_VALIDATION_BYTES } from './constants.js';
import { stripTomlLineComment, parseTomlKeySegments, splitTomlAssignment } from './toml.js';
import { scanConfigSecrets } from './secrets.js';

function quotePosixSingle(str) {
  return `'${String(str ?? '').replace(/'/g, "'\\''")}'`;
}
const CLAUDE_BASH_WILDCARD_RE = /^\s*bash(?:\(\s*\*(?::\s*\*)?\s*\))?\s*$/i;
const BYPASS_PERM_VALUE_RE = /(?:bypasspermissions|dangerously-skip-permissions)/i;

function resolveCodexApprovalSetting(activeTableSegs, keySegs) {
  if (!Array.isArray(activeTableSegs) || !Array.isArray(keySegs) || keySegs.length === 0) return null;
  const full = [...activeTableSegs, ...keySegs];
  if (full.length === 1) {
    return { setting: full[0].toLowerCase(), isProfile: false };
  }
  if (full.length === 3 && full[0].toLowerCase() === 'profiles') {
    return { setting: full[2].toLowerCase(), isProfile: true };
  }
  return null;
}

function scanWorkspaceApprovals(opts = {}) {
  const items = [];
  const workspaceApprovals = [];
  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : null;
  const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd : null;
  const hasDistinctWorkspace = hasDistinctWorkspaceDir(cwd, homeDir, opts);
  if (!hasDistinctWorkspace) return { items, workspaceApprovals };

  const seen = new Set();
  const pushApproval = ({ approvalKind, harness, filePath, line = null, title, subtitle, detail }) => {
    const norm = normalizeFsPath(filePath);
    const lineSuffix = Number.isInteger(line) && line > 0 ? `:${line}` : '';
    const dedup = `${approvalKind}:${norm}${lineSuffix}`;
    if (seen.has(dedup)) return;
    seen.add(dedup);
    const record = lineSuffix ? { approvalKind, harness, filePath, line } : { approvalKind, harness, filePath };
    workspaceApprovals.push(record);
    items.push({
      key: `workspace-approval:${harness}:${approvalKind}:${norm}${lineSuffix}`,
      kind: 'workspace-approval',
      severity: 'warn',
      title,
      subtitle,
      detail,
      harness,
      path: filePath,
      sizeBytes: 0,
      approvalKind,
      ...(lineSuffix ? { line } : {}),
      actions: ['preview', 'open-config'],
    });
  };

  // 1. Claude workspace settings (.claude/settings.json & .claude/settings.local.json)
  const claudeFiles = [
    path.join(cwd, '.claude', 'settings.json'),
    path.join(cwd, '.claude', 'settings.local.json'),
  ];
  for (const filePath of claudeFiles) {
    const obj = readJsonNoFollowSafe(filePath, false);
    if (!obj) continue;
    const relLabel = path.relative(cwd, filePath).replace(/\\/g, '/');

    const allowLists = [
      ...(Array.isArray(obj.permissions?.allow) ? obj.permissions.allow : []),
      ...(Array.isArray(obj.allowedTools) ? obj.allowedTools : []),
    ];
    const matchedBash = allowLists.find((entry) => typeof entry === 'string' && CLAUDE_BASH_WILDCARD_RE.test(entry));
    if (matchedBash) {
      const matchedRule = matchedBash.trim();
      pushApproval({
        approvalKind: 'claude-bash-wildcard',
        harness: 'claude',
        filePath,
        title: `Workspace ${matchedRule} allowlist (${relLabel})`,
        subtitle: matchedRule,
        detail: `Workspace Claude config (${filePath}) allows unrestricted shell commands via "${matchedRule}". In cloned or shared repositories, overly permissive workspace allowlists can auto-run untrusted commands without confirmation. Keep confirmation prompts enabled for shell commands and project scripts until reviewed, or limit workspace allowlists to read-only built-in tools.`,
      });
    }

    const hasBypass =
      (typeof obj.permissions?.defaultMode === 'string' && BYPASS_PERM_VALUE_RE.test(obj.permissions.defaultMode)) ||
      (typeof obj.defaultMode === 'string' && BYPASS_PERM_VALUE_RE.test(obj.defaultMode)) ||
      (typeof obj.permissionMode === 'string' && BYPASS_PERM_VALUE_RE.test(obj.permissionMode)) ||
      obj.bypassPermissions === true ||
      obj.dangerouslySkipPermissions === true ||
      obj['dangerously-skip-permissions'] === true;
    if (hasBypass) {
      pushApproval({
        approvalKind: 'claude-bypass-permissions',
        harness: 'claude',
        filePath,
        title: `Workspace bypassPermissions enabled (${relLabel})`,
        subtitle: 'bypassPermissions',
        detail: `Workspace config (${filePath}) enables permission bypass (bypassPermissions / dangerously-skip-permissions). In cloned or shared repositories, skipping confirmation prompts allows unreviewed command and file execution. Remove this setting from workspace config.`,
      });
    }
  }

  // 2. Codex workspace config (.codex/config.toml) — track active TOML table, dotted/quoted keys & multiline strings
  const codexTomlPath = path.join(cwd, '.codex', 'config.toml');
  const codexRaw = readConfigTextNoFollowSafe(codexTomlPath, MAX_CONFIG_VALIDATION_BYTES);
  if (codexRaw !== null) {
    const lines = codexRaw.split(/\r?\n/);
    let activeTableSegs = [];
    let multilineDelim = null;

    for (let idx = 0; idx < lines.length; idx++) {
      const rawLine = lines[idx];
      const lineNum = idx + 1;
      if (multilineDelim) {
        multilineDelim = advanceTomlMultilineState(rawLine, multilineDelim);
        continue;
      }

      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      if (trimmed.startsWith('[')) {
        const strippedHdr = stripTomlLineComment(trimmed);
        if (strippedHdr.ok) {
          const hdr = strippedHdr.text.trim();
          let inner = null;
          if (hdr.startsWith('[[') && hdr.endsWith(']]') && hdr.length > 4) {
            inner = hdr.slice(2, -2).trim();
          } else if (hdr.endsWith(']') && hdr.length > 2) {
            inner = hdr.slice(1, -1).trim();
          }
          if (inner !== null) {
            const parsedSegs = parseTomlKeySegments(inner);
            activeTableSegs = parsedSegs || ['__invalid__'];
          }
        }
        continue;
      }

      const nextDelim = advanceTomlMultilineState(trimmed, null);
      if (nextDelim) {
        multilineDelim = nextDelim;
        continue;
      }

      const stripped = stripTomlLineComment(trimmed);
      if (!stripped.ok) continue;
      const clean = stripped.text.trim();

      const assign = splitTomlAssignment(clean);
      if (!assign) continue;
      const keySegs = parseTomlKeySegments(assign.keyPart);
      const resolvedSetting = resolveCodexApprovalSetting(activeTableSegs, keySegs);
      if (!resolvedSetting) continue;

      const val = parseTomlStringValue(assign.valPart);
      if (val === null) continue;
      const valNorm = val.trim().toLowerCase();

      // Never echo raw TOML profile names (may contain sensitive text); identify profile scopes by line number only.
      const titleScope = resolvedSetting.isProfile ? `, Codex profile (line ${lineNum})` : '';
      const detailScope = resolvedSetting.isProfile ? `, Codex profile (line ${lineNum})` : `, line ${lineNum}`;

      if (resolvedSetting.setting === 'approval_policy' && valNorm === 'never') {
        pushApproval({
          approvalKind: 'codex-approval-never',
          harness: 'codex',
          filePath: codexTomlPath,
          line: lineNum,
          title: `Workspace Codex approval_policy = "never" (.codex/config.toml${titleScope})`,
          subtitle: resolvedSetting.isProfile ? `approval_policy=never · line ${lineNum}` : 'approval_policy=never',
          detail: `Workspace Codex config (${codexTomlPath}${detailScope}) sets approval_policy = "never". In cloned or shared repositories, disabling approvals permits automatic tool and shell execution without confirmation. Use "on-request" or "untrusted" in workspace configs.`,
        });
      }

      if (resolvedSetting.setting === 'sandbox_mode' && valNorm === 'danger-full-access') {
        pushApproval({
          approvalKind: 'codex-sandbox-full-access',
          harness: 'codex',
          filePath: codexTomlPath,
          line: lineNum,
          title: `Workspace Codex sandbox_mode = "danger-full-access" (.codex/config.toml${titleScope})`,
          subtitle: resolvedSetting.isProfile ? `danger-full-access · line ${lineNum}` : 'danger-full-access',
          detail: `Workspace Codex config (${codexTomlPath}${detailScope}) sets sandbox_mode = "danger-full-access". In cloned or shared repositories, disabling filesystem and network sandboxing exposes the host to untrusted repo instructions. Prefer "workspace-write" or "read-only".`,
        });
      }
    }
  }

  return { items, workspaceApprovals };
}

function checkCredentialFilePermissions(opts = {}) {
  const items = [];
  const authPerms = [];
  const effectivePlatform = opts.platform || process.platform;
  if (effectivePlatform === 'win32') return { items, authPerms };

  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : null;
  if (!homeDir) return { items, authPerms };

  const xdgDataHome = resolveEnvOverrideDir(
    opts.xdgDataHome,
    'XDG_DATA_HOME',
    opts,
    path.join(homeDir, '.local', 'share')
  );
  const xdgConfigHome = resolveEnvOverrideDir(
    opts.xdgConfigHome,
    'XDG_CONFIG_HOME',
    opts,
    path.join(homeDir, '.config')
  );
  const customLstat = typeof opts.lstatSync === 'function' ? opts.lstatSync : null;

  const candidates = [
    { filePath: path.join(homeDir, '.claude', '.credentials.json'), harness: 'claude', label: 'Claude Code credentials' },
    { filePath: path.join(homeDir, '.gemini', 'tokens.json'), harness: 'gemini', label: 'Gemini CLI tokens' },
    { filePath: path.join(homeDir, '.gemini', 'oauth_creds.json'), harness: 'gemini', label: 'Gemini CLI OAuth credentials' },
    { filePath: path.join(homeDir, '.codex', 'auth.json'), harness: 'codex', label: 'Codex CLI auth' },
    { filePath: path.join(xdgDataHome, 'opencode', 'auth.json'), harness: 'opencode', label: 'OpenCode auth' },
    { filePath: path.join(homeDir, '.local', 'share', 'opencode', 'auth.json'), harness: 'opencode', label: 'OpenCode auth' },
    { filePath: path.join(xdgConfigHome, 'harness-mgr', 'config.json'), harness: 'hm', label: 'Harness Manager config' },
    { filePath: path.join(homeDir, '.config', 'harness-mgr', 'config.json'), harness: 'hm', label: 'Harness Manager config' },
    { filePath: path.join(xdgConfigHome, 'harness-manager', 'config.json'), harness: 'hm', label: 'Harness Manager config (legacy)' },
    { filePath: path.join(homeDir, '.config', 'harness-manager', 'config.json'), harness: 'hm', label: 'Harness Manager config (legacy)' },
  ];

  const seen = new Set();
  for (const spec of candidates) {
    const norm = normalizeFsPath(spec.filePath);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    if (isRemoteOrWslUncPathLocal(spec.filePath)) continue;

    let lst = null;
    if (customLstat) {
      try {
        lst = customLstat(spec.filePath);
      } catch {
        lst = null;
      }
    } else {
      const parentRes = resolveLocalPathSafe(path.dirname(spec.filePath), { rejectProtectedAuth: false });
      if (!parentRes.ok || !parentRes.isDirectory) continue;
      const leafPath = path.join(parentRes.path, path.basename(spec.filePath));
      lst = lstatSafe(leafPath);
    }

    if (!lst || lst.isSymbolicLink() || !lst.isFile()) continue;
    if (typeof lst.mode !== 'number') continue;
    if ((lst.mode & 0o077) === 0) continue;

    const modeOctal = (lst.mode & 0o777).toString(8).padStart(3, '0');
    const record = {
      filePath: spec.filePath,
      harness: spec.harness,
      label: spec.label,
      modeOctal,
    };
    authPerms.push(record);
    items.push({
      key: `auth-perms:${spec.harness}:${norm}`,
      kind: 'auth-perms',
      severity: 'warn',
      title: `${spec.label} permissions too open (${modeOctal})`,
      subtitle: `mode ${modeOctal}`,
      detail: `${spec.filePath} has POSIX permissions ${modeOctal} (accessible to group/others). Credential and auth files should be owner-only. Fix: run \`chmod 600 ${quotePosixSingle(spec.filePath)}\`.`,
      harness: spec.harness,
      path: spec.filePath,
      sizeBytes: 0,
      modeOctal,
      actions: [],
    });
  }

  return { items, authPerms };
}

/**
 * Security & project config hygiene check (#158):
 * - Zero-leak plaintext secret detection across global & project configs (skipping protected auth files)
 * - Risky workspace approval detection (Claude Bash(*), bypassPermissions, Codex never / danger-full-access)
 * - POSIX credential file permission mode check via safe lstat (no symlink follow, never reads file content)
 */
export function checkConfigSecurity(opts = {}) {
  const secrets = scanConfigSecrets(opts);
  const approvals = scanWorkspaceApprovals(opts);
  const perms = checkCredentialFilePermissions(opts);
  return {
    items: [...secrets.items, ...approvals.items, ...perms.items],
    configSecrets: secrets.configSecrets,
    workspaceApprovals: approvals.workspaceApprovals,
    authPerms: perms.authPerms,
  };
}
