import { HARNESS_CATALOG } from '../catalog.js';
import { createInterface } from 'node:readline/promises';
import { openStdioRpcClient } from '../fleet/transport.js';
import { parseFleetTargetSpec } from '../fleet/registry.js';
import { grantCapability, isPlanHash } from '../remote/capability.js';
import { KNOWN_DOCTOR_KINDS } from '../doctor/fixers/tiers.js';
import { CliError } from './shared.js';

function invalid() {
  throw new CliError('Expected hm remote --ssh <host> doctor --fix with no other options.', { exitCode: 2, code: 'INVALID_OPTION' });
}

function showPreview(preview, output) {
  if (!Array.isArray(preview?.findings) || !Array.isArray(preview?.fixes)) throw new Error('Invalid preview');
  const rows = new Map();
  for (const { kind, count } of preview.findings) {
    if ((!KNOWN_DOCTOR_KINDS.has(kind) && kind !== 'other') || !Number.isSafeInteger(count) || count < 1) throw new Error('Invalid finding');
    output.write(`Doctor: ${kind} (${count})\n`);
  }
  for (const { id, kind, count, hash, harness } of preview.fixes) {
    if (harness !== 'other' && !HARNESS_CATALOG.some((h) => h.id === harness)) throw new Error('Invalid harness');
    if (id !== `F${rows.size + 1}` || !isPlanHash(hash) || !Number.isSafeInteger(count) || count < 1 ||
        (kind !== 'hook-crlf' && kind !== 'stale-lock')) throw new Error('Invalid fix');
    const diff = kind === 'hook-crlf'
      ? `- ${count} CRLF line endings\n+ ${count} LF line endings`
      : `- stale lock (${count} bytes)\n+ absent`;
    output.write(`${id} ${kind} (${harness}) [redacted]\n${diff}\n`);
    rows.set(id, hash);
  }
  return rows;
}

async function selectIds(input, output, signal) {
  if (!input.isTTY || !output.isTTY) {
    output.write('Preview only. Approval needs a local terminal.\n');
    return '';
  }
  const prompt = createInterface({ input, output });
  const cancel = new AbortController();
  const stop = () => cancel.abort();
  signal?.addEventListener('abort', stop, { once: true });
  prompt.once('close', stop);
  prompt.once('SIGINT', stop);
  try {
    if (signal?.aborted) return '';
    return await prompt.question('Back up and apply which fix IDs? Separate with spaces. Enter cancels: ', { signal: cancel.signal });
  } catch (err) {
    if (cancel.signal.aborted) return '';
    throw err;
  } finally {
    signal?.removeEventListener('abort', stop);
    prompt.close();
  }
}

/**
 * @feature remote-control
 * @boundary Uses a fixed SSH stdio command, renders only enumerated findings and numeric diffs, and sends exact approved IDs and digests over the same channel.
 */
export async function cmdRemoteDoctor(ctx, deps = {}) {
  if (!ctx.cliSsh || ctx.positional.length !== 1 || !ctx.flags.has('--fix') ||
      [...ctx.flags].some((f) => !['--ssh', '--fix', '--no-color', '--ascii'].includes(f))) invalid();
  const target = parseFleetTargetSpec(`ssh:${ctx.cliSsh}`);
  if (!target.ok || target.entry?.kind !== 'ssh') invalid();
  const input = deps.input || process.stdin;
  const output = deps.output || process.stdout;
  const rpc = { signal: ctx.signal, timeoutMs: 120_000 };
  const audit = { side: /** @type {const} */ ('local'), configDir: deps.configDir };
  let client;
  try {
    client = await (deps.openStdioRpcClient || openStdioRpcClient)(target.entry, { ...rpc, doctorFix: true });
    const rows = showPreview(await client.call('doctor.preview', {}, rpc), output);
    if (!rows.size) {
      output.write('No eligible remote fixes.\n');
      return;
    }
    const answer = (await selectIds(input, output, ctx.signal)).trim();
    if (!answer) return;
    const ids = answer.split(/\s+/);
    if (new Set(ids).size !== ids.length || ids.some((id) => !rows.has(id))) {
      throw new CliError('Unknown or duplicate fix ID. No fixes applied.', { exitCode: 2, code: 'INVALID_SELECTION' });
    }
    for (const id of ids) {
      const hash = rows.get(id);
      const run = grantCapability('write:doctor-tier1', hash, audit);
      const backup = grantCapability('write:backup', hash, audit);
      const result = await run('write:doctor-tier1', hash, () =>
        backup('write:backup', hash, async () => {
          const res = await client.call('doctor.apply', { id, hash }, rpc);
          if (res?.id !== id || res.ok !== true) throw new Error('Fix failed');
          return res;
        }));
      if (result.ok) output.write(`${id} backed up and applied.\n`);
    }
  } catch (err) {
    if (err instanceof CliError) throw err;
    // Never echo SSH stderr, target names, remote exception messages or credentials.
    throw new CliError('Remote Doctor stopped. Check SSH, activity logs and remote state before retrying.', { exitCode: 1, code: 'DOCTOR_FAILED' });
  } finally {
    await client?.close();
  }
}
