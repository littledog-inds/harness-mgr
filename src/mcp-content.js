// Static prompt text and resource routing. Never resolve a client URI as a file or URL.
import { isPlainObject } from './mcp-server-protocol.js';
import { HARNESS_CATALOG } from './catalog.js';
import { DOCTOR_RULE_GUIDANCE, DOCTOR_SUBRULE_GUIDANCE } from './doctor-guidance.js';
import { MCP_CAPABLE_HARNESS_IDS } from './ecosystem/mcp.js';

// Keep these instructions in sync with skills/hm/SKILL.md (mcp-docs-sync.test.js).
const guardrails = [
  'Check `isError` first.',
  'Never read or dump raw auth files (`auth.json`, `oauth_creds.json`) or secret env values.',
  'Always back up before manual edits.',
];
const prompts = [
  {
    name: 'hm-triage', description: 'Explain Doctor findings and plan safe fixes.',
    text: 'Run hm_doctor. Prioritize errors, read hm://doctor/rules/{ruleId} for each kind and explain the cause. '
      + 'Use hm_doctor_explain and hm_doctor_plan if listed. Otherwise propose a preview with `hm doctor --fix -n`. '
      + 'List affected files, risks and how to recheck. Stop for approval before any fix.',
  },
  {
    name: 'hm-mcp-sync', description: 'Audit MCP drift across harnesses and plan a sync.',
    text: 'Read hm://mcp/registrations and use hm_mcp_list with grouped=true. Check hm_mcp_health if listed. '
      + 'Separate missing, disabled, broken and mismatched registrations. Flag truncated results. '
      + 'Ask which source and targets to use. Propose `hm mcp sync --dry-run` and preserve local overrides. Do not apply changes.',
  },
  {
    name: 'hm-checkpoint', description: 'Back up before a change and compare live files afterward.',
    text: 'Ask for approval before using hm_backup_create. If unavailable, ask the user to run `hm backup create`. '
      + 'Stop if the backup fails or misses target files. Record the snapshot ID from the operation. '
      + 'After the approved change, use hm_backup_diff with that id and against="live". Report unexpected changes and how to restore.',
  },
];
const mimeType = 'application/json';
const rulePrefix = 'hm://doctor/rules/';
const resources = [
  { uri: 'hm://status/summary', name: 'Cached harness inventory', mimeType },
  { uri: 'hm://mcp/registrations', name: 'MCP registration matrix', mimeType },
  { uri: 'hm://backups/latest', name: 'Latest backup metadata', mimeType },
];
const template = { uriTemplate: rulePrefix + '{ruleId}', name: 'Doctor rule guidance', mimeType };

/** @param {string} method @param {Record<string, any>} params @param {any} request */
export function contentResponse(method, params, request) {
  if (method === 'prompts/list') return request.cached({ prompts: prompts.map(({ name, description }) => ({ name, description })) });
  if (method === 'resources/list') return request.cached({ resources });
  if (method === 'resources/templates/list') return request.cached({ resourceTemplates: [template] });
  if (method !== 'prompts/get') return null;
  const prompt = prompts.find(p => p.name === params.name);
  const args = params.arguments;
  if (!prompt || (args !== undefined && (!isPlainObject(args) || Object.keys(args).length))) {
    return request.invalidParams('Expected a known prompt name and no arguments.');
  }
  const text = prompt.text + '\n' + guardrails.join(' ');
  return request.result({ description: prompt.description, messages: [{ role: 'user', content: { type: 'text', text } }] });
}

/** @param {unknown} value */
function version(value) {
  return typeof value === 'string' && /^v?\d+(?:\.\d+){1,4}$/.test(value) ? value : null;
}

/** @param {any} versions */
function inventory(versions) {
  const cache = versions.readVersionCache();
  const harnesses = [];
  for (const { id } of HARNESS_CATALOG) {
    const row = cache.installedById?.[id];
    if (!row?.installedVersion) continue;
    harnesses.push({ id, installedVersion: version(row.installedVersion), latestVersion: version(row.latestVersion) });
  }
  return { fromVersionCache: true, harnesses };
}

/** @param {any[]} ids */
const knownIds = ids => MCP_CAPABLE_HARNESS_IDS.filter(id => ids?.includes(id));

/** @param {any} group */
function registration(group) {
  const name = group.canonicalName;
  // Grouping lowercases names and turns underscores into hyphens. Reject long opaque
  // segments before that normalization can disguise a credential from the final redactor.
  const safe = typeof name === 'string' && /^[a-z0-9_-]{1,64}$/i.test(name) && !/[a-z0-9]{16}/i.test(name);
  return {
    name: safe ? name : '[REDACTED]',
    harnesses: knownIds(group.harnesses), missingHarnesses: knownIds(group.missingHarnesses),
    status: ['ok', 'disabled', 'broken', 'mismatch'].includes(group.status) ? group.status : 'unknown',
    transport: ['stdio', 'http', 'sse', 'mixed'].includes(group.transport) ? group.transport : 'other',
  };
}

/**
 * Route reads through the same concurrency, cancellation and redaction path as tools.
 * @param {unknown} uri
 * @param {Record<string, any>} handlers
 * @param {(key: string) => Promise<any>} load
 */
export function resourceReader(uri, handlers, load) {
  if (typeof uri !== 'string') return null;
  if (uri.startsWith(rulePrefix)) {
    const ruleId = uri.slice(rulePrefix.length).replaceAll(/%3a/gi, ':');
    const rules = Object.hasOwn(DOCTOR_RULE_GUIDANCE, ruleId) ? DOCTOR_RULE_GUIDANCE : DOCTOR_SUBRULE_GUIDANCE;
    return Object.hasOwn(rules, ruleId) ? async () => ({ ruleId, guidance: rules[ruleId] }) : null;
  }
  if (uri === 'hm://status/summary') return async () => inventory(await load('versions'));
  if (uri === 'hm://mcp/registrations') return async (_, ctx) => {
    const { mcpGroups, totalCount, truncated } = await handlers.hm_mcp_list({ grouped: true, limit: 50 }, ctx);
    return { totalCount, truncated, registrations: mcpGroups.map(registration) };
  };
  if (uri === 'hm://backups/latest') return async (_, ctx) => {
    const { snapshots, scanErrors } = await handlers.hm_backups_list({ limit: 1 }, ctx);
    if (scanErrors.length) throw new Error('Incomplete backup scan');
    if (!snapshots.length) return { latest: null };
    const { id, createdAt, entryCount, totalSizeBytes, pinned } = snapshots[0];
    const { isValidSnapshotId } = await load('backup');
    return { latest: {
      id: isValidSnapshotId(id) ? id : null,
      createdAt: typeof createdAt === 'string' && Number.isFinite(Date.parse(createdAt)) ? new Date(createdAt).toISOString() : null,
      entryCount: Number(entryCount) || 0, totalSizeBytes: Number(totalSizeBytes) || 0, pinned: pinned === true,
    } };
  };
  return null;
}
