// Local-only self-registration. Never install a package or consult a remote catalog.
import { createPathCommandResolver } from '../ecosystem/shared.js';
import {
  HM_MCP_TARGETS, applyMcpInstallPlan, applyMcpUninstallPlan, detectMcpInstallHarnesses,
  parseMcpHarnessList, planHmInstall, planHmUninstall, readHmRegistration, requiredMcpSnapshot,
} from '../mcp-install.js';
import { hmLauncherMode, resolveHmLauncher } from '../mcp-hm-launcher.js';
import { pickInstallHarnesses } from './mcp-install.js';
import { isQuietMode } from './plain.js';
import { confirmUninstall } from './pre-mutation.js';
import { CliError, isDryRun, withCliActivity } from './shared.js';

async function selectTargets(ctx, action) {
  const onPath = createPathCommandResolver();
  const installedHarnessIds = HM_MCP_TARGETS.filter((t) => onPath(t.id)).map((t) => t.id);
  const detected = detectMcpInstallHarnesses({ installedHarnessIds }, true);
  const selection = await pickInstallHarnesses(ctx, {
    detected, parse: (raw) => parseMcpHarnessList(raw, true), allIds: detected.map((t) => t.id),
    noun: 'MCP-capable', question: 'Register hm in which harnesses?',
  }, { dryRun: isDryRun(ctx), canPromptInteractively: action === 'install' ? undefined : () => false });
  return HM_MCP_TARGETS.filter((t) => selection.ids.includes(t.id));
}

/** @param {any} target @param {any} ctx */
export async function verifyHmRegistration(target, ctx) {
  const { status, server } = readHmRegistration(target, ctx);
  const mode = hmLauncherMode(server);
  const row = { id: target.id, label: target.label, config: status, launch: 'skipped', protocol: 'skipped', tools: null, mode, ok: false };
  if (status !== 'present') return row;
  const expected = resolveHmLauncher(mode === 'write').server;
  // Never run arbitrary commands, Node options, env overrides or scripts from a client config.
  if (!mode || !expected || server.command !== expected.command || JSON.stringify(server.args) !== JSON.stringify(expected.args)) {
    return { ...row, launch: 'untrusted' };
  }
  const { probeStdioMcpServer } = await import('../probes/mcp-stdio.js');
  let launched = false;
  // Offline mode blocks network probes. This exact local command only receives discovery and list requests.
  const result = await probeStdioMcpServer(server, {
    offline: false, signal: ctx.signal, appVersion: ctx.appVersion, timeoutMs: 8000,
    onSpawn: () => { launched = true; },
  });
  const ok = launched && result.status === 'ok' && result.serverInfo?.name === 'harness-mgr' &&
    Boolean(result.protocolVersion) && result.toolCount > 0 && !result.toolsTruncated;
  return {
    ...row, ok, launch: launched ? 'ok' : 'failed', tools: result.toolCount,
    protocol: ok ? result.protocolVersion : result.status === 'timeout' ? 'timeout' : 'failed',
  };
}

async function verify(ctx, targets) {
  const explicit = ctx.flags.has('--all-harnesses') || ctx.flags.has('--harnesses');
  const rows = [];
  for (const target of targets) {
    ctx.signal?.throwIfAborted();
    const row = await verifyHmRegistration(target, ctx);
    if (explicit || row.config !== 'absent') rows.push(row);
  }
  const ok = rows.length > 0 && rows.every((row) => row.ok);
  if (ctx.jsonMode || ctx.flags.has('--json')) console.log(JSON.stringify({ ok, harnesses: rows }));
  else if (!isQuietMode(ctx)) {
    console.log('Harness      | Config | Launch | Protocol | Tools | Mode');
    for (const r of rows) console.log([r.label.padEnd(12), r.config, r.launch, r.protocol, r.tools ?? '-', r.mode ?? '-'].join(' | '));
    if (!ok) console.log('Check the registrations with hm install mcp-hm --all-harnesses --dry-run.');
  }
  if (!ok) process.exitCode = 1;
}

async function changeRegistrations(ctx, action, opts) {
  const install = action === 'install';
  const plan = install ? planHmInstall(opts) : planHmUninstall(opts);
  if ('error' in plan && plan.error) throw new CliError(plan.error, { exitCode: 1, code: 'UNSAFE_LAUNCHER' });
  const warning = 'warning' in plan ? plan.warning : null;
  if (isDryRun(ctx)) return { targets: plan.targets, backupId: null, warning };
  if (!install && plan.targets.some((t) => t.status === 'remove')) {
    const showPreview = () => {
      for (const t of plan.targets) console.log(t.label + ': ' + t.status + ' (' + t.path + ')');
    };
    if (!(await confirmUninstall(ctx, 'hm MCP registrations', showPreview))) return null;
  }
  const extraAllowedRoots = [...new Set(plan.targets.map((t) => t.rootDir))];
  const apply = { signal: ctx.signal, snapshot: requiredMcpSnapshot(ctx.signal, { extraAllowedRoots, action }) };
  try {
    const result = 'names' in plan ? await applyMcpUninstallPlan(plan, apply) : await applyMcpInstallPlan(plan, apply);
    if (result.backupId) ctx.activity?.set?.({ backupId: result.backupId });
    return { ...result, warning };
  } catch (err) {
    ctx.signal?.throwIfAborted();
    if (err?.code !== 'PRE_BACKUP_FAILED') throw new CliError('Could not update the MCP registration.', { exitCode: 1, code: 'MCP_CONFIGURE_FAILED' });
    throw new CliError('Pre-mutation backup failed. No harness config was changed.', { exitCode: 1, code: 'PRE_BACKUP_FAILED' });
  }
}

export function cmdHmServerAction(ctx, action) {
  if (action === 'verify') return cmdHmRegistration(ctx, action);
  return withCliActivity(ctx, { action, targets: ['mcp-hm'] }, () => cmdHmRegistration(ctx, action));
}

export async function cmdHmRegistration(ctx, action) {
  const targets = await selectTargets(ctx, action);
  if (action === 'verify') return verify(ctx, targets);
  if (!targets.length) throw new CliError('No MCP harness selected.', { exitCode: 1, code: 'NO_HARNESSES' });
  const allowWrite = ctx.flags.has('--allow-write');
  const force = ctx.flags.has('--force') || ctx.flags.has('-f');
  const result = await changeRegistrations(ctx, action, { harnessIds: targets.map((t) => t.id), allowWrite, force });
  if (!result) return;
  // Do not expose prior commands, raw parse errors, environment values or absolute paths.
  const harnesses = result.targets.map(({ id, label, path, status }) => ({ id, label, path, status }));
  const ok = harnesses.every((t) => !['error', 'unsupported', 'conflict', 'present'].includes(t.status));
  const dryRun = isDryRun(ctx);
  const mode = action === 'install' ? (allowWrite ? 'write' : 'read-only') : null;
  const { backupId, warning } = result;
  if (ctx.jsonMode || ctx.flags.has('--json')) {
    console.log(JSON.stringify({ ok, action, dryRun, serverName: 'hm', mode, backupId, warning, harnesses }));
  } else if (!isQuietMode(ctx)) {
    console.log(`${dryRun ? 'Dry run: ' : ''}${action} hm${mode ? ' (' + mode + ')' : ''}`);
    if (warning) console.log(warning);
    for (const t of harnesses) console.log(`${t.label.padEnd(12)} ${t.status} (${t.path})`);
    if (backupId) console.log(`Backup: ${backupId}`);
    if (harnesses.some((t) => t.status === 'conflict')) console.log('Review the existing hm entry before replacing it with --force.');
  }
  if (!ok) process.exitCode = 1;
}
