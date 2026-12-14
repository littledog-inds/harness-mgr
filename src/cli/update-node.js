import { checkUtilityLatestVersions, getInstalledUtilitiesAsync } from '../utilities.js';
import { updateHostHarness } from '../updater.js';
import { CliError, cleanSingleLine, isDryRun } from './shared.js';
import { isQuietMode } from './plain.js';

export async function updateNodeFromCli(ctx) {
  const dryRun = isDryRun(ctx);
  const checkOnly = !dryRun && ctx.flags.has('--check');
  const preview = dryRun || checkOnly;
  const opts = { onlyIds: ['util-node'], signal: ctx.signal, skipCacheWrite: preview };
  const [row] = await getInstalledUtilitiesAsync(opts);
  if (!row) throw new CliError('Node.js utility not found.', { exitCode: 1, code: 'NOT_INSTALLED' });
  await checkUtilityLatestVersions([row], opts);
  ctx.signal?.throwIfAborted();
  const guidance = row.updateAction?.note || row.updateWithheldReason || row.updateGuidance || row.updateAction?.label || 'No automated Node.js update is available.';
  const json = ctx.jsonMode || ctx.flags.has('--json');
  const onLine = (line, error) => {
    if (json || (isQuietMode(ctx) && !error)) return;
    (error ? console.error : console.log)(cleanSingleLine(line));
  };
  if (preview) {
    if (json) {
      console.log(JSON.stringify({
        ok: true, dryRun, ...(checkOnly ? { checkOnly: true } : {}),
        id: row.id, latestVersion: row.latestVersion ?? null, guidance,
      }));
    } else console.log(cleanSingleLine(guidance));
    return;
  }
  const result = await updateHostHarness(row, onLine, { signal: ctx.signal });
  if (json) console.log(JSON.stringify({
    ok: result.ok, id: row.id, kind: row.kind, name: row.name, code: result.code ?? null,
    ...(result.ok ? {} : { guidance, error: result.error }),
    hasBlockedInstallScripts: false, blockedInstallScripts: [], remediationCommands: [],
  }));
  process.exitCode = result.ok ? 0 : 1;
}
