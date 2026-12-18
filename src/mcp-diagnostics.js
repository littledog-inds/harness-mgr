// Diagnostic filters operate on projected records. Counts describe the selected collection,
// before and after filtering, then after the row and serialized response limits.
import { getItemFixTier } from './doctor-fixers.js';
import { SKILL_SCOPE_HARNESSES } from './ecosystem/skill-budget.js';
import { FIX_TIERS } from './doctor-kinds.js';

export const textFilter = Object.freeze({ type: 'string', minLength: 1, maxLength: 200 });
export const flag = Object.freeze({ type: 'boolean' });
export const severity = ['info', 'warn', 'error'];
export const summaryOptions = {
  harness: textFilter, summaryOnly: flag, limit: { type: 'integer', minimum: 1, maximum: 500 },
};
export const doctorOptions = {
  ...summaryOptions, kind: textFilter, minSeverity: { type: 'string', enum: severity },
  fixTier: { type: 'string', enum: Object.values(FIX_TIERS) },
};

/** @param {string[]} keys */
export function fieldList(keys) {
  return { type: 'array', minItems: 1, maxItems: keys.length, items: { type: 'string', enum: keys } };
}

/** @param {Record<string, any>} row @param {string[]} [fields] */
export function selectFields(row, fields) {
  return fields ? Object.fromEntries(fields.filter(k => Object.hasOwn(row, k)).map(k => [k, row[k]])) : row;
}

/** @param {number} totalCount @param {number} matchedCount @param {number} returnedCount */
export function counts(totalCount, matchedCount, returnedCount) {
  return { totalCount, matchedCount, returnedCount, truncated: returnedCount < matchedCount };
}

/** @param {string} query @param {any[]} values */
export function contains(query, ...values) {
  return !query || values.some(v => typeof v === 'string' && v.toLowerCase().includes(query.trim().toLowerCase()));
}

/** @param {any} row @param {string} id */
export function byHarness(row, id) {
  if (!id) return true;
  const target = id.toLowerCase();
  const labels = [row.harnessId, row.harness?.id, row.harness, row.mcp?.harnessId,
    row.harnessIds, row.harnesses, row.scopes, row.configuredIn, row.worksWith].flat();
  return labels.some(v => typeof v === 'string' && (v.toLowerCase() === target ||
    (v === 'Claude Code' && target === 'claude') ||
    (Object.hasOwn(SKILL_SCOPE_HARNESSES, v) && SKILL_SCOPE_HARNESSES[v].includes(target))));
}

/** @param {Record<string, any>} payload @param {Record<string, any>} args */
export function doctorResult(payload, args) {
  const matched = payload.items.filter((/** @type {any} */ row) =>
    (!args.minSeverity || severity.indexOf(row.severity) >= severity.indexOf(args.minSeverity)) &&
    (!args.kind || args.kind === row.kind) && byHarness(row, args.harness) &&
    (!args.fixTier || args.fixTier === (row.fixTier || getItemFixTier(row))));
  const { mode, summary } = payload;
  const items = args.summaryOnly ? [] : matched.slice(0, args.limit);
  return { ...(args.summaryOnly ? { mode, summary } : payload), items,
    ...counts(payload.items.length, matched.length, items.length) };
}

const sections = {
  mcp: ['mcpServers', 'mcpGroups'], skills: ['skills'], lsp: ['lsps'],
  configs: ['configs'], rules: ['rules'], hooks: ['hooks'],
};
const allKeys = Object.values(sections).flat();

/** @param {any} eco @param {Record<string, any>} args @param {(rows: any[]) => any} strip @param {(hook: any) => any} hook */
export function ecosystemResult(eco, args, strip, hook) {
  const section = args.section || 'all';
  const keys = sections[section] || allKeys;
  const summary = {};
  const result = { section, summary };
  let total = 0, matched = 0, returned = 0;
  for (const key of allKeys) {
    const rows = eco?.[key] || [];
    const matches = args.harness ? rows.filter(row => key === 'configs'
      ? row.id === args.harness : byHarness(row, args.harness)) : rows;
    summary[key] = matches.length;
    if (!keys.includes(key)) continue;
    total += rows.length;
    matched += matches.length;
    if (args.summaryOnly) continue;
    const selected = matches.slice(0, args.limit === undefined ? undefined : args.limit - returned);
    returned += selected.length;
    result[key] = key.startsWith('mcp') ? strip(selected) : key === 'hooks' ? selected.map(hook) : selected;
  }
  return { ...result, ...counts(total, matched, returned) };
}

/** @param {any} eco @param {Record<string, any>} args */
export function filterServers(eco, args) {
  const groups = eco?.mcpGroups || [];
  const rows = args.grouped ? groups : eco?.mcpServers || [];
  const missing = new Set();
  if (args.missingOnly) {
    for (const group of groups) {
      if (args.harness ? group.missingHarnesses?.includes(args.harness) : group.missingHarnesses?.length) {
        missing.add(group);
        for (const entry of group.entries || []) missing.add(entry.name);
      }
    }
  }
  const matches = rows.filter(row => {
    if (args.missingOnly && !missing.has(args.grouped ? row : row.name)) return false;
    if (!contains(args.name, row.name, row.displayName, row.canonicalName)) return false;
    const harness = args.missingOnly ? null : args.harness;
    if (!byHarness(row, harness)) return false;
    if (!args.brokenOnly) return true;
    const broken = entry => entry.broken || entry.commandMissing || entry.urlMissing || entry.status === 'broken';
    return args.grouped && harness ? row.entries?.some(e => byHarness(e, harness) && broken(e)) :
      broken(row) || row.brokenCount > 0;
  });
  return { total: rows.length, matches };
}

const collections = {
  hm_status: ['harnesses'], hm_ecosystem: allKeys, hm_doctor: ['items'], hm_discover: ['items'],
  hm_skills: ['skills'], hm_mcp_list: sections.mcp, hm_mcp_health: ['registrations'],
  hm_doctor_plan: ['planned', 'skipped', 'failed'], hm_doctor_explain: [],
};
export const DIAGNOSTIC_BYTES = 256 * 1024;

/**
 * Measure the complete redacted response, including escaped text, structuredContent and v2 metadata.
 * Keep whole records in a stable prefix. An oversized side section must not defeat the cap.
 * @param {string} name @param {any} data @param {(value: any) => any} encode
 */
export function diagnosticResponse(name, data, encode) {
  const full = encode(data);
  const fits = response => Buffer.byteLength(JSON.stringify(response)) + 32 <= DIAGNOSTIC_BYTES;
  if (!Object.hasOwn(collections, name) || fits(full)) return full;
  const keys = collections[name].filter(k => Array.isArray(data[k]));
  const base = { ...data, truncated: true, byteLimitReached: true };
  const prefix = (n) => {
    const out = { ...base, returnedCount: n };
    for (const key of keys) {
      out[key] = data[key].slice(0, n);
      n -= out[key].length;
    }
    return encode(out);
  };
  let lo = 0, hi = keys.reduce((n, k) => n + data[k].length, 0);
  if (!fits(prefix(0))) {
    // Retain required outputSchema fields even when auxiliary diagnostics alone overflow.
    if (name === 'hm_status') Object.assign(base, { artifacts: [], desktopApps: [], utilities: [], ecosystemSummary: null });
    if (name === 'hm_doctor') {
      delete base.authPresence;
      delete base.hmInstall;
      delete base.nativeDoctorTargets;
      if (!fits(prefix(0))) base.summary = {};
    }
    if (name === 'hm_mcp_health') base.issues = [];
  }
  if (!fits(prefix(0))) throw new Error('Diagnostic metadata exceeds response budget.');
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(prefix(mid))) lo = mid;
    else hi = mid - 1;
  }
  return prefix(lo);
}
