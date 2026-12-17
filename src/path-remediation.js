import { IS_WIN } from './platform.js';

/**
 * Shell-ready text that adds `binDir` to PATH.
 *
 * @param {string} binDir
 * @param {boolean} [isWin]
 * @returns {string}
 */
export function formatPathRemediation(binDir, isWin = IS_WIN) {
  if (isWin) {
    return `Add ${binDir} to your user PATH (System Settings > Environment Variables), then open a new terminal.`;
  }
  const quoted = `'${String(binDir).replace(/'/g, `'\\''`)}'`;
  return `Add it to your shell profile: export PATH=${quoted}:"$PATH"`;
}
