// Shared test fixture and executable stub helpers (#264).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const TEST_ROOT = path.resolve(HERE, '..');
export const FIXTURES_DIR = path.join(TEST_ROOT, 'fixtures');
export const SNAPSHOTS_DIR = path.join(TEST_ROOT, 'snapshots', '__snapshots__');

/**
 * Resolve a path inside `test/fixtures/`.
 *
 * @param {...string} segments
 * @returns {string}
 */
export function fixturePath(...segments) {
  return path.join(FIXTURES_DIR, ...segments);
}

/**
 * Read a UTF-8 fixture file from `test/fixtures/`.
 *
 * @param {...string} segments
 * @returns {string}
 */
export function readFixture(...segments) {
  return fs.readFileSync(fixturePath(...segments), 'utf8');
}

function escapePosixSingleQuoted(text) {
  return `'${String(text).replace(/'/g, `'\\''`)}'`;
}

function escapeCmdEchoText(text) {
  return String(text)
    .replace(/\r?\n/g, ' ')
    .replace(/%/g, '%%')
    .replace(/([&|<>()^!])/g, '^$1');
}

/**
 * Create a cross-platform fixture executable in `dir` that prints a literal version string
 * or writes an explicit custom script body via `opts.body`.
 * On Windows creates `<name>.cmd`; on POSIX creates `<name>` with mode `0o755`.
 *
 * @param {string} dir
 * @param {string} name
 * @param {string} [version='1.0.0']
 * @param {{ platform?: string, body?: string }} [opts={}]
 * @returns {string}
 */
export function makeFixtureBinary(dir, name, version = '1.0.0', opts = {}) {
  const platform = opts.platform ?? process.platform;
  const isWin = platform === 'win32';
  fs.mkdirSync(dir, { recursive: true });
  const fileName = isWin ? (name.endsWith('.cmd') ? name : `${name}.cmd`) : name;
  const binPath = path.join(dir, fileName);

  let scriptBody;
  if (typeof opts.body === 'string') {
    scriptBody = opts.body;
  } else if (isWin) {
    scriptBody = `@echo off\r\necho(${escapeCmdEchoText(version)}\r\n`;
  } else {
    scriptBody = `#!/bin/sh\nprintf '%s\\n' ${escapePosixSingleQuoted(version)}\n`;
  }

  fs.writeFileSync(binPath, scriptBody, 'utf8');
  if (!isWin && process.platform !== 'win32') {
    fs.chmodSync(binPath, 0o755);
  }
  return binPath;
}
