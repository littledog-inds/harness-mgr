import path from 'node:path';
import { MAX_FILE_BYTES } from '../backup/constants.js';
import { getAppVersion } from '../app-version.js';
import { BUILTIN_THEMES, THEME_ID_RE, validateCustomTheme } from '../themes.js';
import { validateCanonicalStatusline } from '../statusline/model.js';
import { assertRedactedPayloadClean, decodeSetupBundle, encodeSetupBundle, sha256Hex } from '../clone/bundle.js';
import { artifactPath, checkSegment, checkText, json, MAX_BYTES, readArtifact, requireSafe, skillFiles } from './push-files.js';
import { mcpDefinition, mcpPlan } from './push-mcp.js';

const RULES = new Map([
  ['CLAUDE.md', '$HOME/.claude/CLAUDE.md'],
  ['AGENTS.md', '$CODEX_HOME/AGENTS.md'],
  ['GEMINI.md', '$HOME/.gemini/GEMINI.md'],
]);
const STATUS = '$HM_CONFIG/statusline.json';
const CONFIG = '$HM_CONFIG/config.json';
const MCP = '$HOME/.claude.json';

export function parseArtifact(selector) {
  if (selector === 'theme') return { category: 'settings', logical: CONFIG };
  if (selector === 'statusline') return { category: 'statuslines', logical: STATUS };
  requireSafe(typeof selector === 'string');
  const [kind, name, ...rest] = selector.split(':');
  requireSafe(!rest.length);
  checkSegment(name);
  if (kind === 'skill') return { category: 'skills', name, logical: '$HOME/.agents/skills/' + name };
  if (kind === 'mcp') return { category: 'mcps', name, logical: MCP };
  requireSafe(kind === 'rule' && RULES.has(name));
  return { category: 'rules', name, logical: RULES.get(name) };
}

function themeFile(theme) {
  requireSafe(typeof theme === 'string' && THEME_ID_RE.test(theme));
  return BUILTIN_THEMES.some((t) => t.id === theme) ? null : '$HM_CONFIG/themes/' + theme + '.json';
}

function validateContent(category, content, logicalPath, theme = null) {
  checkText(content, logicalPath);
  if (category === 'settings') {
    const result = validateCustomTheme(JSON.parse(content), { fallbackId: theme });
    requireSafe(result.ok && result.theme.id === theme);
  }
  if (category === 'statuslines') requireSafe(validateCanonicalStatusline(JSON.parse(content)).ok);
}

/**
 * @feature secret-redaction
 * @boundary Serializes one allowlisted artifact through the Gold Setup v2 redacted codec after plaintext checks.
 */
export function captureArtifact(selector, roots) {
  const { category, name, logical } = parseArtifact(selector);
  const read = (key) => {
    const { raw } = readArtifact(artifactPath(roots, key));
    requireSafe(raw !== null);
    return raw;
  };
  const files = [];
  /** @type {Record<string, any>} */
  const inventory = {};
  if (category === 'skills') {
    inventory.skills = { custom: [{ name, files: skillFiles(roots, name), source: 'local', version: null }], catalogIds: [], lockEntries: [], linkedHarnesses: {} };
  } else if (category === 'mcps') {
    const servers = JSON.parse(read(logical)).mcpServers;
    requireSafe(servers && Object.hasOwn(servers, name));
    const def = mcpDefinition(name, servers[name]);
    inventory.mcps = { definitions: [def], requiredEnvVars: def.requiredEnvVars, catalogSummary: [] };
  } else {
    const theme = category === 'settings' ? JSON.parse(read(CONFIG)).theme : null;
    const logicalPath = category === 'settings' ? themeFile(theme) : logical;
    if (theme) inventory.hmSettings = { theme };
    if (logicalPath) {
      const content = read(logicalPath);
      validateContent(category, content, logicalPath, theme);
      const [logicalRoot, ...parts] = logicalPath.split('/');
      files.push({ logicalRoot, relPath: parts.join('/'), logicalPath, category, content, sha256: sha256Hex(content), mode: 0o600, redacted: true });
    }
  }
  const { platform, isWsl } = roots;
  const payload = {
    schemaVersion: 2, redacted: true, categories: [category], profile: 'push', hmVersion: getAppVersion(), createdAt: new Date().toISOString(),
    source: { platform, isWsl, arch: process.arch, hostAlias: 'source', roots: { platform, isWsl, logicalOnly: true } },
    inventory, files,
  };
  const bundle = JSON.stringify(encodeSetupBundle(payload, { mode: 'redacted', homeDir: roots.$HOME, profile: 'push', host: 'source' }));
  requireSafe(Buffer.byteLength(bundle) <= 240 * 1024);
  return bundle;
}

export function planArtifact(selector, bundle, roots, env) {
  const { category, name, logical } = parseArtifact(selector);
  const { payload } = decodeSetupBundle(bundle);
  requireSafe(payload.schemaVersion === 2 && payload.redacted === true && payload.categories.length === 1
    && payload.categories[0] === category && Buffer.byteLength(JSON.stringify(payload)) <= MAX_BYTES * 2);
  assertRedactedPayloadClean(payload);
  const { files, inventory } = payload;
  const items = [];
  const seen = new Set();
  function add(key, build, skillMode = null) {
    requireSafe(!seen.has(key.toLowerCase()));
    seen.add(key.toLowerCase());
    const file = artifactPath(roots, key);
    const { hash, raw, id, mode: currentMode } = readArtifact(file);
    if (key === CONFIG && raw === null && roots.legacyDir && readArtifact(path.join(roots.legacyDir, 'config.json')).raw !== null) {
      throw Object.assign(new Error('Migrate legacy settings first.'), { code: 'LEGACY_CONFIG' });
    }
    const fields = build(raw);
    if (key === MCP && Math.max(Buffer.byteLength(raw ?? ''), Buffer.byteLength(fields.content)) > MAX_FILE_BYTES) {
      throw Object.assign(new Error('Target exceeds the 2 MiB backup limit.'), { code: 'BACKUP_SIZE_LIMIT' });
    }
    requireSafe(key === MCP || Buffer.byteLength(fields.content) <= MAX_BYTES);
    const trackMode = skillMode !== null && roots.platform !== 'win32';
    let mode = skillMode ?? 0o600;
    if (trackMode && payload.source.platform === 'win32') {
      mode = raw !== null ? currentMode : fields.content.startsWith('#!') ? 0o700 : 0o600;
    }
    items.push({ key, file, hash, id, mode, currentMode, trackMode, ...fields });
  }
  if (category === 'mcps') {
    const [def] = inventory.mcps.definitions;
    requireSafe(def.name === name && inventory.mcps.definitions.length === 1);
    add(MCP, (raw) => mcpPlan(name, raw, def, roots.platform, env));
  } else if (category === 'skills') {
    const [skill] = inventory.skills.custom;
    requireSafe(skill.name === name && inventory.skills.custom.length === 1 && skill.files.length <= 64
      && skill.files.some((f) => f.relPath === 'SKILL.md'));
    for (const f of skill.files) {
      requireSafe(typeof f.relPath === 'string');
      checkText(f.content, f.relPath);
      add(logical + '/' + f.relPath, (before) => ({ before, after: f.content, content: f.content }), f.mode === 0o700 ? 0o700 : 0o600);
    }
  } else {
    const theme = category === 'settings' ? inventory.hmSettings.theme : null;
    const key = category === 'settings' ? themeFile(theme) : logical;
    requireSafe(files.length === (key ? 1 : 0));
    if (key) {
      const [f] = files;
      requireSafe(f.logicalPath === key && f.category === category);
      validateContent(category, f.content, key, theme);
      add(key, (before) => ({ before, after: f.content, content: f.content }));
    }
    if (theme) {
      add(CONFIG, (raw) => {
        const config = raw === null ? {} : JSON.parse(raw);
        requireSafe(config && typeof config === 'object' && !Array.isArray(config));
        const before = Object.hasOwn(config, 'theme') ? json({ theme: config.theme }) : null;
        return { before, after: json({ theme }), content: json({ ...config, theme }) };
      });
    }
  }
  return items;
}
