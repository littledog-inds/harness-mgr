// Reusable fake-binary and fake-PATH helpers for cross-platform tests.
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir } from './sandbox.js';

const WIN_EXE_EXT_RE = /\.(?:exe|cmd|bat|com)$/i;

/** @param {string} s */
function quotePosixSingle(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

/** @param {string} s */
function escapeCmdText(s) {
  return String(s)
    .replace(/\^/g, '^^')
    .replace(/%/g, '%%')
    .replace(/&/g, '^&')
    .replace(/\|/g, '^|')
    .replace(/</g, '^<')
    .replace(/>/g, '^>');
}

/**
 * Write a fake executable (POSIX shell script or Windows `.cmd`/`.exe` shim) in `dir`.
 *
 * @param {string} dir
 * @param {string} name
 * @param {{ platform?: NodeJS.Platform, executable?: boolean, script?: string, exitCode?: number, stdout?: string, stderr?: string, winExt?: string }} [options]
 * @returns {string}
 */
export function writeFakeBin(dir, name, options = {}) {
  const {
    platform = process.platform,
    executable = true,
    script,
    exitCode = 0,
    stdout = '',
    stderr = '',
    winExt = '.cmd',
  } = options;

  fs.mkdirSync(dir, { recursive: true });
  const isWin = platform === 'win32';
  const fileName = isWin && !WIN_EXE_EXT_RE.test(name) ? `${name}${winExt}` : name;
  const filePath = path.join(dir, fileName);

  let body;
  if (script !== undefined) {
    body = script;
  } else if (isWin) {
    if (/\.exe$/i.test(fileName)) {
      body = 'MZ';
    } else {
      const lines = ['@echo off'];
      if (stdout) {
        const outText = String(stdout);
        const rawLines = outText.endsWith('\n') || outText.endsWith('\r\n')
          ? outText.replace(/\r?\n$/, '').split(/\r?\n/)
          : outText.split(/\r?\n/);
        for (const line of rawLines) {
          lines.push(line === '' ? 'echo.' : `echo(${escapeCmdText(line)}`);
        }
      }
      if (stderr) {
        const errText = String(stderr);
        const rawLines = errText.endsWith('\n') || errText.endsWith('\r\n')
          ? errText.replace(/\r?\n$/, '').split(/\r?\n/)
          : errText.split(/\r?\n/);
        for (const line of rawLines) {
          lines.push(line === '' ? '>&2 echo.' : `>&2 echo(${escapeCmdText(line)}`);
        }
      }
      lines.push(`exit /b ${exitCode}`);
      body = `${lines.join('\r\n')}\r\n`;
    }
  } else {
    const lines = ['#!/bin/sh'];
    if (stdout) {
      const text = String(stdout).endsWith('\n') ? String(stdout) : `${stdout}\n`;
      lines.push(`printf '%s' ${quotePosixSingle(text)}`);
    }
    if (stderr) {
      const text = String(stderr).endsWith('\n') ? String(stderr) : `${stderr}\n`;
      lines.push(`printf '%s' ${quotePosixSingle(text)} >&2`);
    }
    lines.push(`exit ${exitCode}`);
    body = `${lines.join('\n')}\n`;
  }

  fs.writeFileSync(filePath, body, 'utf8');
  if (process.platform !== 'win32') {
    fs.chmodSync(filePath, executable ? 0o755 : 0o644);
  }
  return filePath;
}

/**
 * Populate a fake PATH bin directory with one or more executables.
 * Accepts a `TestContext` (creates a temp dir via `makeTempDir`) or an existing directory path.
 *
 * @param {import('node:test').TestContext | string} tOrDir
 * @param {string[] | Record<string, Record<string, any>>} specs
 * @param {Record<string, any>} [defaultOptions={}]
 * @returns {{ binDir: string, pathEnv: string, bins: Record<string, string> }}
 */
export function createFakePathDir(tOrDir, specs, defaultOptions = {}) {
  const binDir =
    typeof tOrDir === 'string'
      ? tOrDir
      : makeTempDir(tOrDir, defaultOptions.prefix || 'hm-fake-bin-');

  fs.mkdirSync(binDir, { recursive: true });
  /** @type {Record<string, string>} */
  const bins = {};

  if (Array.isArray(specs)) {
    for (const name of specs) {
      bins[name] = writeFakeBin(binDir, name, defaultOptions);
    }
  } else if (specs && typeof specs === 'object') {
    for (const [name, itemOpts] of Object.entries(specs)) {
      bins[name] = writeFakeBin(binDir, name, { ...defaultOptions, ...itemOpts });
    }
  }

  return { binDir, pathEnv: binDir, bins };
}
