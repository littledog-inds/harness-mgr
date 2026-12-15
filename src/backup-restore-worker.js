import childProcess from 'node:child_process';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('./backup-restore-io.js', import.meta.url));

function finish(stdout, stderr, err) {
  if (!err && stdout === 'ok') return null;
  if (!err && typeof stdout === 'string' && stdout.startsWith('ok:')) {
    try { return JSON.parse(stdout.slice(3)); } catch { /* Invalid worker metadata payload falls through to error. */ }
  }
  let detail;
  try {
    detail = JSON.parse(stderr);
  } catch {
    // A worker can exit without a JSON error. Report the process failure below.
  }
  throw Object.assign(new Error(detail?.error || 'Restore worker failed'), { code: detail?.code || err?.code || 'EIO' });
}

/**
 * Finish each file transaction before the async caller checks cancellation again.
 * @feature backup-store
 * @boundary Starts the packaged restore worker with shell disabled and a restricted environment. Snapshot contents travel through stdin.
 */
export function runRestoreWorker(request, bytes, asyncMode = false) {
  const options = {
    cwd: request.anchor.path, shell: false, windowsHide: true, encoding: 'utf8',
    env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
  };
  const input = Buffer.concat([Buffer.from(JSON.stringify(request) + '\n'), bytes]);
  if (asyncMode) {
    return new Promise((resolve, reject) => {
      const child = childProcess.execFile(process.execPath, [worker], options, (err, stdout, stderr) => {
        try { resolve(finish(stdout, stderr, err)); } catch (failure) { reject(failure); }
      });
      child.stdin.on('error', err => { if (err.code !== 'EPIPE') reject(err); });
      child.stdin.end(input);
    });
  }
  const result = childProcess.spawnSync(process.execPath, [worker], { ...options, input });
  return finish(result.stdout, result.stderr, result.error || (result.status !== 0 && new Error('Restore worker failed')));
}
