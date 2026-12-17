// #1056 / Scorecard #928: SHA-512 verified npm tarball fetcher for nightly-qa.yml.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import {
  extractVerifiedTarball,
  installPublishedLatest,
  validateRegistryMetadata,
  verifyTarballSha512,
} from '../../scripts/fetch-published-tarball.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Build a valid USTAR TAR header + padded payload for test archives.
 *
 * @param {{ name: string, content?: string | Buffer, typeFlag?: string, mode?: number }} entry
 * @returns {Buffer}
 */
function buildTarEntry({ name, content = '', typeFlag = '0', mode = 0o644 }) {
  const payload = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const header = Buffer.alloc(512, 0);
  header.write(name.slice(0, 100), 0, 'utf8');
  header.write(mode.toString(8).padStart(7, '0') + '\0', 100, 'ascii');
  header.write('0000000\0', 108, 'ascii');
  header.write('0000000\0', 116, 'ascii');
  header.write(payload.length.toString(8).padStart(11, '0') + '\0', 124, 'ascii');
  header.write('00000000000\0', 136, 'ascii');
  header.fill(0x20, 148, 156);
  header[156] = typeFlag.charCodeAt(0);
  header.write('ustar\0', 257, 'ascii');
  header.write('00', 263, 'ascii');

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');

  const padLen = (512 - (payload.length % 512)) % 512;
  return Buffer.concat([header, payload, Buffer.alloc(padLen, 0)]);
}

/**
 * Build a PAX extended header record for a long path.
 *
 * @param {string} key
 * @param {string} value
 * @returns {Buffer}
 */
function buildPaxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body, 'utf8') + String(Buffer.byteLength(body, 'utf8')).length;
  while (Buffer.byteLength(`${len}${body}`, 'utf8') !== len) {
    len = Buffer.byteLength(`${len}${body}`, 'utf8');
  }
  return Buffer.from(`${len}${body}`, 'utf8');
}

/**
 * Pack TAR entries into a gzipped `.tgz` buffer.
 *
 * @param {Array<{ name: string, content?: string | Buffer, typeFlag?: string, mode?: number }>} entries
 * @returns {Buffer}
 */
function buildTgz(entries) {
  const blocks = entries.map(buildTarEntry);
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

function sha512Sri(buf) {
  return `sha512-${crypto.createHash('sha512').update(buf).digest('base64')}`;
}

test('#1056 validateRegistryMetadata accepts valid harness-mgr metadata and rejects untrusted inputs', () => {
  const digest = sha512Sri(Buffer.from('sample'));
  const valid = validateRegistryMetadata({
    name: 'harness-mgr',
    version: '2.15.0',
    dependencies: {},
    dist: {
      tarball: 'https://registry.npmjs.org/harness-mgr/-/harness-mgr-2.15.0.tgz',
      integrity: digest,
    },
  });
  assert.equal(valid.version, '2.15.0');
  assert.equal(valid.tarballUrl, 'https://registry.npmjs.org/harness-mgr/-/harness-mgr-2.15.0.tgz');
  assert.equal(valid.expectedSha512.length, 64);

  assert.throws(() => validateRegistryMetadata({ name: 'other-pkg', version: '1.0.0', dist: { tarball: valid.tarballUrl, integrity: digest } }), /Unexpected package name/);
  assert.throws(() => validateRegistryMetadata({ name: 'harness-mgr', version: '2.15.0', dependencies: { chalk: '^5.0.0' }, dist: { tarball: valid.tarballUrl, integrity: digest } }), /unexpected runtime dependencies/);
  assert.throws(() => validateRegistryMetadata({ name: 'harness-mgr', version: '2.15.0', dist: { tarball: 'https://evil.example/harness-mgr/-/harness-mgr-2.15.0.tgz', integrity: digest } }), /Disallowed tarball URL/);
  assert.throws(() => validateRegistryMetadata({ name: 'harness-mgr', version: '2.15.0', dist: { tarball: 'https://registry.npmjs.org/harness-mgr/-/harness-mgr-2.15.0.tgz?foo=1', integrity: digest } }), /Disallowed tarball URL/);
  assert.throws(() => validateRegistryMetadata({ name: 'harness-mgr', version: '2.15.0', dist: { tarball: valid.tarballUrl, integrity: 'sha256-deadbeef' } }), /invalid sha512/);
});

test('#1056 verifyTarballSha512 accepts exact match and rejects tampered bytes', () => {
  const bytes = Buffer.from('tarball-payload');
  const expected = crypto.createHash('sha512').update(bytes).digest();
  assert.doesNotThrow(() => verifyTarballSha512(bytes, expected));
  assert.throws(() => verifyTarballSha512(Buffer.from('tarball-payloaD'), expected), /SHA-512 integrity mismatch/);
});

test('#1056 extractVerifiedTarball extracts valid USTAR + PAX archives and rejects symlinks, traversal, and missing bin/hm.js', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-tarball-1056-'));
  t.after(() => rmTemp(root));

  const longRel = `docs/${'nested-segment-'.repeat(7)}guide.md`;
  const tgz = buildTgz([
    { name: 'package/', typeFlag: '5', mode: 0o755 },
    { name: 'package/bin/hm.js', content: '#!/usr/bin/env node\nconsole.log("ok");\n', mode: 0o755 },
    { name: 'package/package.json', content: '{"name":"harness-mgr","version":"2.15.0"}\n', mode: 0o644 },
    { name: 'PaxHeader', typeFlag: 'x', content: buildPaxRecord('path', `package/${longRel}`) },
    { name: 'truncated-name', content: '# Guide\n', mode: 0o644 },
  ]);

  const destDir = path.join(root, 'node_modules', 'harness-mgr');
  const res = extractVerifiedTarball(tgz, destDir);
  assert.equal(res.filesExtracted, 3);
  assert.equal(fs.readFileSync(path.join(destDir, 'bin', 'hm.js'), 'utf8'), '#!/usr/bin/env node\nconsole.log("ok");\n');
  assert.equal(fs.readFileSync(path.join(destDir, ...longRel.split('/')), 'utf8'), '# Guide\n');

  // Symlink rejected
  const symTgz = buildTgz([
    { name: 'package/bin/hm.js', content: 'ok' },
    { name: 'package/link', typeFlag: '2', content: '' },
  ]);
  assert.throws(() => extractVerifiedTarball(symTgz, path.join(root, 'bad-sym')), /Unsupported or unsafe TAR entry type/);

  // Traversal rejected
  const travTgz = buildTgz([
    { name: 'package/bin/hm.js', content: 'ok' },
    { name: 'package/../escape.txt', content: 'evil' },
  ]);
  assert.throws(() => extractVerifiedTarball(travTgz, path.join(root, 'bad-trav')), /Unsafe or traversal segment/);

  // Windows drive-colon segment rejected
  const colonTgz = buildTgz([
    { name: 'package/bin/hm.js', content: 'ok' },
    { name: 'package/D:/escape.txt', content: 'evil' },
  ]);
  assert.throws(() => extractVerifiedTarball(colonTgz, path.join(root, 'bad-colon')), /Unsafe or traversal segment/);

  // Oversized member name rejected linearly before normalization
  const hugePaxTgz = buildTgz([
    { name: 'PaxHeader', typeFlag: 'x', content: buildPaxRecord('path', `package/${'a/'.repeat(2500)}x`) },
    { name: 'truncated', content: 'x' },
  ]);
  assert.throws(() => extractVerifiedTarball(hugePaxTgz, path.join(root, 'bad-huge-path')), /Unsafe TAR member path/);

  // Global PAX extraction-affecting attribute rejected
  const globalPaxTgz = buildTgz([
    { name: 'pax_global_header', typeFlag: 'g', content: buildPaxRecord('size', '4') },
    { name: 'package/bin/hm.js', content: 'ok' },
  ]);
  assert.throws(() => extractVerifiedTarball(globalPaxTgz, path.join(root, 'bad-gpax')), /Unsupported global PAX attribute "size"/);

  // Truncated trailing TAR header rejected
  const validRaw = Buffer.concat([buildTarEntry({ name: 'package/bin/hm.js', content: 'ok' }), Buffer.alloc(100, 1)]);
  assert.throws(() => extractVerifiedTarball(zlib.gzipSync(validRaw), path.join(root, 'bad-trunc')), /Truncated TAR header/);

  // Outside package/ prefix rejected
  const outsideTgz = buildTgz([{ name: 'other/bin/hm.js', content: 'ok' }]);
  assert.throws(() => extractVerifiedTarball(outsideTgz, path.join(root, 'bad-prefix')), /outside package\/ prefix/);

  // Missing bin/hm.js rejected
  const noBinTgz = buildTgz([{ name: 'package/package.json', content: '{}' }]);
  assert.throws(() => extractVerifiedTarball(noBinTgz, path.join(root, 'no-bin')), /missing expected regular file bin\/hm\.js/);

  // Directory named package/bin/hm.js rejected (must be a regular file)
  const dirBinTgz = buildTgz([
    { name: 'package/bin/hm.js/', typeFlag: '5', mode: 0o755 },
    { name: 'package/package.json', content: '{}' },
  ]);
  assert.throws(() => extractVerifiedTarball(dirBinTgz, path.join(root, 'dir-bin')), /missing expected regular file bin\/hm\.js/);

  // Existing destination refused without deleting its contents
  const existingDest = path.join(root, 'already-exists');
  fs.mkdirSync(existingDest, { recursive: true });
  const sentinel = path.join(existingDest, 'keep.txt');
  fs.writeFileSync(sentinel, 'do-not-delete', 'utf8');
  assert.throws(() => extractVerifiedTarball(tgz, existingDest), /already exists/);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'do-not-delete');

  // Legitimate root file starting with two dots (package/..notes) is allowed
  const dotDotPrefixTgz = buildTgz([
    { name: 'package/bin/hm.js', content: 'ok', mode: 0o755 },
    { name: 'package/..notes', content: 'valid-dotdot-name', mode: 0o644 },
  ]);
  const dotDotDest = path.join(root, 'dotdot-ok');
  extractVerifiedTarball(dotDotPrefixTgz, dotDotDest);
  assert.equal(fs.readFileSync(path.join(dotDotDest, '..notes'), 'utf8'), 'valid-dotdot-name');

  // Directory-only flood is bounded by MAX_EXTRACTED_FILES (2000)
  const dirFloodEntries = Array.from({ length: 2005 }, (_, i) => ({
    name: `package/d${i}/`,
    typeFlag: '5',
    mode: 0o755,
  }));
  const dirFloodTgz = buildTgz(dirFloodEntries);
  assert.throws(() => extractVerifiedTarball(dirFloodTgz, path.join(root, 'dir-flood')), /exceeded entry limit/);
});

test('#1056 installPublishedLatest verifies SHA-512 end-to-end and fails closed on mismatch', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-install-1056-'));
  t.after(() => rmTemp(root));

  const tgz = buildTgz([
    { name: 'package/bin/hm.js', content: '#!/usr/bin/env node\n', mode: 0o755 },
    { name: 'package/package.json', content: '{"name":"harness-mgr","version":"2.15.0"}\n', mode: 0o644 },
  ]);
  const sri = sha512Sri(tgz);
  const tarballUrl = 'https://registry.npmjs.org/harness-mgr/-/harness-mgr-2.15.0.tgz';
  const calls = [];

  /** @type {typeof fetch} */
  const okFetch = async (url, init) => {
    calls.push({ url: String(url), redirect: init?.redirect });
    if (String(url).endsWith('/latest')) {
      return new Response(JSON.stringify({
        name: 'harness-mgr',
        version: '2.15.0',
        dependencies: {},
        dist: { tarball: tarballUrl, integrity: sri },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (String(url) === tarballUrl) {
      return new Response(tgz, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const dest = path.join(root, 'prev', 'node_modules', 'harness-mgr');
  const out = await installPublishedLatest({ destDir: dest, fetchImpl: okFetch });
  assert.equal(out.version, '2.15.0');
  assert.equal(out.filesExtracted, 2);
  assert.ok(fs.existsSync(path.join(dest, 'bin', 'hm.js')));
  assert.deepEqual(calls.map((c) => c.redirect), ['error', 'error']);

  // Tampered tarball rejected and destination untouched
  const badDest = path.join(root, 'bad', 'node_modules', 'harness-mgr');
  const badFetch = async (url) => {
    if (String(url).endsWith('/latest')) {
      return new Response(JSON.stringify({
        name: 'harness-mgr',
        version: '2.15.0',
        dist: { tarball: tarballUrl, integrity: sri },
      }), { status: 200 });
    }
    return new Response(Buffer.concat([tgz, Buffer.from('x')]), { status: 200 });
  };
  await assert.rejects(() => installPublishedLatest({ destDir: badDest, fetchImpl: badFetch }), /SHA-512 integrity mismatch/);
  assert.equal(fs.existsSync(badDest), false);
});

test('#1056 nightly-qa.yml uses fetch-published-tarball.mjs without unpinned npm install or adhoc-packages ignore', () => {
  const yml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'nightly-qa.yml'), 'utf8');
  assert.equal(yml.includes('npm install'), false, 'nightly-qa.yml must not invoke unpinned npm install');
  assert.equal(yml.includes('adhoc-packages'), false, 'nightly-qa.yml no longer needs adhoc-packages suppression');
  assert.match(yml, /node scripts\/fetch-published-tarball\.mjs --dest "\$MATRIX_DEST"/);
});
