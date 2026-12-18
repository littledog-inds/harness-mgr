import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { writeFileAtomic } from '../fs-safe.js';
import { sanitizeText, stripAnsi } from '../text.js';
import {
  formatUnpinnedApprovalError,
  isUnpinnableSpecStatus,
  formatSpecVerifyError,
} from '../npm-lockfile-verify.js';
import { formatRedactedCommandForLog, createStreamLineParser } from './shell.js';
import {
  UNSAFE_PREFIX_CONTROL_RE,
  isSafeNpmPackageSpec,
  parseNpmPackageSpecParts,
  evaluateNpmAllowScriptsPolicy,
  hasPinnedAllowScriptsEntry,
  extractApprovedPinnedVersions,
  readJsonRegularBounded,
  findExistingNpmrcAllowScripts,
  readPrefixLockfileBounded,
  inspectInstalledAndLockfileSpec,
} from './npm-scripts-policy.js';
import { runStreamingCommand } from './runner.js';

const UTILITIES_MOD_URL = new URL('../utilities.js', import.meta.url);
const NPM_NOTHING_TO_APPROVE_RE = /\bnothing to approve\b|\ballowScripts unchanged\b/i;

/** @type {Map<string, Promise<void>>} */
const npmApprovalQueues = new Map();

function runSpawnFnCommand(spawnFn, cmd, args, { cwd, env, onLine, signal }) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      onLine('Cancelled before start.', true, { replace: false, stream: 'meta', final: true });
      resolve({ ok: false, cancelled: true, code: -1 });
      return;
    }
    onLine(formatRedactedCommandForLog(cmd, args), false, {
      replace: false,
      stream: 'meta',
      final: true,
      isCommandEcho: true,
    });
    let spawned;
    try {
      spawned = spawnFn(cmd, args, {
        cwd,
        ...(env ? { env } : {}),
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      const msg = err?.message || String(err);
      onLine(`Error starting command: ${msg}`, true, { replace: false, stream: 'meta', final: true });
      resolve({ ok: false, cancelled: false, code: -1, error: msg });
      return;
    }

    if (spawned && typeof spawned.then === 'function') {
      spawned.then(
        (res) => resolve(res && typeof res === 'object' ? res : { ok: Boolean(res), cancelled: false, code: res ? 0 : 1 }),
        (err) => {
          const msg = err?.message || String(err);
          onLine(`Error starting command: ${msg}`, true, { replace: false, stream: 'meta', final: true });
          resolve({ ok: false, cancelled: false, code: -1, error: msg });
        }
      );
      return;
    }

    if (!spawned || typeof spawned.on !== 'function') {
      resolve(
        spawned && typeof spawned === 'object'
          ? spawned
          : { ok: false, cancelled: false, code: -1, error: 'Invalid spawn result' }
      );
      return;
    }

    let settled = false;
    let cancelled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = () => {
      if (settled) return;
      cancelled = true;
      try { spawned.kill?.('SIGTERM'); } catch { /* best-effort: the child may have exited already */ }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const handleChunk = createStreamLineParser(onLine);
    spawned.stdout?.on('data', (d) => handleChunk(d, false));
    spawned.stderr?.on('data', (d) => handleChunk(d, true));
    spawned.on('error', (err) => {
      const msg = err?.message || String(err);
      onLine(`Error starting command: ${msg}`, true, { replace: false, stream: 'meta', final: true });
      finish({ ok: false, cancelled, code: -1, error: msg });
    });
    spawned.on('close', (code, exitSignal) => {
      if (cancelled) {
        finish({ ok: false, cancelled: true, code: typeof code === 'number' ? code : null, signal: exitSignal || null });
      } else {
        finish({
          ok: code === 0 && !exitSignal,
          cancelled: false,
          code: typeof code === 'number' ? code : null,
          signal: exitSignal || null,
        });
      }
    });
  });
}

function stripAllowScriptsField(pkgObj) {
  if (!pkgObj || typeof pkgObj !== 'object' || Array.isArray(pkgObj)) return {};
  const clone = { ...pkgObj };
  delete clone.allowScripts;
  return clone;
}

function doesAllowScriptsKeyMatchPkg(key, pkgName) {
  return key === pkgName || key.startsWith(`${pkgName}@`);
}

function isAllowedPolicyKeyForReviewedSpecs(key, rawVal, beforeAllowScripts, allowedVersionsByPkg) {
  if (Object.prototype.hasOwnProperty.call(beforeAllowScripts, key) && beforeAllowScripts[key] === rawVal) {
    return true;
  }
  if (rawVal !== true) return false;
  const parsed = parseNpmPackageSpecParts(key);
  if (!parsed.version || !allowedVersionsByPkg.has(parsed.pkgName)) return false;
  const allowedVersions = allowedVersionsByPkg.get(parsed.pkgName);
  const parts = parsed.version.split('||').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return false;
  return parts.every((part) => part !== '*' && allowedVersions.has(part));
}

function restorePriorPackageJsonPolicy(pkgJsonPath, beforePkgRes, afterPkgRes, revertPkgNames = [], extraRevertKeys = []) {
  if (!beforePkgRes?.ok || !beforePkgRes.rawBuf) {
    return { restored: false, reason: 'no-snapshot' };
  }
  if (!afterPkgRes?.ok || !afterPkgRes.rawBuf) return { restored: false, reason: 'concurrent-unreadable' };
  // Preserve group/other access only when both observed manifests allowed it.
  const mode = (Number(beforePkgRes.mode) & Number(afterPkgRes.mode) & 0o777) || 0o600;
  const expectedHash = crypto.createHash('sha256').update(afterPkgRes.rawBuf).digest('hex');
  const beforeAllow =
    beforePkgRes.json?.allowScripts &&
    typeof beforePkgRes.json.allowScripts === 'object' &&
    !Array.isArray(beforePkgRes.json.allowScripts)
      ? beforePkgRes.json.allowScripts
      : {};
  const afterAllow =
    afterPkgRes?.ok &&
    afterPkgRes.json?.allowScripts &&
    typeof afterPkgRes.json.allowScripts === 'object' &&
    !Array.isArray(afterPkgRes.json.allowScripts)
      ? afterPkgRes.json.allowScripts
      : null;
  const extraSet = new Set(extraRevertKeys);
  const isRevertTargetKey = (k) =>
    extraSet.has(k) || revertPkgNames.some((pkgName) => doesAllowScriptsKeyMatchPkg(k, pkgName));

  try {
    const beforeRest = JSON.stringify(stripAllowScriptsField(beforePkgRes.json));
    const afterRest = afterPkgRes?.ok ? JSON.stringify(stripAllowScriptsField(afterPkgRes.json)) : null;

    let hasUnrelatedAllowScriptsEdit = false;
    if (afterAllow) {
      const allKeys = new Set([...Object.keys(beforeAllow), ...Object.keys(afterAllow)]);
      for (const k of allKeys) {
        if (isRevertTargetKey(k)) continue;
        const hadBefore = Object.prototype.hasOwnProperty.call(beforeAllow, k);
        const hadAfter = Object.prototype.hasOwnProperty.call(afterAllow, k);
        if (hadBefore !== hadAfter || beforeAllow[k] !== afterAllow[k]) {
          hasUnrelatedAllowScriptsEdit = true;
          break;
        }
      }
    }

    if (afterRest !== null && beforeRest === afterRest && !hasUnrelatedAllowScriptsEdit) {
      writeFileAtomic(pkgJsonPath, beforePkgRes.rawBuf, { mode, mkdir: false, expectedHash });
      return { restored: true, mode: 'exact' };
    }
    if (afterPkgRes?.ok && afterPkgRes.json && typeof afterPkgRes.json === 'object') {
      const merged = { ...afterPkgRes.json };
      const nextAllow = afterAllow ? { ...afterAllow } : {};
      for (const k of Object.keys(nextAllow)) {
        if (!isRevertTargetKey(k)) continue;
        if (Object.prototype.hasOwnProperty.call(beforeAllow, k)) {
          nextAllow[k] = beforeAllow[k];
        } else {
          delete nextAllow[k];
        }
      }
      for (const [k, v] of Object.entries(beforeAllow)) {
        if (isRevertTargetKey(k)) {
          nextAllow[k] = v;
        }
      }
      if (!Object.prototype.hasOwnProperty.call(beforePkgRes.json, 'allowScripts') && Object.keys(nextAllow).length === 0) {
        delete merged.allowScripts;
      } else {
        merged.allowScripts = nextAllow;
      }
      writeFileAtomic(pkgJsonPath, `${JSON.stringify(merged, null, 2)}\n`, { mode, mkdir: false, expectedHash });
      return { restored: true, mode: 'selective-policy' };
    }
    return { restored: false, reason: 'concurrent-unreadable' };
  } catch (err) {
    return { restored: false, reason: err?.message || String(err) };
  }
}

function validateApprovalParams({ pkgNames, specs, prefixDir, usingCustomRunner, emit }) {
  if (typeof prefixDir !== 'string' || !prefixDir.trim() || UNSAFE_PREFIX_CONTROL_RE.test(prefixDir)) {
    const error = 'Refused to approve npm install scripts: missing or invalid local prefix directory.';
    emit(error, true, { replace: false, stream: 'meta', final: true });
    return { ok: false, result: { ok: false, cancelled: false, code: 1, step: 'validate', error, approveResult: null, rebuildResult: null } };
  }
  const safePrefixDir = prefixDir.trim();

  const rawTargets = Array.isArray(specs) && specs.length > 0 ? specs : pkgNames;
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) {
    const error = 'Refused to approve npm install scripts: no package names provided.';
    emit(error, true, { replace: false, stream: 'meta', final: true });
    return { ok: false, result: { ok: false, cancelled: false, code: 1, step: 'validate', error, approveResult: null, rebuildResult: null } };
  }

  const safeSpecs = [];
  const safePkgNames = [];
  const seenSpecs = new Set();
  const seenNames = new Set();
  for (const rawTarget of rawTargets) {
    if (!isSafeNpmPackageSpec(rawTarget)) {
      const error = `Refused unsafe npm package name: ${sanitizeText(String(rawTarget ?? ''))}`;
      emit(error, true, { replace: false, stream: 'meta', final: true });
      return { ok: false, result: { ok: false, cancelled: false, code: 1, step: 'validate', error, approveResult: null, rebuildResult: null } };
    }
    const parsed = parseNpmPackageSpecParts(rawTarget);
    if (!parsed.version) {
      const error = `Refused unpinned npm package spec "${parsed.spec}": a reviewed version pin (<pkg>@<version>) is required. Review and approve manually.`;
      emit(error, true, { replace: false, stream: 'meta', final: true });
      return { ok: false, result: { ok: false, cancelled: false, code: 1, step: 'validate', error, approveResult: null, rebuildResult: null } };
    }
    if (!seenSpecs.has(parsed.spec)) {
      seenSpecs.add(parsed.spec);
      safeSpecs.push(parsed.spec);
    }
    if (!seenNames.has(parsed.pkgName)) {
      seenNames.add(parsed.pkgName);
      safePkgNames.push(parsed.pkgName);
    }
  }

  if (!usingCustomRunner) {
    try {
      if (!fs.statSync(safePrefixDir).isDirectory()) {
        const error = `Local npm prefix directory does not exist: ${safePrefixDir}`;
        emit(error, true, { replace: false, stream: 'meta', final: true });
        return { ok: false, result: { ok: false, cancelled: false, code: 1, step: 'validate', error, approveResult: null, rebuildResult: null } };
      }
    } catch {
      const error = `Local npm prefix directory does not exist: ${safePrefixDir}`;
      emit(error, true, { replace: false, stream: 'meta', final: true });
      return { ok: false, result: { ok: false, cancelled: false, code: 1, step: 'validate', error, approveResult: null, rebuildResult: null } };
    }
  }

  return { ok: true, safePrefixDir, safeSpecs, safePkgNames };
}

function verifyDiskPolicyAndCollectSpecs({
  safePrefixDir,
  safeSpecs,
  safePkgNames,
  usingCustomRunner,
  env,
  homeDir,
  makeVerifyFailure,
}) {
  const rootNmExists = fs.existsSync(path.join(safePrefixDir, 'node_modules'));
  const pkgJsonPath = path.join(safePrefixDir, 'package.json');
  const beforePkgRes = readJsonRegularBounded(pkgJsonPath, undefined, safePrefixDir);
  const shouldVerifyDisk = !usingCustomRunner || rootNmExists;

  // Fail closed when package.json cannot be read cleanly (e.g. >256 KiB cap, unreadable, or invalid JSON)
  if (shouldVerifyDisk && !beforePkgRes.ok) {
    if (beforePkgRes.reason !== 'missing' || !usingCustomRunner) {
      return {
        ok: false,
        result: makeVerifyFailure(
          beforePkgRes.reason === 'missing'
            ? `Refused approval: ${pkgJsonPath} does not exist. Review and configure allowScripts manually.`
            : `Refused approval: could not read ${pkgJsonPath} safely (${beforePkgRes.reason}); cannot verify existing allowScripts policy before running npm. Review and approve manually.`,
          'verify'
        ),
      };
    }
  }

  const hadAllowScriptsObj = Boolean(
    beforePkgRes.ok &&
      Object.prototype.hasOwnProperty.call(beforePkgRes.json, 'allowScripts') &&
      beforePkgRes.json.allowScripts &&
      typeof beforePkgRes.json.allowScripts === 'object' &&
      !Array.isArray(beforePkgRes.json.allowScripts)
  );
  const beforeAllowScripts = hadAllowScriptsObj ? { ...beforePkgRes.json.allowScripts } : {};
  const hasActiveAllowScriptsPolicy = Object.keys(beforeAllowScripts).length > 0;

  // Refuse activating package.json#allowScripts when project/user/global .npmrc already defines allow-scripts=...
  // because adding entries to package.json#allowScripts (including from empty `{}`) shadows .npmrc approvals.
  if (shouldVerifyDisk && !hasActiveAllowScriptsPolicy) {
    const existingNpmrc = findExistingNpmrcAllowScripts(safePrefixDir, {
      env: env || process.env,
      homeDir,
    });
    if (existingNpmrc?.unreadable) {
      return {
        ok: false,
        result: makeVerifyFailure(
          `Refused approval: could not read npm config ${existingNpmrc.source} safely (${existingNpmrc.reason}), so existing allow-scripts approvals cannot be ruled out while ${pkgJsonPath} has no active allowScripts entries. Recording package.json#allowScripts could shadow them; fix the file or review and approve manually.`,
          'verify'
        ),
      };
    }
    if (existingNpmrc) {
      return {
        ok: false,
        result: makeVerifyFailure(
          `Refused approval: ${existingNpmrc.source} defines allow-scripts (${existingNpmrc.value}) while ${pkgJsonPath} has no active allowScripts entries yet. Recording package.json#allowScripts would shadow those approvals; migrate/merge them into package.json manually first.`,
          'verify'
        ),
      };
    }
  }

  const lockfile = shouldVerifyDisk ? readPrefixLockfileBounded(safePrefixDir) : null;

  // Re-verify reviewed version specs against installed node_modules AND trusted pinnable lockfile entries
  if (shouldVerifyDisk) {
    for (const rawSpec of safeSpecs) {
      const parsed = parseNpmPackageSpecParts(rawSpec);
      const check = inspectInstalledAndLockfileSpec(safePrefixDir, lockfile, parsed.pkgName, parsed.version);
      if (!check.ok) {
        return {
          ok: false,
          result: makeVerifyFailure(formatSpecVerifyError(parsed, check, safePrefixDir, lockfile), 'verify'),
        };
      }
    }
  }

  // Preserve approvals for other currently-installed versions of the same package(s)
  const effectiveApproveSpecs = [...safeSpecs];
  const effectiveSeen = new Set(effectiveApproveSpecs);
  if (shouldVerifyDisk && Object.keys(beforeAllowScripts).length > 0) {
    for (const pkgName of safePkgNames) {
      const existingApprovedVersions = extractApprovedPinnedVersions(beforeAllowScripts, pkgName);
      for (const existingVer of existingApprovedVersions) {
        const siblingSpec = `${pkgName}@${existingVer}`;
        if (effectiveSeen.has(siblingSpec)) continue;
        const siblingCheck = inspectInstalledAndLockfileSpec(safePrefixDir, lockfile, pkgName, existingVer);
        if (siblingCheck.ok) {
          effectiveSeen.add(siblingSpec);
          effectiveApproveSpecs.push(siblingSpec);
        } else if (isUnpinnableSpecStatus(siblingCheck.status)) {
          return {
            ok: false,
            result: makeVerifyFailure(
              `Refused approval: another installed version ${siblingSpec} is already approved in allowScripts but lacks a pinnable lockfile entry, so approving ${pkgName} could drop or unpin it. Review ${pkgJsonPath} manually.`,
              'verify'
            ),
          };
        }
      }
    }
  }

  return { ok: true, pkgJsonPath, beforePkgRes, beforeAllowScripts, effectiveApproveSpecs };
}

async function resolveNpmApprovalRunner({
  safePrefixDir,
  usingCustomRunner,
  resolveNpmCommand,
  env,
  platform,
  homeDir,
  makeVerifyFailure,
}) {
  let npmCmd = 'npm';
  let execEnv = env || undefined;
  let execCwd = safePrefixDir;
  if (typeof resolveNpmCommand === 'function' || !usingCustomRunner) {
    let resolver = resolveNpmCommand;
    if (typeof resolver !== 'function') {
      const utilitiesMod = await import(UTILITIES_MOD_URL.href);
      resolver = utilitiesMod.resolveStandaloneInstallerCommand;
    }
    const resolvedNpm = resolver('npm', {
      cwd: safePrefixDir,
      processCwd: process.cwd(),
      ...(env ? { env } : {}),
      platform,
      ...(homeDir ? { homeDir } : {}),
    });
    if (!resolvedNpm?.ok || !resolvedNpm?.path) {
      return {
        ok: false,
        result: makeVerifyFailure(
          resolvedNpm?.error ||
            'Refused approval: could not locate a trusted standalone npm executable outside the current checkout.',
          'resolve-npm'
        ),
      };
    }
    npmCmd = resolvedNpm.path;
    execEnv = resolvedNpm.env || execEnv;
    execCwd = resolvedNpm.cwd || os.tmpdir();
  }
  return { ok: true, npmCmd, execEnv, execCwd };
}

function handleFailedNpmApprove({
  approveResult,
  signal,
  beforePkgRes,
  pkgJsonPath,
  safePrefixDir,
  safePkgNames,
  safeSpecs,
  collectAttributableApprovalKeys,
  emit,
}) {
  const cancelled = Boolean(approveResult?.cancelled || signal?.aborted);
  // npm may have written package.json before failing or being cancelled: inspect the resulting policy
  // after npm exited, and revert approvals attributable to the reviewed scope instead of leaving them live.
  let policyNote = '';
  let revertedApprovalKeys = [];
  let unrevertedApprovalKeys = [];
  if (beforePkgRes.ok) {
    const afterFailPkgRes = readJsonRegularBounded(pkgJsonPath, undefined, safePrefixDir);
    const afterFailAllow =
      afterFailPkgRes.ok &&
      afterFailPkgRes.json?.allowScripts &&
      typeof afterFailPkgRes.json.allowScripts === 'object' &&
      !Array.isArray(afterFailPkgRes.json.allowScripts)
        ? afterFailPkgRes.json.allowScripts
        : null;
    if (!afterFailPkgRes.ok) {
      policyNote = ` Could not re-read ${pkgJsonPath} (${afterFailPkgRes.reason}) to check for partially recorded approvals; inspect it manually.`;
    } else {
      const attributable = collectAttributableApprovalKeys(afterFailAllow || {});
      if (attributable.length > 0) {
        const restoreRes = restorePriorPackageJsonPolicy(pkgJsonPath, beforePkgRes, afterFailPkgRes, [], attributable);
        if (restoreRes.restored) {
          revertedApprovalKeys = attributable;
          policyNote = ` npm had already changed allowScripts (${attributable.join(', ')}) before it exited; restored the prior policy for those keys in ${pkgJsonPath}.`;
        } else {
          unrevertedApprovalKeys = attributable;
          policyNote = ` npm had already changed allowScripts (${attributable.join(', ')}) before it exited and ${pkgJsonPath} could not be restored automatically (${restoreRes.reason || 'unknown'}); inspect it manually.`;
        }
      }
    }
    if (policyNote) emit(policyNote.trim(), true, { replace: false, stream: 'meta', final: true });
  }
  return {
    ok: false,
    cancelled,
    code: typeof approveResult?.code === 'number' ? approveResult.code : 1,
    step: 'approve',
    error:
      (approveResult?.error || (cancelled ? 'Cancelled during npm install-scripts approve' : 'npm install-scripts approve failed')) +
      policyNote,
    ...(revertedApprovalKeys.length > 0 ? { revertedApprovalKeys } : {}),
    ...(unrevertedApprovalKeys.length > 0 ? { unrevertedApprovalKeys } : {}),
    pkgNames: safePkgNames,
    specs: safeSpecs,
    prefixDir: safePrefixDir,
    approveResult,
    rebuildResult: null,
  };
}

function verifyApprovedPackageJsonPolicy({
  beforePkgRes,
  beforeAllowScripts,
  pkgJsonPath,
  safePrefixDir,
  safeSpecs,
  effectiveApproveSpecs,
  approveOutputLines,
  approveResult,
  usingCustomRunner,
  isReviewedPkgKey,
  collectAttributableApprovalKeys,
  makeVerifyFailure,
}) {
  // Verify resulting allowScripts policy diff (and evaluate `Nothing to approve` against resulting policy)
  const sawNothingToApprove = approveOutputLines.some((line) => NPM_NOTHING_TO_APPROVE_RE.test(line));
  if (beforePkgRes.ok || !usingCustomRunner) {
    const afterPkgRes = readJsonRegularBounded(pkgJsonPath, undefined, safePrefixDir);
    const afterAllowScripts =
      afterPkgRes.ok &&
      afterPkgRes.json?.allowScripts &&
      typeof afterPkgRes.json.allowScripts === 'object' &&
      !Array.isArray(afterPkgRes.json.allowScripts)
        ? afterPkgRes.json.allowScripts
        : null;
    if (!afterAllowScripts) {
      return makeVerifyFailure(
        sawNothingToApprove
          ? `Refused: npm reported nothing to approve and allowScripts was not recorded in ${pkgJsonPath}.`
          : `Refused: allowScripts was not recorded in ${pkgJsonPath} after npm install-scripts approve.`,
        'approve',
        approveResult
      );
    }

    // 1. Detect newly written unpinned/wildcard entries for reviewed packages first (preserving unrelated concurrent edits on rollback)
    for (const targetSpec of effectiveApproveSpecs) {
      const parsed = parseNpmPackageSpecParts(targetSpec);
      const newlyUnpinned =
        afterAllowScripts[parsed.pkgName] === true && beforeAllowScripts[parsed.pkgName] !== true;
      const newlyWildcard =
        afterAllowScripts[`${parsed.pkgName}@*`] === true && beforeAllowScripts[`${parsed.pkgName}@*`] !== true;
      if (newlyUnpinned || newlyWildcard) {
        const restoreRes = restorePriorPackageJsonPolicy(
          pkgJsonPath,
          beforePkgRes,
          afterPkgRes,
          [],
          collectAttributableApprovalKeys(afterAllowScripts)
        );
        const restoreNote = restoreRes.restored
          ? ' Restored prior package.json policy.'
          : ` Could not automatically restore ${pkgJsonPath} (${restoreRes.reason || 'unknown'}); inspect it manually.`;
        return makeVerifyFailure(
          formatUnpinnedApprovalError(parsed.pkgName, targetSpec, approveOutputLines, safePrefixDir, restoreNote),
          'approve',
          approveResult
        );
      }
    }

    // 2. Verify policy diff contains ONLY reviewed/expected keys (reject & roll back any unexpected additions)
    const allowedVersionsByPkg = new Map();
    for (const targetSpec of effectiveApproveSpecs) {
      const parsed = parseNpmPackageSpecParts(targetSpec);
      if (!allowedVersionsByPkg.has(parsed.pkgName)) {
        allowedVersionsByPkg.set(
          parsed.pkgName,
          new Set(extractApprovedPinnedVersions(beforeAllowScripts, parsed.pkgName))
        );
      }
      allowedVersionsByPkg.get(parsed.pkgName).add(parsed.version);
    }
    const unexpectedAddedKeys = [];
    for (const [key, val] of Object.entries(afterAllowScripts)) {
      // A deny rule (`false`) is never an approval: a concurrent process may add one while npm runs, and it
      // must survive. Step 3 still refuses when such a rule denies a reviewed spec.
      if (val === false) continue;
      if (!isAllowedPolicyKeyForReviewedSpecs(key, val, beforeAllowScripts, allowedVersionsByPkg)) {
        unexpectedAddedKeys.push(key);
      }
    }
    if (unexpectedAddedKeys.length > 0) {
      // Roll back only keys this run can have written: npm received the reviewed specs alone, so only keys
      // for the reviewed packages are attributable. A key for any other package has an unknown writer
      // (another process approving concurrently); it is reported and left in place, never removed.
      const revertKeys = [
        ...new Set([
          ...collectAttributableApprovalKeys(afterAllowScripts),
          ...unexpectedAddedKeys.filter((k) => isReviewedPkgKey(k)),
        ]),
      ];
      const unrelatedKeys = unexpectedAddedKeys.filter((k) => !isReviewedPkgKey(k));
      const unrelatedNote =
        unrelatedKeys.length > 0
          ? ` Left ${unrelatedKeys.join(', ')} in place because another process may have written it; review ${pkgJsonPath}.`
          : '';
      const restoreRes = restorePriorPackageJsonPolicy(pkgJsonPath, beforePkgRes, afterPkgRes, [], revertKeys);
      const restoreNote = restoreRes.restored
        ? ' Restored prior package.json policy.'
        : ` Could not automatically restore ${pkgJsonPath} (${restoreRes.reason || 'unknown'}); inspect it manually.`;
      return makeVerifyFailure(
        `Refused: unexpected unreviewed allowScripts key(s) appeared while npm ran (${unexpectedAddedKeys.join(', ')}).${restoreNote}${unrelatedNote}`,
        'approve',
        approveResult
      );
    }

    // 3. Verify every reviewed/preserved spec is explicitly recorded as pinned & allowed (satisfies `Nothing to approve` if already recorded!)
    for (const targetSpec of effectiveApproveSpecs) {
      const parsed = parseNpmPackageSpecParts(targetSpec);
      const decision = evaluateNpmAllowScriptsPolicy(afterAllowScripts, parsed.pkgName, parsed.version);
      const isPinned =
        hasPinnedAllowScriptsEntry(afterAllowScripts, parsed.pkgName, parsed.version) ||
        beforeAllowScripts[parsed.pkgName] === true;
      if (decision !== 'allowed' || !isPinned) {
        return makeVerifyFailure(
          decision === 'denied'
            ? `Refused: ${targetSpec} remains denied by an existing allowScripts rule in ${pkgJsonPath}${sawNothingToApprove ? ' (npm reported nothing to approve)' : ''}.`
            : `Refused: ${targetSpec} was not recorded as a pinned approval in ${pkgJsonPath} allowScripts${sawNothingToApprove ? ' (npm reported nothing to approve)' : ''}.`,
          'approve',
          approveResult
        );
      }
    }
  } else if (sawNothingToApprove) {
    return makeVerifyFailure(
      `Refused: npm reported nothing to approve (allowScripts unchanged for ${safeSpecs.join(', ')} — an existing deny rule or policy may block approval).`,
      'approve',
      approveResult
    );
  }
  return null;
}

async function runNpmRebuildStep({ execStep, safePrefixDir, safePkgNames, safeSpecs, approveResult, signal, emit }) {
  const rebuildArgs = ['--prefix', safePrefixDir, 'rebuild', ...safeSpecs];
  emit(`\n=== Rebuilding ${safeSpecs.join(', ')} to execute approved install scripts ===`, false, {
    replace: false,
    stream: 'meta',
    final: true,
  });
  const rebuildResult = await execStep(rebuildArgs);
  const cancelled = Boolean(rebuildResult?.cancelled || signal?.aborted);
  const ok = Boolean(rebuildResult?.ok) && !cancelled;

  return {
    ok,
    cancelled,
    code: typeof rebuildResult?.code === 'number' ? rebuildResult.code : ok ? 0 : 1,
    step: ok ? 'done' : 'rebuild',
    ...(ok
      ? {}
      : {
          error:
            rebuildResult?.error ||
            (cancelled ? 'Cancelled during npm rebuild' : 'npm rebuild failed'),
        }),
    pkgNames: safePkgNames,
    specs: safeSpecs,
    prefixDir: safePrefixDir,
    approveResult,
    rebuildResult,
  };
}

/**
 * Safely approve reviewed npm 11.20+ install scripts (version-pinned)
 * in a local prefix directory (`shell: false`, never `-g`).
 * Requires a trusted, pinnable lockfile entry (`package-lock.json` or `npm-shrinkwrap.json`
 * with matching version and registry `resolved` URL), resolves a trusted standalone `npm`
 * executable outside the checkout, preserves live approved sibling versions, and verifies
 * that `<prefix>/package.json` recorded the pinned approval before reporting success.
 * Only runs `npm rebuild` when `rebuild: true` is explicitly requested (default `false` so
 * advisory `npm warn install-scripts` updates policy without double-running already-executed scripts).
 * MUST only be called after explicit user confirmation.
 *
 * @feature config-writes
 * @feature subprocess
 * @boundary Approves version-pinned npm 11.20+ install scripts in a verified local prefix with shell: false and atomic package.json policy rollback on mismatch or failure.
 *
 * @param {{
 *   pkgNames?: string[],
 *   specs?: string[],
 *   prefixDir?: string,
 *   rebuild?: boolean,
 *   spawnFn?: ((cmd: string, args: string[], opts: any) => any) | null,
 *   runCommand?: ((cmd: string, args: string[], opts: any) => Promise<any>) | null,
 *   resolveNpmCommand?: ((cmd: string, opts: any) => any) | null,
 *   env?: Record<string, string | undefined> | null,
 *   platform?: string,
 *   homeDir?: string,
 *   onLine?: (line: string, isErr?: boolean, meta?: any) => void,
 *   signal?: AbortSignal | null,
 * }} [params]
 */
export async function approveAndRebuildNpmScripts(params = {}) {
  // Serialize approvals per prefix: two overlapping runs would both snapshot the same initial policy and
  // each would treat the other's new approval as an unexpected key.
  const raw = typeof params?.prefixDir === 'string' ? params.prefixDir.trim() : '';
  if (!raw) return approveAndRebuildNpmScriptsUnlocked(params);
  const key = normalizeFsPath(path.resolve(raw));
  const prior = npmApprovalQueues.get(key) || Promise.resolve();
  const run = prior.then(() => approveAndRebuildNpmScriptsUnlocked(params));
  const tail = run.then(
    () => {},
    () => {}
  );
  npmApprovalQueues.set(key, tail);
  tail.then(() => {
    if (npmApprovalQueues.get(key) === tail) npmApprovalQueues.delete(key);
  });
  return run;
}

/** @param {Parameters<typeof approveAndRebuildNpmScripts>[0]} [params] */
async function approveAndRebuildNpmScriptsUnlocked({
  pkgNames = [],
  specs = [],
  prefixDir,
  rebuild = false,
  spawnFn = null,
  runCommand = null,
  resolveNpmCommand = null,
  env = null,
  platform = process.platform,
  homeDir = undefined,
  onLine = () => {},
  signal = null,
} = {}) {
  const emit = typeof onLine === 'function' ? onLine : () => {};
  const usingCustomRunner = typeof runCommand === 'function' || typeof spawnFn === 'function';

  const validated = validateApprovalParams({ pkgNames, specs, prefixDir, usingCustomRunner, emit });
  if (!validated.ok) return validated.result;
  const { safePrefixDir, safeSpecs, safePkgNames } = validated;

  const makeVerifyFailure = (error, step = 'verify', approveResult = null) => {
    emit(error, true, { replace: false, stream: 'meta', final: true });
    return {
      ok: false,
      cancelled: false,
      code: 1,
      step,
      error,
      pkgNames: safePkgNames,
      specs: safeSpecs,
      prefixDir: safePrefixDir,
      approveResult,
      rebuildResult: null,
    };
  };

  const diskState = verifyDiskPolicyAndCollectSpecs({
    safePrefixDir,
    safeSpecs,
    safePkgNames,
    usingCustomRunner,
    env,
    homeDir,
    makeVerifyFailure,
  });
  if (!diskState.ok) return diskState.result;
  const { pkgJsonPath, beforePkgRes, beforeAllowScripts, effectiveApproveSpecs } = diskState;

  // Resolve a trusted standalone npm binary and sanitized env outside the checkout
  const runner = await resolveNpmApprovalRunner({
    safePrefixDir,
    usingCustomRunner,
    resolveNpmCommand,
    env,
    platform,
    homeDir,
    makeVerifyFailure,
  });
  if (!runner.ok) return runner.result;
  const { npmCmd, execEnv, execCwd } = runner;

  const execStep = async (args, stepOnLine = emit) => {
    if (typeof runCommand === 'function') {
      return runCommand(npmCmd, args, {
        cwd: execCwd,
        ...(execEnv ? { env: execEnv } : {}),
        shell: false,
        onLine: stepOnLine,
        signal,
      });
    }
    if (typeof spawnFn === 'function') {
      return runSpawnFnCommand(spawnFn, npmCmd, args, {
        cwd: execCwd,
        env: execEnv,
        onLine: stepOnLine,
        signal,
      });
    }
    return runStreamingCommand(npmCmd, args, {
      cwd: execCwd,
      ...(execEnv ? { env: execEnv } : {}),
      onLine: stepOnLine,
      signal,
    });
  };

  const approveArgs = ['--prefix', safePrefixDir, 'install-scripts', 'approve', '--allow-scripts-pin=true', ...effectiveApproveSpecs];
  emit(`=== Approving npm install scripts policy (${effectiveApproveSpecs.join(', ')}) ===`, false, {
    replace: false,
    stream: 'meta',
    final: true,
  });
  const approveOutputLines = [];
  const captureApproveLine = (line, isErr, meta) => {
    if (typeof line === 'string' && approveOutputLines.length < 200) {
      approveOutputLines.push(stripAnsi(line));
    }
    emit(line, isErr, meta);
  };
  const approveResult = await execStep(approveArgs, captureApproveLine);

  // Keys attributable to THIS reviewed approval: approvals (`true`) that appeared during the npm run, plus
  // previously-approved keys of the reviewed packages that npm rewrote away. Preserve observed
  // deny rules and unrelated edits. External writers can still race the rollback's final rename.
  const reviewedPkgNames = [...new Set(effectiveApproveSpecs.map((sp) => parseNpmPackageSpecParts(sp).pkgName))];
  const isReviewedPkgKey = (key) => reviewedPkgNames.some((name) => doesAllowScriptsKeyMatchPkg(key, name));
  const collectAttributableApprovalKeys = (afterAllow, { reviewedOnly = true } = {}) => {
    const keys = [];
    for (const [key, val] of Object.entries(afterAllow || {})) {
      if (val !== true || beforeAllowScripts[key] === true) continue;
      if (reviewedOnly && !isReviewedPkgKey(key)) continue;
      keys.push(key);
    }
    for (const [key, val] of Object.entries(beforeAllowScripts)) {
      if (val !== true || !isReviewedPkgKey(key)) continue;
      if (!Object.prototype.hasOwnProperty.call(afterAllow || {}, key)) keys.push(key);
    }
    return keys;
  };

  if (!approveResult?.ok || approveResult?.cancelled || signal?.aborted) {
    return handleFailedNpmApprove({
      approveResult,
      signal,
      beforePkgRes,
      pkgJsonPath,
      safePrefixDir,
      safePkgNames,
      safeSpecs,
      collectAttributableApprovalKeys,
      emit,
    });
  }

  const verifyFailure = verifyApprovedPackageJsonPolicy({
    beforePkgRes,
    beforeAllowScripts,
    pkgJsonPath,
    safePrefixDir,
    safeSpecs,
    effectiveApproveSpecs,
    approveOutputLines,
    approveResult,
    usingCustomRunner,
    isReviewedPkgKey,
    collectAttributableApprovalKeys,
    makeVerifyFailure,
  });
  if (verifyFailure) return verifyFailure;

  if (!rebuild) {
    return {
      ok: true,
      cancelled: false,
      code: typeof approveResult?.code === 'number' ? approveResult.code : 0,
      step: 'done',
      pkgNames: safePkgNames,
      specs: safeSpecs,
      prefixDir: safePrefixDir,
      approveResult,
      rebuildResult: null,
    };
  }

  return runNpmRebuildStep({ execStep, safePrefixDir, safePkgNames, safeSpecs, approveResult, signal, emit });
}
