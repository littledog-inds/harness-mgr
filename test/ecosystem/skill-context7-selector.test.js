// #682: `skill-context7` named an upstream skill that no longer exists, so `skills add` installed nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFailureReasonCollector } from '../../src/cli/install-failure-reason.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const registry = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'registry.json'), 'utf8'));
const skill = registry.skills.find((s) => s.id === 'skill-context7');

test('#682: skill-context7 selects a current upstream skill, not the removed `context7`', () => {
  assert.equal(skill.skillRepo, 'upstash/context7');
  assert.equal(skill.skillSelector, 'find-docs');
  assert.deepEqual(skill.skillIds, ['find-docs']);
});

test('#682: every catalog skill selector appears in its skillIds', () => {
  for (const s of registry.skills) {
    if (!s.skillSelector || !Array.isArray(s.skillIds) || s.skillIds.length === 0) continue;
    assert.ok(s.skillIds.includes(s.skillSelector), `${s.id}: selector ${s.skillSelector} not in skillIds`);
  }
});

// Opt in with HM_LIVE_UPSTREAM=1: checks that the selector still names a skill folder upstream.
test('#682: live upstream skill folder exists', { skip: process.env.HM_LIVE_UPSTREAM !== '1' }, async () => {
  assert.equal(skill.skillRepo, 'upstash/context7');
  assert.equal(skill.skillSelector, 'find-docs');
  const url = 'https://raw.githubusercontent.com/upstash/context7/HEAD/skills/find-docs/SKILL.md';
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  assert.equal(res.status, 200, `${url} returned ${res.status}`);
});

test('#682: failure reason keeps only the code, never the text around it', () => {
  const c = createFailureReasonCollector();
  c.push('Found 4 skills', { final: true });
  c.push('some stderr noise', { final: true });
  c.push('[SKILLS_NO_MATCHING_SKILLS] No matching skills found for: context7', { final: true });
  assert.equal(c.reason(), '[SKILLS_NO_MATCHING_SKILLS]');
  assert.equal(createFailureReasonCollector().reason(), '');
});

test('#682: a credential echoed on a coded line is not reported', () => {
  const c = createFailureReasonCollector();
  c.push('[AUTH_FAILED] retry with --password hunter2-not-real --token abc', { final: true });
  assert.equal(c.reason(), '[AUTH_FAILED]');
  assert.ok(!c.reason().includes('hunter2'));
});

test('#682: an unterminated last line is read from its preview, and a final line replaces it', () => {
  const c = createFailureReasonCollector();
  c.push('[SKILLS_NO_MATCHING_SKILLS] no matches', { final: false, stream: 'stderr' });
  assert.equal(c.reason(), '[SKILLS_NO_MATCHING_SKILLS]');
  const d = createFailureReasonCollector();
  d.push('[PARTIAL_CODE', { final: false, stream: 'stdout' });
  d.push('[OTHER_CODE] done', { final: true, stream: 'stdout' });
  assert.equal(d.reason(), '[OTHER_CODE]');
});

test('#682: free-form stderr, including secret blocks, is never collected', () => {
  const c = createFailureReasonCollector();
  c.push('token: |', { final: true });
  c.push('  SECRETVALUExxxx', { final: true });
  assert.equal(c.reason(), '');
});

test('#682: log levels and redaction markers are not error codes', () => {
  const c = createFailureReasonCollector();
  c.push('[INFO] starting', { final: true });
  c.push('[REDACTED]', { final: true });
  assert.equal(c.reason(), '');
});

test('#682: codes are deduplicated and capped, newest kept', () => {
  const c = createFailureReasonCollector();
  for (let i = 0; i < 10; i++) c.push(`[E_${i}] x`, { final: true });
  c.push('[E_9] again', { final: true });
  const r = c.reason();
  assert.equal(r, '[E_6] [E_7] [E_8] [E_9]');
});

test('#682: hm install --json reports why the installer failed', async () => {
  const { runInstallWithPrerequisiteCheck } = await import('../../src/cli/packages.js');
  const target = { ...skill, kind: 'skill', discoverKind: 'skill', name: skill.name, defaultInstall: { label: 'skills add' } };
  const out = [];
  const origLog = console.log;
  const origExit = process.exitCode;
  console.log = (...a) => out.push(a.join(' '));
  try {
    await runInstallWithPrerequisiteCheck(
      target,
      { flags: new Set(['--json']), jsonMode: true, noInput: true, signal: null },
      {
        detectMissingInstallPrerequisite: () => null,
        resolveInstalledPrerequisiteTarget: () => null,
        verifyInstall: false,
        skillDrift: { scanSkills: () => [], loadConfig: () => ({ autoSyncSkills: false, pinnedSkillOverrides: {} }) },
        installDiscoverHarness: async (_t, onLine) => {
          onLine('[SKILLS_NO_MATCHING_SKILLS] No matching skills found for: context7', false);
          return { ok: false, code: 1 };
        },
      }
    );
  } finally {
    console.log = origLog;
    process.exitCode = origExit;
  }
  const json = JSON.parse(out.join('\n'));
  assert.equal(json.ok, false);
  assert.match(json.error, /^Install failed \(exit code 1\): \[SKILLS_NO_MATCHING_SKILLS\]$/);
});
