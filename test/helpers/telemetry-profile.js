import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { workerData } from 'node:worker_threads';
import { getDefaultWindowsCoordVerifier } from '../../src/windows-coord-helper.js';

// Only the telemetry worker in the sandbox uses this fixture. Host profile ACLs
// and other test processes' lock files must not affect the batch write.
if (workerData?.__hmTelemetryWorker) {
  const home = fs.realpathSync.native(process.env.HOME);
  os.userInfo = () => ({ homedir: home });
  getDefaultWindowsCoordVerifier().verifySync = (deepest, privateDirs) => {
    assert.equal(deepest, home);
    assert.equal(privateDirs, '1');
    return new Map([['trusted', 'yes']]);
  };
}
