// Contributor tooling only. Run from the repository root, on code you trust to test.
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { buildExternalEnv, resolveExternalTool } from './external-tool.mjs';
import { redactSmokeText } from './lib/smoke-remote-core.mjs';

const MODEL = 'jev-1.14.0';
const MAX_DIFF = 48 * 1024;
const MAX_BODY = 64 * 1024;
const MAX_REQUEST = 96 * 1024;
const REPO = 'littledog-inds/harness-mgr';

// Match headings with plain string operations so long issue text cannot cause regex backtracking.
function isCriteriaHeading(text) {
  const title = text.trim().toLowerCase();
  return title.startsWith('acceptance criteria') && /^[\s:#]*$/u.test(title.slice('acceptance criteria'.length));
}

export function uncheckedCriteria(body) {
  let section = 0;
  let fence = '';
  let current = -1;
  const result = [];
  for (const line of body.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = '';
      continue;
    }
    if (marker) {
      fence = marker[1];
      current = -1;
      continue;
    }
    const heading = /^ {0,3}(#{1,6})\s(.*)$/.exec(line);
    if (heading) {
      if (isCriteriaHeading(heading[2])) section = heading[1].length;
      else if (heading[1].length <= section) section = 0;
      current = -1;
      continue;
    }
    if (!section) continue;
    const task = /^\s*- \[ \]\s(.*)$/.exec(line);
    if (task?.[1].trim()) {
      current = result.push(task[1].trim()) - 1;
    } else if (current >= 0 && /^\s+\S/.test(line) && !/^\s*[-*+]\s/.test(line)) {
      result[current] += ' ' + line.trim();
    } else {
      current = -1;
    }
  }
  return result;
}

function scrub(text, key) {
  const localNames = [key, os.hostname(), process.env.USER, process.env.USERNAME];
  return redactSmokeText(text, { extraTokens: localNames.filter(Boolean) });
}

// Only omit a checklist item when the entire item names checks we actually ran.
// Keep mixed items (for example, "add a regression test and run npm test").
function isCheckOnly(ac) {
  let text = ac.toLowerCase().replaceAll('`', '').trim();
  while (text && '.,;'.includes(text.at(-1) ?? '')) text = text.slice(0, -1).trimEnd();
  const suffix = [' passes', ' pass'].find(end => text.endsWith(end));
  if (suffix) text = text.slice(0, -suffix.length);
  const checks = text.split(/&&|,| and /u).map(check => check.trim()).filter(Boolean)
    .map(check => check.startsWith('run ') ? check.slice(4).trim() : check);
  return checks.length > 0 && checks.every(check =>
    /^(?:npm test|npm run (?:lint|typecheck|man:check|api:check|trust:check|test))$/u.test(check));
}

const skip = (reason) => ({ verdict: 'skip', reason });

export async function evaluate({ issue, body, diff, tests, key, fetchImpl = fetch, timeoutMs = 5000 }) {
  if (!key || !diff.trim() || Buffer.byteLength(diff) > MAX_DIFF || Buffer.byteLength(body) > MAX_BODY) {
    return skip('no key or incomplete context');
  }
  try {
    const criteria = uncheckedCriteria(body);
    const questions = Object.fromEntries(criteria.flatMap((ac, index) => isCheckOnly(ac) ? [] : [[
      'ac' + (index + 1), { type: 'noul', instructions: 'Does the change satisfy this acceptance criterion? ' + scrub(ac, key) },
    ]]));
    if (!Object.keys(questions).length) return skip('no remaining criteria');
    const payload = JSON.stringify({ model: MODEL, state: { diff: scrub(diff, key), tests }, questions });
    if (Buffer.byteLength(payload) > MAX_REQUEST) return skip('request too large');
    const start = performance.now();
    const response = await fetchImpl('https://api.typesafe.ai/v1/systemone', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: payload,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return skip('API unavailable');
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > MAX_BODY) return skip('response too large');
      chunks.push(chunk);
    }
    const { answers, usage } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (Object.keys(answers).length !== Object.keys(questions).length) return skip('incomplete batch');
    const rows = Object.keys(questions).map((ac) => {
      const answer = answers?.[ac];
      if (answer?.type !== 'noul' || !Number.isFinite(answer.noul) || answer.noul < 0 || answer.noul > 1) {
        throw new Error('Invalid answer');
      }
      return { ac, noul: answer.noul };
    });
    const counts = [usage?.input_tokens, usage?.output_tokens];
    if (!counts.every(n => Number.isSafeInteger(n) && n >= 0)) return skip('invalid token usage');
    return {
      issue, verdict: rows.some(row => row.noul < 0.2) ? 'missing' : 'pass',
      criteria: rows, elapsedMs: Math.round(performance.now() - start), tokens: counts[0] + counts[1],
    };
  } catch {
    return skip('API or evidence unavailable');
  }
}

const CHECKS = [
  ['lint', 'scripts/lint.mjs'], ['typecheck', 'scripts/typecheck.mjs', '--require-tsc'],
  ['man:check', 'scripts/generate-man.mjs', '--check'],
  ['api:check (types)', 'scripts/generate-api-types.mjs', '--check'],
  ['api:check (docs)', 'scripts/generate-api-docs.mjs', '--check'],
  ['trust:check', 'scripts/generate-trust-index.mjs', '--check'],
  ['tests (includes docs-sync)', '--test'],
];

function childOptions() {
  const env = buildExternalEnv(process.cwd());
  for (const name of Object.keys(env)) {
    if (name.toUpperCase() === 'TYPESAFE_API_KEY') delete env[name];
  }
  return { env, encoding: 'utf8', shell: false, windowsHide: true };
}

function runTool(name, args, opts = {}) {
  const bin = resolveExternalTool(name, process.cwd()).path;
  if (!bin) throw new Error('Missing tool');
  return spawnSync(bin, args, { ...childOptions(), timeout: 8000, maxBuffer: MAX_BODY, ...opts });
}

function capture(name, args, maxBuffer = MAX_BODY) {
  const result = runTool(name, args, { maxBuffer });
  if (result.error || result.status !== 0) throw new Error('Evidence unavailable');
  return result.stdout;
}

export function collectDiff(base, git = (...args) => capture('git', args, MAX_DIFF)) {
  const scope = ['--cached'];
  if (base) {
    const oid = git('rev-parse', '--verify', '--end-of-options', base + '^{commit}').trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) throw new Error('Invalid revision');
    scope.splice(0, 1, oid + '...HEAD');
  }
  return git('diff', '--no-ext-diff', '--no-textconv', '--no-color', ...scope, '--');
}

async function assess(issue, base, tests) {
  try {
    const key = process.env.TYPESAFE_API_KEY;
    if (!key) return skip('no API key');
    // The test summary describes the working tree. Discard it if tracked files differ.
    const clean = runTool('git', ['diff', '--no-ext-diff', '--no-textconv', '--quiet', ...(base ? ['HEAD'] : []), '--']);
    if (clean.status !== 0) return skip('test worktree differs from review scope');
    const diff = collectDiff(base);
    const body = capture('gh', ['issue', 'view', issue, '--repo', REPO, '--json', 'body', '--jq', '.body']);
    // Include deleted lines and diff context in the secret scan before external disclosure.
    const scanned = runTool('gitleaks', ['stdin', '--redact', '--no-banner', '--ignore-gitleaks-allow'], {
      input: [diff, ...uncheckedCriteria(body)].join('\n'), stdio: ['pipe', 'ignore', 'ignore'],
    });
    if (scanned.status !== 0 || scanned.error) return skip('diff did not clear secret scan');
    return await evaluate({ issue, body, diff, tests, key });
  } catch {
    return skip('evidence unavailable');
  }
}

export async function preflight({ issue, base, commit }, {
  check = (args) => spawnSync(process.execPath, args, { ...childOptions(), stdio: 'inherit' }).status,
  assessChange = assess, log = console.log, warn = console.error,
  commitStaged = () => runTool('git', ['commit'], { stdio: 'inherit', timeout: 0 }).status,
} = {}) {
  if (!/^[1-9][0-9]{0,9}$/.test(issue) || (commit && base)) {
    warn('Usage: node scripts/ac-preflight-jev.mjs --issue NUMBER [--base REF | --commit]');
    return 2;
  }
  const tests = [];
  for (const [name, ...args] of CHECKS) {
    if (check(args) !== 0) {
      warn('Failed deterministic check: ' + name);
      return 1;
    }
    tests.push(name + ' passed');
  }
  const result = await assessChange(issue, base, tests);
  log(JSON.stringify({ issue, ...result }));
  if (result.verdict === 'missing') {
    warn('Check issue #' + issue + ': ' + result.criteria.filter(row => row.noul < 0.2).map(row => row.ac).join(', '));
    return 1;
  }
  return commit ? commitStaged() ?? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: {
      issue: { type: 'string' }, base: { type: 'string' }, commit: { type: 'boolean' },
    } });
    process.exitCode = await preflight(values);
  } catch {
    console.error('Could not run AC preflight. Use --issue NUMBER [--base REF | --commit].');
    process.exitCode = 2;
  }
}
