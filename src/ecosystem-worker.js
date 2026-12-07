import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { scanEcosystem } from './ecosystem.js';

if (!isMainThread && parentPort) {
  try {
    const result = scanEcosystem(workerData && typeof workerData === 'object' ? workerData : {});
    parentPort.postMessage({ ok: true, result });
  } catch (err) {
    parentPort.postMessage({
      ok: false,
      error: {
        name: typeof err?.name === 'string' ? err.name : 'Error',
        message: typeof err?.message === 'string' ? err.message : String(err),
        code: typeof err?.code === 'string' ? err.code : undefined,
      },
    });
  }
}
