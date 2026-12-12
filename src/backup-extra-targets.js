// Extra backup targets for harnesses whose state lives outside the common dot-dirs (#636).
// Pure path builders: no filesystem access, so callers keep their own containment checks.
import path from 'node:path';

/** Small herdr config files. `~/.herdr/packages` holds installed binaries and stays out. */
export const HERDR_CONFIG_NAMES = ['config.toml', 'config.json', 'settings.json'];
export const HERMES_RULE_NAMES = ['SOUL.md', 'MEMORY.md', 'USER.md'];

/** Config files for herdr, plus Windows-native hermes (LOCALAPPDATA) when `isWin` is true. */
export function extraHarnessConfigFiles(homeDir, localAppData, isWin) {
  const files = HERDR_CONFIG_NAMES.map((n) => path.join(homeDir, '.herdr', n));
  if (isWin && localAppData) {
    files.push(path.join(localAppData, 'hermes', 'config.yaml'), path.join(localAppData, 'hermes', 'config.yml'));
  }
  return files;
}

/** Rule/memory files for Windows-native hermes. Empty off Windows. */
export function extraHarnessRuleFiles(localAppData, isWin) {
  if (!isWin || !localAppData) return [];
  const root = path.join(localAppData, 'hermes');
  return HERMES_RULE_NAMES.flatMap((n) => [path.join(root, n), path.join(root, 'memories', n)]);
}
