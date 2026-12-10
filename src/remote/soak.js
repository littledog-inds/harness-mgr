// Interaction-latency and soak profiler for the headless remote TUI (#446)

export const DEFAULT_SOAK_ACTIONS = 500;
export const DEFAULT_SOAK_THRESHOLDS = Object.freeze({
  ttffMs: 5000,
  keyP50Ms: 150,
  keyP95Ms: 500,
  resizeP95Ms: 500,
  rssDeltaMb: 250,
});

// Navigation only: nothing here can confirm a dialog or start an install.
// The tab switch comes first: arrows paint nothing on the still-empty first tab.
const SOAK_KEYS = ['2', 'down', 'down', 'up', '3', 'down', '4', 'pagedown', 'pageup', '1', 'down', '?', 'escape'];
const RESIZE_EVERY = 10;

/** @type {Array<[string, string, string, (m: any) => number | null]>} */
const METRICS = [
  ['ttffMs', 'Time to first frame', 'ms', (m) => m.ttffMs],
  ['keyP50Ms', 'Keystroke-to-paint p50', 'ms', (m) => m.keyLatencyMs.p50],
  ['keyP95Ms', 'Keystroke-to-paint p95', 'ms', (m) => m.keyLatencyMs.p95],
  ['resizeP95Ms', 'Resize repaint p95', 'ms', (m) => m.resizeLatencyMs.p95],
  ['rssDeltaMb', 'RSS delta', 'MB', (m) => m.rssMb.delta],
];

const round = (n) => Math.round(n * 100) / 100;

function invalidThresholds(reason) {
  return Object.assign(new Error(`Invalid soak thresholds: ${reason}.`), { code: 'INVALID_THRESHOLDS' });
}

/** Parse a thresholds JSON object; keys that are left out keep their defaults. */
export function parseSoakThresholds(raw) {
  let parsed;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    throw invalidThresholds('not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalidThresholds('expected a JSON object');
  for (const [key, value] of Object.entries(parsed)) {
    if (!Object.hasOwn(DEFAULT_SOAK_THRESHOLDS, key)) {
      throw invalidThresholds(`unknown key (valid: ${Object.keys(DEFAULT_SOAK_THRESHOLDS).join(', ')})`);
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw invalidThresholds(`"${key}" must be a number of 0 or more`);
    }
  }
  return { ...DEFAULT_SOAK_THRESHOLDS, ...parsed };
}

/** Nearest-rank percentile, or `null` for no samples. */
export function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

function summarize(samples) {
  const stat = (p) => (samples.length ? round(percentile(samples, p)) : null);
  return { count: samples.length, p50: stat(50), p95: stat(95), max: stat(100) };
}

/** Thresholds are upper bounds. A metric that was never measured fails its gate. */
export function evaluateSoak(metrics, thresholds) {
  return METRICS.flatMap(([key, , , read]) => {
    const limit = thresholds[key];
    if (limit === undefined) return [];
    const actual = read(metrics);
    return actual === null || actual > limit ? [{ threshold: key, limit, actual }] : [];
  });
}

export function formatSoakMarkdown(report) {
  const failed = new Set(report.breaches.map((b) => b.threshold));
  return [
    '# hm remote soak report',
    '',
    `Result: **${report.ok ? 'PASS' : 'FAIL'}** · ${report.actions} actions · ${report.cols}x${report.rows}`,
    '',
    '| Metric | Actual | Limit | Result |',
    '| --- | --- | --- | --- |',
    ...METRICS.map(([key, label, unit, read]) => {
      const actual = read(report.metrics);
      return `| ${label} | ${actual === null ? 'not measured' : `${actual} ${unit}`} | ${report.thresholds[key]} ${unit} | ${failed.has(key) ? 'FAIL' : 'pass'} |`;
    }),
    '',
    `Actions that painted nothing: ${report.metrics.unpaintedActions ?? 0}.`,
    `RSS: ${report.metrics.rssMb.start} MB at start, ${report.metrics.rssMb.end} MB at end.`,
  ].join('\n');
}

/**
 * Drive `actions` keystrokes and resizes through a session. Latency is the session's own measure of
 * input-to-paint (`paintMs`), so transport time is excluded; actions that paint nothing are counted
 * separately.
 *
 * @param {{ actions?: number, cols?: number, rows?: number, thresholds?: Record<string, number>,
 *   signal?: AbortSignal | null,
 *   start: (opts: object) => Promise<{ ttffMs: number, call: Function, stop: Function }> }} opts
 */
export async function runSoak({
  actions = DEFAULT_SOAK_ACTIONS,
  cols = 120,
  rows = 34,
  thresholds = DEFAULT_SOAK_THRESHOLDS,
  signal = null,
  start,
}) {
  const session = await start({ cols, rows, signal });
  try {
    const rssNow = async () => (await session.call('ping')).rssBytes;
    const toMb = (bytes) => bytes / (1024 * 1024);
    const rssStart = await rssNow();
    const keys = [];
    const resizes = [];
    // Shrink, or grow when already near the minimum, so every resize reflows.
    const sizes = [
      { cols: cols >= 80 ? cols - 20 : cols + 20, rows: rows >= 24 ? rows - 6 : rows + 6 },
      { cols, rows },
    ];
    let sent = 0;
    let unpainted = 0;
    for (let i = 0; i < actions; i++) {
      signal?.throwIfAborted();
      const resize = i % RESIZE_EVERY === 4;
      const params = resize
        ? sizes[Math.floor(i / RESIZE_EVERY) % 2]
        : { key: SOAK_KEYS[sent++ % SOAK_KEYS.length] };
      const { paintMs } = await session.call(resize ? 'resize' : 'key', params);
      if (typeof paintMs === 'number') (resize ? resizes : keys).push(paintMs);
      else unpainted++;
    }
    const rssEnd = await rssNow();
    // Round the growth up, so a small increase cannot slip under a tight limit.
    const rssDelta = Math.ceil(toMb(rssEnd - rssStart) * 100) / 100;
    const metrics = {
      ttffMs: round(session.ttffMs),
      keyLatencyMs: summarize(keys),
      resizeLatencyMs: summarize(resizes),
      unpaintedActions: unpainted,
      rssMb: { start: round(toMb(rssStart)), end: round(toMb(rssEnd)), delta: rssDelta },
    };
    const breaches = evaluateSoak(metrics, thresholds);
    return { ok: breaches.length === 0, actions, cols, rows, metrics, thresholds: { ...thresholds }, breaches };
  } finally {
    await session.stop();
  }
}
