import { validateTomlSyntax } from './toml.js';
import { validateYamlSyntax } from './yaml.js';
import { activeKnowledge, appliesOn, hostPlatform, matchesVersion } from '../knowledge-consumers.js';
import { compareSemver } from '../versions.js';
import {
  parseTomlHeaderLine, parseTomlKeySegments, splitTomlAssignment,
  parseJsoncSafe, splitYamlMappingLine, stripYamlComment,
  parseYamlFlowMapping, splitYamlFlowKeyValue, stripTomlLineComment,
} from '../parsers/index.js';

export function knowledgeLimit(metric, harnessId, fallback) {
  const limits = activeKnowledge().doctor?.limits?.filter(l => l.metric === metric) || [];
  const rule = limits.find(l => l.harnessId === harnessId) || limits.find(l => l.harnessId === '*');
  return Number.isSafeInteger(rule?.warnThreshold) && rule.warnThreshold > 0 ? rule.warnThreshold : fallback;
}

function finding(kind, rule, harnessId, title, remediation, subtitle) {
  return {
    key: `${kind}:${rule.id}:${harnessId}`, kind, severity: rule.severity || 'warn', title, subtitle,
    harnessId, remediation, docsUrl: rule.docsUrl || null, detail: [remediation, rule.docsUrl].filter(Boolean).join(' '),
    path: null, sizeBytes: 0, actions: [],
  };
}

export function knowledgeAdvisories(harnesses, opts, rules = activeKnowledge().doctor?.advisories || []) {
  const platform = hostPlatform(opts.platform, opts.isWsl);
  const items = [];
  for (const rule of rules) {
    if (!appliesOn(rule, platform)) continue;
    for (const h of harnesses || []) {
      if (!h?.installed || (rule.harnessId !== '*' && rule.harnessId !== h.id)) continue;
      if (!matchesVersion(rule, h.installedVersion)) continue;
      items.push(finding('knowledge-advisory', rule, h.id, rule.title, rule.remediation,
        `${h.id} ${h.installedVersion} (${platform})`));
    }
  }
  return items;
}

// Only use observed versions. A data record must never cause a process to start.
export function runtimeFindings(opts) {
  const platform = hostPlatform(opts.platform, opts.isWsl);
  const installed = [...(opts.harnesses || []), ...(opts.utilities || [])].filter(h => h?.installed);
  const items = [];
  for (const rule of activeKnowledge().runtimeRequirements || []) {
    const { runtime, targetId, minVersion } = rule;
    if (!runtime || !targetId || !appliesOn(rule, platform)) continue;
    if (targetId !== 'hm' && !installed.some(h => h.id === targetId)) continue;
    const utility = installed.find(h => h.id === 'util-' + runtime || h.id === runtime);
    const version = runtime === 'node' ? opts.nodeRuntime?.version || process.versions.node
      : utility?.installedVersion || utility?.version;
    if (compareSemver(version, minVersion) !== -1) continue;
    items.push(finding('runtime-requirement', rule, targetId,
      `${targetId} needs ${runtime} ${minVersion} or later`, `Update ${runtime} to at least ${minVersion}.`,
      `${runtime} ${version} (${platform})`));
  }
  return items;
}

// The flow splitter respects quoting and nested containers for both TOML and YAML.
// Store segments separately so a quoted key containing a dot remains one key.
function recordKeys(keys, parts, rhs, toml, depth = 0) {
  if (depth > 24 || parts.length > 64) return;
  if (toml) {
    for (let i = 1; i < parts.length; i++) keys.add(JSON.stringify(parts.slice(0, i)));
  }
  keys.add(JSON.stringify(parts));
  const value = rhs.trim();
  if (!value.startsWith('{') || !value.endsWith('}')) return;
  for (const entry of parseYamlFlowMapping(value.slice(1, -1)) || []) {
    if (toml) {
      const pair = splitTomlAssignment(entry);
      const segments = pair && parseTomlKeySegments(pair.keyPart);
      if (segments) recordKeys(keys, [...parts, ...segments], pair.valPart, true, depth + 1);
    } else {
      const pair = splitYamlFlowKeyValue(entry);
      if (pair) recordKeys(keys, [...parts, pair.key], pair.value, false, depth + 1);
    }
  }
}

// Extract key paths only from the same bounded buffer that passed syntax checks.
function configKeys(raw, format) {
  const keys = new Set();
  const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/);
  // Reuse the syntax scanners so continuation lines never become keys or headers.
  const starts = [];
  if (format === 'toml') {
    validateTomlSyntax(raw, starts);
    let section = [];
    for (const index of starts) {
      const line = lines[index];
      const header = parseTomlHeaderLine(line);
      if (header) {
        section = header.segments;
        recordKeys(keys, section, '', true);
      }
      const assignment = splitTomlAssignment(line);
      if (!assignment || line.trimStart().startsWith('#')) continue;
      const parts = parseTomlKeySegments(assignment.keyPart);
      if (parts) recordKeys(keys, [...section, ...parts], stripTomlLineComment(assignment.valPart).text || '', true);
    }
  } else if (format === 'yaml' || format === 'yml') {
    validateYamlSyntax(raw, starts);
    const stack = [];
    for (const [pos, index] of starts.entries()) {
      const line = stripYamlComment(lines[index]);
      if (line.trimEnd() === '---' || line.trimEnd() === '...') {
        stack.length = 0;
        continue;
      }
      const flow = () => lines.slice(index, starts[pos + 1] ?? lines.length).map(part => stripYamlComment(part)).join(' ').trim();
      if (line.trimStart().startsWith('{')) {
        recordKeys(keys, stack.map(p => p.key), flow(), false);
        continue;
      }
      const pair = splitYamlMappingLine(line.trim());
      if (!pair) continue;
      const indent = line.length - line.trimStart().length;
      while (stack.length && stack.at(-1).indent >= indent) stack.pop();
      stack.push({ indent, key: pair.key });
      const value = pair.value.startsWith('{') ? splitYamlMappingLine(flow())?.value : pair.value;
      recordKeys(keys, stack.map(p => p.key), value || '', false);
    }
  }
  return keys;
}

export function deprecatedKeys(raw, format, target) {
  const rules = activeKnowledge().doctor?.deprecatedConfigKeys?.filter(r => r.harnessId === target.harness);
  if (!rules?.length) return [];
  const json = format === 'json' || format === 'jsonc' ? parseJsoncSafe(raw) : null;
  const keys = json ? null : configKeys(raw, format);
  const matches = rules.filter(rule => {
    if (keys) return keys.has(JSON.stringify(rule.keyPath.split('.')));
    let value = json;
    for (const part of rule.keyPath.split('.')) {
      if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) return false;
      value = value[part];
    }
    return true;
  });
  return matches.map(rule => {
    const item = finding('deprecated-config-key', rule, target.harness,
      `${target.harness}: ${rule.keyPath} is deprecated`,
      rule.replacement ? 'Use ' + rule.replacement + '.' : 'Remove the deprecated key.', rule.keyPath);
    return { ...item, key: item.key + ':' + target.filePath, path: target.filePath };
  });
}
