// Desktop app installs (#637): a fresh desktop scan decides whether an app is installed, both after an
// automated install (exit 0 is not proof) and after a manual download, where hm cannot run the installer.

import { c, cErr } from '../ansi.js';
import { registryAppDesktopId } from '../desktop-registry.js';
import { IS_WSL } from '../platform.js';
import { canPromptInteractively, cleanSingleLine, promptConfirm } from './shared.js';

/**
 * The scanned app that `target` installs, or null.
 * On Linux/WSL when the target's platform install is a headless server (e.g. Rex Server),
 * a detected headless server satisfies installation verification (#1018).
 *
 * @param {any} target Discover app item.
 * @param {() => Promise<any>} scan Desktop scan (`scanDesktopApps`).
 * @param {{ platform?: string, isWsl?: boolean, allowHeadless?: boolean }} [opts]
 */
export async function findInstalledDesktopApp(target, scan, opts = {}) {
  const id = registryAppDesktopId(target);
  if (!id) return null;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWsl = typeof opts.isWsl === 'boolean' ? opts.isWsl : IS_WSL;
  const allowHeadless =
    typeof opts.allowHeadless === 'boolean'
      ? opts.allowHeadless
      : Boolean(
          (isWsl && target?.serverInstall?.wsl) ||
          (platform === 'linux' && target?.serverInstall?.linux)
        );
  try {
    const res = await scan();
    // On desktop-client platforms (Windows/macOS), a headless companion server is not the desktop app.
    return (
      (res?.installed || []).find(
        (a) => String(a.id).toLowerCase() === id && (allowHeadless || !a.headless)
      ) || null
    );
  } catch {
    return null;
  }
}

/** `{ verified, installPath, version, source }` from a rescan after an install. */
export async function verifyDesktopAppInstall(target, scan, opts = {}) {
  const app = await findInstalledDesktopApp(target, scan, opts);
  return { verified: Boolean(app), installPath: app?.installPath || null, version: app?.version || null, source: app?.source || null };
}

/** Print the rescan result of an automated app install. A miss is a warning: app layouts vary. */
export function reportDesktopAppVerification(target, v, { isJson = false, quiet = false } = {}) {
  if (isJson || quiet) return;
  const name = cleanSingleLine(target.name || target.id);
  if (v.verified) {
    const details = [v.installPath, v.version && v.version !== 'unknown' ? `v${v.version}` : null].filter(Boolean).map((s) => cleanSingleLine(String(s)));
    console.log(c.green(`Verified: ${name} is installed${details.length ? ` (${details.join(', ')})` : ''}.`));
  } else {
    console.error(cErr.yellow(`Warning: the installer finished, but the desktop scan does not find ${name} yet. Run \`hm desktop\` to check again.`));
  }
}

/**
 * An app without an automated installer on this platform: show where to get it, then rescan.
 * Interactive runs wait for the user to finish and rescan once; other runs say how to verify later.
 * Exit code 0 only when the rescan finds the app.
 *
 * @param {any} ctx CLI context.
 * @param {any} target Discover app item.
 * @param {{ scan: () => Promise<any>, isJson?: boolean, quiet?: boolean, canPrompt?: () => boolean, confirm?: (q: string) => Promise<boolean>, platform?: string, isWsl?: boolean, allowHeadless?: boolean }} opts
 */
export async function runManualAppInstall(ctx, target, opts) {
  const { scan, isJson = false, quiet = false } = opts;
  const name = cleanSingleLine(target.name || target.id);
  const id = cleanSingleLine(target.id);
  const where = cleanSingleLine(target.docsUrl || target.homepage || target.defaultInstall?.label || 'the vendor website');
  const noInput = Boolean(ctx.noInput || ctx.flags?.has('--no-input') || ctx.flags?.has('--ci'));
  const canPrompt = typeof opts.canPrompt === 'function' ? opts.canPrompt() : canPromptInteractively(ctx);
  const interactive = !isJson && !noInput && canPrompt;
  if (!isJson && !quiet) {
    console.log(`${c.bold(name)} has no automated installer on this platform.`);
    console.log(`  1. Download and install it from ${c.cyan(where)}`);
    if (target.defaultInstall?.label && !target.defaultInstall.cmd && target.defaultInstall.label !== `Download from ${where}` && target.defaultInstall.label !== where) {
      console.log(`     Install guidance: ${c.cyan(cleanSingleLine(target.defaultInstall.label))}`);
    }
    console.log(interactive ? '  2. Come back here; hm rescans to confirm the install.' : `  2. Run ${c.bold(`hm install ${id}`)} again; hm rescans to confirm the install.`);
  }
  let checked = false;
  let app = null;
  if (interactive) {
    const confirm = opts.confirm || ((q) => promptConfirm(q, { signal: ctx.signal }));
    if (await confirm(`Rescan for ${name} now? [y/N] `)) {
      checked = true;
      app = await findInstalledDesktopApp(target, scan, opts);
    }
  }
  const ok = Boolean(app);
  if (isJson) {
    console.log(
      JSON.stringify(
        {
          ok,
          id: target.id,
          name: target.name,
          manualInstall: true,
          download: target.homepage || null,
          verifyCommand: `hm install ${target.id}`,
          rescanned: checked,
          ...(app ? { verified: true, installPath: app.installPath || null, version: app.version || null } : {}),
          ...(ok ? {} : { error: `${target.name || target.id} needs a manual install; hm verifies it on the next \`hm install ${target.id}\`` }),
        },
        null,
        2
      )
    );
  } else if (ok) {
    reportDesktopAppVerification(target, { verified: true, installPath: app.installPath || null, version: app.version || null }, { quiet });
  } else if (checked) {
    console.error(cErr.red(`${name} was not found. Finish the install, then run \`hm install ${id}\` to rescan.`));
  } else if (quiet) {
    console.error(cErr.red(`${name} needs a manual install: download it from ${where}, then run \`hm install ${id}\`.`));
  }
  if (!ok) ctx.activity?.set?.({ outcome: 'failed' });
  process.exitCode = ok ? 0 : 1;
  return { ok, manual: true, rescanned: checked, app };
}
