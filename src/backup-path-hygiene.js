// A Doctor PATH snapshot contains one Registry receipt. It is never a file restore plan.
import path from 'node:path';

export const PATH_HYGIENE_TRIGGER = 'auto:doctor-fix-path-hygiene';
export const USER_PATH_KEY = 'HKCU\\Environment\\Path';

export function refusePathFileRestore() {
  return { ok: false, code: 'EINVAL', error: 'This receipt represents the Windows User PATH. Use hm backup restore <id> on Windows without file options.' };
}

function validPathValue(value) {
  return typeof value === 'string' && value.length <= 32767 &&
    !/[\x00-\x1f\x7f]/u.test(value) && Buffer.from(value).toString() === value;
}

/**
 * Accept only the original Doctor receipt format. Never open the recorded file path.
 * @param {Record<string, any>} snapshot
 * @param {(id: string, entryPath: string) => {ok: boolean, buffer?: Buffer, entry?: Record<string, any>}} read
 * @returns {{previousValue: string, nextValue: string, valueKind: 'String' | 'ExpandString'} | null}
 */
export function readPathReceipt(snapshot, read) {
  if (snapshot.trigger !== PATH_HYGIENE_TRIGGER || snapshot.entries?.length !== 1) return null;
  const [entry] = snapshot.entries;
  if (entry.kind !== 'file' || !/^path-hygiene-\d{1,16}-[0-9a-f]{8}\.json$/.test(path.win32.basename(entry.path))) return null;
  const blob = read(snapshot.id, entry.path);
  if (!blob.ok || !blob.buffer || blob.entry?.sha256 !== entry.sha256 || blob.buffer.length > 1024 * 1024) return null;
  try {
    const receipt = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(blob.buffer));
    if (receipt?.action !== 'doctor-fix-path-hygiene' || receipt.registryKey !== USER_PATH_KEY) return null;
    const { previousValue, nextValue, valueKind } = receipt;
    if (valueKind !== 'String' && valueKind !== 'ExpandString') return null;
    if (!validPathValue(previousValue) || !previousValue || !validPathValue(nextValue) || previousValue === nextValue) return null;
    return { previousValue, nextValue, valueKind };
  } catch {
    // Invalid UTF-8 or JSON. Parser diagnostics may contain raw PATH values.
    return null;
  }
}
