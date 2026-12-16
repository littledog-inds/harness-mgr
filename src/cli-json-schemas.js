/**
 * Declarative JSON Schema definitions for Harness Manager (`hm`) CLI `--json` contracts.
 *
 * Used by the cross-release contract baseline checker (`scripts/check-contracts.mjs`) and
 * contract tests to detect backwards-incompatible field removals, renames, and type changes
 * within a major version while allowing additive evolution.
 *
 * Zero runtime dependencies; no I/O or stdout/stderr side effects on import.
 */

import { JSON_SCHEMA_VERSION } from './json-contracts.js';
import { GUIDANCE_BASES } from './guidance-schema.js';

/**
 * @typedef {Object} JsonSchemaNode
 * @property {string | readonly string[]} [type]
 * @property {unknown} [const]
 * @property {readonly unknown[]} [enum]
 * @property {readonly string[]} [required]
 * @property {Readonly<Record<string, JsonSchemaNode>>} [properties]
 * @property {boolean | JsonSchemaNode} [additionalProperties]
 * @property {JsonSchemaNode} [items]
 * @property {number} [minimum]
 * @property {number} [maximum]
 * @property {number} [minLength]
 * @property {number} [maxLength]
 * @property {number} [minItems]
 * @property {number} [maxItems]
 * @property {readonly JsonSchemaNode[]} [oneOf]
 * @property {readonly JsonSchemaNode[]} [anyOf]
 */

/** @type {JsonSchemaNode} */
const SCHEMA_VERSION_FIELD = Object.freeze({ type: 'integer', const: JSON_SCHEMA_VERSION });

/** @type {JsonSchemaNode} */
const NON_EMPTY_STRING = Object.freeze({ type: 'string', minLength: 1 });

/** @type {JsonSchemaNode} */
const NON_NEG_NUMBER = Object.freeze({ type: 'number', minimum: 0 });

/** @type {JsonSchemaNode} */
const NON_NEG_INT = Object.freeze({ type: 'integer', minimum: 0 });

/** @type {JsonSchemaNode} */
const STRING_OR_NULL = Object.freeze({ type: Object.freeze(['string', 'null']) });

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
 * @param {Record<string, JsonSchemaNode>} properties
 * @param {readonly string[]} required
 * @returns {JsonSchemaNode}
 */
function versionedObj(properties, required) {
  return obj(
    { schemaVersion: SCHEMA_VERSION_FIELD, ...properties },
    ['schemaVersion', ...required]
  );
}

/**
 * @param {JsonSchemaNode} items
 * @returns {JsonSchemaNode}
 */
function arr(items) {
  return Object.freeze({ type: 'array', items });
}

const SNAPSHOT_OBJECT = obj(
  { id: NON_EMPTY_STRING, entries: Object.freeze({ type: 'array' }) },
  ['id', 'entries']
);

/** Shared declarative schema for optional `guidance` provenance attached to Doctor items and Setup recommendations. */
export const GUIDANCE_PROVENANCE_SCHEMA = obj(
  {
    basis: Object.freeze({ type: 'string', enum: GUIDANCE_BASES }),
    source: Object.freeze({ type: 'string', minLength: 1, maxLength: 240 }),
    url: Object.freeze({ type: 'string', minLength: 8, maxLength: 2048 }),
    verifiedAt: Object.freeze({ type: 'string', minLength: 10, maxLength: 10 }),
  },
  ['basis', 'source', 'verifiedAt']
);

const GUIDANCE_ITEM_ARRAY = arr(
  Object.freeze({
    type: 'object',
    properties: Object.freeze({
      guidance: GUIDANCE_PROVENANCE_SCHEMA,
    }),
  })
);

const STRING_ARRAY = arr(Object.freeze({ type: 'string' }));

const SKILL_FOOTPRINT_SCHEMA = obj(
  {
    lines: Object.freeze({ type: 'number' }),
    bytes: Object.freeze({ type: 'number' }),
    tokens: Object.freeze({ type: 'number' }),
    capped: Object.freeze({ type: 'boolean' }),
    bloated: Object.freeze({ type: 'boolean' }),
    provenance: Object.freeze({ type: 'string' }),
  },
  ['lines', 'bytes', 'tokens', 'capped', 'bloated', 'provenance']
);

const SKILL_REPLACEMENT_SCHEMA = obj(
  {
    kind: Object.freeze({ type: 'string', enum: Object.freeze(['installed', 'catalog']) }),
    id: NON_EMPTY_STRING,
    name: NON_EMPTY_STRING,
    lines: Object.freeze({ type: 'number' }),
    bytes: Object.freeze({ type: 'number' }),
  },
  ['kind', 'id', 'name', 'lines', 'bytes']
);

const BACKUP_ROLLBACK_SCHEMA = versionedObj(
  {
    ok: Object.freeze({ type: 'boolean' }),
    dryRun: Object.freeze({ type: 'boolean' }),
    snapshotId: NON_EMPTY_STRING,
    restored: Object.freeze({ type: 'array' }),
    skipped: Object.freeze({ type: 'array' }),
    changedFiles: Object.freeze({ type: 'array' }),
    unchangedCount: NON_NEG_INT,
    detachLinks: Object.freeze({ type: 'array' }),
    preRestoreSnapshotId: STRING_OR_NULL,
  },
  ['ok', 'dryRun', 'snapshotId', 'restored', 'skipped', 'changedFiles', 'unchangedCount', 'detachLinks', 'preRestoreSnapshotId']
);

const SETUP_STATUS_SCHEMA = versionedObj(
  {
    command: Object.freeze({ type: 'string', const: 'setup' }),
    mode: NON_EMPTY_STRING,
    dryRun: Object.freeze({ type: 'boolean' }),
    ok: Object.freeze({ type: 'boolean' }),
    summary: Object.freeze({ type: 'object' }),
    recommendations: GUIDANCE_ITEM_ARRAY,
    decisions: Object.freeze({ type: 'object' }),
    detectedHarnesses: Object.freeze({ type: 'array' }),
  },
  ['command', 'mode', 'dryRun', 'ok', 'summary', 'recommendations', 'decisions']
);

const CONFIG_SHOW_SCHEMA = versionedObj(
  {
    path: Object.freeze({ type: 'string' }),
    config: Object.freeze({ type: 'object' }),
  },
  ['path', 'config']
);

const CONFIG_RESET_SCHEMA = versionedObj(
  {
    ok: Object.freeze({ type: 'boolean', const: true }),
    path: Object.freeze({ type: 'string' }),
    config: Object.freeze({ type: 'object' }),
    backupId: NON_EMPTY_STRING,
  },
  ['ok', 'path', 'config']
);

/**
 * Unversioned CLI variants explicitly documented outside cross-release stability guarantees
 * (e.g. `hm config <key> <value> --json` setters per `docs/api.md`). Kept in
 * `CLI_JSON_OUTPUT_SCHEMAS` for live validation, but excluded from frozen cross-release baselines.
 *
 * @type {Readonly<Record<string, readonly string[]>>}
 */
export const UNVERSIONED_CLI_VARIANTS = Object.freeze({
  config: Object.freeze(['set']),
});

/**
 * Declarative output JSON Schemas for every canonical CLI `--json` command and variant.
 *
 * @type {Readonly<Record<string, Readonly<{ variants: Readonly<Record<string, JsonSchemaNode>> }>>>}
 */
export const CLI_JSON_OUTPUT_SCHEMAS = Object.freeze({
  status: Object.freeze({
    variants: Object.freeze({
      default: versionedObj(
        {
          harnesses: arr(obj({ id: NON_EMPTY_STRING, installed: Object.freeze({ type: 'boolean' }) }, ['id', 'installed'])),
          artifacts: Object.freeze({ type: 'array' }),
          desktopApps: Object.freeze({ type: 'array' }),
          utilities: Object.freeze({ type: 'array' }),
          skills: arr(
            obj(
              {
                name: NON_EMPTY_STRING,
                installedVersion: STRING_OR_NULL,
                source: STRING_OR_NULL,
                commit: Object.freeze({ type: 'string' }),
                sourceType: Object.freeze({ type: 'string' }),
                updatedAt: Object.freeze({ type: 'string' }),
              },
              ['name', 'installedVersion', 'source']
            )
          ),
          ecosystemSummary: obj(
            { mcps: NON_NEG_NUMBER, skills: NON_NEG_NUMBER, lsps: NON_NEG_NUMBER, hooks: NON_NEG_NUMBER },
            ['mcps', 'skills', 'lsps', 'hooks']
          ),
        },
        ['harnesses', 'artifacts', 'desktopApps', 'utilities', 'skills', 'ecosystemSummary']
      ),
    }),
  }),
  doctor: Object.freeze({
    variants: Object.freeze({
      default: versionedObj(
        {
          summary: obj(
            {
              total: Object.freeze({ type: 'number' }),
              errors: Object.freeze({ type: 'number' }),
              warnings: Object.freeze({ type: 'number' }),
              info: Object.freeze({ type: 'number' }),
            },
            ['total', 'errors', 'warnings', 'info']
          ),
          items: GUIDANCE_ITEM_ARRAY,
          configSyntax: Object.freeze({ type: 'array' }),
          pathHygiene: Object.freeze({ type: 'object' }),
          hmInstall: Object.freeze({ type: 'object' }),
          toolchains: Object.freeze({ type: 'array' }),
          authPresence: Object.freeze({ type: 'object' }),
          nativeDoctorTargets: Object.freeze({ type: 'array' }),
          liveProbes: Object.freeze({ type: 'object' }),
        },
        ['summary', 'items', 'configSyntax', 'pathHygiene', 'hmInstall', 'toolchains', 'authPresence', 'nativeDoctorTargets']
      ),
      project: versionedObj(
        {
          mode: Object.freeze({ type: 'string', const: 'project' }),
          cwd: Object.freeze({ type: 'string' }),
          gitRoot: Object.freeze({ type: Object.freeze(['string', 'null']) }),
          ok: Object.freeze({ type: 'boolean' }),
          exitCode: Object.freeze({ type: 'integer' }),
          summary: Object.freeze({ type: 'object' }),
          items: GUIDANCE_ITEM_ARRAY,
          budget: Object.freeze({ type: 'object' }),
          gitignore: Object.freeze({ type: 'object' }),
          failOn: Object.freeze({ type: 'string', enum: Object.freeze(['error', 'warn']) }),
        },
        ['mode', 'cwd', 'gitRoot', 'ok', 'exitCode', 'summary', 'items', 'budget', 'gitignore', 'failOn']
      ),
      'audit-fixes': versionedObj(
        {
          mode: Object.freeze({ type: 'string', const: 'audit-fixes' }),
          ok: Object.freeze({ type: 'boolean' }),
          summary: obj(
            {
              total: Object.freeze({ type: 'number' }),
              ok: Object.freeze({ type: 'number' }),
              drifted: Object.freeze({ type: 'number' }),
              superseded: Object.freeze({ type: 'number' }),
              restorable: Object.freeze({ type: 'number' }),
            },
            ['total', 'ok', 'drifted', 'superseded', 'restorable']
          ),
          findings: arr(
            obj(
              { status: Object.freeze({ type: 'string', enum: Object.freeze(['ok', 'drifted', 'superseded']) }) },
              ['status']
            )
          ),
        },
        ['mode', 'ok', 'summary', 'findings']
      ),
      fix: versionedObj(
        {
          ok: Object.freeze({ type: 'boolean' }),
          dryRun: Object.freeze({ type: 'boolean' }),
          safeOnly: Object.freeze({ type: 'boolean' }),
          summary: Object.freeze({ type: 'object' }),
          applied: Object.freeze({ type: 'array' }),
          skipped: Object.freeze({ type: 'array' }),
          failed: Object.freeze({ type: 'array' }),
          kindFilter: Object.freeze({ type: Object.freeze(['string', 'null']) }),
          verificationSummary: Object.freeze({ type: 'object' }),
        },
        ['ok', 'dryRun', 'safeOnly', 'summary', 'applied', 'skipped', 'failed', 'kindFilter']
      ),
      'bug-report': versionedObj(
        {
          title: Object.freeze({ type: 'string' }),
          body: Object.freeze({ type: 'string' }),
          githubUrl: Object.freeze({ type: 'string' }),
          issueUrl: Object.freeze({ type: 'string' }),
          contextKind: Object.freeze({ type: 'string' }),
          bodyTruncated: Object.freeze({ type: 'boolean' }),
          urlTruncated: Object.freeze({ type: 'boolean' }),
          includeDiagnostics: Object.freeze({ type: 'boolean' }),
          bugReportEnabled: Object.freeze({ type: 'boolean' }),
          diagnostics: Object.freeze({ type: Object.freeze(['object', 'null']) }),
        },
        [
          'title',
          'body',
          'githubUrl',
          'issueUrl',
          'contextKind',
          'bodyTruncated',
          'urlTruncated',
          'includeDiagnostics',
          'bugReportEnabled',
          'diagnostics',
        ]
      ),
    }),
  }),
  discover: Object.freeze({
    variants: Object.freeze({
      list: arr(
        obj(
          {
            id: NON_EMPTY_STRING,
            name: Object.freeze({ type: 'string' }),
            discoverKind: NON_EMPTY_STRING,
            worksWith: Object.freeze({ type: 'array' }),
            platforms: Object.freeze({ type: Object.freeze(['array', 'null']) }),
          },
          ['id', 'name', 'discoverKind', 'worksWith', 'platforms']
        )
      ),
      update: versionedObj(
        {
          ok: Object.freeze({ type: 'boolean' }),
          cached: Object.freeze({ type: 'boolean' }),
          status: Object.freeze({ type: 'object' }),
          diff: Object.freeze({ type: Object.freeze(['object', 'null']) }),
        },
        ['ok', 'cached', 'status', 'diff']
      ),
    }),
  }),
  ecosystem: Object.freeze({
    variants: Object.freeze({
      default: versionedObj(
        {
          configs: Object.freeze({ type: 'array' }),
          mcpServers: Object.freeze({ type: 'array' }),
          mcpGroups: Object.freeze({ type: 'array' }),
          skills: Object.freeze({ type: 'array' }),
          lsps: Object.freeze({ type: 'array' }),
          rules: Object.freeze({ type: 'array' }),
          hooks: Object.freeze({ type: 'array' }),
          statuslines: Object.freeze({ type: 'array' }),
        },
        ['configs', 'mcpServers', 'mcpGroups', 'skills', 'lsps', 'rules', 'hooks', 'statuslines']
      ),
    }),
  }),
  mcp: Object.freeze({
    variants: Object.freeze({
      flat: arr(
        obj(
          { name: Object.freeze({ type: 'string' }), transport: Object.freeze({ type: 'string' }) },
          ['name', 'transport']
        )
      ),
      grouped: arr(
        obj(
          { canonicalName: Object.freeze({ type: 'string' }), entries: Object.freeze({ type: 'array' }) },
          ['canonicalName', 'entries']
        )
      ),
    }),
  }),
  skills: Object.freeze({
    variants: Object.freeze({
      list: arr(obj({ name: NON_EMPTY_STRING, path: Object.freeze({ type: 'string' }) }, ['name', 'path'])),
      diff: versionedObj(
        {
          ok: Object.freeze({ type: 'boolean' }),
          skill: Object.freeze({ type: 'string' }),
          identical: Object.freeze({ type: 'boolean' }),
          pairs: Object.freeze({ type: 'array' }),
          duplicateStatus: Object.freeze({ type: 'string' }),
          differsOnlyInRedacted: Object.freeze({ type: 'boolean' }),
          truncated: Object.freeze({ type: 'boolean' }),
          stats: Object.freeze({ type: 'object' }),
          left: Object.freeze({ type: 'object' }),
          right: Object.freeze({ type: 'object' }),
          unifiedDiff: Object.freeze({ type: 'string' }),
        },
        [
          'ok',
          'skill',
          'identical',
          'pairs',
          'duplicateStatus',
          'differsOnlyInRedacted',
          'truncated',
          'stats',
          'left',
          'right',
          'unifiedDiff',
        ]
      ),
      budget: versionedObj(
        {
          thresholds: Object.freeze({ type: 'object' }),
          totals: Object.freeze({ type: 'object' }),
          truncated: Object.freeze({ type: 'boolean' }),
          harnesses: Object.freeze({ type: 'array' }),
          skills: Object.freeze({ type: 'array' }),
        },
        ['thresholds', 'totals', 'truncated', 'harnesses', 'skills']
      ),
      lint: versionedObj(
        {
          mode: Object.freeze({ type: 'string', const: 'skills-lint' }),
          strict: Object.freeze({ type: 'boolean' }),
          cwd: Object.freeze({ type: 'string' }),
          limits: Object.freeze({ type: 'object' }),
          summary: Object.freeze({ type: 'object' }),
          items: Object.freeze({ type: 'array' }),
          skillCount: NON_NEG_INT,
        },
        ['mode', 'strict', 'cwd', 'limits', 'summary', 'items', 'skillCount']
      ),
      sync: versionedObj(
        {
          ok: Object.freeze({ type: 'boolean' }),
          dryRun: Object.freeze({ type: 'boolean' }),
          strategy: Object.freeze({ type: 'string', enum: Object.freeze(['link', 'copy']) }),
          backupId: STRING_OR_NULL,
          skills: Object.freeze({ type: 'array' }),
        },
        ['ok', 'dryRun', 'strategy', 'backupId', 'skills']
      ),
      remove: versionedObj(
        {
          ok: Object.freeze({ type: 'boolean' }),
          dryRun: Object.freeze({ type: 'boolean' }),
          action: Object.freeze({ type: 'string', const: 'remove' }),
          skill: NON_EMPTY_STRING,
          planId: NON_EMPTY_STRING,
          backupId: STRING_OR_NULL,
          footprint: SKILL_FOOTPRINT_SCHEMA,
          canonical: STRING_OR_NULL,
          replacement: Object.freeze({ type: 'null' }),
          removeLinks: STRING_ARRAY,
          linkTo: STRING_ARRAY,
          lockFiles: STRING_ARRAY,
          error: Object.freeze({ type: 'string' }),
        },
        ['ok', 'dryRun', 'action', 'skill', 'planId', 'backupId', 'footprint', 'canonical', 'replacement', 'removeLinks', 'linkTo', 'lockFiles']
      ),
      replace: versionedObj(
        {
          ok: Object.freeze({ type: 'boolean' }),
          dryRun: Object.freeze({ type: 'boolean' }),
          action: Object.freeze({ type: 'string', const: 'replace' }),
          skill: NON_EMPTY_STRING,
          planId: NON_EMPTY_STRING,
          backupId: STRING_OR_NULL,
          footprint: SKILL_FOOTPRINT_SCHEMA,
          canonical: STRING_OR_NULL,
          replacement: SKILL_REPLACEMENT_SCHEMA,
          removeLinks: STRING_ARRAY,
          linkTo: STRING_ARRAY,
          lockFiles: STRING_ARRAY,
          error: Object.freeze({ type: 'string' }),
        },
        ['ok', 'dryRun', 'action', 'skill', 'planId', 'backupId', 'footprint', 'canonical', 'replacement', 'removeLinks', 'linkTo', 'lockFiles']
      ),
      keep: versionedObj(
        {
          ok: Object.freeze({ type: 'boolean' }),
          dryRun: Object.freeze({ type: 'boolean' }),
          action: Object.freeze({ type: 'string', const: 'keep' }),
          skill: NON_EMPTY_STRING,
          planId: NON_EMPTY_STRING,
          backupId: STRING_OR_NULL,
          footprint: SKILL_FOOTPRINT_SCHEMA,
          error: Object.freeze({ type: 'string' }),
        },
        ['ok', 'dryRun', 'action', 'skill', 'planId', 'backupId', 'footprint']
      ),
    }),
  }),
  lsp: Object.freeze({
    variants: Object.freeze({
      default: arr(
        obj(
          {
            name: Object.freeze({ type: 'string' }),
            language: Object.freeze({ type: 'string' }),
            command: Object.freeze({ type: 'string' }),
            status: Object.freeze({ type: 'string' }),
            inPath: Object.freeze({ type: 'boolean' }),
            broken: Object.freeze({ type: 'boolean' }),
          },
          ['name', 'language', 'command', 'status', 'inPath', 'broken']
        )
      ),
    }),
  }),
  rules: Object.freeze({
    variants: Object.freeze({
      list: arr(obj({ fileName: Object.freeze({ type: 'string' }), path: Object.freeze({ type: 'string' }) }, ['fileName', 'path'])),
      budget: versionedObj(
        {
          thresholds: Object.freeze({ type: 'object' }),
          totals: Object.freeze({ type: 'object' }),
          harnesses: Object.freeze({ type: 'array' }),
          duplicateParagraphs: Object.freeze({ type: 'array' }),
          deprecatedRules: Object.freeze({ type: 'array' }),
        },
        ['thresholds', 'totals', 'harnesses', 'duplicateParagraphs', 'deprecatedRules']
      ),
    }),
  }),
  hooks: Object.freeze({
    variants: Object.freeze({
      default: arr(obj({ name: Object.freeze({ type: 'string' }), harness: Object.freeze({ type: 'string' }) }, ['name', 'harness'])),
    }),
  }),
  shell: Object.freeze({
    variants: Object.freeze({
      list: versionedObj({ profiles: Object.freeze({ type: 'array' }) }, ['profiles']),
      show: versionedObj(
        {
          profile: Object.freeze({ type: 'object' }),
          redacted: Object.freeze({ type: 'boolean', const: true }),
          truncated: Object.freeze({ type: 'boolean' }),
          content: Object.freeze({ type: 'string' }),
        },
        ['profile', 'redacted', 'truncated', 'content']
      ),
      diff: versionedObj({ diffs: Object.freeze({ type: 'array' }) }, ['diffs']),
    }),
  }),
  statusline: Object.freeze({
    variants: Object.freeze({
      list: versionedObj(
        {
          statuslines: Object.freeze({ type: 'array' }),
          canonical: Object.freeze({ type: 'object' }),
          presets: Object.freeze({ type: 'object' }),
          segments: Object.freeze({ type: 'array' }),
        },
        ['statuslines', 'canonical', 'presets', 'segments']
      ),
    }),
  }),
  errors: Object.freeze({
    variants: Object.freeze({
      list: versionedObj(
        {
          path: NON_EMPTY_STRING,
          enabled: Object.freeze({ type: 'boolean' }),
          total: NON_NEG_INT,
          shown: NON_NEG_INT,
          unfiled: NON_NEG_INT,
          refresh: Object.freeze({ type: 'object' }),
          entries: Object.freeze({ type: 'array' }),
        },
        ['path', 'enabled', 'total', 'shown', 'unfiled', 'refresh', 'entries']
      ),
    }),
  }),
  backup: Object.freeze({
    variants: Object.freeze({
      list: versionedObj(
        {
          ok: Object.freeze({ type: 'boolean' }),
          snapshots: Object.freeze({ type: 'array' }),
          storeDir: Object.freeze({ type: 'string' }),
          totalBlobBytes: Object.freeze({ type: 'number' }),
          blobCount: Object.freeze({ type: 'number' }),
          scanErrors: Object.freeze({ type: 'array' }),
        },
        ['ok', 'snapshots', 'storeDir', 'totalBlobBytes', 'blobCount', 'scanErrors']
      ),
      create: versionedObj({ ok: Object.freeze({ type: 'boolean' }), snapshot: SNAPSHOT_OBJECT }, ['ok', 'snapshot']),
      show: versionedObj({ ok: Object.freeze({ type: 'boolean' }), snapshot: SNAPSHOT_OBJECT }, ['ok', 'snapshot']),
      diff: versionedObj(
        {
          ok: Object.freeze({ type: 'boolean' }),
          snapshotId: Object.freeze({ type: 'string' }),
          files: Object.freeze({ type: 'array' }),
          hasErrors: Object.freeze({ type: 'boolean' }),
        },
        ['ok', 'snapshotId', 'files', 'hasErrors']
      ),
      restore: versionedObj(
        {
          ok: Object.freeze({ type: 'boolean' }),
          dryRun: Object.freeze({ type: 'boolean' }),
          snapshotId: Object.freeze({ type: 'string' }),
          restored: Object.freeze({ type: 'array' }),
          skipped: Object.freeze({ type: 'array' }),
        },
        ['ok', 'dryRun', 'snapshotId', 'restored', 'skipped']
      ),
      rollback: BACKUP_ROLLBACK_SCHEMA,
      pin: versionedObj(
        { ok: Object.freeze({ type: 'boolean' }), id: Object.freeze({ type: 'string' }), pinned: Object.freeze({ type: 'boolean', const: true }) },
        ['ok', 'id', 'pinned']
      ),
      unpin: versionedObj(
        { ok: Object.freeze({ type: 'boolean' }), id: Object.freeze({ type: 'string' }), pinned: Object.freeze({ type: 'boolean', const: false }) },
        ['ok', 'id', 'pinned']
      ),
      delete: versionedObj(
        {
          ok: Object.freeze({ type: 'boolean' }),
          id: Object.freeze({ type: 'string' }),
          removedBlobs: Object.freeze({ type: 'number' }),
          freedBytes: Object.freeze({ type: 'number' }),
        },
        ['ok', 'id', 'removedBlobs', 'freedBytes']
      ),
      prune: versionedObj(
        {
          ok: Object.freeze({ type: 'boolean' }),
          prunedSnapshots: Object.freeze({ type: 'array' }),
          removedBlobs: Object.freeze({ type: 'number' }),
          freedBytes: Object.freeze({ type: 'number' }),
        },
        ['ok', 'prunedSnapshots', 'removedBlobs', 'freedBytes']
      ),
      verify: versionedObj(
        {
          ok: Object.freeze({ type: 'boolean' }),
          healthy: Object.freeze({ type: 'boolean' }),
          checkedSnapshots: Object.freeze({ type: 'number' }),
          checkedBlobs: Object.freeze({ type: 'number' }),
          corruptManifests: Object.freeze({ type: 'array' }),
          quarantined: Object.freeze({ type: 'array' }),
        },
        ['ok', 'healthy', 'checkedSnapshots', 'checkedBlobs', 'corruptManifests', 'quarantined']
      ),
      export: versionedObj(
        {
          ok: Object.freeze({ type: 'boolean' }),
          snapshotId: Object.freeze({ type: 'string' }),
          destDir: Object.freeze({ type: 'string' }),
          manifestPath: Object.freeze({ type: 'string' }),
          redacted: Object.freeze({ type: 'boolean' }),
          exported: Object.freeze({ type: 'array' }),
          skipped: Object.freeze({ type: 'array' }),
        },
        ['ok', 'snapshotId', 'destDir', 'manifestPath', 'redacted', 'exported', 'skipped']
      ),
      import: versionedObj(
        {
          ok: Object.freeze({ type: 'boolean' }),
          snapshotId: Object.freeze({ type: 'string' }),
          sourceDir: Object.freeze({ type: 'string' }),
          importedFrom: STRING_OR_NULL,
          imported: Object.freeze({ type: 'array' }),
          skipped: Object.freeze({ type: 'array' }),
        },
        ['ok', 'snapshotId', 'sourceDir', 'importedFrom', 'imported', 'skipped']
      ),
    }),
  }),
  undo: Object.freeze({
    variants: Object.freeze({
      rollback: BACKUP_ROLLBACK_SCHEMA,
    }),
  }),
  ps: Object.freeze({
    variants: Object.freeze({
      default: versionedObj(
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
  wsl: Object.freeze({
    variants: Object.freeze({
      list: versionedObj(
        {
          available: Object.freeze({ type: 'boolean' }),
          error: Object.freeze({ type: Object.freeze(['string', 'null']) }),
          distros: Object.freeze({ type: 'array' }),
        },
        ['available', 'error', 'distros']
      ),
      action: Object.freeze({
        oneOf: Object.freeze([
          versionedObj(
            {
              ok: Object.freeze({ type: 'boolean' }),
              action: Object.freeze({ type: 'string', const: 'shutdown' }),
            },
            ['ok', 'action']
          ),
          versionedObj(
            {
              ok: Object.freeze({ type: 'boolean' }),
              action: Object.freeze({ type: 'string', const: 'stop' }),
              distro: Object.freeze({ type: 'string' }),
            },
            ['ok', 'action', 'distro']
          ),
        ]),
      }),
    }),
  }),
  sessions: Object.freeze({
    variants: Object.freeze({
      default: arr(
        obj(
          {
            harnessId: Object.freeze({ type: 'string' }),
            harnessName: Object.freeze({ type: 'string' }),
            title: Object.freeze({ type: 'string' }),
            mtimeMs: Object.freeze({ type: 'number' }),
            resumeLabel: Object.freeze({ type: 'string' }),
          },
          ['harnessId', 'harnessName', 'title', 'mtimeMs', 'resumeLabel']
        )
      ),
    }),
  }),
  config: Object.freeze({
    variants: Object.freeze({
      show: CONFIG_SHOW_SCHEMA,
      'theme-list': versionedObj(
        {
          activeTheme: Object.freeze({ type: 'string' }),
          themes: Object.freeze({ type: 'array' }),
          themesDir: Object.freeze({ type: 'string' }),
          warnings: Object.freeze({ type: 'array' }),
        },
        ['activeTheme', 'themes', 'themesDir', 'warnings']
      ),
      set: obj(
        {
          ok: Object.freeze({ type: 'boolean' }),
          key: Object.freeze({ type: 'string' }),
          path: Object.freeze({ type: 'string' }),
          schemaVersion: SCHEMA_VERSION_FIELD,
        },
        ['ok', 'key', 'path']
      ),
      reset: CONFIG_RESET_SCHEMA,
      purge: versionedObj(
        {
          ok: Object.freeze({ type: 'boolean' }),
          removed: Object.freeze({ type: 'array' }),
          errors: Object.freeze({ type: 'array' }),
          missing: Object.freeze({ type: 'array' }),
          unlinkedSymlinks: Object.freeze({ type: 'array' }),
        },
        ['ok', 'removed', 'errors', 'missing', 'unlinkedSymlinks']
      ),
    }),
  }),
  setup: Object.freeze({
    variants: Object.freeze({
      pending: SETUP_STATUS_SCHEMA,
      new: SETUP_STATUS_SCHEMA,
      all: SETUP_STATUS_SCHEMA,
      'apply-recommended': versionedObj(
        {
          command: Object.freeze({ type: 'string', const: 'setup' }),
          mode: Object.freeze({ type: 'string', const: 'apply-recommended' }),
          dryRun: Object.freeze({ type: 'boolean' }),
          ok: Object.freeze({ type: 'boolean' }),
          applied: Object.freeze({ type: 'array' }),
          changes: Object.freeze({ type: 'array' }),
          harnessChanges: Object.freeze({ type: 'array' }),
          deferredExternal: Object.freeze({ type: 'array' }),
        },
        ['command', 'mode', 'dryRun', 'ok', 'applied', 'changes']
      ),
      reset: versionedObj(
        {
          command: Object.freeze({ type: 'string', const: 'setup' }),
          mode: Object.freeze({ type: 'string', const: 'reset' }),
          dryRun: Object.freeze({ type: 'boolean' }),
          ok: Object.freeze({ type: 'boolean' }),
          clearedCount: NON_NEG_INT,
        },
        ['command', 'mode', 'dryRun', 'ok', 'clearedCount']
      ),
    }),
  }),
  error: Object.freeze({
    variants: Object.freeze({
      default: versionedObj(
        {
          ok: Object.freeze({ type: 'boolean', const: false }),
          error: NON_EMPTY_STRING,
          code: Object.freeze({ type: Object.freeze(['string', 'null']) }),
          hint: Object.freeze({ type: Object.freeze(['string', 'null']) }),
        },
        ['ok', 'error']
      ),
    }),
  }),
});

/**
 * @param {unknown} value
 * @returns {string}
 */
function runtimeJsonType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * @param {unknown} value
 * @param {string} expected
 * @returns {boolean}
 */
function matchesSingleJsonType(value, expected) {
  if (expected === 'null') return value === null;
  if (expected === 'array') return Array.isArray(value);
  if (expected === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  if (expected === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (expected === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeof value === expected;
}

/**
 * Structural JSON equality for `const` and `enum` matching (order-insensitive object keys).
 *
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
function jsonValuesEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => jsonValuesEqual(v, b[i]));
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  const recA = /** @type {Record<string, unknown>} */ (a);
  const recB = /** @type {Record<string, unknown>} */ (b);
  return keysA.every((k) => Object.prototype.hasOwnProperty.call(recB, k) && jsonValuesEqual(recA[k], recB[k]));
}

/**
 * Validate a JSON value against a declarative contract JSON Schema node.
 *
 * @param {unknown} value
 * @param {JsonSchemaNode} schema
 * @param {string} [fieldPath]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateValueAgainstJsonSchema(value, schema, fieldPath = '$') {
  /** @type {string[]} */
  const errors = [];
  if (!schema || typeof schema !== 'object') return { ok: true, errors };

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    let matchedCount = 0;
    for (const branch of schema.oneOf) {
      if (validateValueAgainstJsonSchema(value, branch, fieldPath).ok) matchedCount++;
    }
    if (matchedCount !== 1) {
      errors.push(
        matchedCount === 0
          ? `${fieldPath}: does not match any allowed oneOf schema variant`
          : `${fieldPath}: matched ${matchedCount} oneOf schema variants (expected exactly 1)`
      );
    }
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const matched = schema.anyOf.some((branch) => validateValueAgainstJsonSchema(value, branch, fieldPath).ok);
    if (!matched) {
      errors.push(`${fieldPath}: does not match any allowed anyOf schema variant`);
    }
  }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((t) => matchesSingleJsonType(value, t))) {
      errors.push(`${fieldPath}: expected ${allowed.join('|')}, got ${runtimeJsonType(value)}`);
      return { ok: false, errors };
    }
  }

  if (Object.prototype.hasOwnProperty.call(schema, 'const') && !jsonValuesEqual(value, schema.const)) {
    errors.push(`${fieldPath}: expected constant ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((allowed) => jsonValuesEqual(value, allowed))) {
    errors.push(`${fieldPath}: expected one of ${JSON.stringify(schema.enum)}, got ${JSON.stringify(value)}`);
  }

  if (typeof value === 'string') {
    const cpLen = Array.from(value).length;
    if (typeof schema.minLength === 'number' && cpLen < schema.minLength) {
      errors.push(`${fieldPath}: string length ${cpLen} < minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === 'number' && cpLen > schema.maxLength) {
      errors.push(`${fieldPath}: string length ${cpLen} > maxLength ${schema.maxLength}`);
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${fieldPath}: number ${value} < minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${fieldPath}: number ${value} > maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${fieldPath}: array length ${value.length} < minItems ${schema.minItems}`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${fieldPath}: array length ${value.length} > maxItems ${schema.maxItems}`);
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        const itemRes = validateValueAgainstJsonSchema(value[i], schema.items, `${fieldPath}[${i}]`);
        if (!itemRes.ok) {
          errors.push(...itemRes.errors);
          break;
        }
      }
    }
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const rec = /** @type {Record<string, unknown>} */ (value);
    const props = schema.properties || {};
    for (const reqKey of schema.required || []) {
      if (!Object.prototype.hasOwnProperty.call(rec, reqKey) || rec[reqKey] === undefined) {
        errors.push(`${fieldPath}: missing required property "${reqKey}"`);
      }
    }
    for (const [propName, propSchema] of Object.entries(props)) {
      if (!Object.prototype.hasOwnProperty.call(rec, propName) || rec[propName] === undefined) continue;
      const childRes = validateValueAgainstJsonSchema(rec[propName], propSchema, `${fieldPath}.${propName}`);
      if (!childRes.ok) errors.push(...childRes.errors);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(rec)) {
        if (!Object.prototype.hasOwnProperty.call(props, key)) {
          errors.push(`${fieldPath}: unexpected property "${key}"`);
        }
      }
    } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object' && !Array.isArray(schema.additionalProperties)) {
      for (const key of Object.keys(rec)) {
        if (Object.prototype.hasOwnProperty.call(props, key)) continue;
        const childRes = validateValueAgainstJsonSchema(rec[key], schema.additionalProperties, `${fieldPath}.${key}`);
        if (!childRes.ok) errors.push(...childRes.errors);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}
