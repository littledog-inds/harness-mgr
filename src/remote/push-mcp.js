import { normalizeMcpServerDef, validateMcpServerDef } from '../sync/mcp/normalize.js';
import { inspectMcpServerForSecrets } from '../sync/mcp/secrets.js';
import { mergeServerForJsonTarget } from '../sync/mcp/render.js';
import { checkText, json, requireSafe } from './push-files.js';

const ENV = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const REF = /^\$\{([A-Za-z_][A-Za-z0-9_]{0,127})\}$/;

// Never send a literal env or header value, including values with innocuous keys.
function placeholders(map, name, headers = false) {
  if (!map) return null;
  return Object.fromEntries(Object.entries(map).map(([key, value]) => {
    requireSafe(headers ? /^[A-Za-z0-9_-]{1,96}$/.test(key) : ENV.test(key));
    const fallback = headers ? ('MCP_' + name + '_' + key).toUpperCase().replace(/[^A-Z0-9_]/g, '_') : key;
    const variable = REF.exec(String(value))?.[1] || fallback;
    requireSafe(ENV.test(variable));
    return [key, '$' + '{' + variable + '}'];
  }));
}

export function mcpDefinition(name, entry) {
  const normalized = normalizeMcpServerDef(name, entry);
  requireSafe(normalized && !validateMcpServerDef(normalized));
  // Fail closed if the Claude renderer cannot represent the definition faithfully.
  requireSafe(!normalized.disabled && (normalized.transport === 'stdio'
    ? !normalized.url && !normalized.headers : !normalized.command && !normalized.env && !normalized.cwd));
  const server = { ...normalized, env: placeholders(normalized.env, name), headers: placeholders(normalized.headers, name, true) };
  if (server.url) {
    const url = new URL(server.url);
    requireSafe(['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash);
  }
  if (!inspectMcpServerForSecrets(name, server).safe) throw Object.assign(new Error('Plaintext secret refused.'), { code: 'ESECRET' });
  checkText(json(server), 'mcp.json');
  const requiredEnvVars = [...new Set(Array.from(json(server).matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]{0,127})\}/g), (m) => m[1]))];
  return { name, harnessId: 'claude', configLogicalPath: '$HOME/.claude.json', format: 'claude-json', server, requiredEnvVars };
}

export function mcpPlan(name, raw, incoming, platform, env) {
  // Rebuild the allowlisted shape on the receiver. Never trust supplied env names or file paths.
  const { server, requiredEnvVars } = mcpDefinition(name, incoming);
  if (/^(?:npx|npm|pnpm|yarn)(?:\.cmd)?$/i.test(server.command || '')) {
    server.command = server.command.replace(/\.cmd$/i, '') + (platform === 'win32' ? '.cmd' : '');
  }
  const doc = raw === null ? {} : JSON.parse(raw);
  requireSafe(doc && typeof doc === 'object' && !Array.isArray(doc));
  if (!Object.hasOwn(doc, 'mcpServers')) doc.mcpServers = {};
  const servers = doc.mcpServers;
  requireSafe(servers && typeof servers === 'object' && !Array.isArray(servers));
  const current = Object.hasOwn(servers, name) ? servers[name] : undefined;
  const result = mergeServerForJsonTarget('claude-json', server, current);
  requireSafe(!result.skip && result.entry);
  servers[name] = result.entry;
  const visible = (entry) => {
    if (entry === undefined) return '';
    try {
      return json(mcpDefinition(name, entry).server);
    } catch {
      return '[redacted local definition]';
    }
  };
  return {
    before: current === undefined ? null : json(current), after: json(result.entry), content: json(doc),
    oldText: visible(current), newText: json(server),
    requiredEnv: requiredEnvVars.map((key) => ({ name: key, present: Object.hasOwn(env, key) && Boolean(env[key]) })),
  };
}
