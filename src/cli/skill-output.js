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
    ...largeInstallations(sk).map((copy) => footprintLabel(copy.footprint)),
  ];
}

export function printLargeSkillDetails(sk) {
  for (const copy of largeInstallations(sk)) {
    console.log(c.yellow(`  Large skill: ${cleanSingleLine(copy.selector || copy.id)} · ${footprintLabel(copy.footprint)}`));
    for (const alt of copy.alternatives || []) console.log(`    ${alt.kind}: ${alt.id} (${alt.lines} lines, ${alt.bytes} bytes)`);
  }
}
