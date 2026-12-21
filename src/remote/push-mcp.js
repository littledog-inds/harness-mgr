import { normalizeMcpServerDef, validateMcpServerDef } from '../sync/mcp/normalize.js';
import { extractAuthSchemeEnvRef, inspectMcpServerForSecrets } from '../sync/mcp/secrets.js';
import { mergeServerForJsonTarget } from '../sync/mcp/render.js';
import { checkText, json, requireSafe } from './push-files.js';

const ENV = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const REF = /^\$\{([A-Za-z_][A-Za-z0-9_]{0,127})\}$/;

// Never send a literal env or header value, including values with innocuous keys.
function placeholders(map, name, schemes = null) {
  if (!map) return null;
  return Object.fromEntries(Object.entries(map).map(([key, value]) => {
    requireSafe(schemes ? /^[A-Za-z0-9_-]{1,96}$/.test(key) : ENV.test(key));
    const auth = schemes && extractAuthSchemeEnvRef(value);
    if (auth) {
      requireSafe(ENV.test(auth.varName));
      schemes.push([key, auth.scheme]);
      return [key, '$' + '{' + auth.varName + '}'];
    }
    const fallback = schemes ? ('MCP_' + name + '_' + key).toUpperCase().replace(/[^A-Z0-9_]/g, '_') : key;
    const variable = REF.exec(String(value))?.[1] || fallback;
    requireSafe(ENV.test(variable));
    return [key, '$' + '{' + variable + '}'];
  }));
}

export function mcpDefinition(name, entry) {
  const fields = ['name', 'type', 'transport', 'command', 'args', 'env', 'url', 'headers', 'cwd', 'disabled'];
  requireSafe(entry && Object.keys(entry).every((key) => fields.includes(key)));
  requireSafe(!Object.hasOwn(entry, 'name') || entry.name === name);
  requireSafe(!Object.hasOwn(entry, 'disabled') || entry.disabled === false);
  requireSafe(!(Object.hasOwn(entry, 'transport') && Object.hasOwn(entry, 'type')));
  const transport = entry.transport ?? entry.type;
  requireSafe(transport === undefined || ['stdio', 'http', 'sse'].includes(transport));
  requireSafe(transport !== 'stdio' || !entry.url);
  for (const key of ['command', 'url', 'cwd']) {
    requireSafe(entry[key] == null || (typeof entry[key] === 'string' && entry[key].trim() === entry[key]));
  }
  requireSafe(entry.args === undefined || (Array.isArray(entry.args) && entry.args.every((arg) => typeof arg === 'string')
    && (!entry.args.length || entry.command)));
  for (const map of [entry.env, entry.headers]) {
    requireSafe(map == null || (typeof map === 'object' && !Array.isArray(map)
      && Object.entries(map).every(([key, value]) => key.trim() && typeof value === 'string')));
  }
  const normalized = normalizeMcpServerDef(name, entry);
  requireSafe(normalized && !validateMcpServerDef(normalized));
  // Fail closed if the Claude renderer cannot represent the definition faithfully.
  requireSafe(!normalized.disabled && (normalized.transport === 'stdio'
    ? !normalized.url && !normalized.headers : !normalized.command && !normalized.env && !normalized.cwd));
  // Gold Setup uses exact variable references. Keep the scheme outside the secret field.
  const headerSchemes = [];
  const server = { ...normalized, env: placeholders(normalized.env, name), headers: placeholders(normalized.headers, name, headerSchemes) };
  if (server.url) {
    const url = new URL(server.url);
    requireSafe(['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash);
  }
  if (!inspectMcpServerForSecrets(name, server).safe) throw Object.assign(new Error('Plaintext secret refused.'), { code: 'ESECRET' });
  checkText(json(server), 'mcp.json');
  const requiredEnvVars = [...new Set(Array.from(json(server).matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]{0,127})\}/g), (m) => m[1]))];
  return { name, harnessId: 'claude', configLogicalPath: '$HOME/.claude.json', format: 'claude-json', server, headerSchemes, requiredEnvVars };
}

export function mcpPlan(name, raw, incoming, platform, env) {
  // Rebuild the allowlisted shape on the receiver. Never trust supplied env names or file paths.
  const { server, requiredEnvVars } = mcpDefinition(name, incoming.server);
  // Keep schemes separate on both sides of the preview so credential masking cannot hide a scheme-only edit.
  const previewHeaders = server.headers && { ...server.headers };
  for (const [key, scheme] of incoming.headerSchemes ?? []) {
    requireSafe(typeof key === 'string' && typeof scheme === 'string' && /^(Bearer|Basic|Token)$/i.test(scheme)
      && server.headers && Object.hasOwn(server.headers, key) && REF.test(server.headers[key]));
    server.headers[key] = scheme + ' ' + server.headers[key];
  }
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
      const def = mcpDefinition(name, entry);
      return json({ ...def.server, headerSchemes: def.headerSchemes });
    } catch {
      return '[redacted local definition]';
    }
  };
  return {
    before: current === undefined ? null : json(current), after: json(result.entry), content: json(doc),
    oldText: visible(current),
    newText: json({ ...server, headers: previewHeaders, headerSchemes: incoming.headerSchemes ?? [] }),
    requiredEnv: requiredEnvVars.map((key) => ({ name: key, present: Object.hasOwn(env, key) && Boolean(env[key]) })),
  };
}
