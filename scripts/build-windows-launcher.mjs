#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDirectRun } from './extract-release-notes.mjs';
import {
  PE_MACHINE_BY_ARCH,
  SUPPORTED_WIN_ARCHES,
  assertValidWinArch,
  readPeMachine,
} from './build-windows-zip.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

// A cold Windows CI runner can need more than 90 s for the first Roslyn start (#611).
const COMPILE_TIMEOUT_MS = 180_000;

export const LAUNCHER_SOURCE_PATH = path.join(
  REPO_ROOT,
  'packaging',
  'winget',
  'launcher',
  'hm-launcher.cs'
);

/**
 * Locate the installed `dotnet` CLI and Roslyn `csc.dll` plus `.NET Framework 4.x` reference assemblies.
 *
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveRoslynCompiler(env = process.env) {
  if (process.platform !== 'win32') {
    return {
      ok: false,
      error: 'Building native Windows hm.exe launchers requires Windows with .NET SDK and .NET Framework 4.x.',
    };
  }

  const systemRoot = env.SystemRoot || 'C:\\Windows';
  const refDir = path.join(systemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
  const mscorlib = path.join(refDir, 'mscorlib.dll');
  const systemDll = path.join(refDir, 'System.dll');
  if (!fs.existsSync(mscorlib) || !fs.existsSync(systemDll)) {
    return {
      ok: false,
      error: `.NET Framework 4.x reference assemblies not found in "${refDir}".`,
    };
  }

  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const candidateRoots = [];
  if (env.DOTNET_ROOT) candidateRoots.push(env.DOTNET_ROOT);
  candidateRoots.push(path.join(programFiles, 'dotnet'));

  let dotnetExe = null;
  let cscDll = null;

  for (const root of candidateRoots) {
    const exe = path.join(root, 'dotnet.exe');
    const sdkBase = path.join(root, 'sdk');
    if (!fs.existsSync(exe) || !fs.existsSync(sdkBase)) continue;
    const sdks = fs
      .readdirSync(sdkBase, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse();
    for (const sdkVer of sdks) {
      const candidateCsc = path.join(sdkBase, sdkVer, 'Roslyn', 'bincore', 'csc.dll');
      if (fs.existsSync(candidateCsc)) {
        dotnetExe = exe;
        cscDll = candidateCsc;
        break;
      }
    }
    if (dotnetExe && cscDll) break;
  }

  if (!dotnetExe || !cscDll) {
    return {
      ok: false,
      error: 'Could not locate dotnet.exe with Roslyn csc.dll under DOTNET_ROOT or Program Files\\dotnet.',
    };
  }

  return { ok: true, dotnetExe, cscDll, mscorlib, systemDll };
}

/**
 * Compile deterministic native Windows PE `hm.exe` launcher(s) for `x64` and/or `arm64`.
 *
 * @param {{
 *   arch?: 'x64' | 'arm64' | 'all',
 *   outDir?: string,
 *   sourcePath?: string,
 * }} [options]
 */
export function buildWindowsLaunchers(options = {}) {
  const compiler = resolveRoslynCompiler();
  if (!compiler.ok) {
    throw new Error(compiler.error);
  }

  const rawArch = options.arch ?? 'all';
  const arches = rawArch === 'all' ? [...SUPPORTED_WIN_ARCHES] : [assertValidWinArch(rawArch)];
  const sourcePath = path.resolve(options.sourcePath || LAUNCHER_SOURCE_PATH);
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`Launcher C# source not found at "${sourcePath}".`);
  }

  const outDir = path.resolve(options.outDir || path.join(REPO_ROOT, 'dist', 'launchers'));
  fs.mkdirSync(outDir, { recursive: true });

  const artifacts = [];
  for (const arch of arches) {
    const filename = `hm-${arch}.exe`;
    const outPath = path.join(outDir, filename);
    const args = [
      compiler.cscDll,
      '/nologo',
      '/nostdlib',
      '/deterministic',
      '/optimize+',
      '/target:exe',
      `/platform:${arch}`,
      `/r:${compiler.mscorlib}`,
      `/r:${compiler.systemDll}`,
      `/out:${outPath}`,
      sourcePath,
    ];

    const res = spawnSync(compiler.dotnetExe, args, {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: COMPILE_TIMEOUT_MS,
    });

    if (res.error || res.signal || res.status !== 0) {
      const detail = (res.stderr || res.stdout || res.error?.message || `exit ${res.status}`).trim();
      throw new Error(`Failed to compile ${filename}: ${detail}`);
    }

    const bytes = fs.readFileSync(outPath);
    const machine = readPeMachine(bytes);
    const expectedMachine = PE_MACHINE_BY_ARCH[arch];
    if (machine !== expectedMachine) {
      throw new Error(
        `Compiled ${filename} has unexpected PE machine 0x${machine === null ? 'invalid' : machine.toString(16)} (expected 0x${expectedMachine.toString(16)}).`
      );
    }

    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    artifacts.push({
      arch,
      filename,
      outPath,
      machine,
      bytes: bytes.length,
      sha256,
    });
  }

  return { outDir, artifacts };
}

export function formatUsage() {
  return [
    'Usage:',
    '  node scripts/build-windows-launcher.mjs [options]',
    '',
    'Options:',
    '  --arch <x64|arm64|all>   Target Windows PE architecture(s) (default: all)',
    '  --out-dir <path>         Output directory (default: dist/launchers)',
    '  --json                   Emit machine-readable JSON summary',
    '  -h, --help               Show this help message',
  ].join('\n');
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = { arch: 'all', outDir: null, json: false, help: false };
  const valueFlags = new Map([
    ['--arch', 'arch'],
    ['--out-dir', 'outDir'],
  ]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (arg === '--json') {
      opts.json = true;
      continue;
    }

    const eqIdx = arg.indexOf('=');
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : null;

    if (valueFlags.has(flag)) {
      const val = inlineVal !== null ? inlineVal : argv[++i];
      if (typeof val !== 'string' || !val.trim() || (inlineVal === null && val.startsWith('-'))) {
        return { ...opts, error: `Option "${flag}" requires a value.` };
      }
      opts[valueFlags.get(flag)] = val;
      continue;
    }

    return { ...opts, error: `Unknown argument "${arg}". Run with --help for usage.` };
  }

  return { ...opts, error: null };
}

function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.error) {
    console.error(`[build-windows-launcher] Error: ${cli.error}`);
    process.exit(2);
  }
  if (cli.help) {
    console.log(formatUsage());
    process.exit(0);
  }

  let result;
  try {
    result = buildWindowsLaunchers({
      arch: /** @type {'x64' | 'arm64' | 'all'} */ (cli.arch),
      outDir: cli.outDir ?? undefined,
    });
  } catch (err) {
    console.error(`[build-windows-launcher] Error: ${err.message}`);
    process.exit(1);
  }

  if (cli.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    for (const art of result.artifacts) {
      console.log(
        `[build-windows-launcher] ${art.filename} (${art.bytes} bytes, PE=0x${art.machine.toString(16)}) sha256=${art.sha256}`
      );
    }
  }
}

if (isDirectRun(process.argv[1], __filename)) {
  main();
}
