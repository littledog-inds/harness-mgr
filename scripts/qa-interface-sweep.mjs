import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { writeFileAtomic, readRegularFileNoFollowSafe } from '../src/fs-safe.js';
import { buildJourneyEnv, runSandboxJourneys } from './smoke-remote.mjs';
import { createSandboxFixture } from './lib/smoke-remote-core.mjs';
import { compileConPtyDriver, resolvePython3, runPosixPtyScenario, runWindowsConPtyScenario } from './lib/pty-harness.mjs';
import { capture, checkResults, plan, replay, validate } from './lib/interface-ledger.mjs';

const child = fileURLToPath(new URL('./lib/interface-session.mjs', import.meta.url));
const windows = process.platform === 'win32';

function attempt({ surface, mode }, driver) {
  const fixture = createSandboxFixture(fs.realpathSync(os.tmpdir()));
  try {
    const env = buildJourneyEnv(fixture);
    env.HM_NO_PATH_CHECK = '1';
    env.XDG_STATE_HOME = path.join(fixture.homeDir, '.local', 'state');
    env.XDG_RUNTIME_DIR = fixture.rootDir;
    if (mode.endsWith('-plain')) {
      delete env.FORCE_COLOR;
      env.NO_COLOR = '1';
    }
    const [initialCols, initialRows] = mode.split('-')[0].split('x').map(Number);
    const options = {
      sandbox: { tmp: fixture.rootDir, work: fixture.workspaceDir, env },
      initialCols, initialRows, stepTimeoutSec: 60, stepTimeoutMs: 60000, sessionTimeoutMs: 135000,
      steps: [{ type: 'wait_initial' }, { type: 'write', text: '1' }, { type: 'exit_wait' }],
    };
    const args = ['--unhandled-rejections=strict', child, surface, mode];
    const result = windows
      ? runWindowsConPtyScenario({ ...options, driverExe: driver, targetArgs: args })
      : runPosixPtyScenario({ ...options, pyBin: driver, argv: [process.execPath, ...args], expectHoverMode: true });
    const { payload, ptyOutput } = result;
    const file = readRegularFileNoFollowSafe(path.join(fixture.rootDir, 'results.json'), { maxBytes: 2 ** 22 });
    if (!file.raw || file.truncated) {
      const fault = /UnhandledPromiseRejection|uncaughtException|TypeError|ReferenceError/.test(ptyOutput);
      return ['open','restore'].map(element => ({ element, assertion: fault ? 'exception' : 'session',
        environment: !fault, frame: capture(ptyOutput.slice(-1200)) }));
    }
    const { units, expected } = JSON.parse(file.raw);
    checkResults(expected, units);
    const ok = (result.cleanRestore ?? result.consoleRestore).ok && payload.stepResults.every(s => s.ok);
    const assertion = payload.timedOut ? 'timeout' : payload.exitCode !== 0 ? 'exit' : !ok ? 'restoration' : null;
    units.push({ element: 'restore', assertion, environment: Boolean(units[0].environment), frame: units[0].frame });
    return units;
  } finally {
    fixture.cleanup();
  }
}

export async function sweep(options = {}) {
  const jobs = plan(options);
  const rows = [];
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ui-'));
  try {
    const driver = windows ? compileConPtyDriver(work).exePath : resolvePython3().bin;
    if (!driver) throw new Error('Python 3 with PTY support required');
    for (const job of jobs) {
      const result = await replay(() => attempt(job, driver));
      rows.push(...result.map(u => ({ ...job, ...u })));
      options.progress?.(job, result);
    }
    try {
      validate(jobs, rows);
    } catch (error) {
      options.incomplete?.(rows);
      throw error;
    }
    if (!options.only && (!options.mode || options.mode === '110x32-color')) {
      const element = 'overlays-diagnostics-preferences-backups';
      const journeys = await replay(async () => {
        const { ok, frames, detail } = await runSandboxJourneys();
        return [{ element, assertion: ok ? null : 'outcome',
          step: ok ? undefined : String(detail).split(' - ')[0].replace(/[^a-z-]/g, '').slice(0, 40),
          frame: capture(frames.at(-1)?.screen.text || '') }];
      }, [element]);
      rows.push(...journeys.map(u => ({ ...u, surface: 'smoke-journeys', mode: '140x42-color' })));
    }
    return rows;
  } finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function writeReport(rows, incomplete = false, root = process.cwd()) {
  // Exclusive directory creation prevents reuse of a symlink or stale reports.
  const dir = fs.mkdtempSync(path.join(root, 'interface-qa-'));
  const frames = {};
  const ledger = rows.map(({ frame, ...row }) => {
    if (frame) frames[[row.surface, row.mode, row.element].join('/')] = frame;
    // Preserve diagnostic rows but never let a partial ledger authorize filing.
    return incomplete ? { ...row, status: 'needs_validation', environment: true, assertion: row.assertion || 'ledger' } : row;
  });
  writeFileAtomic(path.join(dir, 'screens.json'), JSON.stringify(frames));
  writeFileAtomic(path.join(dir, 'coverage-ledger.json'), JSON.stringify(ledger, null, 2) + '\n');
  return dir;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { only: { type: 'string' }, mode: { type: 'string' } } });
  const rows = await sweep({ ...values, incomplete: rows => writeReport(rows, true), progress(job, result) {
    const failed = result.filter(u => u.assertion).map(u => u.element + '/' + u.assertion);
    console.log(job.surface, job.mode, result.length, failed.join(' '));
  } });
  console.log('Report:', path.basename(writeReport(rows)));
  if (rows.some(r => r.assertion)) process.exitCode = 1;
}
