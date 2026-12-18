/**
 * Declarative output JSON Schemas for every `hm mcp-server` tool.
 *
 * Covers both the core read-only tools registered in `src/mcp-server.js` and the
 * extended read/write tools in `src/mcp-server-tools.js`. Re-exported by
 * `src/mcp-server-tools.js` so cross-release contract baselines freeze both
 * `inputSchema` and `outputSchema` for every MCP tool.
 *
 * Zero runtime dependencies; no I/O or stdout/stderr side effects on import.
 */

import { GUIDANCE_PROVENANCE_SCHEMA } from './cli-json-schemas.js';

/** @typedef {import('./cli-json-schemas.js').JsonSchemaNode} JsonSchemaNode */

/**
 * @param {Record<string, JsonSchemaNode>} properties
 * @param {readonly string[]} required
 * @returns {JsonSchemaNode}
 */
function obj(properties, required) {
  return Object.freeze({
    type: 'object',
    required: Object.freeze([...required]),
    properties: Object.freeze(properties),
  });
}

/**
 * @param {JsonSchemaNode} items
 * @returns {JsonSchemaNode}
 */
function arr(items) {
  return Object.freeze({ type: 'array', items });
}

const NON_NEG_INT = Object.freeze({ type: 'integer', minimum: 0 });
const NON_NEG_INT_OR_NULL = Object.freeze({ type: Object.freeze(['integer', 'null']), minimum: 0 });
const NON_NEG_NUMBER = Object.freeze({ type: 'number', minimum: 0 });
const STRING_OR_NULL = Object.freeze({ type: Object.freeze(['string', 'null']) });
const NON_EMPTY_STRING = Object.freeze({ type: 'string', minLength: 1 });

const BOOL = Object.freeze({ type: 'boolean' });
const DIAGNOSTIC_COUNTS = Object.freeze({
  totalCount: NON_NEG_INT, matchedCount: NON_NEG_INT, returnedCount: NON_NEG_INT, truncated: BOOL,
});

/** @param {Record<string, JsonSchemaNode>} properties */
function requiredObject(properties) {
  return obj(properties, Object.keys(properties));
}

const FIX_SUMMARY = requiredObject({
  planned: NON_NEG_INT, applied: NON_NEG_INT, skipped: NON_NEG_INT, failed: NON_NEG_INT,
});

/**
 * Output schemas keyed by MCP tool name. Tools with distinct mode/shape variants
 * expose a named `variants` map so additive variants are allowed within a major
 * version while changes to existing variants are checked covariantly.
 *
 * @type {Readonly<Record<string, Readonly<{ variants: Readonly<Record<string, JsonSchemaNode>> }>>>}
 */
export const MCP_TOOL_OUTPUT_SCHEMAS = Object.freeze({
  hm_status: Object.freeze({
    variants: Object.freeze({
      default: obj(
        {
          harnesses: arr(obj({ id: Object.freeze({ type: 'string' }), installed: Object.freeze({ type: 'boolean' }) }, ['id', 'installed'])),
          artifacts: Object.freeze({ type: 'array' }),
          desktopApps: Object.freeze({ type: 'array' }),
          utilities: Object.freeze({ type: 'array' }),
          ecosystemSummary: Object.freeze({
            oneOf: Object.freeze([
              Object.freeze({ type: 'null' }),
              obj(
                {
                  mcps: NON_NEG_INT,
                  skills: NON_NEG_INT,
                  lsps: NON_NEG_INT,
                  hooks: NON_NEG_INT,
                  rules: NON_NEG_INT,
                },
                ['mcps', 'skills', 'lsps', 'hooks', 'rules']
              ),
            ]),
          }),
        },
        ['harnesses', 'artifacts', 'desktopApps', 'utilities', 'ecosystemSummary']
      ),
    }),
  }),
  hm_doctor: Object.freeze({
    variants: Object.freeze({
      host: obj(
        {
          mode: Object.freeze({ type: 'string', const: 'host' }),
          summary: obj(
            {
              errors: Object.freeze({ type: 'number' }),
              warnings: Object.freeze({ type: 'number' }),
              info: Object.freeze({ type: 'number' }),
              total: Object.freeze({ type: 'number' }),
            },
            ['errors', 'warnings', 'info', 'total']
          ),
          items: Object.freeze({ type: 'array' }),
          hmInstall: Object.freeze({ type: 'object' }),
          authPresence: Object.freeze({ type: 'object' }),
          nativeDoctorTargets: Object.freeze({ type: 'array' }),
        },
        ['mode', 'summary', 'items', 'hmInstall', 'authPresence', 'nativeDoctorTargets']
      ),
      project: obj(
        {
          mode: Object.freeze({ type: 'string', const: 'project' }),
          ok: Object.freeze({ type: 'boolean' }),
          cwd: Object.freeze({ type: 'string' }),
          gitRoot: STRING_OR_NULL,
          summary: Object.freeze({ type: 'object' }),
          items: Object.freeze({ type: 'array' }),
        },
        ['mode', 'ok', 'cwd', 'gitRoot', 'summary', 'items']
      ),
    }),
  }),
  hm_ecosystem: Object.freeze({
    variants: Object.freeze({
      default: Object.freeze({
        oneOf: Object.freeze([
          obj(
            {
              section: Object.freeze({ type: 'string', const: 'all' }),
              summary: obj(
                {
                  mcpServers: NON_NEG_INT,
                  mcpGroups: NON_NEG_INT,
                  skills: NON_NEG_INT,
                  lsps: NON_NEG_INT,
                  configs: NON_NEG_INT,
                  rules: NON_NEG_INT,
                  hooks: NON_NEG_INT,
                },
                ['mcpServers', 'mcpGroups', 'skills', 'lsps', 'configs', 'rules', 'hooks']
              ),
              mcpServers: Object.freeze({ type: 'array' }),
              mcpGroups: Object.freeze({ type: 'array' }),
              skills: Object.freeze({ type: 'array' }),
              lsps: Object.freeze({ type: 'array' }),
              configs: Object.freeze({ type: 'array' }),
              rules: Object.freeze({ type: 'array' }),
              hooks: Object.freeze({ type: 'array' }),
            },
            ['section', 'summary', 'mcpServers', 'mcpGroups', 'skills', 'lsps', 'configs', 'rules', 'hooks']
          ),
          obj(
            {
              section: Object.freeze({ type: 'string', const: 'mcp' }),
              summary: obj(
                {
                  mcpServers: NON_NEG_INT,
                  mcpGroups: NON_NEG_INT,
                  skills: NON_NEG_INT,
                  lsps: NON_NEG_INT,
                  configs: NON_NEG_INT,
                  rules: NON_NEG_INT,
                  hooks: NON_NEG_INT,
                },
                ['mcpServers', 'mcpGroups', 'skills', 'lsps', 'configs', 'rules', 'hooks']
              ),
              mcpServers: Object.freeze({ type: 'array' }),
              mcpGroups: Object.freeze({ type: 'array' }),
            },
            ['section', 'summary', 'mcpServers', 'mcpGroups']
          ),
          obj(
            {
              section: Object.freeze({ type: 'string', const: 'skills' }),
              summary: obj(
                {
                  mcpServers: NON_NEG_INT,
                  mcpGroups: NON_NEG_INT,
                  skills: NON_NEG_INT,
                  lsps: NON_NEG_INT,
                  configs: NON_NEG_INT,
                  rules: NON_NEG_INT,
                  hooks: NON_NEG_INT,
                },
                ['mcpServers', 'mcpGroups', 'skills', 'lsps', 'configs', 'rules', 'hooks']
              ),
              skills: Object.freeze({ type: 'array' }),
            },
            ['section', 'summary', 'skills']
          ),
          obj(
            {
              section: Object.freeze({ type: 'string', const: 'lsp' }),
              summary: obj(
                {
                  mcpServers: NON_NEG_INT,
                  mcpGroups: NON_NEG_INT,
                  skills: NON_NEG_INT,
                  lsps: NON_NEG_INT,
                  configs: NON_NEG_INT,
                  rules: NON_NEG_INT,
                  hooks: NON_NEG_INT,
                },
                ['mcpServers', 'mcpGroups', 'skills', 'lsps', 'configs', 'rules', 'hooks']
              ),
              lsps: Object.freeze({ type: 'array' }),
            },
            ['section', 'summary', 'lsps']
          ),
          obj(
            {
              section: Object.freeze({ type: 'string', const: 'configs' }),
              summary: obj(
                {
                  mcpServers: NON_NEG_INT,
                  mcpGroups: NON_NEG_INT,
                  skills: NON_NEG_INT,
                  lsps: NON_NEG_INT,
                  configs: NON_NEG_INT,
                  rules: NON_NEG_INT,
                  hooks: NON_NEG_INT,
                },
                ['mcpServers', 'mcpGroups', 'skills', 'lsps', 'configs', 'rules', 'hooks']
              ),
              configs: Object.freeze({ type: 'array' }),
            },
            ['section', 'summary', 'configs']
          ),
          obj(
            {
              section: Object.freeze({ type: 'string', const: 'rules' }),
              summary: obj(
                {
                  mcpServers: NON_NEG_INT,
                  mcpGroups: NON_NEG_INT,
                  skills: NON_NEG_INT,
                  lsps: NON_NEG_INT,
                  configs: NON_NEG_INT,
                  rules: NON_NEG_INT,
                  hooks: NON_NEG_INT,
                },
                ['mcpServers', 'mcpGroups', 'skills', 'lsps', 'configs', 'rules', 'hooks']
              ),
              rules: Object.freeze({ type: 'array' }),
            },
            ['section', 'summary', 'rules']
          ),
          obj(
            {
              section: Object.freeze({ type: 'string', const: 'hooks' }),
              summary: obj(
                {
                  mcpServers: NON_NEG_INT,
                  mcpGroups: NON_NEG_INT,
                  skills: NON_NEG_INT,
                  lsps: NON_NEG_INT,
                  configs: NON_NEG_INT,
                  rules: NON_NEG_INT,
                  hooks: NON_NEG_INT,
                },
                ['mcpServers', 'mcpGroups', 'skills', 'lsps', 'configs', 'rules', 'hooks']
              ),
              hooks: Object.freeze({ type: 'array' }),
            },
            ['section', 'summary', 'hooks']
          ),
        ]),
      }),
    }),
  }),
  hm_discover: Object.freeze({
    variants: Object.freeze({
      default: obj(
        {
          filter: Object.freeze({ type: 'string' }),
          category: STRING_OR_NULL,
          totalCount: NON_NEG_INT,
          returnedCount: NON_NEG_INT,
          items: Object.freeze({ type: 'array' }),
        },
        ['filter', 'category', 'totalCount', 'returnedCount', 'items']
      ),
    }),
  }),
  hm_ps: Object.freeze({
    variants: Object.freeze({
      default: obj(
        {
          available: Object.freeze({ type: 'boolean' }),
          wslVm: obj(
            { running: Object.freeze({ type: 'boolean' }), ramBytes: Object.freeze({ type: 'number' }) },
            ['running', 'ramBytes']
          ),
          totalAiRamBytes: NON_NEG_NUMBER,
          activeProcesses: Object.freeze({ type: 'array' }),
        },
        ['available', 'wslVm', 'totalAiRamBytes', 'activeProcesses']
      ),
    }),
  }),
  hm_backups_list: Object.freeze({
    variants: Object.freeze({
      default: obj(
        {
          ok: Object.freeze({ type: 'boolean' }),
          storeDir: STRING_OR_NULL,
          legacyStore: Object.freeze({ type: 'boolean' }),
          migrationPending: Object.freeze({ type: 'boolean' }),
          totalSnapshots: NON_NEG_INT,
          returnedSnapshots: NON_NEG_INT,
          totalBlobBytes: NON_NEG_NUMBER,
          blobCount: NON_NEG_INT,
          snapshots: Object.freeze({ type: 'array' }),
          scanErrors: Object.freeze({ type: 'array' }),
        },
        [
          'ok',
          'storeDir',
          'legacyStore',
          'migrationPending',
          'totalSnapshots',
          'returnedSnapshots',
          'totalBlobBytes',
          'blobCount',
          'snapshots',
          'scanErrors',
        ]
      ),
    }),
  }),
  hm_skills: Object.freeze({
    variants: Object.freeze({
      default: obj(
        {
          query: STRING_OR_NULL,
          totalCount: NON_NEG_INT,
          returnedCount: NON_NEG_INT,
          truncated: Object.freeze({ type: 'boolean' }),
          skills: Object.freeze({ type: 'array' }),
        },
        ['query', 'totalCount', 'returnedCount', 'truncated', 'skills']
      ),
    }),
  }),
  hm_mcp_list: Object.freeze({
    variants: Object.freeze({
      flat: obj(
        {
          grouped: Object.freeze({ type: 'boolean', const: false }),
          totalCount: NON_NEG_INT,
          returnedCount: NON_NEG_INT,
          truncated: Object.freeze({ type: 'boolean' }),
          mcpServers: Object.freeze({ type: 'array' }),
        },
        ['grouped', 'totalCount', 'returnedCount', 'truncated', 'mcpServers']
      ),
      grouped: obj(
        {
          grouped: Object.freeze({ type: 'boolean', const: true }),
          totalCount: NON_NEG_INT,
          returnedCount: NON_NEG_INT,
          truncated: Object.freeze({ type: 'boolean' }),
          mcpGroups: Object.freeze({ type: 'array' }),
        },
        ['grouped', 'totalCount', 'returnedCount', 'truncated', 'mcpGroups']
      ),
    }),
  }),
  hm_lsp_list: Object.freeze({
    variants: Object.freeze({
      default: obj(
        {
          totalCount: NON_NEG_INT,
          returnedCount: NON_NEG_INT,
          truncated: Object.freeze({ type: 'boolean' }),
          lsps: Object.freeze({ type: 'array' }),
        },
        ['totalCount', 'returnedCount', 'truncated', 'lsps']
      ),
    }),
  }),
  hm_hooks: Object.freeze({
    variants: Object.freeze({
      default: obj(
        {
          totalCount: NON_NEG_INT,
          returnedCount: NON_NEG_INT,
          truncated: Object.freeze({ type: 'boolean' }),
          hooks: Object.freeze({ type: 'array' }),
        },
        ['totalCount', 'returnedCount', 'truncated', 'hooks']
      ),
    }),
  }),
  hm_backup_diff: Object.freeze({
    variants: Object.freeze({
      default: obj(
        {
          ok: Object.freeze({ type: 'boolean' }),
          hasErrors: Object.freeze({ type: 'boolean' }),
          snapshotId: STRING_OR_NULL,
          totalFiles: NON_NEG_INT,
          identicalFiles: NON_NEG_INT,
          changedFiles: NON_NEG_INT,
          returnedFiles: NON_NEG_INT,
          truncated: Object.freeze({ type: 'boolean' }),
          legacyStore: Object.freeze({ type: 'boolean' }),
          mode: Object.freeze({ type: 'string', enum: Object.freeze(['snapshot-to-live', 'snapshot-to-snapshot']) }),
          against: Object.freeze({ type: 'string' }),
          fromSnapshotId: STRING_OR_NULL,
          toSnapshotId: Object.freeze({ type: 'string' }),
          summary: Object.freeze({ type: 'object' }),
          files: arr(
            obj(
              {
                path: STRING_OR_NULL,
                kind: STRING_OR_NULL,
                status: STRING_OR_NULL,
                error: Object.freeze({ type: 'string' }),
                differsOnlyInRedacted: Object.freeze({ type: 'boolean' }),
                stats: Object.freeze({ type: 'object' }),
                totalLines: NON_NEG_INT,
                linesTruncated: Object.freeze({ type: 'boolean' }),
                lines: arr(Object.freeze({ type: 'string' })),
              },
              ['path', 'kind', 'status', 'totalLines', 'linesTruncated', 'lines']
            )
          ),
        },
        [
          'ok',
          'hasErrors',
          'snapshotId',
          'totalFiles',
          'identicalFiles',
          'changedFiles',
          'returnedFiles',
          'truncated',
          'legacyStore',
          'files',
        ]
      ),
    }),
  }),
  hm_backup_log: Object.freeze({
    variants: Object.freeze({
      timeline: obj(
        {
          ok: Object.freeze({ type: 'boolean', const: true }),
          mode: Object.freeze({ type: 'string', const: 'timeline' }),
          totalSnapshots: NON_NEG_INT,
          returnedSnapshots: NON_NEG_INT,
          truncated: Object.freeze({ type: 'boolean' }),
          entries: arr(
            obj(
              {
                id: NON_EMPTY_STRING,
                createdAt: STRING_OR_NULL,
                trigger: STRING_OR_NULL,
                note: Object.freeze({ type: 'string' }),
                pinned: Object.freeze({ type: 'boolean' }),
                entryCount: NON_NEG_INT,
                totalSizeBytes: NON_NEG_NUMBER,
                previousSnapshotId: STRING_OR_NULL,
                delta: obj(
                  {
                    added: NON_NEG_INT,
                    removed: NON_NEG_INT,
                    modified: NON_NEG_INT,
                    symlinkChanged: NON_NEG_INT,
                    unchanged: NON_NEG_INT,
                  },
                  ['added', 'removed', 'modified', 'symlinkChanged', 'unchanged']
                ),
                categories: arr(Object.freeze({ type: 'string' })),
                hasShellProfile: Object.freeze({ type: 'boolean' }),
                hasShellProfileChanges: Object.freeze({ type: 'boolean' }),
                changedFileCount: NON_NEG_INT,
                changedFilesTruncated: Object.freeze({ type: 'boolean' }),
                changedFiles: arr(
                  obj(
                    {
                      path: Object.freeze({ type: 'string' }),
                      status: Object.freeze({ type: 'string' }),
                      kind: Object.freeze({ type: 'string' }),
                      category: Object.freeze({ type: 'string' }),
                      harness: Object.freeze({ type: 'string' }),
                      sizeDelta: Object.freeze({ type: 'number' }),
                    },
                    ['path', 'status', 'kind', 'category', 'harness', 'sizeDelta']
                  )
                ),
              },
              [
                'id',
                'createdAt',
                'trigger',
                'note',
                'pinned',
                'entryCount',
                'totalSizeBytes',
                'previousSnapshotId',
                'delta',
                'categories',
                'hasShellProfile',
                'hasShellProfileChanges',
                'changedFileCount',
                'changedFilesTruncated',
                'changedFiles',
              ]
            )
          ),
          incomplete: Object.freeze({ type: 'boolean' }),
          unreadableSnapshots: arr(Object.freeze({ type: 'string' })),
          legacyStore: Object.freeze({ type: 'boolean' }),
        },
        ['ok', 'mode', 'totalSnapshots', 'returnedSnapshots', 'truncated', 'entries', 'legacyStore']
      ),
      path: obj(
        {
          ok: Object.freeze({ type: 'boolean', const: true }),
          mode: Object.freeze({ type: 'string', const: 'path' }),
          query: Object.freeze({ type: 'string' }),
          path: Object.freeze({ type: 'string' }),
          totalRevisions: NON_NEG_INT,
          returnedCount: NON_NEG_INT,
          truncated: Object.freeze({ type: 'boolean' }),
          revisions: arr(
            obj(
              {
                snapshotId: NON_EMPTY_STRING,
                createdAt: STRING_OR_NULL,
                trigger: STRING_OR_NULL,
                note: Object.freeze({ type: 'string' }),
                pinned: Object.freeze({ type: 'boolean' }),
                path: Object.freeze({ type: 'string' }),
                kind: Object.freeze({ type: 'string' }),
                status: Object.freeze({ type: 'string' }),
                sha256Prefix: STRING_OR_NULL,
                sizeBytes: NON_NEG_NUMBER,
                sizeDelta: Object.freeze({ type: 'number' }),
                category: Object.freeze({ type: 'string' }),
                harness: Object.freeze({ type: 'string' }),
                previousSnapshotId: STRING_OR_NULL,
              },
              [
                'snapshotId',
                'createdAt',
                'trigger',
                'note',
                'pinned',
                'path',
                'kind',
                'status',
                'sha256Prefix',
                'sizeBytes',
                'sizeDelta',
                'category',
                'harness',
                'previousSnapshotId',
              ]
            )
          ),
          incomplete: Object.freeze({ type: 'boolean' }),
          unreadableSnapshots: arr(Object.freeze({ type: 'string' })),
          legacyStore: Object.freeze({ type: 'boolean' }),
        },
        ['ok', 'mode', 'query', 'path', 'totalRevisions', 'returnedCount', 'truncated', 'revisions', 'legacyStore']
      ),
    }),
  }),
  hm_wsl_status: Object.freeze({
    variants: Object.freeze({
      default: obj(
        {
          available: Object.freeze({ type: 'boolean' }),
          platform: Object.freeze({ type: 'string' }),
          reason: STRING_OR_NULL,
          distros: Object.freeze({ type: 'array' }),
        },
        ['available', 'platform', 'reason', 'distros']
      ),
    }),
  }),
  hm_backup_create: Object.freeze({
    variants: Object.freeze({
      default: obj(
        {
          ok: Object.freeze({ type: 'boolean', const: true }),
          id: Object.freeze({ type: 'string', minLength: 1 }),
          createdAt: STRING_OR_NULL,
          trigger: STRING_OR_NULL,
          note: Object.freeze({ type: 'string' }),
          entryCount: NON_NEG_INT,
          skippedCount: NON_NEG_INT,
          storeDir: STRING_OR_NULL,
          deduplicatedCount: NON_NEG_INT,
          newBlobCount: NON_NEG_INT,
          totalRawBytes: NON_NEG_NUMBER,
          retentionWarning: Object.freeze({ type: 'string' }),
        },
        [
          'ok',
          'id',
          'createdAt',
          'trigger',
          'note',
          'entryCount',
          'skippedCount',
          'storeDir',
          'deduplicatedCount',
          'newBlobCount',
          'totalRawBytes',
        ]
      ),
    }),
  }),
  hm_doctor_plan: Object.freeze({
    variants: Object.freeze({
      default: requiredObject({
        ...DIAGNOSTIC_COUNTS,
        mode: Object.freeze({ type: 'string', const: 'dry-run' }),
        cwd: NON_EMPTY_STRING,
        ok: BOOL,
        backupId: Object.freeze({ type: 'null' }),
        planned: arr(Object.freeze({ type: 'object' })),
        applied: Object.freeze({ type: 'array', maxItems: 0 }),
        skipped: arr(Object.freeze({ type: 'object' })),
        failed: arr(Object.freeze({ type: 'object' })),
        summary: FIX_SUMMARY,
      }),
    }),
  }),
  hm_doctor_explain: Object.freeze({
    variants: Object.freeze({
      default: requiredObject({
        kind: NON_EMPTY_STRING,
        subrule: STRING_OR_NULL,
        guidance: GUIDANCE_PROVENANCE_SCHEMA,
        severity: Object.freeze({ type: 'string', enum: Object.freeze(['error', 'warn', 'info', 'varies']) }),
        fixTier: Object.freeze({ type: 'string', enum: Object.freeze(['safe-auto', 'confirm-with-diff', 'manual-guided']) }),
        remediationSteps: arr(NON_EMPTY_STRING),
        verificationSteps: arr(NON_EMPTY_STRING),
      }),
    }),
  }),
  hm_mcp_health: Object.freeze({
    variants: Object.freeze({
      default: requiredObject({
        ...DIAGNOSTIC_COUNTS,
        issues: arr(requiredObject({
          harnessId: NON_EMPTY_STRING, dialect: NON_EMPTY_STRING,
          status: Object.freeze({ type: 'string', enum: Object.freeze(['unreadable-or-invalid', 'invalid-entry']) }),
        })),
        registrations: arr(requiredObject({
          harnessId: NON_EMPTY_STRING, name: NON_EMPTY_STRING, dialect: NON_EMPTY_STRING,
          scope: Object.freeze({ type: 'string', enum: Object.freeze(['global', 'project']) }),
          status: Object.freeze({ type: 'string', enum: Object.freeze(['ok', 'broken', 'disabled', 'unprobed']) }),
          disabled: BOOL,
          commandResolved: Object.freeze({ type: Object.freeze(['boolean', 'null']) }),
          staleNode: BOOL, staleHm: BOOL, duplicate: BOOL,
          missingHarnesses: arr(NON_EMPTY_STRING),
        })),
      }),
    }),
  }),
  hm_doctor_fix: Object.freeze({
    variants: Object.freeze({
      default: obj(
        {
          mode: Object.freeze({ type: 'string', enum: Object.freeze(['dry-run', 'apply']) }),
          cwd: Object.freeze({ type: 'string' }),
          ok: Object.freeze({ type: 'boolean' }),
          backupId: STRING_OR_NULL,
          planned: Object.freeze({ type: 'array' }),
          applied: Object.freeze({ type: 'array' }),
          skipped: Object.freeze({ type: 'array' }),
          failed: Object.freeze({ type: 'array' }),
          summary: FIX_SUMMARY,
        },
        ['mode', 'cwd', 'ok', 'backupId', 'applied', 'skipped', 'failed', 'summary']
      ),
    }),
  }),
  hm_session_context: Object.freeze({
    variants: Object.freeze({
      default: obj(
        {
          sessionId: NON_EMPTY_STRING,
          trigger: Object.freeze({ type: 'string' }),
          triggerScope: Object.freeze({ type: 'string' }),
          allowWrite: Object.freeze({ type: 'boolean' }),
          expiresAt: Object.freeze({ type: 'string' }),
          context: Object.freeze({ type: 'object' }),
        },
        ['sessionId', 'trigger', 'triggerScope', 'allowWrite', 'expiresAt', 'context']
      ),
    }),
  }),
  hm_doctor_recheck: Object.freeze({
    variants: Object.freeze({
      checked: obj(
        {
          ok: Object.freeze({ type: 'boolean', const: true }),
          kind: STRING_OR_NULL,
          harness: STRING_OR_NULL,
          resolved: Object.freeze({ type: 'boolean' }),
          remainingCount: NON_NEG_INT,
          totalFindings: NON_NEG_INT,
          items: Object.freeze({ type: 'array' }),
          notifiedTui: Object.freeze({ type: 'boolean' }),
        },
        ['ok', 'kind', 'harness', 'resolved', 'remainingCount', 'totalFindings', 'items', 'notifiedTui']
      ),
      unverified: obj(
        {
          ok: Object.freeze({ type: 'boolean', const: false }),
          verified: Object.freeze({ type: 'boolean', const: false }),
          verifiedStatus: Object.freeze({ type: 'string', const: 'unverified' }),
          kind: STRING_OR_NULL,
          harness: STRING_OR_NULL,
          resolved: Object.freeze({ type: 'null' }),
          remainingCount: Object.freeze({ type: 'null' }),
          totalFindings: Object.freeze({ type: 'null' }),
          items: Object.freeze({ type: 'array' }),
          notifiedTui: Object.freeze({ type: 'boolean', const: false }),
          reason: Object.freeze({ type: 'string' }),
        },
        ['ok', 'verified', 'verifiedStatus', 'kind', 'harness', 'resolved', 'remainingCount', 'totalFindings', 'items', 'notifiedTui', 'reason']
      ),
    }),
  }),
  hm_session_draft_bug: Object.freeze({
    variants: Object.freeze({
      default: obj(
        {
          ok: Object.freeze({ type: 'boolean', const: true }),
          queued: Object.freeze({ type: 'boolean', const: true }),
          eventId: NON_EMPTY_STRING,
          type: Object.freeze({ type: 'string', const: 'bug-draft' }),
          reviewRequired: Object.freeze({ type: 'boolean', const: true }),
          message: Object.freeze({ type: 'string' }),
        },
        ['ok', 'queued', 'eventId', 'type', 'reviewRequired', 'message']
      ),
    }),
  }),
  hm_session_report_fix: Object.freeze({
    variants: Object.freeze({
      default: obj(
        {
          ok: Object.freeze({ type: 'boolean', const: true }),
          queued: Object.freeze({ type: 'boolean', const: true }),
          eventId: NON_EMPTY_STRING,
          type: Object.freeze({ type: 'string', const: 'fix-report' }),
          verifiedStatus: Object.freeze({ type: 'string', enum: Object.freeze(['resolved', 'still-detected', 'unverified']) }),
          remainingCount: NON_NEG_INT_OR_NULL,
          reviewRequired: Object.freeze({ type: 'boolean', const: true }),
          message: Object.freeze({ type: 'string' }),
        },
        ['ok', 'queued', 'eventId', 'type', 'verifiedStatus', 'remainingCount', 'reviewRequired', 'message']
      ),
    }),
  }),
});
