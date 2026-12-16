// Strict enterprise/work-laptop redaction pipeline and pre-save leak self-check for offline Doctor bundles (#687).
// Builds on src/redaction.js; strips secrets, tokens, env values, usernames, hostnames, home & workspace paths,
// corporate repo/org URLs & names, and email addresses. Zero runtime dependencies; shell: false everywhere.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GITHUB_REPO } from './bug-report.js';
import { isRemoteOrWslUncPath } from './ecosystem/shared.js';
import { lstatSafe, readRegularFileNoFollowSafe, realpathSafe } from './fs-safe.js';
import { IS_WIN } from './platform.js';
import { redactSensitiveOutput } from './redaction.js';

const MAX_GIT_CONFIG_BYTES = 64 * 1024;
const ALLOWED_PUBLIC_REPO_LOWER = GITHUB_REPO.toLowerCase(); // littledog-inds/harness-mgr

const GENERIC_IDENTITY_RE =
  /^(?:localhost|root|user|users|admin|administrator|home|host|local|node|test|tests|dev|build|runner|server|desktop|laptop|ubuntu|debian|docker|default|app|src|repo|work|workspace|project|tmp|temp|main|master|hm|harness-mgr|harness|doctor|claude|codex|gemini|cursor|opencode|hermes|darwin|linux|win32|arm64|x64|skills|hooks|mcp|lsp|path|other|summary|findings|grouped|environment|error|warn|info|json|markdown|status|clean|passed|failed|unknown|native|global|valid|missing|skipped|manual|auto|diff|tier1|all|entries|bundle|export|import|checks|leaks|emails|secrets|usernames|hostnames)$/i;

// Linear-time leak detection & scrubbing patterns (no nested quantifiers).
const SECRET_LEAK_RE =
  /\b(?:sk-(?:ant-|proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{20,}|xai-[A-Za-z0-9_-]{12,}|npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})\b/;
const PEM_LEAK_RE = /-----BEGIN [A-Z0-9 ]{0,48}PRIVATE KEY(?: BLOCK)?-----/;
const AUTH_LEAK_RE =
  /\b(?:Bearer[ \t]+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{8,}|Basic[ \t]+(?!\[REDACTED\])[A-Za-z0-9+/=]{8,})/i;
const JWT_LEAK_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{8,}\b/;
const ANY_HOME_PATH_RE =
  /(?:\/(?:Users|home)\/[A-Za-z0-9._-]{2,64}|[A-Za-z]:\\Users\\[A-Za-z0-9._-]{2,64}|\/mnt\/[a-z]\/Users\/[A-Za-z0-9._-]{2,64})(?=[\\/\s"'`),;:\]]|$)/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,120}\.[A-Za-z]{2,24}\b/g;
const CORP_HOST_RE =
  /\b(?:[a-z0-9-]{1,63}\.){1,4}(?:corp|internal|intra|lan|local|priv|intranet)(?!(?:\.(?:json|jsonc|json5|ya?ml|toml|ini|cfg|conf|env|md|txt|log|js|mjs|cjs|ts|tsx|jsx|py|sh|ps1|rb|go|rs|xml|html|css|sql|bak|tmp|lock))\b)(?:\.[a-z]{2,12})?\b/gi;
const GIT_SCP_URL_RE = /\bgit@([A-Za-z0-9._-]{2,120}):([A-Za-z0-9._/-]{2,160})(?:\.git)?\b/g;
const GIT_HTTP_REPO_RE =
  /https?:\/\/([A-Za-z0-9._-]{2,120})\/([A-Za-z0-9._-]{1,80})\/([A-Za-z0-9._-]{1,100})(?:\.git)?(?:\/[^\s"'`),;\]]*)?/gi;
const ENV_ASSIGN_LINE_RE =
  /^([ \t]*(?:export[ \t]+|set[ \t]+)?[A-Z][A-Z0-9_]{2,63}[ \t]*=[ \t]*)(?!\[REDACTED\])(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n]+)/gm;
const ALLOWED_PUBLIC_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'raw.githubusercontent.com',
  'registry.npmjs.org',
  'npmjs.com',
  'www.npmjs.com',
  'pypi.org',
  'files.pythonhosted.org',
  'crates.io',
  'pkg.go.dev',
  'brew.sh',
  'formulae.brew.sh',
  'nodejs.org',
  'api.anthropic.com',
  'anthropic.com',
  'docs.anthropic.com',
  'api.openai.com',
  'openai.com',
  'generativelanguage.googleapis.com',
  'ai.google.dev',
  'cursor.com',
  'code.visualstudio.com',
  'modelcontextprotocol.io',
  'localhost',
  '127.0.0.1',
]);

const FILE_EXT_SUFFIX_RE =
  /\.(?:json|jsonc|json5|ya?ml|toml|ini|cfg|conf|env|md|txt|log|js|mjs|cjs|ts|tsx|jsx|py|sh|ps1|rb|go|rs|xml|html|css|sql|bak|tmp|lock|exe|cmd|bat|dll|so|dylib|bin)$/i;

const GENERIC_URL_RE =
  /\b([a-z][a-z0-9+.-]{1,12}:\/\/)([a-z0-9.-]{3,160})(:\d{1,5})?(\/[^\s"'`),;\]]*)?/gi;
const ERROR_FQDN_RE =
  /\b((?:ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|connect(?:\s+to)?|host(?:name)?|server|proxy|endpoint|resolving)\s+['"`]?)((?:[a-z0-9-]{1,63}\.){1,5}[a-z]{2,24})\b/gi;

function isAllowedPublicUrl(host, rawPath) {
  const h = String(host || '').toLowerCase();
  if (!ALLOWED_PUBLIC_HOSTS.has(h)) return false;
  if (h === 'github.com') {
    const p = String(rawPath || '').replace(/^\/+/, '').toLowerCase();
    if (!p) return true;
    const segs = p.split('/').filter(Boolean);
    if (segs.length >= 2) {
      const slug = `${segs[0]}/${segs[1].replace(/\.git$/i, '')}`;
      return slug === ALLOWED_PUBLIC_REPO_LOWER;
    }
    return false;
  }
  return true;
}

const NON_DOT_HOME_PATH_RE =
  /~[\\/](?!\.|<redacted|(?:Library|AppData|bin|go)(?:[\\/]|$))[A-Za-z0-9_][^\s"'`),;:\]]*/g;
const PROJECT_LABEL_RE = /\(project:([^)\r\n]{1,120})\)/gi;
const ENCODED_CLAUDE_PROJECT_RE = /([\\/]projects[\\/])-[A-Za-z0-9._-]{4,160}/gi;

const SAFE_TAIL_CONFIG_RE =
  /([\\/]\.(?:claude|codex|gemini|cursor|opencode|hermes|mcp\.json|gitignore|env\.example)(?:[\\/][^\s"'`),;:\]]*)?|[\\/](?:CLAUDE|AGENTS|GEMINI|README)\.md|[\\/]package\.json)$/i;

function scrubNonDotHomePath(match) {
  const safeTail = SAFE_TAIL_CONFIG_RE.exec(match);
  if (safeTail) return `<redacted-path>${safeTail[1]}`;
  return '<redacted-path>';
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function addPathVariants(set, rawPath) {
  if (typeof rawPath !== 'string') return;
  const clean = rawPath.trim().replace(/[\\/]+$/, '');
  if (clean.length <= 1) return;
  set.add(clean);
  set.add(clean.replace(/\\/g, '/'));
  set.add(clean.replace(/\//g, '\\'));
  const real = realpathSafe(clean);
  if (real && real !== clean) {
    const rClean = real.replace(/[\\/]+$/, '');
    if (rClean.length > 1) {
      set.add(rClean);
      set.add(rClean.replace(/\\/g, '/'));
      set.add(rClean.replace(/\//g, '\\'));
    }
  }
}

/**
 * Extract repo/org names from `.git/config` via a bounded single-FD read (never follows symlinks, never spawns git).
 *
 * @param {string | null} cwd
 * @returns {{ gitRoot: string | null, repoNames: string[], orgNames: string[] }}
 */
function discoverGitWorkNames(cwd) {
  const repoNames = [];
  const orgNames = [];
  if (!cwd || typeof cwd !== 'string' || !cwd.trim() || isRemoteOrWslUncPath(cwd)) {
    return { gitRoot: null, repoNames, orgNames };
  }
  let dir = path.resolve(cwd);
  let gitRoot = null;
  for (let depth = 0; depth < 12; depth++) {
    const dotGit = path.join(dir, '.git');
    const st = lstatSafe(dotGit);
    if (st && (st.isDirectory() || st.isFile())) {
      gitRoot = dir;
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (!gitRoot) return { gitRoot: null, repoNames, orgNames };

  const rootBase = path.basename(gitRoot);
  if (rootBase && rootBase.length >= 3 && !GENERIC_IDENTITY_RE.test(rootBase)) {
    repoNames.push(rootBase);
  }

  const noFollow = IS_WIN ? 0 : fs.constants.O_NOFOLLOW;
  let gitDir = path.join(gitRoot, '.git');
  const dotGitStat = lstatSafe(gitDir);
  if (dotGitStat?.isFile()) {
    const ptr = readRegularFileNoFollowSafe(gitDir, { maxBytes: 4096, noFollow });
    const gm = ptr.status === 'ok' && typeof ptr.raw === 'string' ? /^\s*gitdir:\s*(.+?)\s*$/im.exec(ptr.raw) : null;
    if (gm) {
      gitDir = path.resolve(gitRoot, gm[1]);
      const commonPtr = readRegularFileNoFollowSafe(path.join(gitDir, 'commondir'), { maxBytes: 4096, noFollow });
      if (commonPtr.status === 'ok' && typeof commonPtr.raw === 'string' && commonPtr.raw.trim()) {
        gitDir = path.resolve(gitDir, commonPtr.raw.trim());
      }
    }
  }
  const cfgPath = path.join(gitDir, 'config');
  const read = readRegularFileNoFollowSafe(cfgPath, { maxBytes: MAX_GIT_CONFIG_BYTES, noFollow });
  if (read.status === 'ok' && typeof read.raw === 'string') {
    for (const line of read.raw.split(/\r?\n/)) {
      const m = /^\s*url\s*=\s*(.+?)\s*$/i.exec(line);
      if (!m) continue;
      const url = m[1];
      let org = null;
      let repo = null;
      const scp = /^git@[^:]+:([^/]+)\/([^/\s]+?)(?:\.git)?$/i.exec(url);
      if (scp) {
        org = scp[1];
        repo = scp[2];
      } else {
        try {
          const parsed = new URL(url);
          const segs = parsed.pathname.split('/').filter(Boolean);
          if (segs.length >= 2) {
            org = segs[segs.length - 2];
            repo = segs[segs.length - 1].replace(/\.git$/i, '');
          }
        } catch {
          // Non-standard remote URL syntax; ignore.
        }
      }
      const slug = org && repo ? `${org}/${repo}`.toLowerCase() : '';
      if (slug === ALLOWED_PUBLIC_REPO_LOWER) continue;
      if (org && org.length >= 3 && !GENERIC_IDENTITY_RE.test(org)) orgNames.push(org);
      if (repo && repo.length >= 3 && !GENERIC_IDENTITY_RE.test(repo)) repoNames.push(repo);
    }
  }
  return { gitRoot, repoNames, orgNames };
}

/**
 * Collect the redaction context for enterprise/work-laptop scrubbing and pre-save self-checks.
 *
 * @param {{ homeDir?: string, cwd?: string, username?: string | null, hostname?: string | null, workRepoNames?: string[], workOrgNames?: string[] }} [opts]
 */
export function collectEnterpriseRedactionContext(opts = {}) {
  let homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : '';
  if (!homeDir && opts.homeDir === undefined) {
    try {
      homeDir = os.homedir();
    } catch {
      homeDir = '';
    }
  }
  const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd.trim() : '';

  let username = opts.username;
  if (username === undefined) {
    try {
      username = os.userInfo().username;
    } catch {
      username = process.env.USER || process.env.USERNAME || null;
    }
  }

  let hostname = opts.hostname;
  if (hostname === undefined) {
    try {
      hostname = os.hostname();
    } catch {
      hostname = null;
    }
  }

  const homeVariants = new Set();
  addPathVariants(homeVariants, homeDir);

  const workspaceVariants = new Set();
  const gitInfo = discoverGitWorkNames(cwd);
  const normHomeForCmp = homeDir ? homeDir.replace(/\\/g, '/').replace(/\/+$/, '') : '';
  const isSameAsHome = (candidatePath) => {
    if (!normHomeForCmp || !candidatePath) return false;
    const normCand = candidatePath.replace(/\\/g, '/').replace(/\/+$/, '');
    const winDrive = /^[A-Za-z]:\//.test(normHomeForCmp) || /^[A-Za-z]:\//.test(normCand);
    return winDrive || IS_WIN
      ? normCand.toLowerCase() === normHomeForCmp.toLowerCase()
      : normCand === normHomeForCmp;
  };
  const addTildeRelative = (candidatePath) => {
    if (!normHomeForCmp || !candidatePath) return;
    const normCand = candidatePath.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!normCand || normCand.length <= normHomeForCmp.length) return;
    const winDrive = /^[A-Za-z]:\//.test(normHomeForCmp) || /^[A-Za-z]:\//.test(normCand);
    const cmpHome = winDrive || IS_WIN ? normHomeForCmp.toLowerCase() : normHomeForCmp;
    const cmpCand = winDrive || IS_WIN ? normCand.toLowerCase() : normCand;
    if (cmpCand.startsWith(`${cmpHome}/`)) {
      const rel = normCand.slice(normHomeForCmp.length + 1);
      if (rel) {
        workspaceVariants.add(`~/${rel}`);
        workspaceVariants.add(`~\\${rel.replace(/\//g, '\\')}`);
      }
    }
  };
  if (cwd && !isSameAsHome(cwd)) {
    addPathVariants(workspaceVariants, cwd);
    addTildeRelative(cwd);
  }
  if (gitInfo.gitRoot && !isSameAsHome(gitInfo.gitRoot)) {
    addPathVariants(workspaceVariants, gitInfo.gitRoot);
    addTildeRelative(gitInfo.gitRoot);
  }

  const usernames = new Set();
  const addUser = (u) => {
    const clean = typeof u === 'string' ? u.trim() : '';
    if (clean.length >= 3) usernames.add(clean);
  };
  addUser(username);
  if (homeDir) {
    const homeBase = path.basename(homeDir.replace(/[\\/]+$/, ''));
    if (homeBase && homeBase !== 'home' && homeBase !== 'Users') addUser(homeBase);
  }

  const hostnames = new Set();
  const addHost = (h) => {
    const clean = typeof h === 'string' ? h.trim() : '';
    if (clean.length >= 3 && !GENERIC_IDENTITY_RE.test(clean)) hostnames.add(clean);
  };
  if (typeof hostname === 'string' && hostname.trim()) {
    addHost(hostname);
    const shortHost = hostname.split('.')[0];
    if (shortHost) addHost(shortHost);
  }

  const workNames = new Set();
  for (const raw of [
    ...gitInfo.repoNames,
    ...gitInfo.orgNames,
    ...(Array.isArray(opts.workRepoNames) ? opts.workRepoNames : []),
    ...(Array.isArray(opts.workOrgNames) ? opts.workOrgNames : []),
  ]) {
    const clean = typeof raw === 'string' ? raw.trim() : '';
    if (clean.length >= 3 && !GENERIC_IDENTITY_RE.test(clean)) {
      workNames.add(clean);
    }
  }

  return {
    homeDir,
    cwd,
    homeVariants: [...homeVariants].sort((a, b) => b.length - a.length),
    workspaceVariants: [...workspaceVariants].sort((a, b) => b.length - a.length),
    usernames: [...usernames].sort((a, b) => b.length - a.length),
    hostnames: [...hostnames].sort((a, b) => b.length - a.length),
    workNames: [...workNames].sort((a, b) => b.length - a.length),
  };
}

/**
 * Strictly redact a string for work-safe offline bundle export.
 *
 * @param {unknown} text
 * @param {ReturnType<typeof collectEnterpriseRedactionContext>} ctx
 * @returns {string}
 * @feature secret-redaction
 * @boundary Strips secrets, tokens, env values, usernames, hostnames, home and workspace paths, corporate repo/org URLs and names, and email addresses before any offline diagnostic bundle is written.
 */
export function redactEnterpriseText(text, ctx) {
  if (text === null || text === undefined) return '';
  let out = String(text);
  if (!out) return '';

  // 1a. Workspace / repo root paths BEFORE redactSensitiveOutput rewrites homeDir -> `~`
  // (workspaces frequently live inside homeDir, so stripping them first prevents `~/clients/acme/repo` leaks).
  const replaceWorkspaceVariants = (input) => {
    let next = input;
    for (const wp of ctx.workspaceVariants) {
      const flags = IS_WIN || /^[A-Za-z]:[\\/]/.test(wp) ? 'gi' : 'g';
      next = next.replace(new RegExp(`${escapeRegExp(wp)}(?=[\\\\/\\s"'\`),;:\\]]|$)`, flags), '<workspace>');
    }
    return next;
  };
  out = replaceWorkspaceVariants(out);

  // 1b. Core secret/token/home redaction, then re-apply workspace variants to catch `~`-relative workspace paths.
  out = redactSensitiveOutput(out, ctx.homeDir || undefined);
  if (!out) return '';
  out = replaceWorkspaceVariants(out);

  // 2. Home paths (all variants, plus generic /Users/<any>, /home/<any>, C:\Users\<any>).
  for (const hp of ctx.homeVariants) {
    const flags = IS_WIN || /^[A-Za-z]:[\\/]/.test(hp) ? 'gi' : 'g';
    out = out.replace(new RegExp(`${escapeRegExp(hp)}(?=[\\\\/\\s"'\`),;:\\]]|$)`, flags), '~');
  }
  out = out.replace(ANY_HOME_PATH_RE, '~');

  // 2b. Scrub non-dot home paths (`~/work/acme-billing/.mcp.json`), Claude encoded project slugs,
  // and `(project: <repo>)` labels so other work repo names outside `cwd` can never leak.
  out = out.replace(ENCODED_CLAUDE_PROJECT_RE, '$1<redacted-project>');
  out = out.replace(PROJECT_LABEL_RE, '(project: <redacted-project>)');
  out = out.replace(NON_DOT_HOME_PATH_RE, scrubNonDotHomePath);

  // 3. Git remote URLs & all non-allowlisted URLs / corporate hosts (keep only allowlisted public hosts
  //    and littledog-inds/harness-mgr on github.com).
  out = out.replace(GIT_SCP_URL_RE, (match, host, repoPath) => {
    const norm = String(repoPath).replace(/\.git$/i, '').toLowerCase();
    if (String(host).toLowerCase() === 'github.com' && norm === ALLOWED_PUBLIC_REPO_LOWER) return match;
    return '[REDACTED_REPO_URL]';
  });
  out = out.replace(GIT_HTTP_REPO_RE, (match, host, org, repo) => {
    const h = String(host).toLowerCase();
    const slug = `${org}/${repo}`.toLowerCase();
    if (h === 'github.com' && slug === ALLOWED_PUBLIC_REPO_LOWER) return match;
    if (/(?:github|gitlab|bitbucket|azure|gitea|forgejo|corp|internal|git\.)/i.test(h)) {
      return '[REDACTED_REPO_URL]';
    }
    return match;
  });
  out = out.replace(GENERIC_URL_RE, (match, scheme, host, port = '', rawPath = '') => {
    if (isAllowedPublicUrl(host, rawPath)) return match;
    return `${scheme}[REDACTED_HOST]`;
  });

  // 4. Corporate internal hostnames, bare network-error FQDNs, and email addresses.
  out = out.replace(CORP_HOST_RE, '[REDACTED_HOST]');
  out = out.replace(ERROR_FQDN_RE, (match, prefix, fqdn) => {
    const lower = String(fqdn || '').toLowerCase();
    if (ALLOWED_PUBLIC_HOSTS.has(lower) || FILE_EXT_SUFFIX_RE.test(lower)) return match;
    return `${prefix}[REDACTED_HOST]`;
  });
  out = out.replace(EMAIL_RE, '[REDACTED_EMAIL]');

  // 5. Generic uppercase env assignments in captured tool output.
  out = out.replace(ENV_ASSIGN_LINE_RE, '$1[REDACTED]');

  // 6. Explicit hostnames, usernames, and detected work repo/org names.
  for (const host of ctx.hostnames) {
    out = out.replace(new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(host)}(?![A-Za-z0-9])`, 'gi'), '[HOST]');
  }
  for (const user of ctx.usernames) {
    const generic = GENERIC_IDENTITY_RE.test(user);
    const escaped = escapeRegExp(user);
    const re = generic
      ? new RegExp(`(?<=[\\\\/])${escaped}(?=$|[\\\\/\\s"'\`:),;])|(?<![A-Za-z0-9._-])${escaped}(?=@)`, 'gi')
      : new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, 'gi');
    out = out.replace(re, '[USER]');
  }
  for (const wn of ctx.workNames) {
    out = out.replace(new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(wn)}(?![A-Za-z0-9])`, 'gi'), '[REDACTED_REPO]');
  }

  return out;
}

/**
 * Recursively apply `redactEnterpriseText` to any JSON-serializable value.
 *
 * @param {any} value
 * @param {ReturnType<typeof collectEnterpriseRedactionContext>} ctx
 * @returns {any}
 */
export function redactEnterpriseValue(value, ctx) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactEnterpriseText(value, ctx);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map((v) => redactEnterpriseValue(v, ctx));
  if (typeof value === 'object') {
    /** @type {Record<string, any>} */
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      out[k] = redactEnterpriseValue(v, ctx);
    }
    return out;
  }
  return redactEnterpriseText(String(value), ctx);
}

const SCHEMA_FIXED_KEYS = new Set([
  'schemaVersion',
  'bundleType',
  'bundleVersion',
  'generatedAt',
  'platform',
  'arch',
  'nodeVersion',
  'severity',
  'fixTier',
  'fixTierBadge',
  'status',
  'state',
  'kind',
  'source',
  'redactionSelfCheck',
]);

/** Collect only user/redacted string values from a bundle object (never JSON property keys or fixed schema enums). */
function collectRedactedBundleStrings(val, out = []) {
  if (val === null || val === undefined) return out;
  if (typeof val === 'string') {
    out.push(val);
    return out;
  }
  if (Array.isArray(val)) {
    for (const item of val) collectRedactedBundleStrings(item, out);
    return out;
  }
  if (typeof val === 'object') {
    for (const [k, v] of Object.entries(val)) {
      if (SCHEMA_FIXED_KEYS.has(k)) continue;
      collectRedactedBundleStrings(v, out);
    }
  }
  return out;
}

/**
 * Run an explicit pre-save redaction self-check over a serialized bundle string confirming zero
 * leaked secrets, usernames, hostnames, home/workspace paths, work repo names, or emails.
 * When `opts.bundle` is provided, identity needles (usernames, hostnames, work repo names) are
 * scanned against the bundle's redacted string values so JSON schema keys or fixed OS enums
 * (e.g. `byGroup.skills` or `platform: "darwin"`) cannot trigger false positives, while secrets,
 * paths, corporate URLs, and emails are still audited across the entire serialized payload.
 *
 * @param {string} serializedText
 * @param {ReturnType<typeof collectEnterpriseRedactionContext>} ctx
 * @param {{ bundle?: any }} [opts]
 * @returns {{ passed: boolean, checkedAt: string, totalLeaks: number, checks: Record<string, { clean: boolean, leaksFound: number }>, summary: string }}
 * @feature secret-redaction
 * @boundary Audits serialized offline diagnostic bundles before disk write and fails closed if any secret, username, hostname, home/workspace path, work repository name, or email remains.
 */
export function verifyBundleRedaction(serializedText, ctx, opts = {}) {
  const text = String(serializedText ?? '');
  const identityText = opts?.bundle ? collectRedactedBundleStrings(opts.bundle).join('\n') : text;
  // Decode JSON-escaped backslashes so Windows paths (`C:\\Users\\alice` in JSON) cannot evade path checks.
  const pathAuditText = opts?.bundle ? `${identityText}\n${text}` : `${text}\n${text.replace(/\\\\/g, '\\')}`;
  let secretLeaks = 0;
  if (SECRET_LEAK_RE.test(text)) secretLeaks++;
  if (PEM_LEAK_RE.test(text)) secretLeaks++;
  if (AUTH_LEAK_RE.test(text)) secretLeaks++;
  if (JWT_LEAK_RE.test(text)) secretLeaks++;

  let usernameLeaks = 0;
  ANY_HOME_PATH_RE.lastIndex = 0;
  if (ANY_HOME_PATH_RE.test(pathAuditText)) usernameLeaks++;
  for (const user of ctx.usernames) {
    const generic = GENERIC_IDENTITY_RE.test(user);
    const escaped = escapeRegExp(user);
    const re = generic
      ? new RegExp(`(?<=[\\\\/])${escaped}(?=$|[\\\\/\\s"'\`:),;])|(?<![A-Za-z0-9._-])${escaped}(?=@)`, 'i')
      : new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, 'i');
    if (re.test(identityText)) usernameLeaks++;
  }

  let hostnameLeaks = 0;
  CORP_HOST_RE.lastIndex = 0;
  if (CORP_HOST_RE.test(text)) hostnameLeaks++;
  GENERIC_URL_RE.lastIndex = 0;
  let urlMatch;
  while ((urlMatch = GENERIC_URL_RE.exec(text)) !== null) {
    if (!isAllowedPublicUrl(urlMatch[2], urlMatch[4] || '')) {
      hostnameLeaks++;
      break;
    }
  }
  ERROR_FQDN_RE.lastIndex = 0;
  let fqdnMatch;
  while ((fqdnMatch = ERROR_FQDN_RE.exec(text)) !== null) {
    const lower = String(fqdnMatch[2] || '').toLowerCase();
    if (!ALLOWED_PUBLIC_HOSTS.has(lower) && !FILE_EXT_SUFFIX_RE.test(lower)) {
      hostnameLeaks++;
      break;
    }
  }
  for (const host of ctx.hostnames) {
    if (new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(host)}(?![A-Za-z0-9])`, 'i').test(identityText)) hostnameLeaks++;
  }

  let pathLeaks = 0;
  for (const hp of ctx.homeVariants) {
    const flags = IS_WIN || /^[A-Za-z]:[\\/]/.test(hp) ? 'i' : '';
    if (new RegExp(`${escapeRegExp(hp)}(?=[\\\\/\\s"'\`),;:\\]]|$)`, flags).test(pathAuditText)) pathLeaks++;
  }
  for (const wp of ctx.workspaceVariants) {
    const flags = IS_WIN || /^[A-Za-z]:[\\/]/.test(wp) ? 'i' : '';
    if (new RegExp(`${escapeRegExp(wp)}(?=[\\\\/\\s"'\`),;:\\]]|$)`, flags).test(pathAuditText)) pathLeaks++;
  }

  let workRepoLeaks = 0;
  for (const wn of ctx.workNames) {
    if (new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(wn)}(?![A-Za-z0-9])`, 'i').test(identityText)) workRepoLeaks++;
  }
  NON_DOT_HOME_PATH_RE.lastIndex = 0;
  if (NON_DOT_HOME_PATH_RE.test(pathAuditText)) workRepoLeaks++;
  PROJECT_LABEL_RE.lastIndex = 0;
  let projMatch;
  while ((projMatch = PROJECT_LABEL_RE.exec(pathAuditText)) !== null) {
    if (String(projMatch[1] || '').trim().toLowerCase() !== '<redacted-project>') {
      workRepoLeaks++;
      break;
    }
  }
  ENCODED_CLAUDE_PROJECT_RE.lastIndex = 0;
  if (ENCODED_CLAUDE_PROJECT_RE.test(pathAuditText)) workRepoLeaks++;
  GIT_SCP_URL_RE.lastIndex = 0;
  let scpMatch;
  while ((scpMatch = GIT_SCP_URL_RE.exec(text)) !== null) {
    if (
      !(
        String(scpMatch[1]).toLowerCase() === 'github.com' &&
        String(scpMatch[2]).replace(/\.git$/i, '').toLowerCase() === ALLOWED_PUBLIC_REPO_LOWER
      )
    ) {
      workRepoLeaks++;
      break;
    }
  }
  GIT_HTTP_REPO_RE.lastIndex = 0;
  let httpMatch;
  while ((httpMatch = GIT_HTTP_REPO_RE.exec(text)) !== null) {
    const h = String(httpMatch[1]).toLowerCase();
    const slug = `${httpMatch[2]}/${httpMatch[3]}`.toLowerCase();
    if (
      /(?:github|gitlab|bitbucket|azure|gitea|forgejo|corp|internal|git\.)/i.test(h) &&
      !(h === 'github.com' && slug === ALLOWED_PUBLIC_REPO_LOWER)
    ) {
      workRepoLeaks++;
      break;
    }
  }

  EMAIL_RE.lastIndex = 0;
  const emailLeaks = EMAIL_RE.test(text) ? 1 : 0;

  const checks = {
    secrets: { clean: secretLeaks === 0, leaksFound: secretLeaks },
    usernames: { clean: usernameLeaks === 0, leaksFound: usernameLeaks },
    hostnames: { clean: hostnameLeaks === 0, leaksFound: hostnameLeaks },
    homeAndWorkspacePaths: { clean: pathLeaks === 0, leaksFound: pathLeaks },
    workRepoNames: { clean: workRepoLeaks === 0, leaksFound: workRepoLeaks },
    emails: { clean: emailLeaks === 0, leaksFound: emailLeaks },
  };
  const totalLeaks = secretLeaks + usernameLeaks + hostnameLeaks + pathLeaks + workRepoLeaks + emailLeaks;
  const passed = totalLeaks === 0;
  const summary = passed
    ? 'Redaction self-check PASSED: 0 secrets, 0 usernames, 0 hostnames, 0 home/workspace paths, 0 work repo names, 0 emails.'
    : `Redaction self-check FAILED: ${totalLeaks} potential leak(s) detected (${Object.entries(checks)
        .filter(([, v]) => !v.clean)
        .map(([k, v]) => `${k}=${v.leaksFound}`)
        .join(', ')}).`;

  return { passed, checkedAt: new Date().toISOString(), totalLeaks, checks, summary };
}
