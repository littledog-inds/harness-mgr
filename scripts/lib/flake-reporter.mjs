// node:test reporter for the nightly flake detector. Never forward test stdout or stderr.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { redactForIssue } from './bug-filer.mjs';

const MAX_LABEL = 512;
const REDACTION_CHUNK = 64 * 1024; // Input limit of redactForIssue.

function summary(value, max = MAX_LABEL) {
  return redactForIssue(value, { max }).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ');
}

// Prefer a word boundary. Check nearby context with the existing redactor so a
// credential prefix and value stay together even when the limit falls between them.
function nameChunk(text, start) {
  const chunk = text.slice(start, start + REDACTION_CHUNK);
  if (start + chunk.length === text.length) return chunk;
  const middle = REDACTION_CHUNK / 2;
  const offset = chunk.slice(middle).search(/\s/);
  if (offset < 0) return chunk;
  const end = start + middle + offset + 1;
  const left = text.slice(end - 1024, end);
  const right = text.slice(end, end + 1024);
  if (summary(left, Infinity) + summary(right, Infinity) !== summary(left + right, Infinity)) {
    const prefix = chunk.slice(0, middle + offset).trimEnd();
    for (let i = prefix.length - 1; i >= 0; i--) {
      if (/\s/.test(prefix[i])) return chunk.slice(0, i + 1);
    }
    return chunk;
  }
  return text.slice(start, end);
}

// Keep the label bounded without merging tests whose names share a long prefix.
function identity(value) {
  // Hash only redacted text. Temporary paths and credentials can change between runs.
  const text = String(value ?? '').trim();
  if (text.length <= MAX_LABEL) return summary(text);
  const hash = createHash('sha256');
  let label = '';
  for (let i = 0; i < text.length;) {
    const chunk = nameChunk(text, i);
    const clean = summary(chunk, Infinity);
    if (!i) label = clean;
    if (chunk.length === text.length && clean.length <= MAX_LABEL) return clean;
    hash.update(clean, 'utf16le');
    i += chunk.length;
  }
  const suffix = hash.digest('hex').slice(0, 16);
  return `${label.slice(0, MAX_LABEL)}… [${suffix}]`;
}

function hasDirective(value) {
  return value === true || typeof value === 'string';
}

// Keep project-relative directories to distinguish equal basenames, without exposing host paths.
function fileLabel(file) {
  if (!file) return '';
  const relative = path.relative(process.cwd(), file);
  const external = relative === '..' || relative.startsWith(`..${path.sep}`) || path.win32.isAbsolute(relative);
  return identity(external ? path.win32.basename(file) : relative.replaceAll('\\', '/'));
}

export default async function* flakeReporter(source) {
  // Start and result events arrive in report order, even when tests execute concurrently.
  const parents = [];
  for await (const { type, data } of source) {
    const nesting = data.nesting ?? 0;
    if (type === 'test:diagnostic') {
      yield JSON.stringify({ type: 'diagnostic', file: fileLabel(data.file), nesting, message: summary(data.message) }) + '\n';
      continue;
    }
    if (type !== 'test:start' && type !== 'test:pass' && type !== 'test:fail') continue;
    parents.length = Math.min(parents.length, nesting);
    const file = fileLabel(data.file);
    const name = file && data.name === data.file ? file : identity(data.name) || '(unnamed test)';
    if (type === 'test:start') {
      parents.push(name);
      continue;
    }
    const { error, duration_ms } = data.details ?? {};
    yield JSON.stringify({
      type: hasDirective(data.skip) ? 'skip' : hasDirective(data.todo) ? 'todo' : type.slice(5),
      file, name, nesting, parents,
      duration_ms: duration_ms ?? null,
      error: error ? summary(error.message || error.cause?.message || error.failureType) : null,
      aggregate: error?.failureType === 'subtestsFailed',
    }) + '\n';
  }
}
