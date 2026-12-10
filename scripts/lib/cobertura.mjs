// Cobertura XML serializer for the parsed LCOV report of scripts/check-coverage.mjs (#493).
import path from 'node:path';

import { writeFileAtomic } from '../../src/fs-safe.js';

// Literal tabs and newlines in an attribute parse back as spaces, so they need references too.
const XML_ENTITIES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
  '\t': '&#9;',
  '\n': '&#10;',
  '\r': '&#13;',
};

const attr = (value) => String(value).replace(/[&<>"'\t\n\r]/g, (c) => XML_ENTITIES[c]);

// Characters that XML 1.0 cannot carry, even as references: most controls and lone surrogates.
const XML_FORBIDDEN_RE = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;

const rate = (hit, found) => (found > 0 ? hit / found : 1).toFixed(4);

function tally(files) {
  const sum = { lines: 0, linesHit: 0, branches: 0, branchesHit: 0 };
  for (const f of files) {
    sum.lines += f.lineHits.length;
    sum.linesHit += f.lineHits.filter(([, hits]) => hits > 0).length;
    sum.branches += f.branchesFound;
    sum.branchesHit += f.branchesHit;
  }
  return sum;
}

const rates = (sum) => `line-rate="${rate(sum.linesHit, sum.lines)}" branch-rate="${rate(sum.branchesHit, sum.branches)}"`;

function formatClass(file) {
  return [
    `        <class name="${attr(path.posix.basename(file.file))}" filename="${attr(file.file)}" ${rates(tally([file]))} complexity="0">`,
    '          <methods/>',
    '          <lines>',
    ...file.lineHits.map(([line, hits]) => `            <line number="${line}" hits="${hits}"/>`),
    '          </lines>',
    '        </class>',
  ].join('\n');
}

function warnSkipped(file) {
  console.warn(`[coverage] Left out of the Cobertura report (name not valid in XML): ${JSON.stringify(file)}`);
}

/**
 * Serialize a `parseLcovReport()` result as Cobertura XML. File names are repo-relative.
 * All rates derive from the emitted `<line>` elements, so the document is self-consistent.
 *
 * @param {{ files: Array<{ file: string, lineHits?: Array<[number, number]>, branchesFound: number, branchesHit: number }> }} report
 * @param {{ timestamp?: number, onSkip?: (file: string) => void }} [opts]
 * @returns {string}
 */
export function formatCobertura(report, { timestamp = Date.now(), onSkip = warnSkipped } = {}) {
  const files = report.files.filter((file) => {
    if (!XML_FORBIDDEN_RE.test(file.file)) return true;
    onSkip(file.file);
    return false;
  });
  const packages = new Map();
  for (const file of files) {
    if (!Array.isArray(file.lineHits)) {
      throw new Error(`Cobertura output needs per-line coverage data (missing for ${file.file})`);
    }
    const dir = path.posix.dirname(file.file);
    if (!packages.has(dir)) packages.set(dir, []);
    packages.get(dir).push(file);
  }

  const total = tally(files);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE coverage SYSTEM "http://cobertura.sourceforge.net/xml/coverage-04.dtd">',
    `<coverage ${rates(total)} lines-covered="${total.linesHit}" lines-valid="${total.lines}" ` +
      `branches-covered="${total.branchesHit}" branches-valid="${total.branches}" complexity="0" version="1" timestamp="${timestamp}">`,
    '  <sources>',
    '    <source>.</source>',
    '  </sources>',
    '  <packages>',
    ...[...packages].map(([dir, files]) =>
      [
        `    <package name="${attr(dir)}" ${rates(tally(files))} complexity="0">`,
        '      <classes>',
        ...files.map(formatClass),
        '      </classes>',
        '    </package>',
      ].join('\n')
    ),
    '  </packages>',
    '</coverage>',
    '',
  ].join('\n');
}

/** Atomically write the Cobertura XML (mode 0600), creating parent directories. */
export function writeCoberturaReport(destPath, report, opts) {
  writeFileAtomic(destPath, formatCobertura(report, opts));
}
