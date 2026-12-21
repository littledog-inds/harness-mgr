import { MIN_NODE_VERSION, supportsNode } from '../app-version.js';

// The v2 warning is now a hard requirement, including quiet and read-only commands.
/**
 * @param {string} version
 * @param {string | null} [advice]
 */
export function unsupportedNodeMessage(version, advice = null) {
  if (supportsNode(version)) return null;
  const detected = /^\d+\.\d+\.\d+$/.test(version) ? `v${version}` : 'unknown';
  const eol = version?.startsWith('20.') ? ' Node.js 20 is EOL and unsupported.' : '';
  return `Unsupported: Node.js ${detected} detected.${eol} harness-mgr requires Node.js >= ${MIN_NODE_VERSION}.${advice ? '\n' + advice : ' Upgrade Node.js at https://nodejs.org/'}`;
}
