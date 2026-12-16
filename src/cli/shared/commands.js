import { COMMAND_SPECS } from '../command-specs.js';

export { COMMAND_SPECS };

const COMMAND_SPEC_MAP = new Map();
for (const spec of COMMAND_SPECS) {
  COMMAND_SPEC_MAP.set(spec.name, spec);
  for (const alias of spec.aliases) {
    COMMAND_SPEC_MAP.set(alias, spec);
  }
}

/**
 * Resolve the root `hm --update` / `-U` shorthand (#254): with no subcommand it dispatches to `update`
 * and the alias flag is consumed. The caller adds the `self` target, so only self-update flags pass.
 *
 * @param {string | null | undefined} cmd
 * @param {Set<string>} flags
 * @returns {string | null | undefined}
 */
export function resolveRootUpdateAlias(cmd, flags) {
  if (cmd || !(flags.has('--update') || flags.has('-U'))) return cmd;
  flags.delete('--update');
  flags.delete('-U');
  return 'update';
}

export function findCommandSpec(name) {
  if (!name) return null;
  return COMMAND_SPEC_MAP.get(String(name).toLowerCase()) || null;
}
