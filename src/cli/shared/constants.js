import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HM_GITHUB_REPO } from '../../app-version.js';
import { GLOBAL_FLAGS } from '../command-specs.js';

export {
  KNOWN_SHORT_FLAGS,
  GLOBAL_FLAGS,
  GLOBAL_FLAG_SET,
  VALUE_FLAGS,
  VALUE_FLAG_MAP,
  FLAG_DESCRIPTIONS,
} from '../command-specs.js';

const CONSTANTS_FILENAME = fileURLToPath(import.meta.url);
const CONSTANTS_DIRNAME = path.dirname(CONSTANTS_FILENAME);
export const DEFAULT_REPO_ROOT = path.resolve(CONSTANTS_DIRNAME, '..', '..', '..');

export const HM_DOCS_URL = `https://github.com/${HM_GITHUB_REPO}#readme`;
export const HM_ISSUES_URL = `https://github.com/${HM_GITHUB_REPO}/issues`;
export const HELP_COMMAND_GROUPS = Object.freeze(['Core', 'Maintenance', 'Ecosystem', 'Config & Tools']);
export const DEFAULT_REGISTRY_URL = `https://raw.githubusercontent.com/${HM_GITHUB_REPO}/main/catalog/registry.json`;
export const INTERRUPT_NOTICE =
  'Interrupted — cancelling in-flight operations... (press Ctrl+C again to force exit)\n';

/** Root-only meanings for flags whose scoped description (FLAG_DESCRIPTIONS) differs, e.g. `hm --update` vs `hm discover --update`. */
export const ROOT_FLAG_DESCRIPTIONS = {
  '--update': 'Shorthand for hm update, which updates hm itself (accepts --check, --dry-run|-n, --apply, --force|-f, --yes|-y, --json)',
  '-U': 'Shorthand for hm update, which updates hm itself (alias for --update)',
};

export const ROOT_ALLOWED_FLAGS = new Set([
  ...GLOBAL_FLAGS,
  '-V', '--version', '--update', '-U',
  '--format',
  '--fresh',
  '--desktop',
  '--no-desktop',
  '--plain',
  '--json',
  '--remote-control',
  '--remote-http',
  '--remote-lan',
  '--remote-listen',
  '--remote-readonly',
  '--remote-allow-mutations',
  '--remote-allow-insecure-lan',
  '--remote-tls-cert',
  '--remote-tls-key',
  '--remote-ttl',
]);
