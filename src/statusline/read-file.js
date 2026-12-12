import fs from 'node:fs';

/** Read a bounded UTF-8 file from a single regular-file descriptor. */
export function readStatuslineFile(filePath, maxBytes, noFollow = fs.constants.O_NOFOLLOW || 0) {
  // Windows has no O_NOFOLLOW. Inspect the leaf before opening a possible network target.
  const before = noFollow ? null : fs.lstatSync(filePath, { bigint: true });
  const invalid = () => Object.assign(new Error('Expected a regular file'), { code: 'EINVAL' });
  const tooLarge = () => Object.assign(new Error('File exceeds size limit'), { code: 'EFBIG' });
  if (before && !before.isFile()) throw invalid();

  const flags = fs.constants.O_RDONLY | noFollow | (fs.constants.O_NONBLOCK || 0);
  let fd = null;
  try {
    fd = fs.openSync(filePath, flags);
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) throw invalid();
    if (before) {
      const after = fs.lstatSync(filePath, { bigint: true });
      if (!after.isFile() || before.dev !== st.dev || before.ino !== st.ino || after.dev !== st.dev || after.ino !== st.ino) {
        throw invalid();
      }
    }
    if (st.size > maxBytes) throw tooLarge();
    const buf = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buf.length) {
      const n = fs.readSync(fd, buf, length, buf.length - length, null);
      if (n === 0) break;
      length += n;
    }
    if (length > maxBytes) throw tooLarge();
    return buf.toString('utf8', 0, length);
  } catch (err) {
    if (before && err?.code === 'ENOENT') throw invalid();
    throw err;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}
