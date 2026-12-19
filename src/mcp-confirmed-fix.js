// One reversible config transaction per prompt. Never dispatch an installer,
// a general Doctor apply, or a multi-file write from an elicitation response.
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { isProtectedBackupAuthPath } from './backup-path-rules.js';
import { tryStrictWriterLockAsync } from './file-lock.js';
import { isPathInsideDir } from './fs-safe.js';
import { redactDoctorText } from './doctor-tier3.js';
import { jsonDeepEqual } from './json-equal.js';
import { editOpenCodeJsonc, openCodeServers } from './opencode-mcp.js';
import { normalizeFsPath } from './platform.js';
import { isShadowedOpenCodeConfig } from './ecosystem/mcp-paths.js';
import { getCatalogLspWiring } from './ecosystem/lsp-wiring.js';
import { jsoncAstToPlain, parseUniqueJsoncWithSpans } from './jsonc.js';
import { isRemoteOrWslUncPath } from './ecosystem/shared.js';
import { CONFIRM_KINDS } from './mcp-confirmation.js';
import { applyText, isTextPlan, textPlanIdentity } from './doctor/fix-text.js';
import { FINDING_IO } from './doctor/fixers/dup-paragraph.js';
import { getItemFixTier, isFixableWinTomlBackslashItem } from './doctor/fixers/tiers.js';

const digest = (text) => createHash('sha256').update(text).digest('hex');
const MAX_DIFF = 8192;
const TIER = 'confirm-with-diff';

// Adapt a single planned replacement to Doctor's stricter text transaction.
// Match the original read before attaching the proposed bytes to the new plan.
function replacement(item, opts, root, file, expectedHash, content, previewText, validate) {
  if (!expectedHash || isProtectedBackupAuthPath(file) || !isPathInsideDir(file, root)) return null;
  const plan = FINDING_IO.planText(item, opts, {
    root, path: file, previewText, validate,
    summary: item.kind,
    transform: () => content,
  });
  return isTextPlan(plan) && textPlanIdentity(plan).before === expectedHash ? plan : null;
}

// Never diff whole config lines. Even one compact line can contain other
// servers, credentials, or comments that the regular tool projection omits.
function windowsPreview(item, text) {
  if (isFixableWinTomlBackslashItem(item)) {
    // Preserve line positions and backslash changes without disclosing paths.
    return text.split('\n').map((line) => line.replace(/[^\\]+/g, '[REDACTED]')).join('\n');
  }
  const name = item.mcp.name;
  const doc = jsoncAstToPlain(parseUniqueJsoncWithSpans(text));
  const project = item.mcp.projectPath?.trim();
  const scope = project ? Object.entries(doc.projects).find(([key]) =>
    key === project || normalizeFsPath(key) === normalizeFsPath(project))?.[1] : doc;
  const servers = scope.mcpServers ?? scope.mcp_servers ?? openCodeServers(scope.mcp);
  const { command, args } = servers[name];
  const argv = Array.isArray(command) ? command : [command, ...(args || [])];
  const shown = argv.map((arg, i) => {
    if (i === 0 && /^(?:npx|uvx|cmd)$/i.test(arg)) return arg;
    if (argv[0] === 'cmd' && ((i === 1 && arg === '/c') || (i === 2 && /^(?:npx|uvx)$/i.test(arg)))) return arg;
    return '[REDACTED]';
  });
  return JSON.stringify({ project, name, command: shown });
}

// Only a pure addition to an inline map is eligible. Claude also supports
// file references here, which a whole-document rewrite could silently drop.
function lspAddition(file, key, name) {
  const before = JSON.parse(file.beforeContent);
  const after = JSON.parse(file.content);
  const servers = before[key];
  if (servers !== undefined && (!servers || typeof servers !== 'object' || Array.isArray(servers))) return null;
  if (servers && Object.hasOwn(servers, name)) return null;
  const entry = after[key]?.[name];
  if (!entry || !jsonDeepEqual(after, { ...before, [key]: { ...servers, [name]: entry } })) return null;
  // Preserve the original tokens, including numbers outside JS integer precision.
  const content = editOpenCodeJsonc(file.beforeContent, before, after);
  if (!content) return null;
  const previewText = (text) => text === content ? JSON.stringify({ [key]: { [name]: entry } }, null, 2) : '';
  return { content, previewText };
}

async function lspEdit(item, opts) {
  const { planLspInstall, verifyLspInstall } = await import('./lsp-install.js');
  const wiring = getCatalogLspWiring(item.lsp?.id);
  if (!wiring) return null;
  const harnessIds = item.missingHarnesses?.filter((id) => id === 'opencode' || id === 'claude') || [];
  const install = planLspInstall(item.lsp, { ...opts, harnessIds });
  for (const target of install.targets) {
    if (target.status !== 'add' || target.files?.length !== 1) continue;
    const file = target.files[0];
    if (!file.expectedHash || !file.beforeContent.trim()) continue;
    const key = target.id === 'opencode' ? 'lsp' : 'lspServers';
    const addition = lspAddition(file, key, wiring.serverName);
    if (!addition) continue;
    const executable = install._ctx.resolved.path;
    // Recheck the whole target, including Claude plugin enablement and marketplace.
    const currentTarget = () => {
      const fresh = planLspInstall(item.lsp, { ...opts, harnessIds: [target.id] });
      if (fresh._ctx?.resolved.path !== executable || isShadowedOpenCodeConfig(file.absPath)) return null;
      return fresh.targets[0];
    };
    const validate = () => {
      const current = currentTarget();
      if (current?.status !== 'add' || current.files?.length !== 1) return false;
      const next = current.files[0];
      return next.absPath === file.absPath && next.expectedHash === file.expectedHash && next.content === file.content;
    };
    const plan = replacement(item, opts, opts.homeDir, file.absPath, file.expectedHash, addition.content, addition.previewText, validate);
    if (!plan) continue;
    const verifyLsp = async (items) => currentTarget()?.status === 'unchanged' &&
      !items.some((it) => it.kind === 'lsp-broken' && (it.lsp?.id === item.lsp.id ||
        (it.lsp?.configKey === wiring.serverName && normalizeFsPath(it.lsp.configPath || it.path) === normalizeFsPath(file.absPath)))) &&
      (await verifyLspInstall(wiring.command, [target.id], opts)).includes(target.id);
    return { plan, harness: target.id, executable, verifyLsp };
  }
  return null;
}

// Treat the server name as data, never a field name (e.g. "env").
// Arguments may encode credentials in grouped options or the next argument.
// Reveal only the executable and an optional leading script basename.
function projectServerPreview(server, opts) {
  const { name, transport, command, args, url, headers, env, cwd } = server;
  const masked = '[REDACTED]';
  if (command && (!/^[a-zA-Z0-9_.:/\\-]+$/.test(command) || command.includes('://') ||
      redactDoctorText(command, opts) !== command)) {
    throw new Error('Cannot show the executable safely.');
  }
  if (transport === 'stdio' && !command) throw new Error('Missing executable.');
  let endpoint = masked;
  if (url && /^https?:\/\//i.test(url) && !/[{}$%\\]/.test(url)) {
    try {
      const parsed = new URL(url);
      if (!parsed.username && !parsed.password) endpoint = parsed.origin;
    } catch {
      // An unparseable endpoint stays masked.
      endpoint = masked;
    }
  }
  return JSON.stringify({
    name, transport,
    ...(command ? { command, args: args.map((arg, i) =>
      i === 0 && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*\.(?:[cm]?js|py)$/.test(arg) ? arg : masked) } : {}),
    ...(url ? { url: endpoint } : {}),
    ...(env ? { env: masked } : {}),
    ...(headers ? { headers: masked } : {}),
    ...(cwd ? { cwd: masked } : {}),
  }, null, 2);
}

async function planEdit(item, kind, opts) {
  if (item.manualOnly || item.fixTier === 'manual-guided' || getItemFixTier(item) !== TIER) return null;
  if (kind === 'lsp-unwired') return lspEdit(item, opts);
  if (kind === 'project-mcp-missing') {
    if (!opts.cwd || !item.canSyncMcp) return null;
    const { planInstallFinding } = await import('./doctor/fix-install-findings.js');
    const { MCP_SYNC_TARGETS, parseServersFromTarget } = await import('./sync/mcp-sync.js');
    const plan = await planInstallFinding(item, opts, {
      planText: (finding, options, spec) => FINDING_IO.planText(finding, options, {
        ...spec,
        previewText(text) {
          const single = spec.previewText(text);
          if (!single) return '';
          const target = MCP_SYNC_TARGETS.find((t) => t.id === spec.targetId);
          const parsed = parseServersFromTarget(target, single);
          if (!parsed.ok || parsed.errors.length || parsed.servers.length !== 1) throw new Error('Ambiguous server preview.');
          return projectServerPreview(parsed.servers[0], opts);
        },
      }),
    });
    return isTextPlan(plan) ? { plan } : null;
  }
  if (kind !== 'mcp-windows' || !path.isAbsolute(item.path || '') || !/\.(?:jsonc?|toml)$/i.test(item.path)) return null;
  const backslashes = isFixableWinTomlBackslashItem(item);
  if (!backslashes && (!item.mcp?.name || !/^(?:npx|uvx)$/i.test(item.runner))) return null;
  const root = isPathInsideDir(item.path, opts.homeDir) ? opts.homeDir : opts.cwd;
  if (!root || isRemoteOrWslUncPath(item.path) || !FINDING_IO.verifyNoSymlinkedAncestors(root, item.path).ok) return null;
  const { planMcpWindowsFix } = await import('./doctor/fixers/mcp-windows.js');
  const rewrite = await planMcpWindowsFix(item, opts);
  if (rewrite.status !== 'planned' || rewrite.fixTier !== TIER || !('afterText' in rewrite)) return null;
  const project = backslashes || !/\.toml$/i.test(item.path)
    ? (text) => windowsPreview(item, text)
    : (text) => {
        const wrapped = text === rewrite.afterText;
        return JSON.stringify({ name: item.mcp.name, command: wrapped ? ['cmd', '/c', item.runner] : [item.runner] });
      };
  const plan = replacement({ ...item, kind }, opts, root, rewrite.targetPath, rewrite.beforeSha256, rewrite.afterText,
    project, () => !isShadowedOpenCodeConfig(rewrite.targetPath));
  return plan && { plan };
}

async function preview(items, kind, opts) {
  for (const item of items) {
    if (item.kind !== kind && !(kind === 'mcp-windows' && isFixableWinTomlBackslashItem(item))) continue;
    opts.signal?.throwIfAborted();
    const edit = await planEdit(item, kind, opts);
    const plan = edit?.plan;
    if (!plan?.ok || plan.status !== 'planned' || plan.kind !== kind || plan.fixTier !== TIER || !plan.diffText) continue;
    const identity = textPlanIdentity(plan);
    const planId = digest(JSON.stringify([kind, item.key, edit.harness, edit.executable, opts.cwd, identity]));
    const safe = (value) => redactDoctorText(value, { homeDir: opts.homeDir });
    const diff = safe(plan.diffText);
    const truncated = identity.truncated || diff.length > MAX_DIFF || !diff.includes('@@ -');
    const record = {
      kind, fixTier: TIER, targetPath: safe(plan.targetPath), planId,
      diffText: diff.slice(0, MAX_DIFF), truncated, command: 'hm doctor --fix ' + kind,
    };
    return { ...edit, record, identity, key: item.key };
  }
  return null;
}

async function verify(ctx, args, signal, edit) {
  try {
    const { diagnostics } = await ctx.runHostDiagnostics({ cwd: args.cwd }, signal);
    const read = FINDING_IO.readFileSingleFd(edit.plan.targetPath);
    return read.ok && read.sha256 === edit.identity.after && Array.isArray(diagnostics?.items) &&
      (!edit.verifyLsp || await edit.verifyLsp(diagnostics.items)) &&
      !diagnostics.items.some((item) => item.key === edit.key &&
        (edit.plan.kind !== 'mcp-windows' || normalizeFsPath(item.path) === normalizeFsPath(edit.plan.targetPath)) &&
        (!edit.harness || item.missingHarnesses?.includes(edit.harness)));
  } catch {
    return false;
  }
}

/**
 * @feature config-writes
 * @boundary Applies one signed Doctor text transaction after a fresh scan, under a writer lock with mandatory backup and post-write checks.
 * @param {any} ctx
 * @param {Record<string, any>} args
 * @param {AbortSignal | null | undefined} signal
 * @param {import('./mcp-server-protocol.js').ToolContext['confirmation']} confirmation
 */
export async function handleConfirmedFix(ctx, args, signal, confirmation) {
  const { kind } = args;
  if (!CONFIRM_KINDS.includes(kind)) throw new Error('Unsupported config edit.');
  const { diagnostics, targetCwd } = await ctx.runHostDiagnostics({ cwd: args.cwd }, signal);
  const homeDir = ctx.homeDir || os.homedir();
  const opts = { cwd: targetCwd, homeDir, signal };
  const edit = await preview(diagnostics.items || [], kind, opts);
  signal?.throwIfAborted();
  if (confirmation && !confirmation.request && confirmation.planId !== edit?.record.planId) {
    throw new Error('The plan or target changed. Request a new preview.');
  }
  // Match the Doctor result schema. Verification reports the outcome separately
  // because an unverified write still changed the file and created a backup.
  const resultFields = (applied) => ({
    cwd: targetCwd ?? '', skipped: [], failed: [],
    summary: { planned: edit ? 1 : 0, applied, skipped: 0, failed: 0 },
  });
  if (!edit) return { ...resultFields(0), mode: 'dry-run', ok: true, planned: [], applied: [], backupId: null, command: 'hm doctor --fix ' + kind };
  const { record, plan } = edit;
  if (!confirmation || args.dryRun || record.truncated) {
    return { ...resultFields(0), mode: 'dry-run', ok: true, ...record, planned: [record], applied: [], backupId: null };
  }
  if (confirmation.request) {
    return confirmation.request(record.planId,
      `Apply ${kind} to ${record.targetPath}?\nPlan ${record.planId}\n${record.diffText}`);
  }
  confirmation.check();
  const release = await tryStrictWriterLockAsync(path.join(opts.homeDir, '.hm-mcp-doctor.lock'));
  if (!release) throw new Error('Doctor writer lock unavailable. Request a new preview.');
  try {
    const result = await applyText(plan, { ...opts, checkApproval: confirmation.check }, FINDING_IO);
    if (!result.ok || !result.backupId) throw new Error('Doctor could not back up and apply the approved edit. Check the file and request a new preview.');
    const verified = await verify(ctx, args, signal, edit);
    const applied = { kind, status: 'applied', targetPath: record.targetPath, backupId: result.backupId, verified };
    return { ...resultFields(1), mode: 'apply', ok: verified, planId: record.planId, backupId: result.backupId, verified, applied: [applied] };
  } finally {
    await release();
  }
}
