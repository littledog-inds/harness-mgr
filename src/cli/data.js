import { getActiveKnowledge, refreshRemoteKnowledge } from '../knowledge.js';
import { CliError, throwIfAborted } from './shared.js';
import { dataStatus } from '../data-status.js';
import { isQuietMode } from './plain.js';

export async function cmdData(ctx) {
  const { positional, flags, signal } = ctx;
  const action = positional[0]?.toLowerCase();
  const force = flags.has('--force');
  if (!['status', 'sync'].includes(action) || (force && action !== 'sync')) {
    throw new CliError('Usage: hm data status [--json] | hm data sync [--force] [--json]', {
      exitCode: 2, code: 'INVALID_ARGUMENT',
    });
  }
  throwIfAborted(signal);
  const result = action === 'sync' ? await refreshRemoteKnowledge({ force, signal }) : { ...getActiveKnowledge(), ok: true };
  throwIfAborted(signal);
  const update = action === 'status' ? await dataStatus(result, 'knowledge', signal)
    : { notice: 'updateNotice' in result ? result.updateNotice : null };
  throwIfAborted(signal);
  const { schemaVersion, dataVersion, previousDataVersion, updatedAt, source, etag, lastSyncedAt, sha256, sections, ok } = result;
  const error = 'error' in result ? result.error : null;
  const offline = 'offline' in result && result.offline;
  if (!ok) process.exitCode = 1;
  if (flags.has('--json')) {
    console.log(JSON.stringify({ ok, action, schemaVersion, dataVersion, previousDataVersion, updatedAt, ...update, source, etag, lastSyncedAt, sha256, sections, offline, error }, null, 2));
    return;
  }
  if (error) console.error(error);
  if (isQuietMode(ctx)) return;
  if (offline) console.log('Offline mode skipped the sync.');
  console.log(`Knowledge pack ${dataVersion} (schema ${schemaVersion}, ${source})`);
  console.log(`Updated: ${updatedAt}`);
  if (update.notice) console.log(update.notice);
  console.log(`ETag: ${etag ?? '-'}\nLast synced: ${lastSyncedAt ?? '-'}\nSHA-256: ${sha256}`);
  for (const [section, count] of Object.entries(sections)) {
    console.log(`${section}: ${count.active} active, ${count.skippedByVersion} skipped by version, ${count.skippedByCapability} skipped by capability`);
  }
}
