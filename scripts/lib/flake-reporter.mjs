// node:test reporter for the nightly flake detector. Never forward test stdout or stderr.
import path from 'node:path';
import { redactForIssue } from './bug-filer.mjs';

function summary(value) {
  return redactForIssue(value, { max: 512 }).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ').trim();
}

// Keep project-relative directories to distinguish equal basenames, without exposing host paths.
function fileLabel(file) {
  if (!file) return '';
  const relative = path.relative(process.cwd(), file);
  const external = relative === '..' || relative.startsWith(`..${path.sep}`) || path.win32.isAbsolute(relative);
  return summary(external ? path.win32.basename(file) : relative.replaceAll('\\', '/'));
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
    const name = file && data.name === data.file ? file : summary(data.name) || '(unnamed test)';
    if (type === 'test:start') {
      parents.push(name);
      continue;
    }
    const { error, duration_ms } = data.details ?? {};
    yield JSON.stringify({
      type: data.skip ? 'skip' : data.todo ? 'todo' : type.slice(5),
      file, name, nesting, parents,
      duration_ms: duration_ms ?? null,
      error: error ? summary(error.message || error.cause?.message || error.failureType) : null,
      aggregate: error?.failureType === 'subtestsFailed',
    }) + '\n';
  }
}
