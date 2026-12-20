// Inject Windows sharing violations in the worker itself. Parent mocks do not cross threads.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import { parentPort, workerData } from 'node:worker_threads';
import { pinSharedAncestorTimes } from './coord-ancestors.js';

// node --test also discovers helper files as standalone modules.
if (workerData?.__hmTelemetryWorker) {
  const { home, faults, optOut, deny, opts } = workerData;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  mock.method(os, 'userInfo', () => ({ homedir: home }));
  pinSharedAncestorTimes({ mock }, path.dirname(home));
  const { getDefaultWindowsCoordVerifier } = await import('../../src/windows-coord-helper.js');
  const { CACHE_COORD_DIR_NAME } = await import('../../src/coord-parents.js');
  const coord = path.join(home, CACHE_COORD_DIR_NAME);
  fs.mkdirSync(coord, { mode: 0o700 });
  const verify = () => new Map([['trusted', deny ? 'no' : 'yes']]);
  mock.method(getDefaultWindowsCoordVerifier(), 'verifySync', verify);
  mock.method(getDefaultWindowsCoordVerifier(), 'verifyAsync', async () => verify());

  // Sharing and I/O errors occur on the exclusive draft open. Contention
  // occurs only when the worker publishes that draft under the shared name.
  const isLock = file => typeof file === 'string' && path.dirname(file) === coord &&
    /^lock-[a-f0-9]{32}\.lock$/.test(path.basename(file));
  const open = fs.openSync;
  mock.method(fs, 'openSync', (file, flags, ...args) => {
    if (typeof file === 'string' && typeof flags === 'number' && (flags & fs.constants.O_EXCL) &&
        path.dirname(file) === coord && /^lock-[a-f0-9]{32}\.lock\.init\.[a-f0-9-]{36}$/.test(path.basename(file)) &&
        faults.length && faults[0] !== 'EEXIST') {
      const code = faults.shift();
      parentPort.postMessage({ attempt: code });
      if (optOut) fs.unlinkSync(path.join(opts.configDir, 'config.json'));
      throw Object.assign(new Error(code), { code });
    }
    return open(file, flags, ...args);
  });
  const link = fs.linkSync;
  mock.method(fs, 'linkSync', (draft, file) => {
    if (!isLock(file)) return link(draft, file);
    if (faults[0] === 'EEXIST') {
      const code = faults.shift();
      parentPort.postMessage({ attempt: code });
      throw Object.assign(new Error(code), { code });
    }
    link(draft, file);
    parentPort.postMessage({ attempt: 'success' });
  });
  await import('../../src/telemetry.js');
}
