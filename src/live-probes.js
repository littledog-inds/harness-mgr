// Opt-in live diagnostic probes: MCP server handshakes, context-token estimates,
// and strictly read-only Tier-1 auth liveness/conflict health checks (Issue #292).
// Thin backwards-compatible re-export facade: implementation lives in focused submodules under src/probes/.

export {
  MAX_CLAUDE_JSON_READ_BYTES,
  MCP_PROTOCOL_VERSION,
  buildSafeMcpChildEnv,
  collectLiveMcpTargets,
  createJsonRpcStreamParser,
  estimateMcpContextTokens,
  expandExplicitEnvRefs,
  extractJwtExpiryMs,
  filterMcpTools,
  isNonWorkspaceCwd,
  probeHttpMcpServer,
  probeMcpServersLive,
  probeStdioMcpServer,
  probeTier1AuthHealth,
  runDoctorLiveProbes,
} from './probes/index.js';
