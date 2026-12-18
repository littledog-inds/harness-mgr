import { c } from '../ansi.js';
import { classifySkillLocations } from '../ecosystem/shared.js';
import { footprintLabel, largeInstallations } from '../skill-overlap.js';
import { uniqueCsv } from './plain.js';
import { cleanSingleLine } from './shared.js';

export function plainSkillRecord(sk) {
  const locInfo = classifySkillLocations(sk);
  const status =
    locInfo.danglingCount > 0 && locInfo.physicalCopyCount === 0
      ? 'broken-symlink'
      : sk.duplicateStatus || 'unique';
  return [
    sk.name || sk.id || null,
    sk.version || sk.installedVersion || null,
    status,
    uniqueCsv(sk.scopes || []),
    sk.path || (sk.paths || [])[0] || null,
  ];
}

export function printLargeSkillDetails(sk) {
  for (const copy of largeInstallations(sk)) {
    console.log(c.yellow(`  Large skill: ${cleanSingleLine(copy.selector || copy.id)} · ${footprintLabel(copy.footprint)}`));
    for (const alt of copy.alternatives || []) console.log(`    ${alt.kind}: ${alt.id} (${alt.lines} lines, ${alt.bytes} bytes)`);
  }
}

export function formatDiffLineForTerminal(line, paint = c) {
  const safe = cleanSingleLine(line);
  if (line.startsWith('+++') || line.startsWith('---')) return paint.bold(safe);
  if (line.startsWith('@@')) return paint.cyan(safe);
  if (line.startsWith('+')) return paint.green(safe);
  if (line.startsWith('-')) return paint.red(safe);
  return paint.gray(safe);
}

/**
 * Print a plan's preview and diff lines (stdout, or stderr for prompts).
 *
 * @param {any} plan
 * @param {(line: string) => void} write
 * @param {typeof c} [paint]
 */
export function writeSkillPlanPreview(plan, write, paint = c) {
  for (const line of plan?.previewLines || []) write(`      ${paint.gray(cleanSingleLine(line))}`);
  const diffLines = Array.isArray(plan?.diffLines) ? plan.diffLines : [];
  for (const line of diffLines.slice(0, 80)) write(`      ${formatDiffLineForTerminal(line, paint)}`);
  if (diffLines.length > 80) write(`      ${paint.gray(`... (${diffLines.length - 80} more diff line(s))`)}`);
}
