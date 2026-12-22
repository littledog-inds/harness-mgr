import path from 'node:path';
import fs from 'node:fs';
import { readRegularFileNoFollowSafe } from '../../src/fs-safe.js';
import { DEFAULT_REPO, DEFAULT_ASSIGNEE, runGh, failureFingerprint, findOpenIssues, planFiling } from './bug-filer.mjs';
import { capture, keyScopes, mainHits, modalHits, modes, surfaces } from './interface-ledger.mjs';

const platforms = new Map([['ubuntu-latest','linux'], ['windows-latest','windows'], ['macos-latest','macos'], ['wsl','wsl']]);
const assertions = new Set(['outcome','progress','layout','restoration','exit','timeout','exception']);
const elements = new Set(['open','Escape','restore','quit','review','apply','cancel','diff','fix','rollback',
  'create','explore','restore-file','filter','install-dry-run','handoff-guidance','clipboard','overlays-diagnostics-preferences-backups']);
for (const keys of keyScopes().values()) for (const key of keys) elements.add('key-' + key);
function isElement(element) {
  if (elements.has(element)) return true;
  if (typeof element !== 'string' || element.length > 48) return false;
  const match = /^([a-zA-Z]+)-\d{1,3}(?:-yes|-no)?$/.exec(element);
  return match && (mainHits.has(match[1]) || modalHits.has(match[1]));
}

// Artifacts cross a permissions boundary. Never interpolate a supplied path,
// command, branch, title or arbitrary diagnostic in a public issue.
export function evidence(row, runner, sha, frame) {
  if (row.status !== 'confirmed' || row.environment) return null;
  const platform = platforms.get(runner);
  const { surface, element, assertion, mode } = row;
  const smoke = surface === 'smoke-journeys';
  if (!platform || !/^[a-f0-9]{40}$/.test(sha) || !assertions.has(assertion) ||
      !isElement(element) ||
      !(smoke ? mode === '140x42-color' : modes.includes(mode) && surfaces.some(s => s.id === surface))) {
    throw new Error('Invalid interface evidence');
  }
  const id = [surface, element, assertion].join('::');
  const { family, fingerprint } = failureFingerprint({ id, platform: platform + '-' + sha });
  const replay = smoke ? 'node scripts/smoke-remote.mjs --sandbox' :
    'node scripts/qa-interface-sweep.mjs --only ' + surface + ' --mode ' + mode;
  const snippet = capture(String(frame || '').slice(0, 8192)).split('\n').filter(s => /[a-z]/i.test(s)).slice(0, 6).join('\n');
  const body = [
    'Interface QA reproduced this failure in two fresh sandboxes.',
    '', 'Platform: ' + platform + ' (' + mode + ')', 'Commit: ' + sha, 'Failed check: ' + id,
    '', 'Replay', '```sh', replay, '```', '', 'Screen (filtered)', '```text', snippet || '[no visible labels]', '```',
    '<!-- hm-chaos-family: ' + family + ' -->', '<!-- hm-chaos-fingerprint: ' + fingerprint + ' -->',
  ].join('\n');
  return { family, fingerprint, platform, body, title: 'Interactive QA: ' + id,
    labels: ['type: bug','area: tui','area: ' + platform, ...(assertion === 'layout'
      ? ['priority: P2','effort: S'] : ['priority: P1','effort: M'])] };
}

export async function fileConfirmed(records, gh = runGh) {
  const unique = [...new Map(records.filter(Boolean).map(f => [f.fingerprint, f])).values()];
  if (!unique.length) return;
  const repo = DEFAULT_REPO;
  const open = await findOpenIssues(unique.map(f => f.family), { repo, gh });
  const plan = planFiling(unique, open);
  async function api(route, data) {
    const r = await gh(['api', 'repos/' + repo + '/' + route, ...(data ? ['--method','POST','--input','-'] : [])],
      { input: data ? JSON.stringify(data) : null });
    if (r.code !== 0) throw new Error('Interface filing failed: ' + route);
    return JSON.parse(r.stdout);
  }
  async function pages(route) {
    const items = [];
    for (let page = 1; ; page++) {
      const batch = await api(route + '&page=' + page);
      if (!Array.isArray(batch)) throw new Error('Invalid GitHub list');
      items.push(...batch);
      if (batch.length < 100) return items;
    }
  }
  if (plan.create.length) {
    const milestones = await pages('milestones?state=open&per_page=100');
    const active = milestones.find(m => m.title === 'v3.2.0') ??
      milestones.filter(m => /^v\d+\.\d+\.\d+$/.test(m.title)).sort((a,b) => a.title.localeCompare(b.title, 'en', { numeric: true }))[0];
    if (!active?.number) throw new Error('No active release milestone');
    const labels = await pages('labels?per_page=100');
    if (plan.create.some(f => unique.some(u => u.family === f.family && u.platform === 'linux')) && !labels.some(l => l.name === 'area: linux')) {
      await api('labels', { name: 'area: linux', color: '1d76db' });
    }
    for (const f of plan.create) {
      const group = unique.filter(other => other.family === f.family);
      await api('issues', { title: f.title, body: group.map(x => x.body).join('\n\n'),
        type: 'Bug', milestone: active.number, assignees: [DEFAULT_ASSIGNEE],
        labels: [...new Set(group.flatMap(x => x.labels))] });
    }
  }
  for (const { number, failure } of plan.comment) await api('issues/' + number + '/comments', { body: failure.body });
}

function read(dir, file) {
  const result = readRegularFileNoFollowSafe(path.join(dir, file), { maxBytes: 32 << 20 });
  if (!result.raw || result.truncated) throw new Error('Incomplete QA report');
  return JSON.parse(result.raw);
}

if (import.meta.main) {
  const records = [];
  const artifacts = fs.readdirSync('reports', { withFileTypes: true });
  for (const runner of platforms.keys()) {
    for (const mode of modes) {
      const name = 'interface-' + runner + '-' + mode;
      const artifact = artifacts.find(d => d.name === name);
      if (!artifact) continue;
      if (!artifact.isDirectory()) throw new Error('Invalid artifact');
      const root = path.join('reports', name);
      const entries = fs.readdirSync(root, { withFileTypes: true });
      const dir = entries.length === 1 && entries[0].isDirectory() && /^interface-qa-[a-z0-9]{6}$/i.test(entries[0].name)
        ? path.join(root, entries[0].name) : root;
      const frames = read(dir, 'screens.json');
      for (const row of read(dir, 'coverage-ledger.json')) {
        records.push(evidence(row, runner, process.env.GITHUB_SHA, frames[[row.surface,row.mode,row.element].join('/')]));
      }
    }
  }
  await fileConfirmed(records);
}
