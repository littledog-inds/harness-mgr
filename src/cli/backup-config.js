// CLI parser and formatter for `hm config backup*` retention, store cap, and shell-profile settings (#647).

import {
  BACKUP_RETENTION_LIMITS,
  DEFAULT_BACKUP_CONFIG,
  formatBackupCapBytes,
  mergeBackupConfig,
  normalizeBackupConfig,
  parseBackupMaxStoreBytes,
} from '../config-values.js';
import { cleanSingleLine } from './shared.js';

const TIER_ALIASES = Object.freeze({
  preop: 'preOp',
  'pre-op': 'preOp',
  pre_op: 'preOp',
  daily: 'daily',
  weekly: 'weekly',
  manual: 'manual',
});

const RETENTION_USAGE = 'hm config backup-retention <preOp|daily|weekly|manual> <count>';
const RETENTION_EXAMPLES = [
  'hm config backup-retention preOp 40',
  'hm config backup-retention daily 30',
  'hm config backup-retention weekly 12',
  'hm config backup-retention manual 50',
];
const CAP_USAGE = 'hm config backup-cap <size|default>';
const CAP_EXAMPLES = ['hm config backup-cap 100mb', 'hm config backup-cap 1gb', 'hm config backup-cap default'];
const SHELL_USAGE = 'hm config backup-shell-profiles <on|off>';
const SHELL_EXAMPLES = ['hm config backup-shell-profiles on', 'hm config backup-shell-profiles off'];
const BACKUP_USAGE = 'hm config backup <retention|cap|shell-profiles> [args...]';
const BACKUP_EXAMPLES = [...RETENTION_EXAMPLES.slice(0, 2), CAP_EXAMPLES[0], SHELL_EXAMPLES[1]];

/**
 * Format `config.backup` as a compact one-line summary for `hm config show` and TUI Preferences.
 *
 * @param {unknown} rawBackup
 * @returns {string}
 */
export function formatBackupConfigSummary(rawBackup) {
  const b = normalizeBackupConfig(rawBackup);
  const r = b.retention;
  return `cap ${formatBackupCapBytes(b.maxStoreBytes)}, preOp ${r.preOp} / daily ${r.daily} / weekly ${r.weekly} / manual ${r.manual}, shellProfiles ${b.includeShellProfiles ? 'on' : 'off'}`;
}

/**
 * Parse and validate a `hm config` backup policy command (`backup`, `backup-retention`, `backup-cap`,
 * `backup-shell-profiles`, or dot-notation `backup.*`).
 *
 * @param {string} rawKey Lowercased CLI key
 * @param {string[]} args Positional arguments after the key
 * @param {unknown} currentRaw Current `config.backup` object
 * @returns {{ ok: boolean, mode?: string, error?: string, isMissingArg?: boolean, usage?: string, examples?: string[], jsonKey?: string, jsonValue?: any, value?: any, backupPatch?: any, nextBackup?: any, message?: string }}
 */
export function parseBackupConfigCommand(rawKey, args, currentRaw) {
  const current = normalizeBackupConfig(currentRaw);
  const key = String(rawKey || '').toLowerCase();
  const a0 = typeof args[0] === 'string' ? args[0].trim() : '';
  const a1 = typeof args[1] === 'string' ? args[1].trim() : '';
  const a2 = typeof args[2] === 'string' ? args[2].trim() : '';

  const setTier = (tierRaw, countRaw) => {
    const tierKey = String(tierRaw || '').toLowerCase();
    const tier = Object.hasOwn(TIER_ALIASES, tierKey) ? TIER_ALIASES[tierKey] : null;
    if (!tier) {
      return {
        ok: false,
        error: `Unknown backup retention tier "${cleanSingleLine(tierRaw)}". Expected preOp, daily, weekly, or manual.`,
        usage: RETENTION_USAGE,
        examples: RETENTION_EXAMPLES,
      };
    }
    if (!countRaw) {
      return {
        ok: false,
        isMissingArg: true,
        error: `Missing required count for backup retention tier "${tier}".`,
        usage: RETENTION_USAGE,
        examples: RETENTION_EXAMPLES,
      };
    }
    const limits = BACKUP_RETENTION_LIMITS[tier];
    const norm = countRaw.toLowerCase();
    const count =
      norm === 'default' || norm === 'reset'
        ? DEFAULT_BACKUP_CONFIG.retention[tier]
        : /^\d+$/.test(countRaw)
          ? Number(countRaw)
          : null;
    if (count === null || count < limits.min || count > limits.max) {
      return {
        ok: false,
        error: `Invalid ${tier} retention count "${cleanSingleLine(countRaw)}". Expected an integer from ${limits.min} to ${limits.max} (or \`default\`).`,
        usage: RETENTION_USAGE,
        examples: RETENTION_EXAMPLES,
      };
    }
    const backupPatch = { retention: { [tier]: count } };
    const nextBackup = mergeBackupConfig(current, backupPatch);
    return {
      ok: true,
      mode: 'set',
      backupPatch,
      nextBackup,
      jsonKey: `backup.retention.${tier}`,
      jsonValue: count,
      message: `Backup retention tier ${tier} set to ${count}`,
    };
  };

  const setCap = (sizeRaw) => {
    if (!sizeRaw) {
      return {
        ok: false,
        isMissingArg: true,
        error: 'Missing required store size cap (e.g. `100mb`, `1gb`, `52428800`, or `default`).',
        usage: CAP_USAGE,
        examples: CAP_EXAMPLES,
      };
    }
    const bytes = parseBackupMaxStoreBytes(sizeRaw);
    if (bytes === null) {
      return {
        ok: false,
        error: `Invalid backup store cap "${cleanSingleLine(sizeRaw)}". Expected a size from 1 MiB to 10 GiB (e.g. 50mb, 250mb, 1gb, or \`default\`).`,
        usage: CAP_USAGE,
        examples: CAP_EXAMPLES,
      };
    }
    const backupPatch = { maxStoreBytes: bytes };
    const nextBackup = mergeBackupConfig(current, backupPatch);
    return {
      ok: true,
      mode: 'set',
      backupPatch,
      nextBackup,
      jsonKey: 'backup.maxStoreBytes',
      jsonValue: bytes,
      message: `Backup store cap set to ${formatBackupCapBytes(bytes)} (${bytes} bytes)`,
    };
  };

  const setShell = (valRaw) => {
    if (!valRaw) {
      return {
        ok: false,
        isMissingArg: true,
        error: 'Missing required value <on|off> for `hm config backup-shell-profiles`.',
        usage: SHELL_USAGE,
        examples: SHELL_EXAMPLES,
      };
    }
    const norm = valRaw.toLowerCase();
    if (!['on', 'off', 'true', 'false'].includes(norm)) {
      return {
        ok: false,
        error: `Invalid backup-shell-profiles value "${cleanSingleLine(valRaw)}". Expected \`on\` or \`off\`.`,
        usage: SHELL_USAGE,
        examples: SHELL_EXAMPLES,
      };
    }
    const enabled = norm === 'on' || norm === 'true';
    const backupPatch = { includeShellProfiles: enabled };
    const nextBackup = mergeBackupConfig(current, backupPatch);
    return {
      ok: true,
      mode: 'set',
      backupPatch,
      nextBackup,
      jsonKey: 'backup.includeShellProfiles',
      jsonValue: enabled,
      message: `Shell startup profile backups are now ${enabled ? 'ON' : 'OFF'}`,
    };
  };

  const rejectExtra = (maxArgs, usage, examples) =>
    args.length > maxArgs
      ? { ok: false, error: `Unexpected extra argument "${cleanSingleLine(args[maxArgs])}".`, usage, examples }
      : null;

  if (key === 'backup-retention' || key === 'backup.retention') {
    if (!a0) {
      return {
        ok: true,
        mode: 'show',
        jsonKey: 'backup.retention',
        value: current.retention,
        message: `Backup retention: preOp=${current.retention.preOp}, daily=${current.retention.daily}, weekly=${current.retention.weekly}, manual=${current.retention.manual}`,
      };
    }
    return rejectExtra(2, RETENTION_USAGE, RETENTION_EXAMPLES) || setTier(a0, a1);
  }
  if (key.startsWith('backup.retention.')) {
    return rejectExtra(1, RETENTION_USAGE, RETENTION_EXAMPLES) || setTier(key.slice('backup.retention.'.length), a0);
  }
  if (key === 'backup-cap' || key === 'backup-max-store' || key === 'backup.maxstorebytes' || key === 'backup.cap') {
    if (!a0) {
      return { ok: true, mode: 'show', jsonKey: 'backup.maxStoreBytes', value: current.maxStoreBytes, message: `Backup store cap: ${formatBackupCapBytes(current.maxStoreBytes)} (${current.maxStoreBytes} bytes)` };
    }
    return rejectExtra(1, CAP_USAGE, CAP_EXAMPLES) || setCap(a0);
  }
  if (key === 'backup-shell-profiles' || key === 'backup.includeshellprofiles' || key === 'backup.shell-profiles') {
    if (!a0) {
      return { ok: true, mode: 'show', jsonKey: 'backup.includeShellProfiles', value: current.includeShellProfiles, message: `Shell startup profile backups: ${current.includeShellProfiles ? 'on' : 'off'}` };
    }
    return rejectExtra(1, SHELL_USAGE, SHELL_EXAMPLES) || setShell(a0);
  }
  if (key === 'backup') {
    if (!a0 || a0.toLowerCase() === 'show') {
      return rejectExtra(1, BACKUP_USAGE, BACKUP_EXAMPLES) || { ok: true, mode: 'show', jsonKey: 'backup', value: current, message: `Backup policy: ${formatBackupConfigSummary(current)}` };
    }
    const sub = a0.toLowerCase();
    if (sub === 'retention') {
      if (!a1) return { ok: true, mode: 'show', jsonKey: 'backup.retention', value: current.retention, message: `Backup retention: preOp=${current.retention.preOp}, daily=${current.retention.daily}, weekly=${current.retention.weekly}, manual=${current.retention.manual}` };
      return rejectExtra(3, RETENTION_USAGE, RETENTION_EXAMPLES) || setTier(a1, a2);
    }
    if (sub === 'cap' || sub === 'max-store' || sub === 'maxstorebytes') return rejectExtra(2, CAP_USAGE, CAP_EXAMPLES) || setCap(a1);
    if (sub === 'shell-profiles' || sub === 'includeshellprofiles') return rejectExtra(2, SHELL_USAGE, SHELL_EXAMPLES) || setShell(a1);
    if (Object.hasOwn(TIER_ALIASES, sub)) return rejectExtra(2, RETENTION_USAGE, RETENTION_EXAMPLES) || setTier(sub, a1);
    return {
      ok: false,
      error: `Unknown backup config setting "${cleanSingleLine(a0)}". Expected retention, cap, shell-profiles, preOp, daily, weekly, or manual.`,
      usage: BACKUP_USAGE,
      examples: BACKUP_EXAMPLES,
    };
  }

  return {
    ok: false,
    error: `Unknown backup config key "${cleanSingleLine(rawKey)}".`,
    usage: BACKUP_USAGE,
    examples: BACKUP_EXAMPLES,
  };
}
