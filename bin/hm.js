#!/usr/bin/env node
import readline from 'node:readline/promises';
import { c, padRight, sanitizeText, statusBadge, icons, setIconMode, setTheme, getTheme, listThemes, renderThemeSwatches } from '../src/ansi.js';
import { getThemesDir, getCustomThemeWarnings } from '../src/themes.js';
import { scanHostHarnesses } from '../src/scanner.js';
import { buildDiscoverCatalog, applyDiscoverCategoryLimit } from '../src/discover.js';
import { getAppVersion, checkSelfUpdate, runSelfUpdate } from '../src/self-update.js';
import { refreshRemoteRegistry, DEFAULT_REGISTRY_URL } from '../src/registry.js';
import { checkLatestVersions, formatStars, fetchReleaseNotes } from '../src/versions.js';
import {
  listWslDistros,
  scanWslDistro,
  loadWslCache,
  formatRelativeAge,
  terminateWslDistro,
  shutdownWsl,
} from '../src/wsl.js';
import { loadConfig, saveConfig, getConfigPath } from '../src/config.js';
import { resolveIconMode } from '../src/fonts.js';
import { getHostArch } from '../src/arch.js';
import { IS_WIN, getPlatformLabel } from '../src/platform.js';
import { scanDesktopApps, attachDesktopApps } from '../src/desktop.js';
import { scanRunningProcesses } from '../src/processes.js';
import { scanEcosystem } from '../src/ecosystem.js';
import { scanRecentSessions } from '../src/sessions.js';
import {
  updateHostHarness,
  installDiscoverHarness,
  repairHostHarness,
  runNativeDoctor,
  removeInstallAction,
  cleanLeftoverArtifacts,
  formatBytes,
} from '../src/updater.js';
import { runTui } from '../src/tui.js';

const args = process.argv.slice(2);
const flags = new Set();
const nonFlags = [];
let cliThemeOverride = null;
let cliLimitOverride = null;
let cliArgError = null;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--theme') {
    const next = args[i + 1];
    if (!next || next.startsWith('-')) {
      cliArgError = 'Option `--theme` requires a theme id (run `hm config theme list` to see available themes).';
      break;
    }
    cliThemeOverride = args[++i];
  } else if (a.startsWith('--theme=')) {
    const val = a.slice('--theme='.length).trim();
    if (!val || val.startsWith('-')) {
      cliArgError = 'Option `--theme` requires a non-empty theme id (run `hm config theme list`).';
      break;
    }
    cliThemeOverride = val;
  } else if (a === '--limit') {
    const next = args[i + 1];
    if (!next || next.startsWith('-')) {
      cliArgError = 'Option `--limit` requires a number or `all` (e.g. `--limit 10` or `--limit all`).';
      break;
    }
    cliLimitOverride = args[++i];
  } else if (a.startsWith('--limit=')) {
    const val = a.slice('--limit='.length).trim();
    if (!val || val.startsWith('-')) {
      cliArgError = 'Option `--limit` requires a number or `all`.';
      break;
    }
    cliLimitOverride = val;
  } else if (a.startsWith('-')) {
    flags.add(a);
  } else {
    nonFlags.push(a);
  }
}
if (cliArgError) {
  console.error(c.red(cliArgError));
  process.exit(1);
}
const cmd = nonFlags[0] ? nonFlags[0].toLowerCase() : null;
const positional = nonFlags.slice(1);

const cliIconOverride = flags.has('--nerd') ? 'nerd' : flags.has('--no-nerd') || flags.has('--unicode') ? 'unicode' : null;
const cliMouseOverride = flags.has('--mouse') ? true : flags.has('--no-mouse') ? false : null;
const initialConfig = loadConfig();
const resolvedIcons = resolveIconMode(initialConfig.icons, cliIconOverride);
setIconMode(resolvedIcons.mode);
setTheme(cliThemeOverride || process.env.HM_THEME || initialConfig.theme);

function printHelp() {
  console.log(`
${c.bold(c.cyan(`harness-manager (hm) v${getAppVersion()}`))} — Inspect, update, deduplicate & discover AI coding harnesses

${c.bold('Usage:')}
  hm                      Launch interactive Terminal TUI
  hm --version / -v       Show installed hm version
  hm self-update [--check|--apply] Check GitHub Releases and self-update hm safely (fast-forward git pull)
  hm status [--fresh]     Show installed harnesses, versions, and updates (--desktop / --no-desktop)
  hm check                Force online version check for all harnesses
  hm update <id|--all>    Update a specific harness (e.g. \`hm update claude\`) or all outdated
  hm doctor [id|--fix]    Diagnose issues, run a harness's native doctor (\`hm doctor hermes\`), or \`--fix\` repairs
  hm repair [id|--all]    Repair broken harness environments (e.g. \`hm repair hermes\`) and verify with doctor
  hm dedupe [id]          Interactively pick which copy of a duplicate harness to keep (--dry-run)
  hm clean [--all|--purge] Remove leftover .old backups (keeps 1 newest unless --purge/--all)
  hm discover [kind]      Browse all, \`new\`, \`cli\`, \`apps\`, \`utils\`, \`mcp\`, \`skills\`, or \`lsp\` (--limit <N|all> --fresh)
  hm install <id>         Install any harness, utility, MCP server, skill pack, or LSP (e.g. \`hm install tokenade\`)
  hm desktop              Detect companion AI desktop apps (Claude, Codex, OpenCode, Antigravity, Cursor, etc.)
  hm ps                   Show live running AI harnesses, desktop apps, and WSL2 RAM usage
  hm mcp                  List MCP servers configured across Claude, Codex, OpenCode, Antigravity, Cursor, Hermes
  hm skills               List installed agent skills across ~/.agents, ~/.claude, Antigravity, and Hermes
  hm lsp                  List installed & harness-configured Language Servers (LSPs) across PATH and tool bins
  hm sessions [id]        List recent local sessions across harnesses with resume commands
  hm changelog <id>       Preview latest release notes / changelog for a harness
  hm config [key value]   View or set \`theme\`, \`desktop\`, \`icons\`, \`mouse\`, \`keep-backup\`, \`discover-limit\`, \`registry\`, \`pin\`
  hm wsl [--scan|--stop]  Show WSL distros, harnesses & LSPs (--scan wakes & scans; --stop [distro] frees RAM)
  hm --json status        Output machine-readable JSON (also works with wsl, lsp, config theme list, etc.)
  hm --theme <id>         Override TUI color theme for this run (built-in or custom JSON theme id)
  hm --nerd / --no-nerd   Force Nerd Font or Unicode icons for this run (--no-mouse disables mouse mode)

${c.bold('Examples:')}
  hm                      # Open interactive TUI
  hm status --fresh       # Live check versions in table view
  hm update --all         # Update every outdated harness
  hm clean                # Delete leftover .old binaries
`);
}

async function cmdStatus(force = false) {
  const cfg = loadConfig();
  const detectDesktop = flags.has('--desktop')
    ? true
    : flags.has('--no-desktop')
      ? false
      : Boolean(cfg.detectDesktopApps);

  const [{ harnesses, artifacts }, desktopInfo] = await Promise.all([
    scanHostHarnesses(),
    detectDesktop ? scanDesktopApps() : Promise.resolve(null),
  ]);
  if (desktopInfo) attachDesktopApps(harnesses, desktopInfo);
  await checkLatestVersions(harnesses, { force, includeStars: false });

  if (flags.has('--json')) {
    console.log(JSON.stringify({ harnesses, artifacts, desktopApps: desktopInfo?.installed || [] }, null, 2));
    return;
  }

  const installed = harnesses.filter((h) => h.installed);
  console.log('');
  console.log(
    '  ' +
      padRight(c.bold('ID'), 11) +
      padRight(c.bold('HARNESS'), 19) +
      padRight(c.bold('INSTALLED'), 13) +
      padRight(c.bold('LATEST'), 13) +
      padRight(c.bold('STATUS'), 11) +
      padRight(c.bold('SOURCE'), 26) +
      c.bold('NOTES')
  );
  console.log('  ' + c.gray('─'.repeat(106)));

  for (const h of installed) {
    const notes = [];
    if (!h.inPath) notes.push(c.yellow('off PATH'));
    if (h.archMismatch) notes.push(c.yellow(`${h.arch}≠${h.hostArch}`));
    if (h.duplicates?.length) notes.push(c.yellow(`${h.duplicates.length} dup`));
    if (detectDesktop && h.desktopApp) notes.push(c.cyan(`app:${h.desktopApp.version || 'yes'}`));
    if (h.healthNote && h.health !== 'not-in-path') notes.push(c.red(h.healthNote));
    const latestCol = h.latestVersion || (h.updateStatus === 'managed' ? c.gray('via app') : '—');
    console.log(
      '  ' +
        padRight(c.cyan(h.id), 11) +
        padRight(h.name, 19) +
        padRight(h.installedVersion || '—', 13) +
        padRight(latestCol, 13) +
        padRight(statusBadge(h.updateStatus), 11) +
        padRight(h.source || '—', 26) +
        notes.join(' · ')
    );
  }

  const outdated = installed.filter((h) => h.updateStatus === 'outdated');
  const dups = installed.reduce((n, h) => n + (h.duplicates?.length || 0), 0);
  const broken = installed.filter((h) => h.health === 'needs-repair').length;
  const emulated = installed.filter((h) => h.archMismatch).length;
  const totalArtBytes = artifacts.reduce((n, a) => n + (a.sizeBytes || 0), 0);

  console.log('');
  console.log(
    `  ${c.bold(`${installed.length} installed`)} ${c.gray(`(${getPlatformLabel()} ${getHostArch()})`)} · ` +
      (outdated.length ? c.yellow(`${outdated.length} update(s) available`) : c.green('all checked up to date')) +
      (dups ? ` · ${c.yellow(`${dups} duplicate(s)`)}` : '') +
      (emulated ? ` · ${c.yellow(`${emulated} emulated`)}` : '') +
      (broken ? ` · ${c.red(`${broken} needs repair`)}` : '') +
      (artifacts.length ? ` · ${c.cyan(`${artifacts.length} leftover artifact(s) (${formatBytes(totalArtBytes)})`)}` : '')
  );
  if (desktopInfo && desktopInfo.installed.length > 0) {
    console.log(
      `  ${c.bold(`${desktopInfo.installed.length} desktop app(s):`)} ` +
        c.gray(desktopInfo.installed.map((a) => a.name).join(', ')) +
        `  (${c.bold('hm desktop')} for details)`
    );
  }
  if (outdated.length) {
    console.log(`  Run ${c.bold('hm update --all')} or open ${c.bold('hm')} TUI to update.`);
  }
  if (dups || broken || artifacts.length) {
    console.log(`  Run ${c.bold('hm doctor')} for duplicate/cleanup details.`);
  }
  console.log('');
}

async function cmdDoctor() {
  const { harnesses, artifacts } = await scanHostHarnesses();

  // `hm doctor --fix` -> run all pending repairs
  if (flags.has('--fix')) {
    await cmdRepair(harnesses, true);
    return;
  }

  // `hm doctor <id>` -> run that harness's native doctor command (e.g. `hermes doctor`, `claude doctor`)
  const targetId = positional[0]?.toLowerCase();
  if (targetId) {
    const target = harnesses.find((h) => h.installed && (h.id === targetId || h.commands.includes(targetId)));
    if (!target) {
      console.error(c.red(`Harness "${targetId}" is not installed on Windows.`));
      process.exitCode = 1;
      return;
    }
    if (!target.doctorAction) {
      console.log(c.yellow(`${target.name} does not expose a native doctor command.`));
      return;
    }
    if (target.health === 'needs-repair') {
      console.log(c.yellow(`Note: ${target.name} currently reports needing repair (${target.repairAction?.label || 'manual'}).`));
      console.log(c.gray(`Run \`hm repair ${target.id}\` first if native doctor fails.\n`));
    }
    console.log(c.bold(c.cyan(`Running ${target.doctorAction.label}…\n`)));
    const res = await runNativeDoctor(target, (line, isErr) => {
      (isErr ? console.error : console.log)(isErr ? c.red(line) : line);
    });
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  console.log(`\n${c.bold(c.cyan('Harness Doctor'))}\n`);
  let issueCount = 0;

  for (const h of harnesses) {
    if (h.health === 'needs-repair') {
      issueCount++;
      console.log(`  ${c.bold(c.red('[REPAIR]'))} ${c.bold(h.name)}: ${h.healthNote}`);
      if (h.healthDetail) {
        console.log(`           Log hint: ${c.yellow(h.healthDetail)}`);
      }
      if (h.staleLockPath) {
        console.log(`           Lock:     ${c.gray(h.staleLockPath)}`);
      }
      console.log(`           Fix:      Run ${c.bold(`hm repair ${h.id}`)} (or ${c.bold('hm doctor --fix')}, or press ${c.bold('[f]')} in Doctor tab)\n`);
    }
    if (h.installed && !h.inPath && h.addToPathAction) {
      issueCount++;
      console.log(`  ${c.bold(c.yellow('[PATH]'))}   ${c.bold(h.name)} is installed on disk but missing from PATH:`);
      console.log(`           Binary: ${h.activePath}`);
      console.log(`           Fix:    Press ${c.bold('[p]')} in hm to add ${c.cyan(h.addToPathAction.dir)} to User PATH\n`);
    }
    if (h.installed && h.duplicates?.length) {
      issueCount += h.duplicates.length;
      const actSz = h.sizeBytes ? `, ${formatBytes(h.sizeBytes)}` : '';
      console.log(`  ${c.bold(c.yellow('[DUPLICATE]'))} ${c.bold(h.name)} has ${h.duplicates.length + 1} installs:`);
      console.log(`           Active:    ${h.activePath} (${h.source}, v${h.installedVersion}${actSz})`);
      for (const d of h.duplicates) {
        const dSz = d.sizeBytes ? `, ${formatBytes(d.sizeBytes)}` : '';
        console.log(`           Duplicate: ${d.path} (${d.source}${d.version ? `, v${d.version}` : ''}${dSz}) — ${d.reason}`);
        if (d.removeAction) {
          console.log(`                      Remove: ${c.cyan(d.removeAction.label)}`);
        }
      }
      console.log(`           Resolve:   Run ${c.bold(`hm dedupe ${h.id}`)} (or press ${c.bold('[d]')} in Doctor tab)\n`);
    }
    if (h.installed && h.archMismatch) {
      issueCount++;
      console.log(`  ${c.bold(c.yellow('[ARCH]'))}   ${c.bold(h.name)} is ${c.yellow(h.arch)} on a ${c.green(h.hostArch)} host:`);
      console.log(`           Binary: ${h.activePath}`);
      if (h.archNote) console.log(`           Note:   ${c.gray(h.archNote)}`);
      if (h.fixArchAction) console.log(`           Action: ${c.cyan(h.fixArchAction.label)} (press ${c.bold('[f]')} in Doctor tab)\n`);
      else console.log('');
    }
    if (h.shimOnly) {
      issueCount++;
      console.log(`  ${c.gray('[SHIM]')}   ${h.name}: ${h.healthNote} (${h.activePath})\n`);
    }
  }

  if (artifacts.length) {
    issueCount += artifacts.length;
    const total = artifacts.reduce((s, a) => s + (a.sizeBytes || 0), 0);
    console.log(`  ${c.bold(c.cyan('[LEFTOVERS]'))} ${artifacts.length} leftover backup artifact(s) (${formatBytes(total)}):`);
    for (const a of artifacts) {
      console.log(`           ${padRight(a.type, 11)} ${padRight(formatBytes(a.sizeBytes), 10)} ${a.path}`);
    }
    console.log(`\n           Run ${c.bold('hm clean')} to remove .old binaries (or ${c.bold('hm clean --all')} to also delete .broken-* dirs).\n`);
  }

  const nativeDocs = harnesses.filter((h) => h.installed && h.doctorAction);
  if (nativeDocs.length) {
    console.log(`  ${c.bold('Native harness doctors available:')}`);
    for (const h of nativeDocs) {
      console.log(`           ${padRight(c.cyan(`hm doctor ${h.id}`), 26)} -> ${c.gray(h.doctorAction.label)}`);
    }
    console.log('');
  }

  if (issueCount === 0) {
    console.log(`  ${c.green('All clean! No duplicates, broken installs, or leftover binaries found.')}\n`);
  }
}

async function cmdRepair(preScanned = null, fixAll = false) {
  const harnesses = preScanned || (await scanHostHarnesses()).harnesses;
  const installed = harnesses.filter((h) => h.installed);
  const targetId = fixAll ? null : positional[0]?.toLowerCase();

  const onLine = (line, isErr) => {
    (isErr ? console.error : console.log)(isErr ? c.red(line) : line);
  };

  let targets = [];
  if (fixAll || flags.has('--all') || !targetId) {
    targets = installed.filter((h) => h.health === 'needs-repair' && h.repairAction?.cmd);
    if (targets.length === 0) {
      console.log(c.green('No broken harnesses currently need repair.'));
      return;
    }
  } else {
    const found = installed.find((h) => h.id === targetId || h.commands.includes(targetId));
    if (!found) {
      console.error(c.red(`Harness "${targetId}" is not installed on Windows.`));
      process.exitCode = 1;
      return;
    }
    if (!found.repairAction?.cmd) {
      console.error(c.yellow(`${found.name} has no automated repair command configured.`));
      process.exitCode = 1;
      return;
    }
    targets = [found];
  }

  let allOk = true;
  for (const h of targets) {
    const res = await repairHostHarness(h, onLine, { runDoctorAfter: true });
    if (!res.ok) allOk = false;
  }
  process.exitCode = allOk ? 0 : 1;
}

async function cmdDedupe() {
  const { harnesses } = await scanHostHarnesses();
  const withDups = harnesses.filter((h) => h.installed && h.duplicates?.length > 0);
  const dryRun = flags.has('--dry-run');

  if (withDups.length === 0) {
    console.log(c.green('No duplicate harness installations detected.'));
    return;
  }

  const targetId = positional[0]?.toLowerCase();
  let target = null;
  if (targetId) {
    target = withDups.find((h) => h.id === targetId || h.commands.includes(targetId));
    if (!target) {
      console.error(c.red(`No duplicates found for "${targetId}". Harnesses with duplicates: ${withDups.map((h) => h.id).join(', ')}`));
      process.exitCode = 1;
      return;
    }
  } else if (withDups.length === 1) {
    target = withDups[0];
  } else {
    console.log(`\n${c.bold(c.cyan('Harnesses with duplicate installations:'))}\n`);
    for (const h of withDups) {
      console.log(`  ${padRight(c.cyan(h.id), 12)} ${h.name} (${h.duplicates.length + 1} copies)`);
    }
    console.log(`\nRun ${c.bold('hm dedupe <id>')} to choose which copy to keep.\n`);
    return;
  }

  const copies = [
    {
      index: 1,
      role: 'ACTIVE',
      source: target.source,
      version: target.installedVersion,
      path: target.activePath,
      sizeBytes: target.sizeBytes,
      removeAction: target.removeAction,
    },
    ...target.duplicates.map((d, i) => ({
      index: i + 2,
      role: 'DUPLICATE',
      source: d.source,
      version: d.version || 'unknown',
      path: d.path,
      sizeBytes: d.sizeBytes,
      removeAction: d.removeAction,
    })),
  ];

  console.log(`\n${c.bold(c.cyan(`Deduplicate ${target.name}`))} (${copies.length} installs found)\n`);
  for (const cp of copies) {
    const badge = cp.role === 'ACTIVE' ? c.green('[ACTIVE]   ') : c.yellow('[DUPLICATE]');
    const sz = cp.sizeBytes ? ` (${formatBytes(cp.sizeBytes)})` : '';
    console.log(`  ${c.bold(`[${cp.index}]`)} ${badge} ${c.bold(cp.source)}  v${cp.version}${sz}`);
    console.log(`      Path:   ${c.gray(cp.path)}`);
    console.log(`      Remove: ${c.gray(cp.removeAction?.label || 'Manual removal')}`);
  }
  console.log('');

  if (dryRun) {
    const defaultRemove = copies.slice(1);
    console.log(c.bold('Dry-run preview (if keeping [1] Active):'));
    for (const r of defaultRemove) {
      console.log(`  Would run: ${c.cyan(r.removeAction?.label || 'Manual')}`);
    }
    console.log('');
    return;
  }

  if (!process.stdin.isTTY) {
    console.error('Interactive selection requires a TTY. Run `hm dedupe` in Windows Terminal, or pass `--dry-run` to preview.');
    process.exitCode = 1;
    return;
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const choice = (await rl.question(`Which copy do you want to KEEP? [1-${copies.length}, or q to cancel]: `)).trim().toLowerCase();
    if (!choice || choice === 'q') {
      console.log(c.gray('Cancelled.'));
      return;
    }
    const keepIdx = Number(choice);
    if (!Number.isInteger(keepIdx) || keepIdx < 1 || keepIdx > copies.length) {
      console.error(c.red(`Invalid selection: ${choice}`));
      process.exitCode = 1;
      return;
    }

    const keep = copies[keepIdx - 1];
    const toRemove = copies.filter((_, idx) => idx !== keepIdx - 1);

    console.log(`\n  ${c.green('KEEP:')}   [${keep.index}] ${keep.source} (${keep.path})`);
    for (const r of toRemove) {
      console.log(`  ${c.red('REMOVE:')} [${r.index}] ${r.source} -> ${c.cyan(r.removeAction?.label || 'Manual')}`);
    }

    const confirm = (await rl.question(`\nProceed with removing ${toRemove.length} copy/copies? [y/N]: `)).trim().toLowerCase();
    if (confirm !== 'y' && confirm !== 'yes') {
      console.log(c.gray('Cancelled.'));
      return;
    }

    const onLine = (line, isErr) => (isErr ? console.error : console.log)(isErr ? c.red(line) : line);
    let allOk = true;
    for (const r of toRemove) {
      console.log(c.bold(c.cyan(`\n=== Removing [${r.index}] ${r.source} ===`)));
      const res = await removeInstallAction(r.removeAction, onLine);
      if (!res.ok) allOk = false;
    }

    console.log(allOk ? c.green(`\nDone! ${target.name} is now deduplicated.`) : c.yellow('\nFinished with some warnings/errors above.'));
    process.exitCode = allOk ? 0 : 1;
  } finally {
    rl.close();
  }
}

async function cmdClean() {
  const { artifacts } = await scanHostHarnesses();
  const includeDirs = flags.has('--all');
  const purge = flags.has('--purge') || includeDirs;
  const keepLatestOld = !purge && Boolean(loadConfig().keepLatestOldBackup);
  if (artifacts.length === 0) {
    console.log(c.green('No leftover backup artifacts to clean.'));
    return;
  }
  const res = cleanLeftoverArtifacts(artifacts, { includeDirs, keepLatestOld });
  console.log(c.green(`Removed ${res.removedCount} artifact(s), freed ${formatBytes(res.freedBytes)}.`));
  if (res.keptCount > 0) {
    console.log(c.gray(`Kept ${res.keptCount} newest .old binary for rollback (pass --purge or --all to delete everything).`));
  }
  if (!includeDirs && artifacts.some((a) => a.isDirectory)) {
    console.log(c.gray('Skipped .broken-* directories (pass --all to remove them too).'));
  }
  for (const e of res.errors) {
    console.error(c.red(`Failed to remove ${e.path}: ${e.error}`));
  }
  if (res.errors.length > 0) {
    process.exitCode = 1;
  }
}

async function cmdDiscover() {
  const cfg = loadConfig();
  const kindFilter = positional[0]?.toLowerCase() || 'all';
  const aliasMap = {
    all: 'all',
    new: 'new',
    newest: 'new',
    cli: 'cli',
    tui: 'cli',
    app: 'app',
    apps: 'app',
    desktop: 'app',
    util: 'utility',
    utils: 'utility',
    utility: 'utility',
    utilities: 'utility',
    mcp: 'mcp',
    mcps: 'mcp',
    skill: 'skill',
    skills: 'skill',
    lsp: 'lsp',
    lsps: 'lsp',
  };
  const normFilter = aliasMap[kindFilter] || kindFilter;
  const needsHarnesses = normFilter === 'all' || normFilter === 'cli' || normFilter === 'new';
  const needsDesktop = (normFilter === 'all' || normFilter === 'app' || normFilter === 'new') && (flags.has('--desktop') || (!flags.has('--no-desktop') && cfg.detectDesktopApps));

  const [hostRes, desktopInfo, regRes] = await Promise.all([
    needsHarnesses ? scanHostHarnesses() : Promise.resolve({ harnesses: [] }),
    needsDesktop ? scanDesktopApps() : Promise.resolve({ apps: [], installed: [], appxAvailable: false }),
    refreshRemoteRegistry({ force: flags.has('--fresh') }).catch(() => null),
  ]);
  const harnesses = hostRes.harnesses;
  if (needsHarnesses) {
    await checkLatestVersions(harnesses, { force: flags.has('--fresh'), includeStars: true });
  }
  const ecosystem = scanEcosystem();
  let limitPerCat = typeof cfg.discoverLimitPerCategory === 'number' ? cfg.discoverLimitPerCategory : 10;
  if (cliLimitOverride !== null) {
    if (cliLimitOverride.toLowerCase() === 'all' || cliLimitOverride === '0') {
      limitPerCat = 0;
    } else {
      const parsed = Number(cliLimitOverride);
      if (!Number.isInteger(parsed) || parsed < 1) {
        console.error(c.red(`Invalid --limit value "${cliLimitOverride}". Use a positive integer or "all".`));
        process.exitCode = 1;
        return;
      }
      limitPerCat = parsed;
    }
  }
  // Filter & sort the full catalog FIRST, then cap per category so `new` and filtered items aren't dropped early
  const fullItems = buildDiscoverCatalog({ harnesses, desktopInfo, ecosystem }, { registry: regRes?.registry });
  const filtered =
    normFilter === 'all'
      ? fullItems
      : normFilter === 'new'
        ? fullItems.filter((it) => it.isNew).sort((a, b) => (b.addedAt || '').localeCompare(a.addedAt || ''))
        : normFilter === 'cli'
          ? fullItems.filter((it) => it.discoverKind === 'cli' || it.discoverKind === 'tui')
          : fullItems.filter((it) => it.discoverKind === normFilter);
  const items = applyDiscoverCategoryLimit(filtered, limitPerCat);

  if (flags.has('--json')) {
    console.log(JSON.stringify(items, null, 2));
    return;
  }

  console.log(`\n${c.bold(c.cyan(`Discover AI Harnesses, Apps, Utilities, MCPs & Skills (${normFilter})`))}\n`);
  console.log(
    '  ' +
      padRight(c.bold('TYPE'), 8) +
      padRight(c.bold('ID'), 24) +
      padRight(c.bold('NAME'), 24) +
      padRight(c.bold('STARS'), 8) +
      c.bold('DESCRIPTION')
  );
  console.log('  ' + c.gray('─'.repeat(112)));

  for (const h of items) {
    const kindStr = h.discoverKind === 'utility' ? 'UTIL' : (h.discoverKind || 'cli').toUpperCase();
    const newTag = h.isNew ? ` ${c.yellow('[NEW]')}` : '';
    const stateTag = h.alreadyInstalled ? ` ${c.green('[installed]')}` : '';
    console.log(
      '  ' +
        padRight(c.yellow(kindStr), 8) +
        padRight(c.cyan(h.id), 24) +
        padRight(h.name, 24) +
        padRight(h.stars ? c.yellow(formatStars(h.stars)) : c.gray('—'), 8) +
        h.description +
        newTag +
        stateTag
    );
    console.log('  ' + ' '.repeat(32) + c.gray(`Install: ${h.defaultInstall?.label || 'Manual'}`));
  }
  console.log(
    `\n  Filter: ${c.bold('hm discover [new|cli|apps|utils|mcp|skills|lsp]')}  ·  Cap: ${c.bold(limitPerCat > 0 ? `top ${limitPerCat}/cat` : 'all')} (--limit <N|all>)  ·  Install: ${c.bold('hm install <id>')}\n`
  );
}

async function cmdUpdate() {
  const { harnesses } = await scanHostHarnesses();
  await checkLatestVersions(harnesses, { force: true, includeStars: false });
  const installed = harnesses.filter((h) => h.installed);

  const onLine = (line, isErr) => {
    (isErr ? console.error : console.log)(isErr ? c.red(line) : line);
  };

  if (flags.has('--all')) {
    const targets = installed.filter((h) => !h.ignored && !h.pinnedVersion && h.updateStatus === 'outdated' && h.updateAction?.cmd);
    if (targets.length === 0) {
      console.log(c.green('All updatable harnesses are already up to date!'));
      return;
    }
    let failed = 0;
    for (const h of targets) {
      console.log(c.bold(c.cyan(`\n=== Updating ${h.name} (${h.installedVersion} -> ${h.latestVersion}) ===`)));
      const res = await updateHostHarness(h, onLine);
      if (!res.ok) failed++;
    }
    if (failed > 0) process.exitCode = 1;
    return;
  }

  const targetId = positional[0]?.toLowerCase();
  if (!targetId) {
    console.error('Specify a harness id (e.g. `hm update claude`) or `--all`.');
    process.exitCode = 1;
    return;
  }

  const target = installed.find((h) => h.id === targetId || h.commands.includes(targetId));
  if (!target) {
    console.error(c.red(`Harness "${targetId}" is not installed on Windows.`));
    process.exitCode = 1;
    return;
  }

  console.log(c.bold(c.cyan(`Updating ${target.name}…`)));
  const res = await updateHostHarness(target, onLine);
  process.exitCode = res.ok ? 0 : 1;
}

async function cmdInstall() {
  const targetId = positional[0]?.toLowerCase();
  if (!targetId) {
    console.error('Specify a canonical id from `hm discover` (e.g. `hm install gemini`, `hm install util-tokenade`, `hm install skill-superpowers`).');
    process.exitCode = 1;
    return;
  }
  const cfg = loadConfig();
  const detectDesktop = flags.has('--desktop') || (!flags.has('--no-desktop') && cfg.detectDesktopApps);
  const [{ harnesses }, desktopInfo] = await Promise.all([
    scanHostHarnesses(),
    detectDesktop ? scanDesktopApps() : Promise.resolve({ apps: [], installed: [], appxAvailable: false }),
  ]);
  const ecosystem = scanEcosystem();

  const resolveCandidates = (registryOverride = null) => {
    const discoverItems = buildDiscoverCatalog(
      { harnesses, desktopInfo, ecosystem },
      { includeInstalledApps: true, includeInstalledHarnesses: true, ...(registryOverride ? { registry: registryOverride } : {}) }
    );
    const scannedCliIds = new Set();
    const allCandidates = [];
    for (const h of harnesses) {
      const key = h.id.toLowerCase();
      if (!scannedCliIds.has(key)) {
        scannedCliIds.add(key);
        allCandidates.push({ ...h, _kind: 'cli' });
      }
    }
    for (const it of discoverItems) {
      const key = it.id.toLowerCase();
      // Only deduplicate the Discover mirror of an already-scanned local CLI harness;
      // preserve distinct items across categories so cross-category ID collisions are caught as ambiguous.
      const isScannedHarnessMirror =
        scannedCliIds.has(key) && (it.discoverKind === 'cli' || it.discoverKind === 'tui') && !it.fromRemoteRegistry;
      if (isScannedHarnessMirror) continue;
      allCandidates.push(it);
    }
    // 1. Prefer exact canonical ID match — reject if multiple distinct items collide on the exact ID
    const exactMatches = allCandidates.filter((it) => it.id.toLowerCase() === targetId);
    if (exactMatches.length === 1) return { target: exactMatches[0], exact: true, ambiguous: null };
    if (exactMatches.length > 1) return { target: null, exact: true, ambiguous: exactMatches };
    // 2. Fallback to short alias / command ONLY when unambiguous (matches exactly 1 item)
    const aliasMatches = allCandidates.filter(
      (it) =>
        it.id.toLowerCase().replace(/^(?:app|util|mcp|skill|lsp)-/, '') === targetId ||
        (Array.isArray(it.commands) && it.commands.some((cmdName) => cmdName.toLowerCase() === targetId)) ||
        (it.checkCmd && it.checkCmd.toLowerCase() === targetId)
    );
    if (aliasMatches.length === 1) return { target: aliasMatches[0], exact: false, ambiguous: null };
    if (aliasMatches.length > 1) return { target: null, exact: false, ambiguous: aliasMatches };
    return { target: null, exact: false, ambiguous: null };
  };

  let resolved = resolveCandidates();
  // Whenever there is no exact canonical ID locally (miss, alias-only, or ambiguous alias),
  // refresh the remote registry once so a fresh canonical remote ID wins before alias ambiguity.
  if (!resolved.exact) {
    const regRes = await refreshRemoteRegistry({ force: true }).catch(() => null);
    if (regRes?.registry) {
      resolved = resolveCandidates(regRes.registry);
    }
  }
  if (resolved.ambiguous) {
    if (resolved.exact) {
      const details = resolved.ambiguous
        .map((m) => `${m.id} (${m.discoverKind || m._kind || 'item'}: ${m.name})`)
        .join(', ');
      console.error(
        c.red(`Conflicting exact ID "${targetId}" across multiple items: ${details}. Rename the custom entry or install via the TUI Discover tab.`)
      );
    } else {
      console.error(
        c.red(`Ambiguous ID "${targetId}". Specify one of: ${resolved.ambiguous.map((m) => m.id).join(', ')}`)
      );
    }
    process.exitCode = 1;
    return;
  }
  const target = resolved.target;

  if (!target) {
    console.error(c.red(`Unknown item "${targetId}". Run \`hm discover\` to see available IDs.`));
    process.exitCode = 1;
    return;
  }
  if (target.alreadyInstalled && target.discoverKind === 'app') {
    console.log(c.green(`${target.name} is already installed on this machine.`));
    return;
  }
  console.log(c.bold(c.cyan(`Installing ${target.name}…`)));
  const res = await installDiscoverHarness(target, (line, isErr) => {
    (isErr ? console.error : console.log)(isErr ? c.red(line) : line);
  });
  process.exitCode = res.ok ? 0 : 1;
}

async function cmdDesktop() {
  const cfg = loadConfig();
  const [{ harnesses }, desktopInfo] = await Promise.all([
    scanHostHarnesses(),
    scanDesktopApps(),
  ]);

  if (flags.has('--json')) {
    console.log(JSON.stringify({ enabled: cfg.detectDesktopApps, ...desktopInfo }, null, 2));
    return;
  }

  console.log(`\n${c.bold(c.cyan('Companion AI Desktop Apps'))}\n`);
  if (desktopInfo.installed.length === 0) {
    console.log(`  ${c.gray('No companion AI desktop apps detected.')}\n`);
    return;
  }

  console.log(
    '  ' +
      padRight(c.bold('APP'), 20) +
      padRight(c.bold('VERSION'), 18) +
      padRight(c.bold('ARCH'), 9) +
      padRight(c.bold('SOURCE'), 15) +
      padRight(c.bold('LINKED CLI'), 18) +
      c.bold('PATH')
  );
  console.log('  ' + c.gray('─'.repeat(114)));

  for (const app of desktopInfo.installed) {
    const linked = app.harnessId ? harnesses.find((h) => h.id === app.harnessId) : null;
    const archCol = app.archMismatch
      ? c.yellow(`${icons.warn} ${app.arch}`)
      : app.arch
        ? c.green(app.arch)
        : c.gray('—');
    const cliCol = linked
      ? linked.installed
        ? c.green(`${icons.cli} ${linked.id} ${linked.installedVersion || ''}`.trim())
        : c.gray(`${icons.avail} ${linked.id} (off)`)
      : c.gray('—');
    console.log(
      '  ' +
        padRight(c.bold(app.name), 19) + ' ' +
        padRight(app.version || '—', 17) + ' ' +
        padRight(archCol, 8) + ' ' +
        padRight(app.source || '—', 14) + ' ' +
        padRight(cliCol, 17) + ' ' +
        c.gray(app.installPath || '—')
    );
  }

  console.log('');
  console.log(
    `  ${c.bold(`${desktopInfo.installed.length} detected`)} · Auto-detect in TUI/status: ` +
      (cfg.detectDesktopApps ? c.green('ON') : c.yellow('OFF')) +
      c.gray(` (toggle via \`hm config desktop ${cfg.detectDesktopApps ? 'off' : 'on'}\` or [a] in Desktop tab)`)
  );
  if (!desktopInfo.appxAvailable) {
    console.log(`  ${c.yellow('Note:')} MSIX Store package query was unavailable in this shell (showing direct .exe installs only).`);
  }
  console.log('');
}

function cmdConfig() {
  const key = positional[0]?.toLowerCase();
  const val = positional[1]?.toLowerCase();

  if (!key) {
    const cfg = loadConfig();
    const iconState = resolveIconMode(cfg.icons, cliIconOverride);
    console.log(`\n${c.bold(c.cyan('Harness Manager Config'))}`);
    console.log(`  File:              ${c.gray(getConfigPath())}`);
    console.log(`  detectDesktopApps: ${cfg.detectDesktopApps ? c.green('on') : c.yellow('off')}`);
    const activeTheme = getTheme();
    console.log(
      `  theme:             ${c.cyan(activeTheme.id)} ${c.gray(`(${activeTheme.name})`)}${activeTheme.custom ? ` ${c.yellow('[custom]')}` : ''}`
    );
    console.log(`  themesDir:         ${c.gray(sanitizeText(getThemesDir()).replace(/[\r\n\x80-\x9f]+/g, ' '))}`);
    console.log(`  mouse:             ${(cfg.mouse ?? true) ? c.green('on') : c.yellow('off')}`);
    console.log(`  keepLatestOld:     ${(cfg.keepLatestOldBackup ?? true) ? c.green('on') : c.yellow('off')}`);
    const lim = typeof cfg.discoverLimitPerCategory === 'number' ? cfg.discoverLimitPerCategory : 10;
    console.log(`  discoverLimit:     ${c.cyan(lim > 0 ? `${lim} per category` : 'all (unlimited)')}`);
    console.log(`  registryUrl:       ${c.gray(cfg.registryUrl || DEFAULT_REGISTRY_URL)}`);
    console.log(
      `  icons:             ${c.cyan(cfg.icons || 'auto')} ${c.gray(`(active: ${iconState.mode} · ${iconState.detection.reason})`)}`
    );
    const pins = Object.entries(cfg.pinnedVersions || {});
    if (pins.length > 0) {
      console.log(`  pinnedVersions:    ${c.cyan(pins.map(([k, v]) => `${k}=${v}`).join(', '))}`);
    }
    if ((cfg.customHarnesses || []).length > 0) {
      console.log(`  customHarnesses:   ${c.cyan(cfg.customHarnesses.map((h) => h.id).join(', '))}`);
    }
    if (iconState.detection.installedFonts.length > 0) {
      console.log(`  nerdFontsFound:    ${c.gray(iconState.detection.installedFonts.join(', '))}`);
    }
    console.log(
      `\n  Examples: ${c.bold('hm config theme catppuccin-mocha')}  ·  ${c.bold('hm config theme list')}  ·  ${c.bold('hm config desktop on|off')}\n`
    );
    return;
  }

  if (key === 'theme' || key === 'themes') {
    const all = listThemes();
    const themesDir = getThemesDir();
    const warnings = getCustomThemeWarnings();
    if (!val || val === 'list') {
      const activeId = getTheme().id;
      if (flags.has('--json')) {
        console.log(
          JSON.stringify(
            {
              activeTheme: activeId,
              themesDir,
              themes: all.map((t) => ({
                id: t.id,
                name: t.name,
                mode: t.mode,
                description: t.description,
                custom: Boolean(t.custom),
                ...(t.filePath ? { filePath: t.filePath } : {}),
              })),
              warnings,
            },
            null,
            2
          )
        );
        return;
      }
      const customCount = all.filter((t) => t.custom).length;
      const builtInCount = all.length - customCount;
      const countSummary =
        customCount > 0 ? `${all.length}: ${builtInCount} built-in, ${customCount} custom` : `${all.length}`;
      console.log(`\n${c.bold(c.cyan(`Available TUI Themes (${countSummary})`))}\n`);
      for (const t of all) {
        const mark = t.id === activeId ? c.green('●') : ' ';
        const customTag = t.custom ? ` ${c.yellow('[custom]')}` : '';
        console.log(
          `  ${mark} ${renderThemeSwatches(t)}  ${padRight(c.cyan(t.id), 22)} ${padRight(t.name, 22)} ${padRight(c.gray(t.mode), 6)} ${c.gray(t.description)}${customTag}`
        );
      }
      const cleanDisplay = (s) => sanitizeText(s).replace(/[\r\n\x80-\x9f]+/g, ' ').trim();
      console.log(`\n  Custom themes dir: ${c.gray(cleanDisplay(themesDir))}`);
      if (warnings.length > 0) {
        console.log(`\n  ${c.bold(c.yellow(`Custom theme warning(s) (${warnings.length}):`))}`);
        for (const w of warnings) {
          console.log(`    ${c.yellow('!')} ${c.gray(cleanDisplay(w.file))}: ${cleanDisplay(w.message)}`);
        }
      }
      console.log(`\n  Apply via ${c.bold('hm config theme <id>')} or press ${c.bold('[t]')} inside ${c.bold('hm')} for live preview.\n`);
      return;
    }
    const matched = all.find((t) => t.id === val.toLowerCase());
    if (!matched) {
      const safeVal = sanitizeText(val).replace(/[\r\n\x80-\x9f]+/g, ' ').trim();
      console.error(c.red(`Unknown theme "${safeVal}". Run \`hm config theme list\` to see all ${all.length} themes.`));
      process.exitCode = 1;
      return;
    }
    const res = saveConfig({ theme: matched.id });
    if (!res.ok) {
      const safePath = sanitizeText(res.path).replace(/[\r\n\x80-\x9f]+/g, ' ').trim();
      const safeErr = sanitizeText(res.error).replace(/[\r\n\x80-\x9f]+/g, ' ').trim();
      console.error(c.red(`Failed to save theme "${matched.id}" to ${safePath}: ${safeErr}`));
      process.exitCode = 1;
      return;
    }
    setTheme(matched.id);
    const customTag = matched.custom ? ` ${c.yellow('[custom]')}` : '';
    console.log(`Theme set to ${c.green(matched.name)} (${c.cyan(matched.id)})${customTag} ${renderThemeSwatches(matched)}`);
    return;
  }

  if (key === 'desktop' || key === 'detectdesktopapps') {
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      console.error('Usage: hm config desktop <on|off>');
      process.exitCode = 1;
      return;
    }
    const enabled = val === 'on' || val === 'true';
    saveConfig({ detectDesktopApps: enabled });
    console.log(
      `Desktop app detection is now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(getConfigPath())}).`
    );
    return;
  }

  if (key === 'icons' || key === 'nerd' || key === 'nerdfont') {
    const normalized = val === 'on' || val === 'true' ? 'nerd' : val === 'off' || val === 'false' ? 'unicode' : val;
    if (normalized !== 'auto' && normalized !== 'nerd' && normalized !== 'unicode') {
      console.error('Usage: hm config icons <auto|nerd|unicode>');
      process.exitCode = 1;
      return;
    }
    saveConfig({ icons: normalized });
    const resolved = resolveIconMode(normalized, null);
    console.log(
      `Icon mode set to ${c.cyan(normalized)} (active: ${c.green(resolved.mode)} — ${resolved.detection.reason}).`
    );
    return;
  }

  if (key === 'mouse') {
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      console.error('Usage: hm config mouse <on|off>');
      process.exitCode = 1;
      return;
    }
    const enabled = val === 'on' || val === 'true';
    saveConfig({ mouse: enabled });
    console.log(
      `TUI mouse clicks & wheel scrolling are now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(getConfigPath())}).`
    );
    return;
  }

  if (key === 'keep-backup' || key === 'keeplatestoldbackup') {
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      console.error('Usage: hm config keep-backup <on|off>');
      process.exitCode = 1;
      return;
    }
    const enabled = val === 'on' || val === 'true';
    saveConfig({ keepLatestOldBackup: enabled });
    console.log(`Smart .old backup retention is now ${enabled ? c.green('ON') : c.yellow('OFF')}.`);
    return;
  }

  if (key === 'pin') {
    const id = val;
    const ver = positional[2];
    if (!id) {
      console.error('Usage: hm config pin <harness-id> <version|off>');
      process.exitCode = 1;
      return;
    }
    const cfg = loadConfig();
    const pins = { ...(cfg.pinnedVersions || {}) };
    if (!ver || ver.toLowerCase() === 'off' || ver.toLowerCase() === 'none') {
      delete pins[id];
      saveConfig({ pinnedVersions: pins });
      console.log(`Unpinned ${c.cyan(id)}.`);
    } else {
      pins[id] = ver;
      saveConfig({ pinnedVersions: pins });
      console.log(`Pinned ${c.cyan(id)} to ${c.green(ver)} (will be skipped in \`hm update --all\`).`);
    }
    return;
  }

  if (key === 'registry' || key === 'registryurl') {
    if (!val || val === 'default' || val === 'reset') {
      saveConfig({ registryUrl: null });
      console.log(`Discover registry URL reset to default (${c.gray(DEFAULT_REGISTRY_URL)}).`);
      return;
    }
    try {
      const u = new URL(positional[1]);
      if (u.protocol !== 'https:') throw new Error('must use https://');
      saveConfig({ registryUrl: u.toString() });
      console.log(`Discover registry URL set to ${c.cyan(u.toString())}.`);
    } catch {
      console.error(c.red('Usage: hm config registry <https://...|default>'));
      process.exitCode = 1;
    }
    return;
  }

  if (key === 'discover-limit' || key === 'discoverlimit' || key === 'limit') {
    if (!val) {
      console.error('Usage: hm config discover-limit <number|all> (e.g. `hm config discover-limit 10` or `all`)');
      process.exitCode = 1;
      return;
    }
    if (val === 'all' || val === '0' || val === 'off' || val === 'none') {
      saveConfig({ discoverLimitPerCategory: 0 });
      console.log(`Discover per-category limit set to ${c.cyan('all (unlimited)')}.`);
      return;
    }
    const n = Number(val);
    if (!Number.isInteger(n) || n < 1 || n > 100) {
      console.error(c.red('Usage: hm config discover-limit <1..100|all>'));
      process.exitCode = 1;
      return;
    }
    saveConfig({ discoverLimitPerCategory: n });
    console.log(`Discover per-category limit set to ${c.cyan(`${n} per category`)}.`);
    return;
  }

  console.error(c.red(`Unknown config key: ${key}. Supported: theme, desktop, icons, mouse, keep-backup, discover-limit, registry, pin`));
  process.exitCode = 1;
}

async function cmdPs() {
  const procInfo = await scanRunningProcesses();
  if (flags.has('--json')) {
    console.log(JSON.stringify({
      available: procInfo.available,
      wslVm: procInfo.wslVm,
      totalAiRamBytes: procInfo.totalAiRamBytes,
      activeProcesses: procInfo.activeProcesses,
    }, null, 2));
    return;
  }

  console.log(`\n${c.bold(c.cyan('Live AI Processes & RAM'))}\n`);
  if (procInfo.wslVm.running) {
    console.log(`  ${c.bold('WSL2 VM (vmmemWSL):')} ${c.yellow(formatBytes(procInfo.wslVm.ramBytes))}\n`);
  } else if (IS_WIN) {
    console.log(`  ${c.gray('WSL2 VM (vmmemWSL): stopped (0 B)')}\n`);
  }

  if (procInfo.activeProcesses.length === 0) {
    console.log(`  ${c.gray('No tracked AI harnesses or companion apps detected in process list.')}\n`);
    return;
  }

  console.log('  ' + padRight(c.bold('PROCESS'), 24) + padRight(c.bold('COUNT'), 8) + c.bold('RAM'));
  console.log('  ' + c.gray('─'.repeat(46)));
  for (const p of procInfo.activeProcesses) {
    console.log(
      '  ' +
        padRight(c.cyan(p.name), 24) +
        padRight(String(p.pidCount), 8) +
        c.bold(formatBytes(p.ramBytes))
    );
  }
  console.log(`\n  ${c.bold('Total tracked AI RAM:')} ${c.cyan(formatBytes(procInfo.totalAiRamBytes))}\n`);
}

function cmdMcp() {
  const eco = scanEcosystem();
  if (flags.has('--json')) {
    console.log(JSON.stringify(eco.mcpServers, null, 2));
    return;
  }
  console.log(`\n${c.bold(c.cyan('Configured MCP Servers'))}\n`);
  if (eco.mcpServers.length === 0) {
    console.log(`  ${c.gray('No MCP servers found in local harness configs.')}\n`);
    return;
  }
  console.log(
    '  ' +
      padRight(c.bold('SERVER'), 22) +
      padRight(c.bold('TOOL'), 16) +
      padRight(c.bold('TYPE'), 10) +
      c.bold('TARGET')
  );
  console.log('  ' + c.gray('─'.repeat(92)));
  for (const s of eco.mcpServers) {
    const nameCol = s.broken ? c.red(s.name) : c.cyan(s.name);
    const note = s.broken ? c.red(' [missing bin]') : s.sharedCount > 1 ? c.gray(` (${s.sharedCount}x)`) : '';
    console.log(
      '  ' +
        padRight(nameCol, 22) +
        padRight(s.source, 16) +
        padRight(s.transport, 10) +
        c.gray(s.target) +
        note
    );
  }
  console.log(`\n  ${c.bold(`${eco.mcpServers.length} MCP server entry(ies)`)} across local configs.\n`);
}

function cmdSkills() {
  const eco = scanEcosystem();
  if (flags.has('--json')) {
    console.log(JSON.stringify(eco.skills, null, 2));
    return;
  }
  console.log(`\n${c.bold(c.cyan('Installed Agent Skills'))}\n`);
  if (eco.skills.length === 0) {
    console.log(`  ${c.gray('No SKILL.md entries found in ~/.agents/skills, ~/.claude/skills, or Antigravity.')}\n`);
    return;
  }
  console.log('  ' + padRight(c.bold('SKILL'), 30) + padRight(c.bold('SCOPES'), 24) + c.bold('DESCRIPTION'));
  console.log('  ' + c.gray('─'.repeat(104)));
  for (const sk of eco.skills) {
    console.log(
      '  ' +
        padRight(c.cyan(sk.name), 30) +
        padRight(c.gray(sk.scopes.join(', ')), 24) +
        (sk.description || '—').slice(0, 52)
    );
  }
  console.log(`\n  ${c.bold(`${eco.skills.length} skill(s)`)} detected.\n`);
}

function cmdSessions() {
  const filterId = positional[0]?.toLowerCase() || null;
  const sessions = scanRecentSessions(20, filterId);
  if (flags.has('--json')) {
    console.log(JSON.stringify(sessions, null, 2));
    return;
  }
  console.log(`\n${c.bold(c.cyan('Recent AI Coding Sessions'))}\n`);
  if (sessions.length === 0) {
    console.log(`  ${c.gray('No recent local sessions found.')}\n`);
    return;
  }
  console.log(
    '  ' +
      padRight(c.bold('HARNESS'), 17) +
      padRight(c.bold('AGE'), 10) +
      padRight(c.bold('TITLE / PROJECT'), 38) +
      c.bold('RESUME COMMAND')
  );
  console.log('  ' + c.gray('─'.repeat(106)));
  for (const s of sessions) {
    console.log(
      '  ' +
        padRight(c.cyan(s.harnessName), 17) +
        padRight(c.gray(formatRelativeAge(s.mtimeMs)), 10) +
        padRight(s.title, 38) +
        c.gray(s.resumeLabel)
    );
  }
  console.log('');
}

async function cmdChangelog() {
  const targetId = positional[0]?.toLowerCase();
  if (!targetId) {
    console.error('Usage: hm changelog <harness-id> (e.g. `hm changelog claude`)');
    process.exitCode = 1;
    return;
  }
  const { harnesses } = await scanHostHarnesses();
  const target = harnesses.find((h) => h.id === targetId || h.commands.includes(targetId));
  if (!target) {
    console.error(c.red(`Unknown harness "${targetId}".`));
    process.exitCode = 1;
    return;
  }
  const notes = await fetchReleaseNotes(target, { force: flags.has('--fresh') });
  if (flags.has('--json')) {
    console.log(JSON.stringify(notes, null, 2));
    return;
  }
  console.log(`\n${c.bold(c.cyan(`${target.name} — Release Notes (${notes.version})`))}`);
  console.log(`  ${c.gray(`Source: ${notes.source}${notes.publishedAt ? ` · ${notes.publishedAt}` : ''}`)}`);
  if (notes.url) console.log(`  ${c.gray(`URL:    ${notes.url}`)}`);
  console.log('');
  console.log(notes.body);
  console.log('');
}

async function cmdWsl() {
  const isJson = flags.has('--json');
  if (!IS_WIN) {
    if (isJson) {
      console.log(
        JSON.stringify(
          { available: false, error: `Running natively on ${getPlatformLabel()}`, distros: [] },
          null,
          2
        )
      );
      return;
    }
    console.log(
      c.gray(`Running natively on ${getPlatformLabel()} — use \`hm status\` or \`hm\` directly to manage native Linux harnesses.`)
    );
    return;
  }
  if (flags.has('--shutdown')) {
    const res = await shutdownWsl();
    if (isJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(res.ok ? c.green('WSL2 shut down — RAM freed.') : c.red(`Failed: ${res.error}`));
    }
    process.exitCode = res.ok ? 0 : 1;
    return;
  }
  if (flags.has('--stop')) {
    const targetDistro = positional[0];
    const res = targetDistro ? await terminateWslDistro(targetDistro) : await shutdownWsl();
    if (isJson) {
      console.log(JSON.stringify({ ...res, ...(targetDistro ? { distro: targetDistro } : {}) }, null, 2));
    } else {
      console.log(
        res.ok
          ? c.green(targetDistro ? `Stopped WSL distro "${targetDistro}".` : 'WSL2 shut down — RAM freed.')
          : c.red(`Failed: ${res.error}`)
      );
    }
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  const info = await listWslDistros();
  if (!info.available) {
    if (isJson) {
      console.log(JSON.stringify({ available: false, error: info.error, distros: [] }, null, 2));
      return;
    }
    console.log(c.gray(`WSL unavailable: ${info.error}`));
    return;
  }

  const cache = loadWslCache();
  const forceScan = flags.has('--scan');
  const results = [];

  for (const d of info.distros) {
    // Preserve RAM-safe WSL2 invariant: NEVER wake stopped distros unless --scan is explicitly passed.
    if (d.state === 'Running' || forceScan) {
      const scan = await scanWslDistro(d.name);
      results.push({
        ...d,
        scanned: Boolean(scan.scanned),
        cached: false,
        scannedAt: scan.scannedAt || null,
        error: scan.error || null,
        harnesses: Array.isArray(scan.harnesses) ? scan.harnesses : [],
        lsps: Array.isArray(scan.lsps) ? scan.lsps : [],
        lspsScanned: Boolean(scan.scanned) && scan.lspsScanned !== false,
      });
    } else if (cache[d.name]?.scanned) {
      const cached = cache[d.name];
      results.push({
        ...d,
        scanned: true,
        cached: true,
        scannedAt: cached.scannedAt || null,
        error: null,
        harnesses: Array.isArray(cached.harnesses) ? cached.harnesses : [],
        lsps: Array.isArray(cached.lsps) ? cached.lsps : [],
        lspsScanned: cached.lspsScanned !== false,
      });
    } else {
      results.push({
        ...d,
        scanned: false,
        cached: false,
        scannedAt: null,
        error: null,
        harnesses: [],
        lsps: [],
        lspsScanned: false,
      });
    }
  }

  if (isJson) {
    console.log(JSON.stringify({ available: true, error: null, distros: results }, null, 2));
    return;
  }

  console.log(`\n${c.bold(c.cyan('WSL Distributions'))}\n`);
  for (const entry of results) {
    const st = entry.state === 'Running' ? c.green('Running') : c.gray('Stopped');
    console.log(`  ${c.bold(entry.name)} (${st}, WSL${entry.version})`);
    if (entry.error) {
      console.log(`    ${c.red(entry.error)}`);
      continue;
    }
    if (!entry.scanned) {
      console.log(`    ${c.gray('Skipped (stopped to save RAM). Run `hm wsl --scan` to wake & inspect.')}`);
      continue;
    }
    if (entry.cached) {
      const age = entry.scannedAt ? formatRelativeAge(entry.scannedAt) : '';
      console.log(`    ${c.gray(`Cached (${age || 'saved'}, distro stopped to save RAM):`)}`);
    }
    if (entry.harnesses.length > 0) {
      for (const h of entry.harnesses) {
        console.log(`    └─ ${padRight(h.name, 18)} ${padRight(h.installedVersion, 12)} ${c.gray(h.activePath)}`);
      }
    } else {
      console.log(
        `    ${c.gray(entry.cached ? 'No native Linux harnesses found in last scan.' : 'No native Linux harnesses found.')}`
      );
    }

    const lsps = entry.lsps || [];
    if (lsps.length > 0) {
      console.log(`    ${c.bold(c.cyan(`LSPs (${lsps.length}):`))}`);
      for (const l of lsps) {
        const pathStatus = l.workspaceRelative
          ? l.opencodeDisabled
            ? c.gray('workspace-relative')
            : c.cyan('workspace-relative')
          : l.installed === false
            ? l.opencodeDisabled
              ? c.gray('not installed')
              : c.red('missing bin')
            : l.onPath
              ? c.green('on PATH')
              : c.yellow('off PATH');
        const ocTag = l.opencodeConfigured
          ? l.opencodeDisabled
            ? ` ${c.gray('[OpenCode (disabled)]')}`
            : ` ${c.cyan('[OpenCode]')}`
          : l.opencodeDisabled
            ? ` ${c.gray('(disabled)')}`
            : '';
        const loc = l.path ? ` ${c.gray(l.path)}` : '';
        console.log(
          `    └─ ${padRight(l.name, 26)} ${padRight(c.cyan(l.language || 'LSP'), 14)} ${padRight(pathStatus, 18)}${ocTag}${loc}`
        );
      }
    } else if (entry.lspsScanned === false) {
      console.log(`    ${c.gray('LSPs: not scanned yet (run hm wsl --scan)')}`);
    } else {
      console.log(`    ${c.gray('LSPs: none detected.')}`);
    }
  }
  console.log('');
}

function cmdLsp() {
  const eco = scanEcosystem();
  if (flags.has('--json')) {
    console.log(JSON.stringify(eco.lsps || [], null, 2));
    return;
  }
  console.log(`\n${c.bold(c.cyan('Installed & Configured Language Servers (LSPs)'))}\n`);
  const lsps = eco.lsps || [];
  if (lsps.length === 0) {
    console.log(`  ${c.gray('No LSP servers detected. Run `hm discover lsp` to install language servers.')}\n`);
    return;
  }
  console.log(
    '  ' +
      padRight(c.bold('LANGUAGE'), 18) +
      padRight(c.bold('SERVER'), 24) +
      padRight(c.bold('STATUS'), 18) +
      c.bold('PATH')
  );
  console.log('  ' + c.gray('─'.repeat(104)));
  for (const l of lsps) {
    const st = l.broken
      ? c.red('missing bin')
      : l.inPath
        ? c.green('on PATH')
        : c.yellow(l.source || 'off PATH');
    console.log(
      '  ' +
        padRight(c.cyan(l.language), 18) +
        padRight(l.name, 24) +
        padRight(st, 18) +
        c.gray(l.path)
    );
  }
  console.log(`\n  Install more LSPs via ${c.bold('hm discover lsp')} or press ${c.bold('[2]')} → ${c.bold('LSP')} in ${c.bold('hm')}.\n`);
}

async function cmdSelfUpdate() {
  const check = await checkSelfUpdate({ force: true });
  const isJson = flags.has('--json');
  const applyRequested = flags.has('--apply');
  // Preserve read-only behavior for `hm self-update --check` AND legacy `hm self-update --json`
  // (require explicit `--apply` to mutate the checkout when `--json` is used).
  if (flags.has('--check') || (isJson && !applyRequested)) {
    if (check.error) process.exitCode = 1;
    if (isJson) {
      console.log(JSON.stringify(check, null, 2));
      return;
    }
    if (check.updateAvailable) {
      console.log(c.yellow(`Update available: hm v${check.currentVersion} → v${check.latestVersion} (${check.releaseUrl})`));
      console.log(`Run ${c.bold('hm self-update')} to update.`);
    } else if (check.error) {
      console.error(c.red(`Could not check for updates: ${check.error}`));
    } else {
      console.log(c.green(`hm v${check.currentVersion} is up to date.`));
    }
    return;
  }

  if (check.error && !flags.has('--force')) {
    process.exitCode = 1;
    if (isJson) {
      console.log(JSON.stringify({ ok: false, error: `Could not check latest release: ${check.error}`, check }, null, 2));
    } else {
      console.error(c.red(`Could not verify latest release (${check.error}). Pass --force to attempt git pull anyway.`));
    }
    return;
  }

  const logs = [];
  let retainedLogBytes = 0;
  let logsTruncated = false;
  const MAX_JSON_LOG_BYTES = 64 * 1024;
  const MAX_JSON_LOG_ENTRIES = 500;
  const ENTRY_OVERHEAD_BYTES = 32;
  const res = await runSelfUpdate(
    (line, isErr, meta) => {
      if (isJson) {
        const errFlag = Boolean(isErr);
        const text = String(line ?? '');
        const isReplace = Boolean(meta && meta.replace === true);
        if (isReplace && logs.length > 0 && logs[logs.length - 1].isErr === errFlag) {
          const prevBytes = Buffer.byteLength(logs[logs.length - 1].line, 'utf8');
          const nextBytes = Buffer.byteLength(text, 'utf8');
          if (retainedLogBytes - prevBytes + nextBytes <= MAX_JSON_LOG_BYTES) {
            logs[logs.length - 1].line = text;
            retainedLogBytes = retainedLogBytes - prevBytes + nextBytes;
            return;
          }
          logsTruncated = true;
          return;
        }
        const addBytes = Buffer.byteLength(text, 'utf8') + ENTRY_OVERHEAD_BYTES;
        if (logs.length >= MAX_JSON_LOG_ENTRIES || retainedLogBytes + addBytes > MAX_JSON_LOG_BYTES) {
          logsTruncated = true;
          return;
        }
        logs.push({ line: text, isErr: errFlag });
        retainedLogBytes += addBytes;
      } else {
        (isErr ? console.error : console.log)(isErr ? c.red(line) : line);
      }
    },
    { expectedVersion: check.updateAvailable ? check.latestVersion : null }
  );
  process.exitCode = res.ok ? 0 : 1;
  if (isJson) {
    console.log(JSON.stringify({ ...res, check, logs, ...(logsTruncated ? { logsTruncated: true } : {}) }, null, 2));
  }
}

async function main() {
  if (flags.has('-h') || flags.has('--help') || cmd === 'help') {
    printHelp();
    return;
  }
  if (flags.has('-v') || flags.has('--version') || cmd === 'version') {
    console.log(`hm v${getAppVersion()}`);
    return;
  }

  if (!cmd) {
    if (process.stdin.isTTY && process.stdout.isTTY) {
      await runTui({ iconOverride: cliIconOverride, mouseOverride: cliMouseOverride, themeOverride: cliThemeOverride });
    } else {
      await cmdStatus(false);
    }
    return;
  }

  switch (cmd) {
    case 'status':
    case 'ls':
    case 'list':
      await cmdStatus(flags.has('--fresh'));
      break;
    case 'check':
      await cmdStatus(true);
      break;
    case 'doctor':
      await cmdDoctor();
      break;
    case 'repair':
    case 'fix':
      await cmdRepair();
      break;
    case 'dedupe':
      await cmdDedupe();
      break;
    case 'clean':
      await cmdClean();
      break;
    case 'discover':
      await cmdDiscover();
      break;
    case 'update':
    case 'upgrade':
      await cmdUpdate();
      break;
    case 'install':
      await cmdInstall();
      break;
    case 'desktop':
    case 'desktops':
    case 'apps':
      await cmdDesktop();
      break;
    case 'ps':
    case 'ram':
      await cmdPs();
      break;
    case 'mcp':
      cmdMcp();
      break;
    case 'skills':
      cmdSkills();
      break;
    case 'lsp':
    case 'lsps':
      cmdLsp();
      break;
    case 'sessions':
      cmdSessions();
      break;
    case 'changelog':
    case 'notes':
      await cmdChangelog();
      break;
    case 'config':
      cmdConfig();
      break;
    case 'self-update':
    case 'selfupdate':
      await cmdSelfUpdate();
      break;
    case 'wsl':
      await cmdWsl();
      break;
    default:
      console.error(c.red(`Unknown command: ${cmd}`));
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(c.red(`Fatal error: ${err.message}`));
  process.exitCode = 1;
});
