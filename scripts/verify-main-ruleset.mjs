#!/usr/bin/env node
// Verifies that GitHub's `GET /repos/{owner}/{repo}/rules/branches/main` payload
// satisfies the live `Protect main` ruleset (#28872731) requirements before
// `refresh-registry.yml` enables server-side squash auto-merge.
// Zero runtime dependencies; Node >=20 ESM.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const GITHUB_ACTIONS_APP_ID = 15368;

export const ALLOWED_CODEQL_SECURITY_THRESHOLDS = Object.freeze(['all', 'medium_or_higher']);
export const ALLOWED_CODEQL_ALERT_THRESHOLDS = Object.freeze(['all', 'errors_and_warnings']);

const ALLOWED_CODEQL_SECURITY_SET = new Set(ALLOWED_CODEQL_SECURITY_THRESHOLDS);
const ALLOWED_CODEQL_ALERT_SET = new Set(ALLOWED_CODEQL_ALERT_THRESHOLDS);

/** @type {readonly { context: string, integrationId: number }[]} */
export const REQUIRED_STATUS_CHECKS = Object.freeze([
  Object.freeze({ context: 'CI Gate', integrationId: GITHUB_ACTIONS_APP_ID }),
  Object.freeze({ context: 'Dependency Review & Zero-Dep Guard', integrationId: GITHUB_ACTIONS_APP_ID }),
]);

/**
 * Evaluates a parsed `/rules/branches/main` rule array against `Protect main` guards:
 * - active `merge_queue` with `merge_method: "SQUASH"`
 * - active native `code_scanning` requiring `CodeQL` with thresholds at least as strict as
 *   `medium_or_higher` (security alerts) and `errors_and_warnings` (alerts)
 * - `required_status_checks` requiring `CI Gate` and `Dependency Review & Zero-Dep Guard`
 *   bound strictly to GitHub Actions (integration_id 15368).
 *
 * @param {unknown} rules
 * @returns {{ ok: boolean, missing: string[] }}
 */
export function verifyMainBranchRules(rules) {
  if (!Array.isArray(rules)) {
    return { ok: false, missing: ['main branch rules payload must be a JSON array'] };
  }

  /** @type {string[]} */
  const missing = [];

  const hasMergeQueue = rules.some(
    (rule) =>
      rule &&
      typeof rule === 'object' &&
      rule.type === 'merge_queue' &&
      rule.parameters?.merge_method === 'SQUASH',
  );
  if (!hasMergeQueue) {
    missing.push('merge_queue rule with merge_method=SQUASH');
  }

  const hasCodeScanning = rules.some(
    (rule) =>
      rule &&
      typeof rule === 'object' &&
      rule.type === 'code_scanning' &&
      Array.isArray(rule.parameters?.code_scanning_tools) &&
      rule.parameters.code_scanning_tools.some(
        (entry) =>
          entry &&
          entry.tool === 'CodeQL' &&
          ALLOWED_CODEQL_SECURITY_SET.has(entry.security_alerts_threshold) &&
          ALLOWED_CODEQL_ALERT_SET.has(entry.alerts_threshold),
      ),
  );
  if (!hasCodeScanning) {
    missing.push(
      'code_scanning rule requiring CodeQL with security_alerts_threshold in [all, medium_or_higher] and alerts_threshold in [all, errors_and_warnings]',
    );
  }

  for (const { context, integrationId } of REQUIRED_STATUS_CHECKS) {
    const found = rules.some(
      (rule) =>
        rule &&
        typeof rule === 'object' &&
        rule.type === 'required_status_checks' &&
        Array.isArray(rule.parameters?.required_status_checks) &&
        rule.parameters.required_status_checks.some(
          (check) => check && check.context === context && check.integration_id === integrationId,
        ),
    );
    if (!found) {
      missing.push(`required status check '${context}' (app ${integrationId})`);
    }
  }

  return { ok: missing.length === 0, missing };
}

/**
 * Parses and verifies a raw JSON string returned by `gh api repos/.../rules/branches/main`.
 *
 * @param {string} rawJson
 * @returns {{ ok: boolean, missing: string[] }}
 */
export function verifyMainBranchRulesJson(rawJson) {
  if (typeof rawJson !== 'string' || rawJson.trim().length === 0) {
    return { ok: false, missing: ['empty main branch rules payload'] };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, missing: [`invalid main branch rules JSON (${detail})`] };
  }
  return verifyMainBranchRules(parsed);
}

/**
 * Runs verification against raw JSON input, emitting warnings for any missing guard.
 *
 * @param {string} rawJson
 * @param {(msg: string) => void} [warn]
 * @returns {number}
 */
export function runVerifyMainRulesetCli(rawJson, warn = console.error) {
  const result = verifyMainBranchRulesJson(rawJson);
  if (!result.ok) {
    for (const item of result.missing) {
      warn(`Warning: main branch rules do not enforce ${item}; skipping auto-merge.`);
    }
    return 1;
  }
  return 0;
}

if (
  process.argv[1] &&
  fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(fileURLToPath(import.meta.url))
) {
  const raw = fs.readFileSync(0, 'utf8');
  process.exit(runVerifyMainRulesetCli(raw));
}
