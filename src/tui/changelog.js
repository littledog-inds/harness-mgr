// Pure parsing of the bundled Keep a Changelog markdown for the What's New card (#513).

import { sanitizeText } from '../ansi.js';

export const CHANGELOG_URL = 'https://github.com/littledog-inds/harness-mgr/blob/main/CHANGELOG.md';

const OVERVIEW_GROUPS = [
  ['added', 'NEW'],
  ['fixed', 'FIXED'],
  ['security', 'SECURITY & CRITICAL'],
  ['changed', 'CHANGED'],
];
const OVERVIEW_PER_GROUP = 3;
const LEAD_MAX = 72;

function stripInlineMarkdown(raw) {
  let text = String(raw ?? '');

  // Replace markdown links [text](url) with just text
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');

  // Remove inline code backticks and bold markers (** or __)
  text = text.replaceAll('`', '').replaceAll('**', '').replaceAll('__', '');

  // Remove single asterisk emphasis around words
  text = text.replace(/\*([^*\n]+)\*/g, '$1');
  return sanitizeText(text).replace(/\s+/g, ' ').trim();
}

/**
 * Quoted callout lines as one string, `\n` between paragraphs and bullets. Other lines continue the
 * one above; markdown is stripped after joining so a span can wrap across source lines.
 */
function calloutText(quoted) {
  const blocks = [];
  let open = false;
  for (const raw of quoted) {
    const line = raw.trim();
    let bullet = line.match(/^(?:[-*+]|(\d{1,2}[.)]))\s+(.*)$/);
    // As in CommonMark, only `1.` interrupts running text, so a wrapped "version\n3. Upgrade" stays whole.
    if (open && bullet?.[1] && parseInt(bullet[1], 10) !== 1 && !/^\d/.test(blocks.at(-1).prefix)) bullet = null;
    if (bullet) blocks.push({ prefix: `${bullet[1] ?? '-'} `, text: bullet[2] });
    else if (line && open) blocks.at(-1).text += ` ${line}`;
    else if (line) blocks.push({ prefix: '', text: line });
    open = Boolean(line);
  }
  return blocks.map((b) => `${b.prefix}${stripInlineMarkdown(b.text)}`).join('\n') || null;
}

/**
 * Parse every `## [x]` section, newest first. Sections with no bullets and no callout are dropped.
 * @param {unknown} markdownText
 * @returns {Array<{ version: string, key: string, date: string | null, important: string | null, items: Array<{ category: string, text: string }> }>}
 */
export function parseFullChangelog(markdownText) {
  if (typeof markdownText !== 'string') return [];

  const sections = [];
  let section = null;
  let category = 'Highlights';
  let bullet = null; // the bullet that indented lines continue
  let inImportant = false;

  for (const line of markdownText.split(/\r?\n/)) {
    const h2 = line.match(/^##\s+\[?([^\]\s]+)\]?(?:\s*[-–—]\s*(\d{4}-\d{2}-\d{2}))?/);
    if (h2) {
      const version = sanitizeText(h2[1]).trim().replace(/^v/i, '');
      section = { version, key: version.toLowerCase(), date: h2[2] || null, important: [], items: [] };
      sections.push(section);
      category = 'Highlights';
      bullet = null;
      inImportant = false;
      continue;
    }
    if (!section) continue;

    if (/^>\s*\[!IMPORTANT\]/i.test(line)) {
      inImportant = true;
      bullet = null;
      continue;
    }
    if (inImportant) {
      const quoted = line.match(/^>\s?(.*)$/);
      if (quoted) {
        section.important.push(quoted[1]);
        continue;
      }
      inImportant = false;
    }

    const h3 = line.match(/^###\s+(.+)$/);
    if (h3) {
      category = stripInlineMarkdown(h3[1]) || 'Highlights';
      bullet = null;
      continue;
    }

    const item = line.match(/^\s*[-*]\s+(.+)$/);
    if (item) {
      bullet = { category, text: item[1].trim() };
      section.items.push(bullet);
      continue;
    }

    // Continuation line for a multiline bullet
    if (bullet && /^\s{2,}\S/.test(line) && !/^\s*#/.test(line)) {
      bullet.text = `${bullet.text} ${line.trim()}`;
    }
  }

  return sections
    .map((s) => ({
      version: s.version,
      key: s.key,
      date: s.date,
      important: calloutText(s.important),
      items: s.items
        .map((it) => ({ category: it.category, text: stripInlineMarkdown(it.text) }))
        .filter((it) => it.text.length > 0),
    }))
    .filter((s) => s.items.length > 0 || s.important);
}

/** First sentence of a bullet without parentheticals, cut at its first clause break when still long. */
function leadPhrase(text) {
  const bare = text.replace(/\s*\((?:[^()]|\([^()]*\))*\)/g, '').trim() || text;
  let lead = bare.split(/(?<=[.!?])\s+(?=[A-Z])/)[0].replace(/[:;,]+$/, '');
  if (lead.length > LEAD_MAX) {
    // A bare comma usually separates list members, so only clause-opening commas count.
    const cut = /[;:]\s|\s[-–—]\s|,\s(?=(?:and|so|with|which|while|keeping|including)\s)/g;
    cut.lastIndex = 12;
    const m = cut.exec(lead);
    if (m) lead = lead.slice(0, m.index);
  }
  return lead;
}

/**
 * Short per-category digest for the Overview tab. `Internal` never appears; `Highlights`
 * appears only when a release has none of the standard sections.
 * @param {Array<{ category: string, text: string }>} items
 * @returns {Array<{ title: string, items: string[] }>}
 */
export function buildOverviewDigest(items) {
  const list = Array.isArray(items) ? items : [];
  const pick = (name) =>
    list
      .filter((it) => it.category.toLowerCase() === name)
      .slice(0, OVERVIEW_PER_GROUP)
      .map((it) => leadPhrase(it.text));
  const groups = OVERVIEW_GROUPS.map(([name, title]) => ({ title, items: pick(name) })).filter((g) => g.items.length > 0);
  if (groups.length > 0) return groups;
  const highlights = pick('highlights');
  return highlights.length > 0 ? [{ title: 'HIGHLIGHTS', items: highlights }] : [];
}
