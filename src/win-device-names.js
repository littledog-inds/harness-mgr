// Windows reserved DOS device name detection (#656).
// Prevents writes, restores, exports, or skill installs from targeting reserved names
// like CON, PRN, AUX, NUL, COM1-COM9, LPT1-LPT9 (including extensions, trailing dots/spaces,
// and NTFS alternate data streams).

const WINDOWS_RESERVED_DEVICE_PREFIX_RE =
  /^(?:CONIN\$|CONOUT\$|CON|PRN|AUX|NUL|COM[0-9\u00B9\u00B2\u00B3]|LPT[0-9\u00B9\u00B2\u00B3])/i;

/**
 * Return `true` when a single path segment names a Windows reserved DOS device
 * (e.g. `CON`, `NUL`, `AUX`, `PRN`, `COM1`–`COM9`, `LPT1`–`LPT9`, `CONIN$`, `CONOUT$`),
 * including case variants, extensions (`CON.json`, `nul.txt`), trailing dots/spaces
 * (`AUX .`), and NTFS alternate data stream suffixes (`NUL:stream`).
 *
 * Matches strictly from the start of the segment in linear time with no suffix backtracking.
 *
 * @param {unknown} segment
 * @returns {boolean}
 * @feature config-writes
 * @boundary Detects Windows reserved DOS device names across case, extensions, trailing dots/spaces, and NTFS streams.
 */
export function isWindowsReservedDeviceName(segment) {
  if (typeof segment !== 'string' || !segment) return false;
  const match = WINDOWS_RESERVED_DEVICE_PREFIX_RE.exec(segment);
  if (!match) return false;
  let i = match[0].length;
  while (i < segment.length && segment.charCodeAt(i) === 32) i++;
  if (i === segment.length) return true;
  const ch = segment.charCodeAt(i);
  return ch === 46 /* . */ || ch === 58 /* : */;
}

// Strip UNC authority (`\\server\share\`, `//server/share/`, `\\?\UNC\server\share\`) so a UNC
// host or share name (e.g. `\\aux\share\config.json`) is never mistaken for a local DOS device,
// and strip `\\?\` / `\\.\` prefixes so components below them are checked normally.
function stripUncAndDevicePrefix(filePath) {
  const extUnc = /^(?:\\\\|\/\/)[?.][\\/]UNC[\\/][^\\/]+(?:[\\/][^\\/]+)?(?:[\\/]|$)/i.exec(filePath);
  if (extUnc) return filePath.slice(extUnc[0].length);
  const extPrefix = /^(?:\\\\|\/\/)[?.][\\/]/.exec(filePath);
  if (extPrefix) return filePath.slice(extPrefix[0].length);
  const stdUnc = /^(?:\\\\|\/\/)([^\\/]+)[\\/][^\\/]+(?:[\\/]|$)/.exec(filePath);
  if (stdUnc && stdUnc[1] !== '.' && stdUnc[1] !== '?') return filePath.slice(stdUnc[0].length);
  return filePath;
}

/**
 * Return `true` when any path component in `filePath` is a Windows reserved device name.
 *
 * @param {unknown} filePath
 * @returns {boolean}
 */
export function hasWindowsReservedDeviceSegment(filePath) {
  if (typeof filePath !== 'string' || !filePath) return false;
  const trimmed = stripUncAndDevicePrefix(filePath);
  if (!trimmed) return false;
  const parts = trimmed.split(/[\\/]+/);
  for (let i = 0; i < parts.length; i++) {
    let part = parts[i];
    if (!part || part === '.' || part === '..') continue;
    // Strip Windows drive letter prefix (`C:` or drive-relative `C:NUL.txt`) before checking the component.
    if (/^[A-Za-z]:/.test(part)) {
      part = part.slice(2);
      if (!part || part === '.' || part === '..') continue;
    }
    if (isWindowsReservedDeviceName(part)) return true;
  }
  return false;
}

function windowsReservedPathError() {
  return Object.assign(
    new Error('Refused path containing a Windows reserved device name (CON, PRN, AUX, NUL, COM1-9, LPT1-9).'),
    { code: 'EINVAL', reason: 'windows-reserved-device-name' }
  );
}

/**
 * Throw `EINVAL` (`reason: 'windows-reserved-device-name'`) if a single path segment (never split
 * on backslashes) names a Windows reserved DOS device.
 *
 * @param {unknown} segment
 * @returns {void}
 */
export function assertNotWindowsReservedSegment(segment) {
  if (isWindowsReservedDeviceName(segment)) {
    throw windowsReservedPathError();
  }
}

/**
 * Throw `EINVAL` (`reason: 'windows-reserved-device-name'`) if `filePath` contains a Windows
 * reserved device name segment. Enforced unconditionally when `enforceCrossPlatform` is true
 * (default) or on `win32`.
 *
 * @param {string} filePath
 * @param {{ platform?: string, enforceCrossPlatform?: boolean }} [opts]
 * @returns {void}
 * @feature config-writes
 * @boundary Refuses filesystem targets containing Windows reserved device name segments (CON, PRN, AUX, NUL, COM1-9, LPT1-9).
 */
export function assertNotWindowsReservedPath(filePath, { platform = process.platform, enforceCrossPlatform = true } = {}) {
  if (!enforceCrossPlatform && platform !== 'win32') return;
  if (hasWindowsReservedDeviceSegment(filePath)) {
    throw windowsReservedPathError();
  }
}
