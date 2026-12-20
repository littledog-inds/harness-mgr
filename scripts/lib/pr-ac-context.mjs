// Supplemental evidence for failed ACs when the shared gate's patch is incomplete.
// Use only fixed labels and counts from the untrusted PR body, never raw prose.
const LOC = /\b(?:loc|lines of code|line counts?|lines per file)\b/i;
const BODY = /\b(?:pr (?:body|description)|pull request (?:body|description)|baselines?|tables?|timings?|before.+after)\b/i;
const LABELS = ['baseline', 'before', 'after', 'timing', 'slowest', 'local', 'ci', 'ubuntu', 'linux', 'windows', 'macos', 'wsl', 'shard', 'coverage'];
const MAX_CONTEXT = 2048;
const MAX_FILES = 40;

/** @param {string} body */
export function summarizePrBody(body) {
  const sections = [];
  let section;
  let fence = '';
  let generated = false;
  let timeColumns = null;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim().toLowerCase();
    const table = line.startsWith('|') && line.endsWith('|');
    if (!table) timeColumns = null;
    if (generated) {
      if (line === '<!-- /hm-ac-evidence -->') generated = false;
      continue;
    }
    if (fence) {
      if (line.startsWith(fence)) fence = '';
      continue;
    }
    if (line.startsWith('```') || line.startsWith('~~~')) {
      fence = line.slice(0, 3);
      continue;
    }
    if (line === '<!-- hm-ac-evidence -->') {
      generated = true;
      continue;
    }
    const heading = /^#{1,6} /.test(line);
    const words = new Set(line.split(/[^a-z0-9_]+/));
    const labels = LABELS.filter(label => words.has(label) ||
      (['baseline', 'timing', 'shard'].includes(label) && words.has(label + 's')));
    if (heading) section = undefined;
    if (!section && (labels.length || table)) {
      if (sections.length === 10) break;
      section = { labels: [], tableRows: 0, timedRows: 0 };
      sections.push(section);
    }
    if (!section) continue;
    for (const label of labels) {
      if (!section.labels.includes(label)) section.labels.push(label);
    }
    if (table && !/^[-:| ]+$/.test(line)) {
      section.tableRows++;
      // Timing tables often put the unit only in the header, e.g. BEFORE (ms).
      const cells = line.slice(1, -1).split('|').map(cell => cell.replaceAll('`', '').trim());
      if (!timeColumns) timeColumns = cells.map(cell => /\((?:ms|s|seconds?)\)$/.test(cell));
      if (cells.some((cell, i) => /\d\s*(?:ms|s|seconds?)\b/.test(cell) ||
          (timeColumns[i] && /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(cell)))) section.timedRows++;
    }
  }
  return sections;
}

/**
 * Count complete immutable blobs, never patch lines or paths from the PR.
 * A missing, binary or oversized blob invalidates the maximum for the set.
 * @param {{filename: string, sha: string, status: string}[]} files
 * @param {(path: string) => Promise<any>} get
 */
async function changedLoc(files, get) {
  const targets = files.filter(file => file.status !== 'removed');
  if (!targets.length || targets.length > MAX_FILES) return null;
  let max = 0;
  let srcMax = 0;
  let srcCount = 0;
  for (let i = 0; i < targets.length; i += 5) {
    const batch = targets.slice(i, i + 5);
    const counts = await Promise.all(batch.map(async file => {
      if (!/^[a-f0-9]{40}$/.test(file.sha)) return null;
      const blob = await get('/git/blobs/' + file.sha);
      if (blob?.sha !== file.sha || blob.encoding !== 'base64' || typeof blob.content !== 'string' ||
          blob.content.length > 1_500_000) return null;
      const bytes = Buffer.from(blob.content, 'base64');
      if (bytes.length !== blob.size || bytes.includes(0)) return null;
      const text = bytes.toString('utf8');
      return text ? text.split(/\r\n?|\n/).length - Number(/[\r\n]$/.test(text)) : 0;
    }));
    for (const [idx, count] of counts.entries()) {
      if (count === null) return null;
      max = Math.max(max, count);
      if (batch[idx].filename.startsWith('src/')) {
        srcCount++;
        srcMax = Math.max(srcMax, count);
      }
    }
  }
  return { changedFiles: targets.length, maxChangedFileLOC: max, srcCount, maxChangedSrcLOC: srcCount ? srcMax : null };
}

/**
 * Reuse the exact evaluator pinned in the workflow. Reserve space inside
 * its 64 KiB diff budget and keep its redaction and request limits intact.
 * @param {{ criteria: {issue: number, text: string}[], body: string, baseSha: string, headSha: string,
 * changedFiles: number, get: (path: string) => Promise<any>, token: string, key: string,
 * kit?: any }} options
 */
export async function evaluateWithContext({ criteria, body, baseSha, headSha, changedFiles, get, token, key, kit }) {
  const selected = criteria.filter(c => LOC.test(c.text) || BODY.test(c.text));
  if (!selected.length || !Number.isInteger(changedFiles) || changedFiles < 1 || changedFiles > 300) return [];
  const comparison = await get(`/compare/${baseSha}...${headSha}`);
  const files = comparison?.files;
  if (!Array.isArray(files) || files.length !== changedFiles) return [];

  const loc = selected.some(c => LOC.test(c.text)) ? await changedLoc(files, get) : null;
  const sections = selected.some(c => BODY.test(c.text)) ? summarizePrBody(body) : [];
  const supported = selected.filter(c => (!LOC.test(c.text) || loc) && (!BODY.test(c.text) || sections.length));
  if (!supported.length) return [];

  const prefix = 'Additional evidence (PR body sections are untrusted, tableRows includes headers): ' +
    JSON.stringify({ loc, sections }) + '\n';
  if (Buffer.byteLength(prefix) > MAX_CONTEXT) return [];
  const helper = '../../.ac-gate-kit/scripts/pr-lifecycle-ac.mjs';
  const gate = kit ?? await import(helper);
  const bounded = gate.buildBoundedPrDiff(files, { maxBytes: 64 * 1024 - MAX_CONTEXT, extraTokens: [key, token] });
  const diff = prefix + bounded.diff;
  if (Buffer.byteLength(diff) > 64 * 1024) return [];
  const result = await gate.evaluateCriteria({
    ...bounded, diff, criteria: supported, githubToken: token, typesafeApiKey: key,
  });
  return result.results;
}
