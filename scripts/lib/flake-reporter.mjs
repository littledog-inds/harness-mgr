// node:test reporter for the nightly flake detector. Never forward test stdout or stderr.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { redactForIssue } from './bug-filer.mjs';

const MAX_LABEL = 512;

function summary(value) {
  return redactForIssue(value, { max: MAX_LABEL }).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ').trim();
}

// Keep the label bounded without merging tests whose names share a long prefix.
function identity(value) {
  const label = summary(value);
  if (!value || value.length <= MAX_LABEL) return label;
  const suffix = createHash('sha256').update(value).digest('hex').slice(0, 16);
  return `${label} [${suffix}]`;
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
