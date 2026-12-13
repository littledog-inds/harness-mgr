// Pure zero-I/O deterministic milestone graph, budget, lock, validator, and proposal renderer.

export const PROPOSAL_MARKER = '<!-- hm-milestone-rebalance -->';
export const PROPOSAL_LABEL = 'chore: milestone-rebalance';
export const PROPOSAL_TITLE = '[Milestone Rebalance] Proposal';
const PROPOSAL_PLAN_PREFIX = '<!-- hm-milestone-rebalance-plan: ';
const PROPOSAL_PLAN_SUFFIX = ' -->';

const PRIORITY_RANK = Object.freeze({ P0: 0, P1: 1, P2: 2, P3: 3 });
const SEMVER_RE = /^v(\d+)\.(\d+)\.(\d+)$/;
const PRIORITY_LABEL_RE = /^priority:\s*(P[0-3])$/i;
const EFFORT_LABEL_RE = /^effort:\s*(XS|S|M|L|XL)$/i;
const AREA_LABEL_RE = /^area:\s*(.+)$/i;
const TYPE_LABEL_RE = /^type:\s*(.+)$/i;
const BREAKING_LABELS = new Set(['breaking', 'breaking-change', 'type: breaking']);

export const DEFAULT_BUDGET_CONFIG = Object.freeze({
  effortPoints: Object.freeze({ XS: 1, S: 2, M: 4, L: 8, XL: 13, unknown: 3 }),
  defaultMaxPoints: 28,
  defaultMaxIssues: 12,
  activeReleaseMaxPoints: 32,
  frozenMilestones: Object.freeze(['v3.0.0', 'v4.0.0']),
  backlogMilestone: 'Backlog',
  pinLabel: 'milestone: pinned',
  inProgressLabel: 'status: in progress',
  maxNewMilestonesPerRun: 2,
  maxMovesPerRun: 20,
  minorSeriesMajor: 2,
  model: Object.freeze({
    anthropic: 'claude-haiku-5-5',
    githubModels: 'openai/gpt-4.1-mini',
  }),
});

// Only provider identifiers belong in the outbound model field.
function modelId(provider, pattern, value = DEFAULT_BUDGET_CONFIG.model[provider]) {
  const match = typeof value === 'string' && pattern.exec(value);
  if (!match || match[0] !== value) {
    throw new Error(`Invalid budget config: model.${provider} must be a model ID`);
  }
  return match[0];
}

/**
 * Validate and normalize `.github/milestone-budget.json`.
 *
 * @param {string | Record<string, unknown>} rawJson
 */
export function loadBudgetConfig(rawJson) {
  let parsed;
  if (typeof rawJson === 'string') {
    try {
      parsed = JSON.parse(rawJson);
    } catch (err) {
      throw new Error(`Invalid milestone budget JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    parsed = rawJson;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid milestone budget config: expected JSON string or object');
  }

  const overrides = Object.keys(DEFAULT_BUDGET_CONFIG).filter((key) => Object.hasOwn(parsed, key));
  const merged = {
    ...DEFAULT_BUDGET_CONFIG,
    ...Object.fromEntries(overrides.map((key) => [key, parsed[key]])),
    effortPoints: {
      ...DEFAULT_BUDGET_CONFIG.effortPoints,
      ...(parsed.effortPoints && typeof parsed.effortPoints === 'object' ? parsed.effortPoints : {}),
    },
    model: {
      anthropic: modelId('anthropic', /^claude-[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/, parsed.model?.anthropic),
      githubModels: modelId(
        'githubModels',
        /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/,
        parsed.model?.githubModels,
      ),
    },
  };

  for (const key of ['defaultMaxPoints', 'defaultMaxIssues', 'activeReleaseMaxPoints', 'maxMovesPerRun']) {
    if (!Number.isInteger(merged[key]) || merged[key] <= 0) {
      throw new Error(`Invalid budget config: ${key} must be a positive integer`);
    }
  }
  if (!Number.isInteger(merged.maxNewMilestonesPerRun) || merged.maxNewMilestonesPerRun < 0) {
    throw new Error('Invalid budget config: maxNewMilestonesPerRun must be a non-negative integer');
  }
  if (!Number.isInteger(merged.minorSeriesMajor) || merged.minorSeriesMajor < 0) {
    throw new Error('Invalid budget config: minorSeriesMajor must be a non-negative integer');
  }
  for (const size of ['XS', 'S', 'M', 'L', 'XL', 'unknown']) {
    const pts = merged.effortPoints[size];
    if (!Number.isFinite(pts) || pts <= 0) {
      throw new Error(`Invalid budget config: effortPoints.${size} must be a positive number`);
    }
  }
  if (!Array.isArray(merged.frozenMilestones) || merged.frozenMilestones.some((m) => typeof m !== 'string')) {
    throw new Error('Invalid budget config: frozenMilestones must be an array of strings');
  }
  for (const key of ['backlogMilestone', 'pinLabel', 'inProgressLabel']) {
    if (typeof merged[key] !== 'string' || !merged[key].trim()) {
      throw new Error(`Invalid budget config: ${key} must be a non-empty string`);
    }
  }
  return merged;
}

/**
 * Strip fenced code blocks, inline code, and HTML comments using linear scans.
 *
 * @param {string} text
 * @returns {string}
 */
export function stripNonProse(text) {
  const input = String(text || '');
  const lines = input.split(/\r?\n/);
  const keptLines = [];
  let fence = null;
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (!fence) {
      if (trimmed.startsWith('```')) {
        fence = '```';
        continue;
      }
      if (trimmed.startsWith('~~~')) {
        fence = '~~~';
        continue;
      }
      keptLines.push(line);
    } else if (trimmed.startsWith(fence)) {
      fence = null;
    }
  }

  let out = keptLines.join('\n');
  // Remove HTML comments linearly
  let start = out.indexOf('<!--');
  while (start !== -1) {
    const end = out.indexOf('-->', start + 4);
    if (end === -1) {
      out = out.slice(0, start);
      break;
    }
    out = `${out.slice(0, start)} ${out.slice(end + 3)}`;
    start = out.indexOf('<!--', start);
  }

  // Remove inline code spans linearly
  let result = '';
  let inCode = false;
  for (let i = 0; i < out.length; i++) {
    if (out[i] === '`') {
      inCode = !inCode;
      result += ' ';
    } else if (!inCode) {
      result += out[i];
    }
  }
  return result;
}

/**
 * Sanitize a single-line string (strips control characters, collapses whitespace, caps length).
 *
 * @param {unknown} value
 * @param {number} [maxLen=120]
 * @returns {string}
 */
export function sanitizeSingleLine(value, maxLen = 120) {
  let clean = '';
  const str = String(value ?? '');
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      clean += ' ';
    } else {
      clean += str[i];
    }
  }
  const collapsed = clean.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxLen - 3)).trimEnd()}...`;
}

/**
 * Classify a milestone title into minor release, frozen, backlog, or other.
 *
 * @param {string | null | undefined} title
 * @param {ReturnType<typeof loadBudgetConfig>} config
 * @returns {{ kind: 'minor' | 'frozen' | 'backlog' | 'other', major?: number, minor?: number, patch?: number }}
 */
export function classifyMilestone(title, config = DEFAULT_BUDGET_CONFIG) {
  const name = typeof title === 'string' ? title.trim() : '';
  if (!name) return { kind: 'other' };
  if (name === config.backlogMilestone) return { kind: 'backlog' };
  const match = SEMVER_RE.exec(name);
  const semver = match
    ? { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
    : null;
  if (config.frozenMilestones.includes(name)) {
    return semver ? { kind: 'frozen', major: semver.major, minor: semver.minor } : { kind: 'frozen' };
  }
  if (semver) {
    if (semver.major === config.minorSeriesMajor && semver.patch === 0) {
      return { kind: 'minor', major: semver.major, minor: semver.minor };
    }
    return { kind: 'other', major: semver.major, minor: semver.minor, patch: semver.patch };
  }
  return { kind: 'other' };
}

/**
 * Parse explicit dependency issue numbers from an issue body.
 *
 * @param {string} body
 * @param {Set<number> | null} [openIssueSet]
 * @returns {number[]}
 */
export function parseDependencies(body, openIssueSet = null) {
  const prose = stripNonProse(body);
  const found = new Set();

  const refRe = /(?:depends\s+on|dependent\s+on|blocked\s+by|after)\s+#(\d+)\b/gi;
  for (const match of prose.matchAll(refRe)) {
    const num = Number(match[1]);
    if (Number.isInteger(num) && num > 0) found.add(num);
  }

  const waitRe = /\bWAIT_ISS_(\d+)\b/gi;
  for (const match of prose.matchAll(waitRe)) {
    const num = Number(match[1]);
    if (Number.isInteger(num) && num > 0) found.add(num);
  }

  const list = [...found].filter((num) => !openIssueSet || openIssueSet.has(num));
  list.sort((a, b) => a - b);
  return list;
}

/**
 * Normalize label names from GitHub API objects or strings.
 *
 * @param {Array<string | { name?: string }> | undefined} labels
 * @returns {string[]}
 */
function normalizeLabels(labels) {
  if (!Array.isArray(labels)) return [];
  const out = [];
  for (const item of labels) {
    const name = typeof item === 'string' ? item : item?.name;
    if (typeof name === 'string' && name.trim()) out.push(name.trim());
  }
  return out;
}

/**
 * Extract milestone title from string or GitHub milestone object.
 *
 * @param {string | { title?: string } | null | undefined} milestone
 * @returns {string | null}
 */
function milestoneTitleOf(milestone) {
  if (!milestone) return null;
  if (typeof milestone === 'string') return milestone.trim() || null;
  if (typeof milestone.title === 'string' && milestone.title.trim()) return milestone.title.trim();
  return null;
}

/**
 * Check if an issue is the rolling milestone rebalance proposal issue itself.
 *
 * @param {Record<string, any>} issue
 * @returns {boolean}
 */
export function isProposalIssue(issue) {
  const labels = normalizeLabels(issue?.labels).map((l) => l.toLowerCase());
  if (labels.includes(PROPOSAL_LABEL.toLowerCase())) return true;
  if (typeof issue?.body === 'string' && issue.body.includes(PROPOSAL_MARKER)) return true;
  return false;
}

/**
 * Extract structured metadata for an issue.
 *
 * @param {Record<string, any>} issue
 * @param {ReturnType<typeof loadBudgetConfig>} config
 */
function extractIssueMeta(issue, config) {
  const labels = normalizeLabels(issue.labels);
  let priority = null;
  let effort = null;
  const areas = [];
  const types = [];
  let hasBreaking = false;
  let hasPinned = false;
  let hasInProgress = false;

  const pinLower = config.pinLabel.toLowerCase();
  const inProgLower = config.inProgressLabel.toLowerCase();

  for (const label of labels) {
    const lower = label.toLowerCase();
    if (lower === pinLower) hasPinned = true;
    if (lower === inProgLower) hasInProgress = true;
    if (BREAKING_LABELS.has(lower)) hasBreaking = true;

    const pMatch = PRIORITY_LABEL_RE.exec(label);
    if (pMatch) {
      const candidate = pMatch[1].toUpperCase();
      if (!priority || PRIORITY_RANK[candidate] < PRIORITY_RANK[priority]) {
        priority = candidate;
      }
      continue;
    }
    const eMatch = EFFORT_LABEL_RE.exec(label);
    if (eMatch) {
      effort = eMatch[1].toUpperCase();
      continue;
    }
    const aMatch = AREA_LABEL_RE.exec(label);
    if (aMatch) {
      areas.push(aMatch[1].trim().toLowerCase());
      continue;
    }
    const tMatch = TYPE_LABEL_RE.exec(label);
    if (tMatch) {
      types.push(tMatch[1].trim().toLowerCase());
    }
  }

  areas.sort();
  types.sort();
  const points = effort ? config.effortPoints[effort] : config.effortPoints.unknown;

  return {
    number: issue.number,
    title: sanitizeSingleLine(issue.title || `Issue #${issue.number}`, 120),
    body: typeof issue.body === 'string' ? issue.body : '',
    labels,
    milestoneTitle: milestoneTitleOf(issue.milestone),
    priority,
    effort,
    points,
    areas,
    primaryArea: areas[0] || 'zzz',
    types,
    hasBreaking,
    hasPinned,
    hasInProgress,
    untriaged: !priority || !effort,
  };
}

/**
 * Normalize openPrLinks input (Map, Set, or plain object) into a Set of issue numbers.
 *
 * @param {Map<number, unknown> | Set<number> | Record<string, unknown> | undefined | null} openPrLinks
 * @returns {Set<number>}
 */
function normalizeOpenPrSet(openPrLinks) {
  const set = new Set();
  if (!openPrLinks) return set;
  if (openPrLinks instanceof Set) {
    for (const n of openPrLinks) {
      if (Number.isInteger(n) && n > 0) set.add(n);
    }
  } else if (openPrLinks instanceof Map) {
    for (const [k, v] of openPrLinks.entries()) {
      const num = Number(k);
      const hasLinks = Array.isArray(v) ? v.length > 0 : Boolean(v);
      if (Number.isInteger(num) && num > 0 && hasLinks) set.add(num);
    }
  } else if (typeof openPrLinks === 'object') {
    for (const [k, v] of Object.entries(openPrLinks)) {
      const num = Number(k);
      const hasLinks = Array.isArray(v) ? v.length > 0 : Boolean(v);
      if (Number.isInteger(num) && num > 0 && hasLinks) set.add(num);
    }
  }
  return set;
}

function isCompletedAwaitingClosure(m) {
  return m?.open_issues === 0 && Number.isInteger(m?.closed_issues) && m.closed_issues > 0;
}

/**
 * Extract sorted open minor milestones from milestone list (or inferred from issues).
 * Skips already-completed minor releases awaiting closure (0 open, >0 closed).
 *
 * @param {Array<Record<string, any>>} milestones
 * @param {ReturnType<typeof loadBudgetConfig>} config
 */
function getSortedMinorMilestones(milestones, config) {
  const seen = new Set();
  const minors = [];
  for (const m of milestones || []) {
    if (m?.state && m.state !== 'open') continue;
    if (isCompletedAwaitingClosure(m)) continue;
    const title = milestoneTitleOf(m);
    if (!title || seen.has(title)) continue;
    seen.add(title);
    const cls = classifyMilestone(title, config);
    if (cls.kind === 'minor') {
      minors.push({
        number: m.number ?? null,
        title,
        description: typeof m.description === 'string' ? m.description : '',
        major: cls.major,
        minor: cls.minor,
      });
    }
  }
  minors.sort((a, b) => (a.major - b.major) || (a.minor - b.minor));
  return minors;
}

/**
 * Compute hard lock set for open issues (issue number -> lock reason).
 *
 * @param {Array<Record<string, any>>} issues
 * @param {Map<number, unknown> | Set<number> | Record<string, unknown>} openPrLinks
 * @param {ReturnType<typeof loadBudgetConfig>} config
 * @param {Array<Record<string, any>>} [milestones]
 * @returns {Map<number, string>}
 */
export function computeLockSet(issues, openPrLinks, config = DEFAULT_BUDGET_CONFIG, milestones = null) {
  const openPrSet = normalizeOpenPrSet(openPrLinks);
  const minors = milestones
    ? getSortedMinorMilestones(milestones, config)
    : getSortedMinorMilestones(
        (issues || []).map((i) => i.milestone).filter(Boolean),
        config,
      );
  const activeTitle = minors[0]?.title ?? null;

  /** @type {Map<number, string>} */
  const locks = new Map();
  for (const raw of issues || []) {
    if (raw?.pull_request || isProposalIssue(raw)) continue;
    const meta = extractIssueMeta(raw, config);
    if (openPrSet.has(meta.number)) {
      locks.set(meta.number, 'open-pr');
      continue;
    }
    if (meta.hasPinned) {
      locks.set(meta.number, 'pinned');
      continue;
    }
    if (meta.hasInProgress) {
      locks.set(meta.number, 'in-progress');
      continue;
    }
    if (meta.hasBreaking) {
      locks.set(meta.number, 'breaking');
      continue;
    }
    if (meta.milestoneTitle) {
      const cls = classifyMilestone(meta.milestoneTitle, config);
      if (cls.kind === 'frozen') {
        locks.set(meta.number, 'frozen-milestone');
        continue;
      }
      if (cls.kind === 'other') {
        locks.set(meta.number, 'non-minor-milestone');
        continue;
      }
      if (activeTitle && meta.milestoneTitle === activeTitle && (meta.priority === 'P0' || meta.priority === 'P1')) {
        locks.set(meta.number, 'active-release-high-priority');
        continue;
      }
      if (!meta.priority) {
        locks.set(meta.number, 'missing-priority');
      }
    }
  }
  return locks;
}

/**
 * Build dependency graph and break cycles deterministically.
 *
 * @param {Array<ReturnType<typeof extractIssueMeta>>} metas
 */
function buildAcyclicDependencyGraph(metas) {
  const openSet = new Set(metas.map((m) => m.number));
  /** @type {Map<number, number[]>} child -> parents */
  const rawParents = new Map();
  /** @type {string[]} */
  const warnings = [];

  for (const m of metas) {
    const parsed = parseDependencies(m.body, openSet);
    const filtered = [];
    for (const p of parsed) {
      if (p === m.number) {
        warnings.push(`Self-dependency detected on #${m.number}; ignored.`);
      } else {
        filtered.push(p);
      }
    }
    rawParents.set(m.number, filtered);
  }

  // Build parent -> children adjacency and detect cycles via deterministic DFS on parent -> child edges
  const sortedNums = [...openSet].sort((a, b) => a - b);
  /** @type {Map<number, number[]>} */
  const childrenMap = new Map(sortedNums.map((n) => [n, []]));
  for (const child of sortedNums) {
    for (const parent of rawParents.get(child) || []) {
      childrenMap.get(parent).push(child);
    }
  }
  for (const list of childrenMap.values()) list.sort((a, b) => a - b);

  // 0 = unvisited, 1 = visiting, 2 = done
  const color = new Map(sortedNums.map((n) => [n, 0]));
  const removedEdges = new Set();

  /** @param {number} u @param {number[]} stack */
  function dfs(u, stack) {
    color.set(u, 1);
    stack.push(u);
    for (const v of childrenMap.get(u) || []) {
      const state = color.get(v);
      if (state === 1) {
        // Back-edge u -> v (v depends on u, forming a cycle)
        const cycleStart = stack.indexOf(v);
        const cycleNodes = stack.slice(cycleStart).map((n) => `#${n}`).join(' -> ');
        removedEdges.add(`${u}->${v}`);
        warnings.push(`Dependency cycle detected (${cycleNodes} -> #${v}); ignored edge #${v} depends on #${u} to break cycle.`);
      } else if (state === 0) {
        dfs(v, stack);
      }
    }
    stack.pop();
    color.set(u, 2);
  }

  for (const n of sortedNums) {
    if (color.get(n) === 0) dfs(n, []);
  }

  /** @type {Map<number, number[]>} child -> parents */
  const parents = new Map(sortedNums.map((n) => [n, []]));
  /** @type {Map<number, number[]>} parent -> children */
  const children = new Map(sortedNums.map((n) => [n, []]));

  for (const child of sortedNums) {
    for (const parent of rawParents.get(child) || []) {
      if (removedEdges.has(`${parent}->${child}`)) continue;
      parents.get(child).push(parent);
      children.get(parent).push(child);
    }
  }

  return { parents, children, warnings };
}

/**
 * Produce topological order (parents before children) for an acyclic graph.
 *
 * @param {number[]} nodes
 * @param {Map<number, number[]>} parents
 * @param {Map<number, number[]>} children
 * @returns {number[]}
 */
function topoSort(nodes, parents, children) {
  const nodeSet = new Set(nodes);
  const indeg = new Map();
  for (const n of nodes) {
    indeg.set(n, (parents.get(n) || []).filter((p) => nodeSet.has(p)).length);
  }
  const ready = nodes.filter((n) => indeg.get(n) === 0).sort((a, b) => a - b);
  const order = [];
  while (ready.length > 0) {
    const u = ready.shift();
    order.push(u);
    for (const v of children.get(u) || []) {
      if (!nodeSet.has(v)) continue;
      const next = indeg.get(v) - 1;
      indeg.set(v, next);
      if (next === 0) {
        ready.push(v);
        ready.sort((a, b) => a - b);
      }
    }
  }
  return order;
}

/**
 * Build deterministic milestone theme description from assigned issues' top 2 areas.
 *
 * @param {string} title
 * @param {Array<ReturnType<typeof extractIssueMeta>>} assignedMetas
 * @returns {string}
 */
function buildDeterministicDescription(title, assignedMetas) {
  const counts = new Map();
  for (const m of assignedMetas) {
    for (const area of m.areas) {
      counts.set(area, (counts.get(area) || 0) + 1);
    }
  }
  const topAreas = [...counts.entries()]
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .slice(0, 2)
    .map(([area]) => area);
  if (topAreas.length === 0) return `${title}: general maintenance`;
  return `${title}: ${topAreas.join(', ')}`;
}

/**
 * Prepare normalized planning context from state + config.
 *
 * @param {Record<string, any>} state
 * @param {ReturnType<typeof loadBudgetConfig>} config
 */
function prepareContext(state, config) {
  const rawIssues = (state?.issues || []).filter((i) => i && !i.pull_request && !isProposalIssue(i));
  const metas = rawIssues.map((i) => extractIssueMeta(i, config)).sort((a, b) => a.number - b.number);
  const metaByNum = new Map(metas.map((m) => [m.number, m]));
  const openMilestones = (state?.milestones || []).filter((m) => !m?.state || m.state === 'open');
  const skippedCompletedWarnings = [];
  for (const m of openMilestones) {
    const title = milestoneTitleOf(m);
    if (title && classifyMilestone(title, config).kind === 'minor' && isCompletedAwaitingClosure(m)) {
      skippedCompletedWarnings.push(
        `Milestone ${title} has 0 open and ${m.closed_issues} closed issues (awaiting closure); skipped as a rebalance target.`,
      );
    }
  }
  const minorMilestones = getSortedMinorMilestones(openMilestones, config);
  const locks = computeLockSet(rawIssues, state?.openPrLinks, config, openMilestones);
  const graph = buildAcyclicDependencyGraph(metas);
  graph.warnings.unshift(...skippedCompletedWarnings);
  const minorIdxByTitle = new Map(minorMilestones.map((m, i) => [m.title, i]));

  const milestoneIndex = (title) => {
    if (!title) return null;
    if (minorIdxByTitle.has(title)) return minorIdxByTitle.get(title);
    if (title === config.backlogMilestone) return Infinity;
    return null;
  };

  const untriaged = metas
    .filter((m) => m.untriaged)
    .map((m) => ({
      issue: m.number,
      title: m.title,
      milestone: m.milestoneTitle,
      missing: [!m.priority ? 'priority' : null, !m.effort ? 'effort' : null].filter(Boolean),
    }));

  return {
    rawIssues,
    metas,
    metaByNum,
    openMilestones,
    minorMilestones,
    locks,
    graph,
    minorIdxByTitle,
    milestoneIndex,
    untriaged,
  };
}

/**
 * Compute per-milestone before/after summary metrics.
 *
 * @param {ReturnType<typeof prepareContext>} ctx
 * @param {Map<number, string | null>} finalAssignment
 * @param {Array<{ title: string, description: string }>} newMilestones
 * @param {ReturnType<typeof loadBudgetConfig>} config
 */
function buildMilestoneSummary(ctx, finalAssignment, newMilestones, config) {
  const orderedTitles = [
    ...ctx.minorMilestones.map((m) => m.title),
    ...newMilestones.map((m) => m.title),
    config.backlogMilestone,
  ];
  const activeTitle = ctx.minorMilestones[0]?.title ?? null;

  /** @type {Record<string, { title: string, isNew: boolean, isBacklog: boolean, maxPoints: number | null, maxIssues: number | null, lockedPoints: number, lockedCount: number, beforePoints: number, beforeCount: number, afterPoints: number, afterCount: number }>} */
  const buckets = {};
  const newSet = new Set(newMilestones.map((m) => m.title));

  for (const title of orderedTitles) {
    const isBacklog = title === config.backlogMilestone;
    buckets[title] = {
      title,
      isNew: newSet.has(title),
      isBacklog,
      maxPoints: isBacklog ? null : title === activeTitle ? config.activeReleaseMaxPoints : config.defaultMaxPoints,
      maxIssues: isBacklog ? null : config.defaultMaxIssues,
      lockedPoints: 0,
      lockedCount: 0,
      beforePoints: 0,
      beforeCount: 0,
      afterPoints: 0,
      afterCount: 0,
    };
  }

  for (const meta of ctx.metas) {
    const before = meta.milestoneTitle;
    if (before && buckets[before]) {
      buckets[before].beforePoints += meta.points;
      buckets[before].beforeCount += 1;
      if (ctx.locks.has(meta.number)) {
        buckets[before].lockedPoints += meta.points;
        buckets[before].lockedCount += 1;
      }
    }
    const after = finalAssignment.has(meta.number) ? finalAssignment.get(meta.number) : before;
    if (after && buckets[after]) {
      buckets[after].afterPoints += meta.points;
      buckets[after].afterCount += 1;
    }
  }

  return orderedTitles.map((t) => buckets[t]);
}

/**
 * Build a pure deterministic milestone rebalance plan.
 *
 * @param {{ milestones: Array<Record<string, any>>, issues: Array<Record<string, any>>, openPrLinks?: Map<number, number[]> | Set<number> | Record<string, number[]> }} state
 * @param {ReturnType<typeof loadBudgetConfig>} [config]
 */
export function buildDeterministicPlan(state, config = DEFAULT_BUDGET_CONFIG) {
  const ctx = prepareContext(state, config);
  const warnings = [...ctx.graph.warnings];
  const activeTitle = ctx.minorMilestones[0]?.title ?? null;

  // Dynamic milestone buckets: existing minors + proactive new minors
  const buckets = ctx.minorMilestones.map((m) => ({
    title: m.title,
    minor: m.minor,
    isNew: false,
    maxPoints: m.title === activeTitle ? config.activeReleaseMaxPoints : config.defaultMaxPoints,
    maxIssues: config.defaultMaxIssues,
    lockedPoints: 0,
    lockedCount: 0,
    points: 0,
    count: 0,
    assigned: /** @type {Array<ReturnType<typeof extractIssueMeta>>} */ ([]),
  }));

  const highestMinor = ctx.minorMilestones.length > 0
    ? ctx.minorMilestones[ctx.minorMilestones.length - 1].minor
    : null;
  let createdNewCount = 0;

  const fits = (idx, meta) => {
    const b = buckets[idx];
    if (!b) return false;
    return b.points + meta.points <= b.maxPoints && b.count + 1 <= b.maxIssues;
  };

  const addToBucket = (idx, meta, isLocked = false) => {
    const b = buckets[idx];
    if (!b) return;
    b.points += meta.points;
    b.count += 1;
    if (isLocked) {
      b.lockedPoints += meta.points;
      b.lockedCount += 1;
    }
    b.assigned.push(meta);
  };

  const tryCreateProactiveBucket = () => {
    if (highestMinor === null) return -1;
    if (createdNewCount >= config.maxNewMilestonesPerRun) return -1;
    createdNewCount += 1;
    const nextMinor = highestMinor + createdNewCount;
    const title = `v${config.minorSeriesMajor}.${nextMinor}.0`;
    buckets.push({
      title,
      minor: nextMinor,
      isNew: true,
      maxPoints: config.defaultMaxPoints,
      maxIssues: config.defaultMaxIssues,
      lockedPoints: 0,
      lockedCount: 0,
      points: 0,
      count: 0,
      assigned: [],
    });
    return buckets.length - 1;
  };

  /** @type {Map<number, number>} issue -> placed milestone index (0..buckets.length-1 or Infinity for Backlog, -1 for non-minor/frozen/unmilestoned) */
  const placedIdx = new Map();
  /** @type {Map<number, string | null>} issue -> target milestone title */
  const finalAssignment = new Map();

  // Step 1: Place locked issues in their current milestones
  for (const meta of ctx.metas) {
    if (!ctx.locks.has(meta.number)) continue;
    finalAssignment.set(meta.number, meta.milestoneTitle);
    const idx = ctx.milestoneIndex(meta.milestoneTitle);
    if (idx !== null && Number.isFinite(idx)) {
      addToBucket(idx, meta, true);
      placedIdx.set(meta.number, idx);
    } else if (idx === Infinity) {
      placedIdx.set(meta.number, Infinity);
    } else {
      placedIdx.set(meta.number, -1);
    }
  }

  for (const b of buckets) {
    if (b.lockedPoints > b.maxPoints || b.lockedCount > b.maxIssues) {
      warnings.push(
        `Milestone ${b.title} is already overloaded by locked issues (${b.lockedPoints}/${b.maxPoints} pts, ${b.lockedCount}/${b.maxIssues} issues); locked issues untouched, unlocked issues spilled forward.`,
      );
    }
  }

  // Step 2: Compute locked-descendant upper bounds (maxIdx) & effectivePriority bottom-up
  const allNums = ctx.metas.map((m) => m.number);
  const topo = topoSort(allNums, ctx.graph.parents, ctx.graph.children);
  const maxIdx = new Map(allNums.map((n) => [n, Infinity]));
  const effPrio = new Map(allNums.map((n) => {
    const p = ctx.metaByNum.get(n).priority;
    return [n, p ? PRIORITY_RANK[p] : 3];
  }));

  for (let i = topo.length - 1; i >= 0; i--) {
    const u = topo[i];
    if (ctx.locks.has(u)) {
      const idx = placedIdx.get(u);
      if (idx !== undefined && idx >= 0 && Number.isFinite(idx)) {
        maxIdx.set(u, Math.min(maxIdx.get(u), idx));
      }
    }
    for (const c of ctx.graph.children.get(u) || []) {
      const cMax = maxIdx.get(c);
      if (cMax < maxIdx.get(u)) maxIdx.set(u, cMax);
      const cPrio = effPrio.get(c);
      if (cPrio < effPrio.get(u)) effPrio.set(u, cPrio);
    }
  }

  // Step 3: Safe auto-assign unmilestoned unlocked issues
  /** @type {Array<{ issue: number, title: string, to: string, reason: string }>} */
  const unmilestonedAssignments = [];
  const unmilestoned = ctx.metas.filter((m) => !ctx.locks.has(m.number) && !m.milestoneTitle);
  unmilestoned.sort((a, b) => (effPrio.get(a.number) - effPrio.get(b.number)) || (a.number - b.number));

  for (const meta of unmilestoned) {
    let targetTitle = config.backlogMilestone;
    let targetIdx = Infinity;
    let reason = !meta.priority ? 'untriaged unmilestoned -> Backlog' : 'unmilestoned -> Backlog';

    if (meta.priority === 'P0' || meta.priority === 'P1') {
      const upper = Math.min(buckets.length - 1, maxIdx.get(meta.number));
      for (let idx = 0; idx <= upper; idx++) {
        if (fits(idx, meta)) {
          targetTitle = buckets[idx].title;
          targetIdx = idx;
          reason = `unmilestoned ${meta.priority} -> earliest fit ${targetTitle}`;
          break;
        }
      }
    }

    if (Number.isFinite(targetIdx)) addToBucket(targetIdx, meta, false);
    placedIdx.set(meta.number, targetIdx);
    finalAssignment.set(meta.number, targetTitle);
    unmilestonedAssignments.push({
      issue: meta.number,
      title: meta.title,
      to: targetTitle,
      reason,
    });
  }

  // Step 4: Identify unlocked milestoned issues
  const unlockedMilestoned = ctx.metas.filter((m) => !ctx.locks.has(m.number) && Boolean(m.milestoneTitle));
  const minorEligible = [];
  const backlogStay = [];

  for (const meta of unlockedMilestoned) {
    const curIdx = ctx.milestoneIndex(meta.milestoneTitle);
    if (curIdx !== null && Number.isFinite(curIdx)) {
      minorEligible.push(meta);
    } else if (curIdx === Infinity) {
      // In Backlog: pull into minor milestones only if effective priority is P0/P1 or constrained by a locked minor-milestone descendant
      if (effPrio.get(meta.number) <= 1 || Number.isFinite(maxIdx.get(meta.number))) {
        minorEligible.push(meta);
      } else {
        backlogStay.push(meta);
      }
    } else {
      finalAssignment.set(meta.number, meta.milestoneTitle);
      placedIdx.set(meta.number, -1);
    }
  }

  for (const meta of backlogStay) {
    finalAssignment.set(meta.number, config.backlogMilestone);
    placedIdx.set(meta.number, Infinity);
  }

  // Step 5: Priority-ordered Kahn's topological packing for minor-eligible unlocked issues
  const eligibleSet = new Set(minorEligible.map((m) => m.number));
  const indeg = new Map();
  for (const m of minorEligible) {
    const deg = (ctx.graph.parents.get(m.number) || []).filter((p) => eligibleSet.has(p)).length;
    indeg.set(m.number, deg);
  }

  const compareReady = (aNum, bNum) => {
    const aLockedChild = Number.isFinite(maxIdx.get(aNum)) ? 0 : 1;
    const bLockedChild = Number.isFinite(maxIdx.get(bNum)) ? 0 : 1;
    if (aLockedChild !== bLockedChild) return aLockedChild - bLockedChild;

    const aPrio = effPrio.get(aNum);
    const bPrio = effPrio.get(bNum);
    if (aPrio !== bPrio) return aPrio - bPrio;

    const aMeta = ctx.metaByNum.get(aNum);
    const bMeta = ctx.metaByNum.get(bNum);
    const aCur = ctx.milestoneIndex(aMeta.milestoneTitle) ?? Infinity;
    const bCur = ctx.milestoneIndex(bMeta.milestoneTitle) ?? Infinity;
    if (aCur !== bCur) return aCur - bCur;

    if (aMeta.primaryArea !== bMeta.primaryArea) return aMeta.primaryArea.localeCompare(bMeta.primaryArea);
    return aNum - bNum;
  };

  const ready = minorEligible
    .filter((m) => indeg.get(m.number) === 0)
    .map((m) => m.number)
    .sort(compareReady);

  let capWarned = false;

  while (ready.length > 0) {
    const num = ready.shift();
    const meta = ctx.metaByNum.get(num);
    const curIdx = ctx.milestoneIndex(meta.milestoneTitle) ?? Infinity;
    const upper = maxIdx.get(num);

    let minIdx = 0;
    for (const p of ctx.graph.parents.get(num) || []) {
      const pIdx = placedIdx.get(p);
      if (pIdx === undefined || pIdx < 0) continue;
      if (pIdx === Infinity) {
        minIdx = Infinity;
        break;
      }
      if (pIdx > minIdx) minIdx = pIdx;
    }

    let chosenIdx = Infinity;

    if (minIdx !== Infinity) {
      const prioRank = effPrio.get(num);
      const tryRange = (start, end) => {
        for (let idx = start; idx <= end; idx++) {
          if (fits(idx, meta)) return idx;
        }
        return -1;
      };

      if (Number.isFinite(upper)) {
        // Must stay at or before locked dependent's milestone
        const boundEnd = Math.min(upper, buckets.length - 1);
        const preferred = curIdx >= minIdx && curIdx <= boundEnd ? curIdx : minIdx;
        if (preferred <= boundEnd && fits(preferred, meta)) {
          chosenIdx = preferred;
        } else {
          const found = tryRange(minIdx, boundEnd);
          if (found !== -1) {
            chosenIdx = found;
          } else {
            // Keep parent in place (or at locked dependent milestone) to uphold dependency invariant
            chosenIdx = curIdx <= boundEnd ? curIdx : boundEnd;
            warnings.push(
              `Kept #${num} in ${buckets[chosenIdx]?.title ?? meta.milestoneTitle} despite tight budget because a locked dependent requires <= ${buckets[boundEnd]?.title}.`,
            );
          }
        }
      } else if (prioRank === 3) {
        // P3: stay in current minor milestone if it fits and respects dependencies, else spill to Backlog
        if (Number.isFinite(curIdx) && curIdx >= minIdx && fits(curIdx, meta)) {
          chosenIdx = curIdx;
        } else {
          chosenIdx = Infinity;
        }
      } else if (prioRank === 2) {
        // P2: stay at current minor or spill forward, creating proactive milestones up to cap
        const start = Number.isFinite(curIdx) ? Math.max(minIdx, curIdx) : minIdx;
        let found = tryRange(start, buckets.length - 1);
        while (found === -1) {
          const nextIdx = tryCreateProactiveBucket();
          if (nextIdx === -1) break;
          if (fits(nextIdx, meta)) {
            found = nextIdx;
          }
        }
        if (found !== -1) {
          chosenIdx = found;
        } else {
          chosenIdx = Infinity;
          if (!capWarned && createdNewCount >= config.maxNewMilestonesPerRun) {
            capWarned = true;
            warnings.push(
              `Reached maxNewMilestonesPerRun (${config.maxNewMilestonesPerRun}); spilling remaining overflow issues to ${config.backlogMilestone}.`,
            );
          }
        }
      } else {
        // P0 or P1: earliest minor milestone with room >= minIdx
        let found = tryRange(minIdx, buckets.length - 1);
        while (found === -1) {
          const nextIdx = tryCreateProactiveBucket();
          if (nextIdx === -1) break;
          if (fits(nextIdx, meta)) {
            found = nextIdx;
          }
        }
        if (found !== -1) {
          chosenIdx = found;
        } else {
          chosenIdx = Infinity;
          warnings.push(
            `Unable to place ${meta.priority || 'high-priority'} issue #${num} in a minor milestone (maxNewMilestonesPerRun=${config.maxNewMilestonesPerRun}); placed in ${config.backlogMilestone}.`,
          );
        }
      }
    }

    if (Number.isFinite(chosenIdx) && buckets[chosenIdx]) {
      addToBucket(chosenIdx, meta, false);
      placedIdx.set(num, chosenIdx);
      finalAssignment.set(num, buckets[chosenIdx].title);
    } else {
      placedIdx.set(num, Infinity);
      finalAssignment.set(num, config.backlogMilestone);
    }

    for (const c of ctx.graph.children.get(num) || []) {
      if (!eligibleSet.has(c)) continue;
      const nextDeg = indeg.get(c) - 1;
      indeg.set(c, nextDeg);
      if (nextDeg === 0) {
        ready.push(c);
        ready.sort(compareReady);
      }
    }
  }

  // Step 6: Compute moves from unlocked milestoned issues
  /** @type {Array<{ issue: number, title: string, priority: string | null, effort: string | null, points: number, from: string, to: string, reason: string }>} */
  const allMoves = [];
  for (const meta of unlockedMilestoned) {
    const from = meta.milestoneTitle;
    const to = finalAssignment.get(meta.number);
    if (!from || !to || from === to) continue;

    const fromIdx = ctx.milestoneIndex(from);
    const toIdx = buckets.findIndex((b) => b.title === to);
    let reason = 'rebalance milestone budget';
    if (from === config.backlogMilestone && toIdx !== -1) {
      reason = `promote ${meta.priority || 'priority'} from ${config.backlogMilestone} to ${to}`;
    } else if (to === config.backlogMilestone) {
      reason = meta.priority === 'P3' ? `spill P3 overflow to ${config.backlogMilestone}` : `overflow cap -> ${config.backlogMilestone}`;
    } else if (fromIdx !== null && toIdx !== -1 && toIdx > fromIdx) {
      const parentMoved = (ctx.graph.parents.get(meta.number) || []).some((p) => {
        const pFrom = ctx.metaByNum.get(p)?.milestoneTitle;
        const pTo = finalAssignment.get(p);
        return pFrom && pTo && pFrom !== pTo;
      });
      reason = parentMoved ? `follow dependency into ${to}` : `spill budget overflow from ${from} to ${to}`;
    } else if (fromIdx !== null && toIdx !== -1 && toIdx < fromIdx) {
      reason = `pull ${meta.priority || 'priority'} earlier into ${to}`;
    }

    allMoves.push({
      issue: meta.number,
      title: meta.title,
      priority: meta.priority,
      effort: meta.effort,
      points: meta.points,
      from,
      to,
      reason,
    });
  }

  // Step 7: Enforce maxMovesPerRun cap while keeping dependency consistency
  let moves = allMoves;
  if (allMoves.length > config.maxMovesPerRun) {
    // Prioritize earlier-source overflow & higher-priority moves; keep parents with dependents
    const sorted = [...allMoves].sort((a, b) => {
      const aP = a.priority ? PRIORITY_RANK[a.priority] : 3;
      const bP = b.priority ? PRIORITY_RANK[b.priority] : 3;
      if (aP !== bP) return aP - bP;
      return a.issue - b.issue;
    });
    const kept = new Set();
    const moveByIssue = new Map(allMoves.map((m) => [m.issue, m]));

    // Helper: collect connected moved dependency closure for an issue
    const collectGroup = (startIssue) => {
      const group = new Set([startIssue]);
      const queue = [startIssue];
      while (queue.length > 0) {
        const cur = queue.shift();
        for (const dep of [...(ctx.graph.parents.get(cur) || []), ...(ctx.graph.children.get(cur) || [])]) {
          if (moveByIssue.has(dep) && !group.has(dep)) {
            group.add(dep);
            queue.push(dep);
          }
        }
      }
      return [...group];
    };

    for (const m of sorted) {
      if (kept.has(m.issue)) continue;
      const group = collectGroup(m.issue);
      if (kept.size + group.length <= config.maxMovesPerRun) {
        for (const id of group) kept.add(id);
      }
    }

    moves = allMoves.filter((m) => kept.has(m.issue));
    // Revert dropped moves in finalAssignment
    for (const m of allMoves) {
      if (!kept.has(m.issue)) {
        finalAssignment.set(m.issue, m.from);
      }
    }
    warnings.push(
      `Reached maxMovesPerRun (${config.maxMovesPerRun}); deferred ${allMoves.length - moves.length} additional move(s) to the next run.`,
    );
  }

  // Step 8: Collect only non-empty newly created milestones
  const usedTargets = new Set(moves.map((m) => m.to));
  const newMilestones = buckets
    .filter((b) => b.isNew && usedTargets.has(b.title))
    .map((b) => {
      const assignedHere = b.assigned.filter((m) => finalAssignment.get(m.number) === b.title);
      return {
        title: b.title,
        description: buildDeterministicDescription(b.title, assignedHere),
        issues: assignedHere.map((m) => m.number),
      };
    });

  const summary = buildMilestoneSummary(ctx, finalAssignment, newMilestones, config);

  return {
    moves,
    newMilestones,
    unmilestonedAssignments,
    untriaged: ctx.untriaged,
    warnings,
    summary,
  };
}

/**
 * Validate an LLM-proposed plan against all deterministic invariants and repair if needed.
 *
 * @param {unknown} proposedPlan
 * @param {{ milestones: Array<Record<string, any>>, issues: Array<Record<string, any>>, openPrLinks?: Map<number, number[]> | Set<number> | Record<string, number[]> }} state
 * @param {ReturnType<typeof loadBudgetConfig>} [config]
 */
export function validateAndRepairPlan(proposedPlan, state, config = DEFAULT_BUDGET_CONFIG) {
  const ctx = prepareContext(state, config);
  const baseline = buildDeterministicPlan(state, config);
  /** @type {string[]} */
  const rejectedReasons = [];

  if (!proposedPlan || typeof proposedPlan !== 'object' || Array.isArray(proposedPlan)) {
    rejectedReasons.push('LLM output was not a valid JSON object; used deterministic plan.');
    return { ...baseline, rejectedReasons, repaired: true };
  }

  const rawNew = Array.isArray(proposedPlan.newMilestones) ? proposedPlan.newMilestones : [];
  const rawMoves = Array.isArray(proposedPlan.moves) ? proposedPlan.moves : [];

  const highestMinor = ctx.minorMilestones.length > 0
    ? ctx.minorMilestones[ctx.minorMilestones.length - 1].minor
    : null;
  const allowedNewTitles = [];
  if (highestMinor !== null) {
    for (let i = 1; i <= config.maxNewMilestonesPerRun; i++) {
      allowedNewTitles.push(`v${config.minorSeriesMajor}.${highestMinor + i}.0`);
    }
  }
  const allowedNewSet = new Set(allowedNewTitles);
  const existingTitles = new Set(ctx.openMilestones.map((m) => milestoneTitleOf(m)).filter(Boolean));

  /** @type {Map<string, string>} */
  const validatedNewDesc = new Map();
  let nextAllowedIdx = 0;
  for (const item of rawNew) {
    if (!item || typeof item !== 'object' || typeof item.title !== 'string') {
      rejectedReasons.push('Rejected malformed newMilestone entry.');
      continue;
    }
    const title = item.title.trim();
    if (existingTitles.has(title)) {
      rejectedReasons.push(`Rejected newMilestone "${title}": already exists.`);
      continue;
    }
    if (!allowedNewSet.has(title) || title !== allowedNewTitles[nextAllowedIdx]) {
      rejectedReasons.push(`Rejected newMilestone "${title}": out of sequence or exceeds maxNewMilestonesPerRun.`);
      continue;
    }
    const desc = sanitizeSingleLine(item.description || `${title}: planned work`, 160);
    validatedNewDesc.set(title, desc.startsWith(title) ? desc : `${title}: ${desc}`);
    nextAllowedIdx += 1;
  }

  const validMinorTargets = new Set([
    ...ctx.minorMilestones.map((m) => m.title),
    ...validatedNewDesc.keys(),
  ]);
  const validTargets = new Set([...validMinorTargets, config.backlogMilestone]);

  // Build candidate assignment starting from current milestones + safe unmilestoned assignments
  const candidateAssign = new Map();
  for (const m of ctx.metas) candidateAssign.set(m.number, m.milestoneTitle);
  for (const a of baseline.unmilestonedAssignments) candidateAssign.set(a.issue, a.to);

  /** @type {Array<{ issue: number, title: string, priority: string | null, effort: string | null, points: number, from: string, to: string, reason: string }>} */
  const acceptedMoves = [];
  const seenMoved = new Set();

  for (const move of rawMoves) {
    if (!move || typeof move !== 'object') {
      rejectedReasons.push('Rejected malformed move entry.');
      continue;
    }
    const issueNum = Number(move.issue);
    const target = typeof move.to === 'string' ? move.to.trim() : '';
    if (!Number.isInteger(issueNum) || !ctx.metaByNum.has(issueNum)) {
      rejectedReasons.push(`Rejected move for #${String(move.issue)}: issue not found or not open.`);
      continue;
    }
    if (seenMoved.has(issueNum)) {
      rejectedReasons.push(`Rejected duplicate move for #${issueNum}.`);
      continue;
    }
    if (ctx.locks.has(issueNum)) {
      rejectedReasons.push(`Rejected move for #${issueNum}: issue is locked (${ctx.locks.get(issueNum)}).`);
      continue;
    }
    if (!target || !validTargets.has(target)) {
      rejectedReasons.push(`Rejected move for #${issueNum} -> "${target}": target milestone is frozen or invalid.`);
      continue;
    }
    const meta = ctx.metaByNum.get(issueNum);
    if (!meta.milestoneTitle) {
      rejectedReasons.push(`Rejected move for #${issueNum}: unmilestoned issues are handled by safe auto-assign.`);
      continue;
    }
    if (meta.milestoneTitle === target) continue;

    seenMoved.add(issueNum);
    candidateAssign.set(issueNum, target);
    acceptedMoves.push({
      issue: issueNum,
      title: meta.title,
      priority: meta.priority,
      effort: meta.effort,
      points: meta.points,
      from: meta.milestoneTitle,
      to: target,
      reason: sanitizeSingleLine(move.reason || 'LLM themed rebalance', 100),
    });
  }

  // Check global invariants on candidateAssign
  const timelineTitles = [...ctx.minorMilestones.map((m) => m.title), ...validatedNewDesc.keys()];
  const timelineIndex = new Map(timelineTitles.map((t, i) => [t, i]));
  const idxOf = (title) => {
    if (!title) return null;
    if (timelineIndex.has(title)) return timelineIndex.get(title);
    if (title === config.backlogMilestone) return Infinity;
    return null;
  };

  let invariantBroken = false;

  // 1. Dependency ordering invariant
  for (const m of ctx.metas) {
    const childIdx = idxOf(candidateAssign.get(m.number));
    if (childIdx === null) continue;
    for (const p of ctx.graph.parents.get(m.number) || []) {
      const parentIdx = idxOf(candidateAssign.get(p));
      if (parentIdx === null) continue;
      if (childIdx < parentIdx) {
        rejectedReasons.push(
          `Rejected LLM assignment violating dependency: #${m.number} (${candidateAssign.get(m.number)}) precedes parent #${p} (${candidateAssign.get(p)}).`,
        );
        invariantBroken = true;
      }
    }
  }

  // 2. Capacity budgets on every minor milestone with unlocked issues
  const activeTitle = ctx.minorMilestones[0]?.title ?? null;
  for (const title of timelineTitles) {
    const maxPts = title === activeTitle ? config.activeReleaseMaxPoints : config.defaultMaxPoints;
    const maxCnt = config.defaultMaxIssues;
    let totalPts = 0;
    let totalCnt = 0;
    let unlockedCnt = 0;
    for (const m of ctx.metas) {
      if (candidateAssign.get(m.number) !== title) continue;
      totalPts += m.points;
      totalCnt += 1;
      if (!ctx.locks.has(m.number)) unlockedCnt += 1;
    }
    if ((totalPts > maxPts || totalCnt > maxCnt) && unlockedCnt > 0) {
      rejectedReasons.push(
        `LLM plan leaves ${title} over capacity (${totalPts}/${maxPts} pts, ${totalCnt}/${maxCnt} issues); repairing deterministically.`,
      );
      invariantBroken = true;
    }
  }

  // 3. Move count cap
  if (acceptedMoves.length > config.maxMovesPerRun) {
    rejectedReasons.push(`LLM plan exceeded maxMovesPerRun (${acceptedMoves.length} > ${config.maxMovesPerRun}); repairing deterministically.`);
    invariantBroken = true;
  }

  if (invariantBroken) {
    // Use deterministic repair while preserving any validated LLM theme descriptions
    const repairedNew = baseline.newMilestones.map((nm) => ({
      ...nm,
      description: validatedNewDesc.get(nm.title) || nm.description,
    }));
    return {
      ...baseline,
      newMilestones: repairedNew,
      rejectedReasons,
      repaired: true,
    };
  }

  // Prune unused new milestones
  const usedTargets = new Set(acceptedMoves.map((m) => m.to));
  const finalNew = [...validatedNewDesc.entries()]
    .filter(([title]) => usedTargets.has(title))
    .map(([title, description]) => ({
      title,
      description,
      issues: acceptedMoves.filter((m) => m.to === title).map((m) => m.issue),
    }));

  const summary = buildMilestoneSummary(ctx, candidateAssign, finalNew, config);
  return {
    moves: acceptedMoves,
    newMilestones: finalNew,
    unmilestonedAssignments: baseline.unmilestonedAssignments,
    untriaged: ctx.untriaged,
    warnings: [...ctx.graph.warnings],
    summary,
    rejectedReasons,
    repaired: rejectedReasons.length > 0,
  };
}

/**
 * Re-validate a previously posted proposal against LIVE repo state before `/apply-milestones` mutates GitHub.
 * Never invents unapproved moves; skips any issue that closed, moved, or became locked since proposal time.
 *
 * @param {{ moves?: Array<{ issue: number, to: string, reason?: string }>, newMilestones?: Array<{ title: string, description?: string }> }} storedPlan
 * @param {{ milestones: Array<Record<string, any>>, issues: Array<Record<string, any>>, openPrLinks?: Map<number, number[]> | Set<number> | Record<string, number[]> }} liveState
 * @param {ReturnType<typeof loadBudgetConfig>} [config]
 */
export function validateProposalForApply(storedPlan, liveState, config = DEFAULT_BUDGET_CONFIG) {
  const ctx = prepareContext(liveState, config);
  /** @type {Array<{ issue?: number, milestone?: string, reason: string }>} */
  const skipped = [];

  if (!storedPlan || typeof storedPlan !== 'object') {
    return { validNewMilestones: [], validMoves: [], skipped: [{ reason: 'missing or malformed stored proposal plan' }] };
  }

  const existingTitles = new Set(ctx.openMilestones.map((m) => milestoneTitleOf(m)).filter(Boolean));
  const highestMinor = ctx.minorMilestones.length > 0
    ? ctx.minorMilestones[ctx.minorMilestones.length - 1].minor
    : null;
  const allowedNewTitles = [];
  if (highestMinor !== null) {
    for (let i = 1; i <= config.maxNewMilestonesPerRun; i++) {
      allowedNewTitles.push(`v${config.minorSeriesMajor}.${highestMinor + i}.0`);
    }
  }

  /** @type {Map<string, { title: string, description: string }>} */
  const candidateNew = new Map();
  let seqIdx = 0;
  for (const nm of Array.isArray(storedPlan.newMilestones) ? storedPlan.newMilestones : []) {
    const title = typeof nm?.title === 'string' ? nm.title.trim() : '';
    if (!title) continue;
    if (existingTitles.has(title)) {
      skipped.push({ milestone: title, reason: 'milestone already exists' });
      continue;
    }
    if (title !== allowedNewTitles[seqIdx]) {
      skipped.push({ milestone: title, reason: 'milestone out of sequence or exceeds cap' });
      continue;
    }
    candidateNew.set(title, {
      title,
      description: sanitizeSingleLine(nm.description || `${title}: planned work`, 160),
    });
    seqIdx += 1;
  }

  const validTargets = new Set([
    ...ctx.minorMilestones.map((m) => m.title),
    ...candidateNew.keys(),
    config.backlogMilestone,
  ]);

  const timelineTitles = [...ctx.minorMilestones.map((m) => m.title), ...candidateNew.keys()];
  const timelineIndex = new Map(timelineTitles.map((t, i) => [t, i]));
  const idxOf = (title) => {
    if (!title) return null;
    if (timelineIndex.has(title)) return timelineIndex.get(title);
    if (title === config.backlogMilestone) return Infinity;
    return null;
  };

  // Track live assignment & minor-milestone capacity to verify invariants incrementally
  const liveAssign = new Map(ctx.metas.map((m) => [m.number, m.milestoneTitle]));
  const activeTitle = ctx.minorMilestones[0]?.title ?? null;
  const bucketLoad = new Map();
  for (const title of timelineTitles) {
    bucketLoad.set(title, {
      points: 0,
      count: 0,
      maxPoints: title === activeTitle ? config.activeReleaseMaxPoints : config.defaultMaxPoints,
      maxIssues: config.defaultMaxIssues,
    });
  }
  for (const meta of ctx.metas) {
    if (meta.milestoneTitle && bucketLoad.has(meta.milestoneTitle)) {
      const b = bucketLoad.get(meta.milestoneTitle);
      b.points += meta.points;
      b.count += 1;
    }
  }

  /** @type {Array<{ issue: number, from: string | null, to: string, reason: string }>} */
  const provisionalMoves = [];
  const seen = new Set();

  for (const move of Array.isArray(storedPlan.moves) ? storedPlan.moves : []) {
    const issueNum = Number(move?.issue);
    const to = typeof move?.to === 'string' ? move.to.trim() : '';
    if (!Number.isInteger(issueNum) || seen.has(issueNum)) continue;
    seen.add(issueNum);

    if (!ctx.metaByNum.has(issueNum)) {
      skipped.push({ issue: issueNum, reason: 'issue closed or not found' });
      continue;
    }
    if (ctx.locks.has(issueNum)) {
      skipped.push({ issue: issueNum, reason: `became locked (${ctx.locks.get(issueNum)})` });
      continue;
    }
    const meta = ctx.metaByNum.get(issueNum);
    if (meta.milestoneTitle === to) {
      skipped.push({ issue: issueNum, reason: `already in ${to}` });
      continue;
    }
    if (!validTargets.has(to)) {
      skipped.push({ issue: issueNum, reason: `target milestone "${to}" invalid or frozen` });
      continue;
    }
    if (provisionalMoves.length >= config.maxMovesPerRun) {
      skipped.push({ issue: issueNum, reason: `exceeds maxMovesPerRun (${config.maxMovesPerRun})` });
      continue;
    }

    if (bucketLoad.has(to)) {
      const dest = bucketLoad.get(to);
      if (dest.points + meta.points > dest.maxPoints || dest.count + 1 > dest.maxIssues) {
        skipped.push({ issue: issueNum, reason: `target ${to} would exceed live capacity` });
        continue;
      }
      dest.points += meta.points;
      dest.count += 1;
    }
    if (meta.milestoneTitle && bucketLoad.has(meta.milestoneTitle)) {
      const src = bucketLoad.get(meta.milestoneTitle);
      src.points -= meta.points;
      src.count -= 1;
    }

    liveAssign.set(issueNum, to);
    provisionalMoves.push({
      issue: issueNum,
      from: meta.milestoneTitle,
      to,
      reason: sanitizeSingleLine(move.reason || 'approved proposal', 100),
    });
  }

  // Re-verify dependency invariant on provisionalMoves; drop any move that breaks a live dependency
  const validMoves = [];
  for (const move of provisionalMoves) {
    const mIdx = idxOf(liveAssign.get(move.issue));
    let violates = false;
    for (const p of ctx.graph.parents.get(move.issue) || []) {
      const pIdx = idxOf(liveAssign.get(p));
      if (mIdx !== null && pIdx !== null && mIdx < pIdx) {
        violates = true;
        break;
      }
    }
    if (!violates) {
      for (const c of ctx.graph.children.get(move.issue) || []) {
        const cIdx = idxOf(liveAssign.get(c));
        if (mIdx !== null && cIdx !== null && cIdx < mIdx) {
          violates = true;
          break;
        }
      }
    }
    if (violates) {
      liveAssign.set(move.issue, move.from);
      skipped.push({ issue: move.issue, reason: 'would violate live dependency order' });
    } else {
      validMoves.push(move);
    }
  }

  const usedNewTargets = new Set(validMoves.map((m) => m.to));
  const validNewMilestones = [...candidateNew.values()].filter((nm) => usedNewTargets.has(nm.title));

  return { validNewMilestones, validMoves, skipped };
}

/**
 * Build sanitized compact JSON payload for optional LLM theming (zero full issue prose).
 *
 * @param {{ milestones: Array<Record<string, any>>, issues: Array<Record<string, any>>, openPrLinks?: Map<number, number[]> | Set<number> | Record<string, number[]> }} state
 * @param {ReturnType<typeof loadBudgetConfig>} [config]
 */
export function buildLlmInput(state, config = DEFAULT_BUDGET_CONFIG) {
  const ctx = prepareContext(state, config);
  const activeTitle = ctx.minorMilestones[0]?.title ?? null;
  const highestMinor = ctx.minorMilestones.length > 0
    ? ctx.minorMilestones[ctx.minorMilestones.length - 1].minor
    : null;

  const nextCandidateMilestones = [];
  if (highestMinor !== null) {
    for (let i = 1; i <= config.maxNewMilestonesPerRun; i++) {
      nextCandidateMilestones.push(`v${config.minorSeriesMajor}.${highestMinor + i}.0`);
    }
  }

  const milestoneStats = ctx.minorMilestones.map((m) => {
    let lockedPoints = 0;
    let lockedCount = 0;
    let currentPoints = 0;
    let currentCount = 0;
    for (const meta of ctx.metas) {
      if (meta.milestoneTitle !== m.title) continue;
      currentPoints += meta.points;
      currentCount += 1;
      if (ctx.locks.has(meta.number)) {
        lockedPoints += meta.points;
        lockedCount += 1;
      }
    }
    return {
      title: m.title,
      maxPoints: m.title === activeTitle ? config.activeReleaseMaxPoints : config.defaultMaxPoints,
      maxIssues: config.defaultMaxIssues,
      lockedPoints,
      lockedCount,
      currentPoints,
      currentCount,
    };
  });

  const issues = ctx.metas.map((meta) => ({
    number: meta.number,
    title: sanitizeSingleLine(meta.title, 100),
    priority: meta.priority,
    effort: meta.effort,
    points: meta.points,
    areas: meta.areas,
    types: meta.types,
    milestone: meta.milestoneTitle,
    locked: ctx.locks.has(meta.number),
    lockReason: ctx.locks.get(meta.number) ?? null,
    dependsOn: ctx.graph.parents.get(meta.number) || [],
  }));

  const openTitles = ctx.openMilestones.map(milestoneTitleOf);
  const planningTitles = new Set([...openTitles, ...nextCandidateMilestones]);
  return {
    backlogMilestone: openTitles.find((title) => title === config.backlogMilestone) ?? null,
    frozenMilestones: [...planningTitles].filter((title) => config.frozenMilestones.includes(title)),
    nextCandidateMilestones,
    limits: {
      defaultMaxPoints: config.defaultMaxPoints,
      defaultMaxIssues: config.defaultMaxIssues,
      activeReleaseMaxPoints: config.activeReleaseMaxPoints,
      maxMovesPerRun: config.maxMovesPerRun,
      maxNewMilestonesPerRun: config.maxNewMilestonesPerRun,
    },
    milestones: milestoneStats,
    issues,
  };
}

/**
 * Escape Markdown table cell content safely.
 *
 * @param {unknown} value
 * @returns {string}
 */
function escapeCell(value) {
  return sanitizeSingleLine(value, 140).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

/**
 * Parse embedded proposal plan JSON from a rolling proposal issue body.
 *
 * @param {string} body
 * @returns {{ moves: Array<{ issue: number, to: string, reason?: string }>, newMilestones: Array<{ title: string, description?: string }> } | null}
 */
export function parseProposalPlanFromBody(body) {
  const text = String(body || '');
  const start = text.indexOf(PROPOSAL_PLAN_PREFIX);
  if (start === -1) return null;
  const jsonStart = start + PROPOSAL_PLAN_PREFIX.length;
  const end = text.indexOf(PROPOSAL_PLAN_SUFFIX, jsonStart);
  if (end === -1) return null;
  const raw = text.slice(jsonStart, end).trim();
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return {
      newMilestones: Array.isArray(parsed.newMilestones) ? parsed.newMilestones : [],
      moves: Array.isArray(parsed.moves) ? parsed.moves : [],
    };
  } catch (err) {
    if (err instanceof SyntaxError) return null;
    return null;
  }
}

/**
 * Render deterministic proposal Markdown with `PROPOSAL_MARKER` and embedded plan JSON.
 *
 * @param {ReturnType<typeof buildDeterministicPlan> & { rejectedReasons?: string[] }} plan
 * @param {Record<string, any>} state
 * @param {ReturnType<typeof loadBudgetConfig>} config
 * @param {{ provider?: string, note?: string }} [meta]
 * @returns {string}
 */
export function renderProposalMarkdown(plan, state, config = DEFAULT_BUDGET_CONFIG, meta = {}) {
  const provider = meta.provider || 'deterministic';
  const embedded = {
    newMilestones: (plan.newMilestones || []).map((m) => ({
      title: m.title,
      description: m.description,
    })),
    moves: (plan.moves || []).map((m) => ({
      issue: m.issue,
      to: m.to,
      reason: m.reason,
    })),
  };

  const lines = [
    PROPOSAL_MARKER,
    `${PROPOSAL_PLAN_PREFIX}${JSON.stringify(embedded)}${PROPOSAL_PLAN_SUFFIX}`,
    '## Milestone Rebalance Proposal',
    '',
    `- **Planner:** \`${escapeCell(provider)}\`${meta.note ? ` (${escapeCell(meta.note)})` : ''}`,
    `- **Proposed moves:** ${plan.moves.length}`,
    `- **New milestones:** ${plan.newMilestones.length}`,
    `- **Safe auto-assignments (unmilestoned):** ${plan.unmilestonedAssignments.length}`,
    `- **Untriaged open issues:** ${plan.untriaged.length}`,
    '',
    '### Milestone Capacity (Before -> After)',
    '',
    '| Milestone | Locked pts | Before (pts / issues) | After (pts / issues) | Cap |',
    '| --- | ---: | ---: | ---: | ---: |',
  ];

  for (const row of plan.summary || []) {
    const label = row.isNew ? `${row.title} *(new)*` : row.title;
    const cap = row.isBacklog ? 'unbounded' : `${row.maxPoints} pts / ${row.maxIssues} issues`;
    lines.push(
      `| ${escapeCell(label)} | ${row.lockedPoints} | ${row.beforePoints} / ${row.beforeCount} | ${row.afterPoints} / ${row.afterCount} | ${cap} |`,
    );
  }

  if (plan.newMilestones.length > 0) {
    lines.push('', '### Proactive New Milestones', '', '| Milestone | Description | Issues |', '| --- | --- | --- |');
    for (const nm of plan.newMilestones) {
      const refs = (nm.issues || []).map((n) => `#${n}`).join(', ') || '-';
      lines.push(`| ${escapeCell(nm.title)} | ${escapeCell(nm.description)} | ${refs} |`);
    }
  }

  if (plan.moves.length > 0) {
    lines.push(
      '',
      '### Proposed Moves',
      '',
      '| Issue | Title | Priority | Effort | From | To | Reason |',
      '| --- | --- | --- | --- | --- | --- | --- |',
    );
    for (const m of plan.moves) {
      lines.push(
        `| #${m.issue} | ${escapeCell(m.title)} | ${m.priority || '-'} | ${m.effort || 'unknown'} | ${escapeCell(m.from)} | ${escapeCell(m.to)} | ${escapeCell(m.reason)} |`,
      );
    }
  } else {
    lines.push('', '_All milestones are within capacity and ordering invariants — no moves proposed._');
  }

  if (plan.unmilestonedAssignments.length > 0) {
    lines.push('', '### Safe Auto-Assignments (Unmilestoned)', '', '| Issue | Title | Assigned To | Reason |', '| --- | --- | --- | --- |');
    for (const a of plan.unmilestonedAssignments) {
      lines.push(`| #${a.issue} | ${escapeCell(a.title)} | ${escapeCell(a.to)} | ${escapeCell(a.reason)} |`);
    }
  }

  if (plan.untriaged.length > 0) {
    lines.push('', '### Untriaged Issues (Missing `priority:` or `effort:`)', '');
    for (const u of plan.untriaged) {
      lines.push(`- #${u.issue} (${escapeCell(u.title)}) — missing: ${u.missing.join(', ')}`);
    }
  }

  const allWarnings = [...(plan.warnings || []), ...(plan.rejectedReasons || [])];
  if (allWarnings.length > 0) {
    lines.push('', '### Warnings & Guardrails', '');
    for (const w of allWarnings) {
      lines.push(`- ${escapeCell(w)}`);
    }
  }

  lines.push(
    '',
    '---',
    'Comment `/apply-milestones` on this issue to apply this validated plan (live locks, open PRs, and dependencies are re-checked before mutating GitHub).',
  );

  return lines.join('\n');
}

