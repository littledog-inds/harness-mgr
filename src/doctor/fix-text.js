// Shared transaction for narrowly scoped Doctor edits. Keep file contents and
// validators out of the public preview and the CLI / MCP result objects.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isRemoteOrWslUncPath } from '../ecosystem/shared.js';
import { createdFileId } from '../backup-created-file.js';
import { replaceExisting } from './replace-existing.js';
import { writeFileAtomic } from '../fs-safe.js';
import { redactDoctorText } from '../doctor-tier3.js';
import { resolveDoctorSubruleId } from '../doctor-guidance.js';

const transactions = new WeakMap();
const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function readTarget(spec, io) {
  if (!path.isAbsolute(spec.path) || !path.isAbsolute(spec.root) || fs.lstatSync(spec.root).isSymbolicLink()) {
    throw new Error('Invalid or symlinked edit root');
  }
  const dir = path.dirname(spec.path);
  const missingParent = spec.createParent && path.dirname(dir) === spec.root && !fs.lstatSync(dir, { throwIfNoEntry: false });
  const parent = io.verifyNoSymlinkedAncestors(spec.root, missingParent ? spec.root : dir);
  if (!parent.ok) throw new Error(parent.error);
  const st = fs.lstatSync(spec.path, { throwIfNoEntry: false });
  if (!st && (spec.allowMissing || spec.requireMissing)) return null;
  if (!st?.isFile()) throw new Error('Expected a regular file at the edit target');
  const read = io.readFileSingleFd(spec.path, io.maxBytes);
  if (!read.ok) throw new Error(read.error);
  const text = read.buf.toString('utf8');
  if (read.buf.includes(0) || !Buffer.from(text).equals(read.buf)) throw new Error('Expected UTF-8 text');
  return { text, hash: read.sha256, ino: read.stat.ino, dev: read.stat.dev };
}

function checkConditions(specs) {
  if (specs.some((spec) => spec.validate && !spec.validate())) {
    throw new Error('The finding changed since the scan. Run Doctor again.');
  }
}

function makePlan(item, specs, opts, io) {
  const spec = specs[0];
  const summary = specs.map((s) => s.summary).join('\n');
  const ruleId = resolveDoctorSubruleId(item) || item.kind;
  const base = { kind: item.kind, key: item.key, ruleId, title: item.title, targetPath: spec.path,
    fixTier: 'confirm-with-diff', summary };
  try {
    if (isRemoteOrWslUncPath(spec.root) || isRemoteOrWslUncPath(spec.path)) {
      throw new Error('Doctor can only edit local files.');
    }
    const physicalRoot = fs.realpathSync(spec.root);
    const before = readTarget(spec, io);
    if (spec.requireMissing && before) return { ...base, ok: true, status: 'noop', reason: 'File already exists' };
    checkConditions(specs);
    let after = before?.text ?? '';
    for (const s of specs) {
      const next = s.transform(after, { combined: specs.length > 1, beforeText: before?.text ?? '' });
      if (typeof next === 'string') after = next;
    }
    if (after === (before?.text ?? '')) return { ...base, ok: true, status: 'noop', reason: 'No edit needed' };
    const projections = [...new Set(specs.map((s) => s.previewText).filter(Boolean))];
    if (!projections.length) projections.push((text) => text);
    let truncated = false;
    const diffs = projections.map((project) => {
      const diff = io.buildRedactedUnifiedDiff(project(before?.text ?? ''), project(after), { filePath: spec.path });
      if (diff.truncated) truncated = true;
      return redactDoctorText(diff.diffText, opts);
    });
    const plan = { ...base, ok: true, status: 'planned', diffText: [...new Set(diffs)].join('\n'),
      previewLines: [summary] };
    transactions.set(plan, { item, specs, before, after, physicalRoot, truncated });
    return plan;
  } catch (err) {
    return { ...base, ok: false, status: 'failed', error: redactDoctorText(err.message, opts) };
  }
}

export function planText(item, opts, spec, io) {
  return makePlan(item, [spec], opts, io);
}

// Hook and ignore findings often share a file. Show the actual combined
// change once so a bulk apply never tries to use a second stale preview.
export function combineTextPlans(plans, opts, io) {
  const groups = new Map();
  for (const plan of plans) {
    if (!transactions.has(plan)) continue;
    const group = groups.get(plan.targetPath) || [];
    if (plan.kind === 'hook-duplicate') group.unshift(plan);
    else group.push(plan);
    groups.set(plan.targetPath, group);
  }
  const result = [];
  for (const plan of plans) {
    const group = groups.get(plan.targetPath);
    if (!transactions.has(plan) || group.length === 1) result.push(plan);
    else if (plan === group[0]) {
      const tx = transactions.get(plan);
      const combinedPlan = /** @type {any} */ (makePlan(tx.item, group.flatMap((p) => transactions.get(p).specs), opts, io));
      combinedPlan.combinedRules = group.map((p) => ({ kind: p.kind, key: p.key, ruleId: p.ruleId || p.kind }));
      const serverNames = [
        ...new Set(group.flatMap((p) => (Array.isArray(p.serverNames) ? p.serverNames : p.serverName ? [p.serverName] : []))),
      ];
      if (serverNames.length > 0) {
        combinedPlan.serverNames = serverNames;
        combinedPlan.serverName = serverNames[0];
      }
      if (group.some((p) => p.workspaceScoped)) combinedPlan.workspaceScoped = true;
      const projectRoot = group.find((p) => typeof p.projectRoot === 'string' && p.projectRoot)?.projectRoot;
      if (projectRoot) combinedPlan.projectRoot = projectRoot;
      result.push(combinedPlan);
    }
  }
  return result;
}

export const isTextPlan = (plan) => transactions.has(plan);

// Bind approval to the actual transaction, including bytes hidden by redaction.
export function textPlanIdentity(plan) {
  const { before, after, physicalRoot, specs, truncated } = transactions.get(plan);
  return {
    physicalRoot, truncated, path: specs[0].path, before: before?.hash ?? null, dev: before?.dev, ino: before?.ino,
    after: digest(after), sources: specs.map(({ sourcePath, sourceHash }) => [sourcePath, sourceHash]),
  };
}

/**
 * @feature config-writes
 * @boundary Rechecks the source and target around a verified backup before atomically publishing a 0600 Doctor edit.
 */
export async function applyText(plan, opts, io) {
  const { specs, before, after, physicalRoot } = transactions.get(plan);
  const spec = specs[0];
  const verify = () => {
    opts.signal?.throwIfAborted();
    opts.checkApproval?.();
    if (fs.realpathSync(spec.root) !== physicalRoot) throw new Error('The edit root moved since preview.');
    checkConditions(specs);
    const now = readTarget(spec, io);
    if (now?.hash !== before?.hash || now?.ino !== before?.ino || now?.dev !== before?.dev) {
      throw new Error('Edit target changed since preview. Run Doctor again.');
    }
  };
  if (opts.dryRun) return plan;
  let backupId = null;
  try {
    verify();
    const backup = await io.invokeBackupStrict('doctor-fix-' + plan.kind, [spec.path], {
      ...opts, extraAllowedRoots: io.mergeExtraAllowedRoots(opts.extraAllowedRoots, spec.root),
      fileTargets: [spec.path], requireComplete: true,
      ...(before ? {} : { expectedCreation: { path: spec.path, hash: digest(after) } }),
    });
    if (!backup.ok) throw new Error(backup.error);
    backupId = backup.backupId;
    // An intervening writer can change the target during the backup and then
    // restore its original bytes. The snapshot itself must match the preview.
    if (Array.isArray(backup.snapshot?.entries)) {
      const saved = backup.snapshot.entries.find((entry) => entry.path === spec.path);
      if (before ? saved?.kind !== 'file' || saved.sha256 !== before.hash
          : saved?.kind !== 'absent' || saved.createdSha256 !== digest(after)) {
        throw new Error('Backup contents differ from the preview. Run Doctor again.');
      }
    }
    verify();
    const dir = path.dirname(spec.path);
    if (spec.createParent && path.dirname(dir) === spec.root && !fs.lstatSync(dir, { throwIfNoEntry: false })) {
      fs.mkdirSync(dir, { mode: 0o700 });
    }
    if (before) {
      writeFileAtomic(spec.path, after, {
        mode: 0o600, mkdir: false, beforePublish: verify,
        publishStaged: (temp) => {
          const staged = fs.statSync(temp);
          const matches = (file, stat, hash) => {
            const read = io.readFileSingleFd(file, io.maxBytes);
            return read.ok && read.stat.dev === stat.dev && read.stat.ino === stat.ino && read.sha256 === hash;
          };
          const newHash = digest(after);
          replaceExisting(temp, spec.path, (file) => matches(file, before, before.hash),
            (file) => matches(file, staged, newHash));
        },
      });
    } else {
      const { publishDoctorCreation } = await import('../backup.js');
      const result = await publishDoctorCreation(backupId, spec.path, digest(after), () => {
        let fileId;
        writeFileAtomic(spec.path, after, {
          mode: 0o600, mkdir: false, beforePublish: verify,
          publishStaged: (temp) => {
            fileId = createdFileId(fs.lstatSync(temp));
            fs.linkSync(temp, spec.path);
          },
        });
        return fileId;
      }, opts);
      if (!result.ok) throw new Error(result.error);
    }
    const afterHash = digest(after);
    const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
    return {
      ...plan,
      ok: true,
      status: 'applied',
      backupId,
      ...(spec.root ? { extraAllowedRoots: [spec.root] } : {}),
      ...(before?.hash ? { beforeSha256: before.hash } : {}),
      afterSha256: afterHash,
      afterSha256ByPath: { [path.resolve(spec.path)]: afterHash },
      ...(platform !== 'win32' ? { afterModeByPath: { [path.resolve(spec.path)]: 0o600 } } : {}),
      message: plan.summary,
    };
  } catch (err) {
    return { ...plan, ok: false, status: 'failed', backupId, error: redactDoctorText(err.message, opts) };
  }
}
