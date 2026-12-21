#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { COMMAND_SPECS } from '../src/cli/command-specs.js';
import { MCP_TOOL_DEFINITIONS, MCP_WRITE_TOOL_DEFINITIONS } from '../src/mcp-server.js';
import { MCP_SESSION_TOOL_DEFINITIONS } from '../src/mcp-server-session.js';
import { MODAL_PRECEDENCE } from '../src/tui/state.js';
import { getSettingsRows } from '../src/tui/settings/rows.js';
import { isDirectRun } from './extract-release-notes.mjs';
import { scenarioIndex } from './lib/feature-scenarios.mjs';
import { manifest } from './feature-coverage-manifest.mjs';

export function registeredFeatures() {
  return [
    ...COMMAND_SPECS.flatMap(({ name, aliases = [], subactions = [] }) => [
      'cli:' + name, ...aliases.map(alias => 'cli:' + alias),
      ...subactions.map(action => 'cli:' + name + ' ' + action),
    ]),
    ...MODAL_PRECEDENCE.map(([, id]) => 'modal:' + id),
    ...[...MCP_TOOL_DEFINITIONS, ...MCP_WRITE_TOOL_DEFINITIONS, ...MCP_SESSION_TOOL_DEFINITIONS]
      .map(tool => 'mcp:' + tool.name),
    ...getSettingsRows({}).map(row => 'setting:' + row.key),
  ];
}

export function checkFeatureCoverage(features, scenarios, data) {
  const errors = [];
  const registered = new Set(features);
  const seen = new Set();
  const covered = [];
  const pending = [];
  if (registered.size !== features.length) errors.push('Duplicate feature registration');
  if (data?.version !== 1 || !Array.isArray(data.coverage) || !Array.isArray(data.allowlist)) {
    return { ok: false, errors: ['Invalid feature manifest. Expected version 1, coverage and allowlist arrays.'] };
  }

  function claim(feature, kind) {
    if (!registered.has(feature)) errors.push(`- obsolete ${kind}: ${feature}`);
    if (seen.has(feature)) errors.push(`Duplicate mapping: ${feature}`);
    seen.add(feature);
  }
  for (const row of data.coverage) {
    if (!Array.isArray(row) || row.length < 2) {
      errors.push('Expected a feature and at least one scenario ID');
      continue;
    }
    const [feature, ...refs] = row;
    claim(feature, 'coverage');
    const matches = scenarios.get(feature);
    for (const ref of refs) {
      if (!matches?.has(ref)) errors.push(`- stale or mismatched scenario: ${feature} -> ${ref}`);
    }
    if (registered.has(feature) && refs.every(ref => matches?.has(ref))) covered.push(feature);
  }
  for (const entry of data.allowlist) {
    if (!Array.isArray(entry?.features) || !entry.features.length ||
        typeof entry.issue !== 'string' || !/^#[1-9][0-9]*$/.test(entry.issue) ||
        typeof entry.reason !== 'string' || !entry.reason.trim()) {
      errors.push('Each allowlist group needs explicit features, an issue number (#123) and a reason');
      continue;
    }
    for (const feature of entry.features) {
      claim(feature, 'allowlist entry');
      const matches = scenarios.get(feature);
      if (matches?.size) {
        errors.push(`- obsolete allowlist entry: ${feature} now has ${[...matches].join(', ')}`);
      } else if (registered.has(feature)) {
        pending.push({ feature, issue: entry.issue, reason: entry.reason });
      }
    }
  }
  for (const feature of registered) {
    if (!seen.has(feature)) errors.push(`+ missing coverage: ${feature}`);
  }
  return { ok: !errors.length, total: registered.size, covered: covered.length, allowlisted: pending.length, pending, errors };
}

export function runFeatureGate() {
  try {
    return checkFeatureCoverage(registeredFeatures(), scenarioIndex(), manifest);
  } catch (error) {
    return { ok: false, errors: ['Feature discovery failed: ' + error.message] };
  }
}

export function summary(report) {
  return report.ok
    ? `${report.covered}/${report.total} covered, ${report.allowlisted} pending`
    : `FAIL (${report.errors.length} errors in feature coverage)`;
}

if (isDirectRun(process.argv[1], fileURLToPath(import.meta.url))) {
  const report = runFeatureGate();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report));
  } else {
    console.log('[feature-coverage] ' + summary(report));
    for (const error of report.errors) console.error(error);
  }
  if (!report.ok) process.exitCode = 1;
}
