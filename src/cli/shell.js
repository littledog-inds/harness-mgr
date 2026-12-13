// `hm shell`: inspect shell startup profiles (issue #668). Read-only; every printed text is secret-masked.

import { c, cErr } from '../ansi.js';
import { formatBytes } from '../updater.js';
import { CliError, cleanSingleLine } from './shared.js';
import { isPlainMode, writePlainRecords } from './plain.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import {
  inspectShellProfiles,
  resolveShellProfile,
  showShellProfile,
  diffShellProfile,
  driftLabel,
} from '../shell-profiles/index.js';

const SHELL_USAGE = 'hm shell [--show <name|path>] [--diff [name|path]] [--plain|--json]';
const SHELL_EXAMPLES = ['hm shell', 'hm shell --show zshrc', 'hm shell --diff ~/.zshrc'];
const MAX_LISTED_PATHS = 6;

function fail(message, { exitCode = 2, code = 'INVALID_ARG', hint = "Run 'hm shell --help' for details.", details = null } = {}) {
  throw new CliError(message, { exitCode, code, usage: SHELL_USAGE, examples: SHELL_EXAMPLES, hint, details });
}

/** Public, secret-free view of a profile for JSON and plain output. */
export function toPublicProfile(p) {
  return {
    id: p.id,
    name: p.name,
    shell: p.shell,
    path: p.path,
    exists: p.exists,
    isSymlink: p.isSymlink,
    size: p.size,
    modified: p.modified,
    truncated: p.truncated,
    pathAdditions: p.pathAdditions,
    aiEnvNames: p.aiEnvNames,
    aiEnvValues: 'redacted',
    drift: {
      status: p.drift?.status ?? 'unknown',
      snapshotId: p.drift?.snapshotId ?? null,
      snapshotAt: p.drift?.snapshotAt ?? null,
    },
    ...(p.error ? { error: cleanSingleLine(p.error) } : {}),
  };
}

function driftBadge(status) {
  const label = driftLabel(status);
  if (status === 'in-sync') return c.green(label);
  if (status === 'changed' || status === 'missing') return c.yellow(label);
  return c.gray(label);
}

function printProfileList(profiles) {
  console.log(`\n${c.bold(c.cyan('Shell startup profiles'))}\n`);
  const found = profiles.filter((p) => p.exists);
  if (found.length === 0) console.log(c.gray('  No shell profile files detected.\n'));
  for (const p of profiles) {
    const name = cleanSingleLine(p.displayPath);
    if (!p.exists) {
      console.log(`  ${c.gray(`- ${name}  (not present)`)}`);
      continue;
    }
    const meta = [p.shell, formatBytes(p.size), p.modified ? p.modified.slice(0, 10) : null, p.isSymlink ? 'symlink' : null]
      .filter(Boolean)
      .join('  ');
    console.log(`  ${c.green('•')} ${c.bold(name)}  ${c.gray(meta)}  drift: ${driftBadge(p.drift?.status)}`);
    if (p.error) console.log(`      ${c.yellow(`unreadable: ${cleanSingleLine(p.error)}`)}`);
    if (p.pathAdditions.length > 0) {
      const shown = p.pathAdditions.slice(0, MAX_LISTED_PATHS).map(cleanSingleLine);
      const more = p.pathAdditions.length - shown.length;
      console.log(`      PATH:   ${shown.join(', ')}${more > 0 ? c.gray(` (+${more} more)`) : ''}`);
    }
    if (p.aiEnvNames.length > 0) {
      console.log(`      AI env: ${p.aiEnvNames.map(cleanSingleLine).join(', ')} ${c.gray('(values masked)')}`);
    }
  }
  console.log(`\n${c.gray('  Inspect one: hm shell --show <name>   Compare with latest backup: hm shell --diff [name]')}\n`);
}

/** @param {any} ctx */
export async function cmdShell(ctx) {
  const { flags, positional } = ctx;
  if (positional.length > 0) {
    fail(`Unexpected argument "${cleanSingleLine(positional[0])}". Use \`--show <name>\` or \`--diff [name]\`.`);
  }
  const wantShow = flags.has('--show');
  const wantDiff = flags.has('--diff');
  if (wantShow && wantDiff) fail('Choose one of `--show` or `--diff`.');
  const jsonMode = flags.has('--json');
  const plain = isPlainMode(ctx);

  const profiles = inspectShellProfiles();

  if (wantShow) {
    const selected = resolveShellProfile(profiles, String(ctx.cliShow ?? ''));
    if (!selected.ok) fail(selected.error, { exitCode: selected.code === 'EINVAL' ? 2 : 1, code: selected.code, details: { matches: selected.matches ?? [] } });
    const shown = showShellProfile(selected.profile);
    if (!shown.ok) fail(shown.error, { exitCode: 1, code: shown.code });
    if (jsonMode) {
      console.log(
        JSON.stringify(
          {
            schemaVersion: JSON_SCHEMA_VERSION,
            profile: toPublicProfile(selected.profile),
            redacted: true,
            truncated: shown.truncated,
            content: shown.text,
          },
          null,
          2
        )
      );
      return;
    }
    process.stdout.write(shown.text.endsWith('\n') ? shown.text : `${shown.text}\n`);
    if (shown.truncated) process.stderr.write(`${cErr.yellow('Output truncated: profile exceeds the size limit.')}\n`);
    return;
  }

  if (wantDiff) {
    let targets = profiles.filter((p) => p.exists || p.drift?.status === 'missing');
    if (ctx.cliDiffTarget) {
      const selected = resolveShellProfile(profiles, String(ctx.cliDiffTarget));
      if (!selected.ok) fail(selected.error, { exitCode: selected.code === 'EINVAL' ? 2 : 1, code: selected.code, details: { matches: selected.matches ?? [] } });
      targets = [selected.profile];
    }
    const results = targets.map((p) => {
      const res = diffShellProfile(p);
      return { profile: p, res };
    });
    if (ctx.cliDiffTarget && !results[0].res.ok) {
      fail(results[0].res.error, { exitCode: 1, code: results[0].res.code });
    }
    if (jsonMode) {
      console.log(
        JSON.stringify(
          {
            schemaVersion: JSON_SCHEMA_VERSION,
            diffs: results.map(({ profile, res }) =>
              res.ok
                ? { name: profile.name, status: res.status, snapshotId: res.snapshotId, snapshotAt: res.snapshotAt, identical: res.identical, lines: res.lines }
                : { name: profile.name, status: profile.drift?.status ?? 'unknown', snapshotId: null, snapshotAt: null, identical: false, lines: [], error: cleanSingleLine(res.error), code: res.code }
            ),
          },
          null,
          2
        )
      );
      return;
    }
    for (const { profile, res } of results) {
      if (!res.ok) {
        if (!plain) console.log(`${c.bold(cleanSingleLine(profile.name))}: ${c.gray(cleanSingleLine(res.error))}`);
        continue;
      }
      for (const line of res.lines) console.log(line);
    }
    return;
  }

  if (jsonMode) {
    console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, profiles: profiles.map(toPublicProfile) }, null, 2));
    return;
  }
  if (plain) {
    writePlainRecords(
      profiles.map((p) => [
        p.name,
        p.shell,
        p.exists ? 'present' : 'absent',
        p.drift?.status ?? 'unknown',
        p.exists ? p.size : null,
        p.pathAdditions.join(','),
        p.aiEnvNames.join(','),
        p.path,
      ])
    );
    return;
  }
  printProfileList(profiles);
}
