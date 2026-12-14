// Cross-format MCP sync engine (JSON <-> Codex TOML) with strict secret refusal,
// native env-var reference translation, multiline/array-table-aware TOML parsing,
// hash-guarded drift protection, and verified pre-mutation backups (Issue #289).
// Thin public barrel: the implementation lives in focused submodules under src/sync/mcp/.

export {
  DEFAULT_MCP_SOURCES,
  MCP_SYNC_TARGETS,
  VALID_MCP_TARGET_IDS,
  resolveMcpSyncTargets,
} from './mcp/targets.js';

export {
  extractEnvVarName,
  isSafeEnvVarRef,
  isSecretKeyName,
  inspectMcpServerForSecrets,
} from './mcp/secrets.js';

export {
  normalizeMcpServerDef,
  validateMcpServerDef,
  extractCanonicalServersFromJson,
} from './mcp/normalize.js';

export {
  parseCodexTomlMcpServers,
  parseCodexTomlMcpServersDetailed,
} from './mcp/toml-parser.js';

export {
  serializeCodexMcpServerBlock,
  updateCodexConfigToml,
} from './mcp/toml-writer.js';

export {
  renderMcpTargetContent,
  parseServersFromTarget,
  roundTripServerThroughTarget,
} from './mcp/render.js';

export {
  readProjectMcpSource,
  missingMcpSyncSpec,
} from './mcp/doctor.js';

export {
  syncMcpConfigs,
} from './mcp/sync.js';
