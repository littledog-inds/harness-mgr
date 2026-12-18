// @ts-check
/**
 * Shared `--wsl [distro]` CLI argument resolution and forwarding helpers (#638).
 * Keeps `parseCliArgs` compact while preserving boolean `--wsl` semantics on
 * `hm dotfiles` / `hm refresh` and optional `[distro]` targeting across all
 * WSL-parity commands (`install`, `update`, `doctor`, `backup`, `clean`, `mcp`,
 * `hooks`, `rules`, `skills`).
 */

/** Commands where `--wsl [distro]` targets a single WSL distribution. */
export const WSL_TARGETED_COMMANDS = Object.freeze(
  new Set(['install', 'update', 'doctor', 'backup', 'clean', 'mcp', 'hooks', 'rules', 'skills'])
);

/** Commands that execute inside WSL via the WSL-side `hm` bridge. */
export const WSL_BRIDGED_COMMANDS = Object.freeze(
  new Set(['doctor', 'backup', 'clean', 'mcp', 'hooks', 'rules', 'skills'])
);

/** Commands that treat `--wsl` strictly as a boolean flag (no `[distro]` value). */
export const WSL_BOOLEAN_ONLY_COMMANDS = Object.freeze(new Set(['dotfiles', 'refresh', 'remote']));

/**
 * Record one `--wsl` or `--wsl=<distro>` CLI token during `parseCliArgs`.
 *
 * @param {string} tok
 * @param {number} rawIdx
 * @param {string[]} rawArgs
 * @param {Set<string>} flags
 * @param {string[]} nonFlags
 * @param {Array<{ rawIdx: number, equalsValue: string | null, nextNonFlagIdx: number | null }>} wslEntries
 * @param {string | null} cliArgError
 * @returns {string | null}
 */
export function recordWslFlagToken(tok, rawIdx, rawArgs, flags, nonFlags, wslEntries, cliArgError) {
  flags.add('--wsl');
  if (tok === '--wsl') {
    const next = rawArgs[rawIdx + 1];
    wslEntries.push({
      rawIdx,
      equalsValue: null,
      nextNonFlagIdx: next !== undefined && !next.startsWith('-') && next !== '--' ? nonFlags.length : null,
    });
    return cliArgError;
  }
  const val = tok.slice('--wsl='.length).trim();
  const nextErr = (!val || val.startsWith('-')) && !cliArgError
    ? 'Option `--wsl` requires a non-empty WSL distro name when given with `=` (e.g. `--wsl=Ubuntu`).'
    : cliArgError;
  wslEntries.push({ rawIdx, equalsValue: val && !val.startsWith('-') ? val : '', nextNonFlagIdx: null });
  return nextErr;
}

/** Subaction aliases accepted by handlers beyond `spec.subactions`. */
const EXTRA_SUBACTION_ALIASES = Object.freeze({
  backup: Object.freeze(new Set(['rm', 'ls'])),
});

/**
 * Decide whether a positional token directly following `--wsl` should be consumed
 * as `[distro]` rather than kept as a command subaction or required target `<id>`.
 *
 * @param {Record<string, any> | null} spec
 * @param {Set<string>} flags
 * @param {string[]} positional
 * @param {number} posIdx
 * @param {string | undefined} cand
 * @returns {boolean}
 */
function shouldConsumeWslDistroToken(spec, flags, positional, posIdx, cand) {
  if (!spec || typeof cand !== 'string') return false;
  if (spec.name === 'install') {
    // `hm install` requires `<id>`: keep a sole positional as `<id>` (`hm install --wsl claude`),
    // and consume `[distro]` when both target and distro are present (`hm install claude --wsl Ubuntu`
    // or `hm install --wsl Ubuntu claude`).
    return positional.length >= 2;
  }
  if (spec.name === 'update') {
    if (flags.has('--all')) return true;
    return positional.length >= 2;
  }
  if (Array.isArray(spec.subactions) && spec.subactions.length > 0) {
    // Preserve leading subactions and handler aliases (`hm backup --wsl list`, `hm backup --wsl rm <id>`, `hm mcp --wsl sync`, `hm skills --wsl lint`).
    const low = cand.toLowerCase();
    const extra = /** @type {Record<string, Set<string>>} */ (EXTRA_SUBACTION_ALIASES)[spec.name];
    if (posIdx === 0 && (spec.subactions.includes(low) || Boolean(extra?.has(low)))) return false;
    return true;
  }
  return true;
}

/**
 * Resolve `--wsl [distro]` / `--wsl=<distro>` after the main `parseCliArgs` token scan.
 *
 * @param {{
 *   rawArgs: string[],
 *   flags: Set<string>,
 *   nonFlags: string[],
 *   nonFlagRawIndices: number[],
 *   wslEntries: Array<{ rawIdx: number, equalsValue: string | null, nextNonFlagIdx: number | null }>,
 *   cliArgError: string | null,
 *   findCommandSpec: (name: string | null) => Record<string, any> | null,
 * }} input
 * @returns {{
 *   cmd: string | null,
 *   positional: string[],
 *   cliWslDistro: string | null,
 *   cliWslForwardArgs: string[] | null,
 *   cliArgError: string | null,
 * }}
 */
export function resolveWslOptionAfterParse({
  rawArgs,
  flags,
  nonFlags,
  nonFlagRawIndices,
  wslEntries,
  cliArgError,
  findCommandSpec,
}) {
  if (!Array.isArray(wslEntries) || wslEntries.length === 0) {
    return {
      cmd: nonFlags[0] ? nonFlags[0].toLowerCase() : null,
      positional: nonFlags.slice(1),
      cliWslDistro: null,
      cliWslForwardArgs: null,
      cliArgError,
    };
  }

  let nextErr = cliArgError;
  let cmdNonFlagIdx = 0;
  let leadingDistro = null;
  let leadingDistroRawIdx = null;

  // Support leading `hm --wsl Ubuntu doctor` while keeping `hm --wsl doctor` intact.
  const leadingEntry = wslEntries.find((e) => e.equalsValue === null && e.nextNonFlagIdx === 0);
  if (leadingEntry && nonFlags.length >= 2 && !findCommandSpec(nonFlags[0])) {
    const secondSpec = findCommandSpec(nonFlags[1]);
    if (secondSpec && WSL_TARGETED_COMMANDS.has(secondSpec.name)) {
      leadingDistro = nonFlags[0];
      leadingDistroRawIdx = nonFlagRawIndices[0];
      cmdNonFlagIdx = 1;
    }
  }

  const cmd = nonFlags[cmdNonFlagIdx] ? nonFlags[cmdNonFlagIdx].toLowerCase() : null;
  const positional = nonFlags.slice(cmdNonFlagIdx + 1);
  const posRawIndices = nonFlagRawIndices.slice(cmdNonFlagIdx + 1);
  const spec = cmd ? findCommandSpec(cmd) : null;

  if (spec && WSL_BOOLEAN_ONLY_COMMANDS.has(spec.name)) {
    const hasEquals = wslEntries.some((e) => e.equalsValue !== null);
    if (hasEquals && !nextErr) {
      nextErr = `Option \`--wsl\` does not take a distro value for \`hm ${spec.name}\` (use \`--wsl\` alone).`;
    }
    return {
      cmd,
      positional,
      cliWslDistro: null,
      cliWslForwardArgs: null,
      cliArgError: nextErr,
    };
  }

  /** @type {Set<number>} */
  const strippedRawIndices = new Set(wslEntries.map((e) => e.rawIdx));
  /** @type {string[]} */
  const resolvedDistros = [];
  let sawBlankDistro = false;
  if (leadingDistro !== null) {
    if (!leadingDistro.trim()) sawBlankDistro = true;
    else resolvedDistros.push(leadingDistro);
    if (typeof leadingDistroRawIdx === 'number') strippedRawIndices.add(leadingDistroRawIdx);
  }

  const isTargeted = Boolean(spec && WSL_TARGETED_COMMANDS.has(spec.name));
  /** @type {Set<number>} */
  const consumedPosIndices = new Set();

  for (const entry of wslEntries) {
    if (entry.equalsValue !== null) {
      if (!entry.equalsValue.trim()) sawBlankDistro = true;
      else resolvedDistros.push(entry.equalsValue);
      continue;
    }
    if (!isTargeted || entry.nextNonFlagIdx === null || entry.nextNonFlagIdx <= cmdNonFlagIdx) continue;
    const posIdx = entry.nextNonFlagIdx - (cmdNonFlagIdx + 1);
    if (posIdx < 0 || posIdx >= positional.length || consumedPosIndices.has(posIdx)) continue;
    const cand = positional[posIdx];
    if (shouldConsumeWslDistroToken(spec, flags, positional, posIdx, cand)) {
      consumedPosIndices.add(posIdx);
      if (!cand.trim()) sawBlankDistro = true;
      else resolvedDistros.push(cand);
      const rawIdx = posRawIndices[posIdx];
      if (typeof rawIdx === 'number') strippedRawIndices.add(rawIdx);
    }
  }

  if (sawBlankDistro && !nextErr) {
    nextErr = 'Option `--wsl` requires a non-empty WSL distro name when a distro value is provided (omit the value to target the default distro).';
  }
  const uniqueDistros = [...new Set(resolvedDistros.map((d) => d.trim()).filter(Boolean))];
  if (uniqueDistros.length > 1 && !nextErr) {
    nextErr = 'Option `--wsl` was specified multiple times with different distro names.';
  }

  const remainingPositional =
    consumedPosIndices.size > 0 ? positional.filter((_, idx) => !consumedPosIndices.has(idx)) : positional;
  const cliWslForwardArgs = isTargeted ? rawArgs.filter((_, idx) => !strippedRawIndices.has(idx)) : null;

  return {
    cmd,
    positional: remainingPositional,
    cliWslDistro: uniqueDistros[0] ?? null,
    cliWslForwardArgs,
    cliArgError: nextErr,
  };
}
