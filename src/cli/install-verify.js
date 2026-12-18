// Keep the CLI exports stable while clone and install share the same verification logic.
export * from '../install-verify.js';

/**
 * Single-line JSON error text for a failed post-install verification.
 * @param {any} v
 * @param {(s: string) => string} [clean]
 */
export function formatInstallVerificationError(v, clean = (s) => String(s)) {
  if (v?.kind === 'skill') {
    const missing = (Array.isArray(v.missingSkills) ? v.missingSkills : []).map(clean).join(', ');
    return `Installer exited 0, but expected skill folder(s) with SKILL.md were not found under ~/.agents/skills: ${missing}.`;
  }
  const cmds = (Array.isArray(v?.commands) ? v.commands : []).map(clean).join("' / '");
  return `Installer exited 0, but no '${cmds}' executable was found on PATH or in known install directories.`;
}

/**
 * Human-readable status lines for post-install verification.
 * @param {any} target
 * @param {any} v
 * @param {{ clean?: (s: string) => string, quiet?: boolean }} [opts]
 * @returns {{ stream: 'out' | 'err', color: 'green' | 'yellow' | 'red', text: string }[]}
 */
export function formatInstallVerificationLines(target, v, opts = {}) {
  if (!v || v.verified === null) return [];
  const clean = opts.clean || ((s) => String(s));
  const name = clean(target?.name || target?.id || 'Item');
  const id = clean(target?.id || '');
  if (v.verified === false) {
    const detail =
      v.kind === 'skill'
        ? `expected skill folder(s) with SKILL.md were not found under ~/.agents/skills: ${(Array.isArray(v.missingSkills) ? v.missingSkills : []).map(clean).join(', ')}.`
        : `no '${(Array.isArray(v.commands) ? v.commands : []).map(clean).join("' / '")}' executable was found on PATH or in known install directories.`;
    return [
      { stream: 'err', color: 'red', text: `${name}: install reported success, but ${detail}` },
      { stream: 'err', color: 'yellow', text: `Check the installer output above, then run 'hm install ${id} --force' to retry.` },
    ];
  }
  if (v.kind === 'skill') {
    if (opts.quiet) return [];
    const skills = (Array.isArray(v.skills) ? v.skills : []).map(clean).join(', ');
    return [{ stream: 'out', color: 'green', text: `Verified ${name}: ${skills} (~/.agents/skills)` }];
  }
  if (!v.onPath) {
    return [
      { stream: 'err', color: 'yellow', text: `${name} installed to ${clean(v.binDir)}, which is not on PATH.` },
      { stream: 'err', color: 'yellow', text: clean(v.pathRemediation) },
    ];
  }
  if (opts.quiet) return [];
  const ver = v.version ? ` (v${clean(v.version)})` : '';
  return [{ stream: 'out', color: 'green', text: `Verified ${name}: ${clean(v.binaryPath)}${ver}` }];
}
