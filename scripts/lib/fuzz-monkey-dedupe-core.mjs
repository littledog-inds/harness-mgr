// Advisory Fuzz Monkey replay-tape deduplication (#843): pure helpers, no filesystem I/O.
//
// Groups cross-OS Fuzz Monkey / chaos replay tapes first by exact signature
// `(violationId, failingAction, normalizedError)` and reports the baseline opportunity count
// before invoking TypeSafe's pinned `jev-1.14.0` model (`Noul`) on remaining group pairs only.
// Every Jev failure (missing API key, timeout, network error, non-200 HTTP status, malformed JSON,
// non-finite or out-of-[0,1] score) fails open and leaves tapes separate. No tape is ever dropped.

import { normalizeError, redactForIssue } from './bug-filer.mjs';

export const JEV_URL = 'https://api.typesafe.ai/v1/systemone';
export const JEV_MODEL = 'jev-1.14.0';
export const JEV_TIMEOUT_MS = 5_000;
/** Jev 1.14 input price in USD per million tokens, used only for cost estimates. */
export const JEV_USD_PER_MTOK = 0.042;
/** High default merge bar: hiding a distinct defect is a hard stop. */
export const DEFAULT_MERGE_THRESHOLD = 0.85;
export const DEFAULT_MAX_PAIRS = 100;
export const MAX_DETAIL_CHARS = 1200;
export const MAX_ACTION_STEPS = 40;
export const MAX_ACTION_LABEL_CHARS = 160;
export const MAX_JEV_RESPONSE_BYTES = 256 * 1024;
const CONCURRENCY = 4;

export const TAPE_KINDS = Object.freeze([
  'hm-fuzz-monkey-lifecycle-tape',
  'hm-chaos-lifecycle-tape',
  'hm-downlevel-tape',
  'hm-fuzz-remote-tape',
]);

/** Local blind-eval adoption gate thresholds from #843. */
export const ADOPTION_GATE = Object.freeze({
  minPrecision: 0.95,
  maxFalseMerges: 0,
  minTriageReductionPct: 25,
});

// Question wording lives in one place for auditing and calibration.
export const JEV_QUESTIONS = Object.freeze({
  investigate_together: {
    type: 'noul',
    instructions:
      'Given `failure_a` and `failure_b` from Fuzz Monkey replay tapes, should one worker investigate both failures together as the same underlying defect?',
    criteria: {
      true: 'Both failures point to the same underlying defect in harness-mgr—such as the same invariant failing in the same command path across different OSes, path formats, sandbox layouts, or affected catalog items—so one investigation and fix should cover both.',
      false:
        'The two failures involve distinct invariants, unrelated commands or fault modes, or different error mechanisms that could hide a second defect if merged into one investigation.',
    },
  },
});

const FNV64_OFFSET = 0xcbf29ce484222325n;
const FNV64_PRIME = 0x100000001b3n;
const MASK64 = 0xffffffffffffffffn;

/**
 * Deterministic 64-bit non-cryptographic fingerprint (FNV-1a + Murmur3 fmix64) for exact-group
 * bucket keys. Never used for passwords or authentication; inputs are redacted failure signatures.
 * @param {string} text
 * @returns {string}
 */
function fingerprint64(text) {
  let h = FNV64_OFFSET;
  for (const byte of Buffer.from(text, 'utf8')) {
    h = ((h ^ BigInt(byte)) * FNV64_PRIME) & MASK64;
  }
  h ^= h >> 33n;
  h = (h * 0xff51afd7ed558ccdn) & MASK64;
  h ^= h >> 33n;
  h = (h * 0xc4ceb9fe1a85ec53n) & MASK64;
  h ^= h >> 33n;
  return h.toString(16).padStart(16, '0');
}
const KNOWN_TAPE_KINDS = new Set(TAPE_KINDS);

/**
 * Convert an unknown value to a primitive string without throwing on objects with null `toString`.
 * @param {unknown} value
 * @returns {string}
 */
function toSafeString(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/**
 * Redact text including cross-machine Windows profile paths (both separators and spaced account names).
 * @param {string} text
 * @param {{ secrets?: string[], home?: string, user?: string, host?: string, max?: number }} [opts]
 * @returns {string}
 */
function redactTapeText(text, opts = {}) {
  const winScrubbed = text
    .replace(/[A-Za-z]:[\\/]users[\\/][^\\/\r\n'"`]+(?=[\\/])/gi, '~')
    .replace(/[A-Za-z]:[\\/]users[\\/][^\s\\/\r\n'"`]+/gi, '~');
  return redactForIssue(winScrubbed, opts);
}

/**
 * Normalize a single redacted string with optional length cap and flattened newlines.
 * @param {unknown} text
 * @param {{ secrets?: string[], home?: string, user?: string, host?: string, max?: number }} [opts]
 * @returns {string}
 */
function redactOneLine(text, { max = MAX_ACTION_LABEL_CHARS, ...redactOpts } = {}) {
  return redactTapeText(toSafeString(text), { ...redactOpts, max })
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Infer the OS / platform label from explicit tape fields or artifact path segments.
 *
 * @param {any} rawTape
 * @param {string} [filePath]
 * @returns {string}
 */
export function inferPlatform(rawTape, filePath = '') {
  const explicit = rawTape?.platform || rawTape?.plan?.platform;
  if (typeof explicit === 'string' && explicit.trim()) {
    return normalizePlatformLabel(explicit.trim());
  }
  const segments = String(filePath || '')
    .split(/[\\/]+/)
    .map((s) => s.toLowerCase())
    .filter(Boolean);
  const start = Math.max(0, segments.length - 4);
  for (let i = segments.length - 1; i >= start; i -= 1) {
    const seg = segments[i];
    if (seg.includes('linux-container')) return 'linux-container';
    if (seg.includes('windows') || seg.includes('win32')) return 'win32';
    if (seg.includes('macos') || seg.includes('darwin')) return 'darwin';
    if (seg.includes('ubuntu') || seg.includes('linux')) return 'linux';
    if (seg.includes('wsl')) return 'wsl';
  }
  return 'unknown';
}

/**
 * @param {string} raw
 * @returns {string}
 */
function normalizePlatformLabel(raw) {
  const lower = raw.toLowerCase();
  if (lower.includes('linux-container')) return 'linux-container';
  if (lower === 'windows-latest' || lower === 'windows' || lower === 'win32') return 'win32';
  if (lower === 'macos-latest' || lower === 'macos' || lower === 'darwin') return 'darwin';
  if (lower === 'ubuntu-latest' || lower === 'ubuntu' || lower === 'linux') return 'linux';
  if (lower === 'wsl') return 'wsl';
  if (lower === 'freebsd') return 'freebsd';
  return 'unknown';
}

/**
 * Format one lifecycle/downlevel walk step into a concise redacted label.
 * @param {any} step
 * @param {{ secrets?: string[], home?: string, user?: string, host?: string }} redactOpts
 * @returns {string}
 */
function formatWalkStep(step, redactOpts) {
  if (typeof step === 'string') return redactOneLine(step, redactOpts);
  if (!step || typeof step !== 'object') return '';
  const parts = [toSafeString(step.action)];
  if (step.item) parts.push(toSafeString(step.item));
  const meta = [];
  if (step.kind) meta.push(toSafeString(step.kind));
  if (step.fault) meta.push(`fault=${toSafeString(step.fault)}`);
  if (step.shimFault) meta.push(`shimFault=${toSafeString(step.shimFault)}`);
  const head = parts.filter(Boolean).join(' ');
  const raw = meta.length ? `${head} (${meta.join(', ')})` : head;
  return redactOneLine(raw, redactOpts);
}

/**
 * Format one `fuzz-remote` TUI action into a concise redacted label.
 * @param {any} action
 * @param {{ secrets?: string[], home?: string, user?: string, host?: string }} redactOpts
 * @returns {string}
 */
function formatRemoteAction(action, redactOpts) {
  if (!action || typeof action !== 'object') return '';
  if (action.type === 'keys' && Array.isArray(action.keys)) {
    return redactOneLine(`keys ${action.keys.slice(0, 12).map(toSafeString).filter(Boolean).join(' ')}`, redactOpts);
  }
  if (action.type === 'resize') {
    return redactOneLine(`resize ${toSafeString(action.cols)}x${toSafeString(action.rows)}`, redactOpts);
  }
  if (action.type === 'mouse') {
    return redactOneLine(
      `mouse ${toSafeString(action.action)}@${toSafeString(action.col)},${toSafeString(action.row)}`,
      redactOpts
    );
  }
  return redactOneLine(toSafeString(action.type) || 'action', redactOpts);
}

/**
 * Return the executed prefix of `plan.walk` (slicing at `violation.step` for unshrunk plans).
 * @param {any} rawTape
 * @returns {any[]}
 */
function executedPlanWalk(rawTape) {
  const walk = Array.isArray(rawTape?.plan?.walk) ? rawTape.plan.walk : [];
  if (!walk.length) return walk;
  const stepIdx = rawTape?.violation?.step;
  const isUnshrunk = !Number.isInteger(rawTape?.originalSteps) || walk.length === rawTape.originalSteps;
  if (isUnshrunk && Number.isInteger(stepIdx) && stepIdx >= 0 && stepIdx < walk.length) {
    return walk.slice(0, stepIdx + 1);
  }
  return walk;
}

/**
 * Extract the redacted shrunk action sequence from any supported Fuzz Monkey / chaos tape.
 *
 * @param {any} rawTape
 * @param {{ secrets?: string[], home?: string, user?: string, host?: string }} [redactOpts]
 * @returns {string[]}
 */
export function extractShrunkActions(rawTape, redactOpts = {}) {
  if (Array.isArray(rawTape?.plan?.walk)) {
    return executedPlanWalk(rawTape)
      .slice(0, MAX_ACTION_STEPS)
      .map((s) => formatWalkStep(s, redactOpts))
      .filter(Boolean);
  }
  if (Array.isArray(rawTape?.fuzz?.actions)) {
    return rawTape.fuzz.actions
      .slice(0, MAX_ACTION_STEPS)
      .map((a) => formatRemoteAction(a, redactOpts))
      .filter(Boolean);
  }
  if (Array.isArray(rawTape?.steps)) {
    return rawTape.steps
      .slice(0, MAX_ACTION_STEPS)
      .map((s) => redactOneLine(s, redactOpts))
      .filter(Boolean);
  }
  return [];
}

/**
 * Compute the deterministic exact-grouping key and short SHA-256 signature from
 * `(violationId, failingAction, normalizedError)`.
 *
 * @param {{ violationId: string, failingAction: string, normalizedError: string }} fields
 * @returns {{ exactKey: string, exactSignature: string }}
 */
export function computeExactSignature({ violationId, failingAction, normalizedError }) {
  const exactKey = [
    String(violationId || 'unknown').trim().toLowerCase(),
    String(failingAction || 'unknown').trim().toLowerCase(),
    String(normalizedError || '').trim().toLowerCase(),
  ].join('\u0000');
  return { exactKey, exactSignature: fingerprint64(exactKey) };
}

/**
 * @typedef {{
 *   tapeId: string,
 *   kind: string,
 *   seed: number | null,
 *   os: string,
 *   violationId: string,
 *   failingAction: string,
 *   item: string,
 *   itemKind: string,
 *   command: string,
 *   detail: string,
 *   normalizedError: string,
 *   exactKey: string,
 *   exactSignature: string,
 *   originalSteps: number | null,
 *   shrunkActions: string[],
 *   profile: string | null,
 * }} NormalizedTape
 */

/**
 * Normalize and redact one Fuzz Monkey / chaos replay tape. Returns `null` if the JSON object is
 * not a recognized failure tape (for example, a plain `plan.json` or `report.json`).
 *
 * @param {unknown} raw
 * @param {{ tapeId: string, filePath?: string, secrets?: string[], identity?: { home?: string, user?: string, host?: string } }} opts
 * @returns {NormalizedTape | null}
 */
export function normalizeTape(raw, { tapeId, filePath = '', secrets = [], identity = {} }) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = /** @type {any} */ (raw);
  const isLifecycleOrDownlevel =
    obj.kind === 'hm-fuzz-monkey-lifecycle-tape' ||
    obj.kind === 'hm-chaos-lifecycle-tape' ||
    obj.kind === 'hm-downlevel-tape';
  const isRemoteFuzz = Boolean(obj.fuzz && typeof obj.fuzz === 'object' && obj.fuzz.violation);
  if (!isLifecycleOrDownlevel && !isRemoteFuzz) return null;

  const violation = isRemoteFuzz ? obj.fuzz.violation : obj.violation;
  if (!violation || typeof violation !== 'object' || Array.isArray(violation)) return null;

  const rawViolationId =
    toSafeString(violation.id).trim() ||
    toSafeString(violation.code).trim() ||
    toSafeString(violation.kind).trim();
  if (!rawViolationId) return null;

  const redactOpts = { secrets, ...identity };
  const kind = isRemoteFuzz ? 'hm-fuzz-remote-tape' : String(obj.kind);
  const rawSeed = isRemoteFuzz ? obj.fuzz.seed : obj.seed ?? obj.plan?.seed;
  const seed = Number.isInteger(rawSeed) ? rawSeed : null;
  const osLabel = inferPlatform(obj, filePath);

  const walk = executedPlanWalk(obj);
  const lastStep = walk.length > 0 ? walk[walk.length - 1] : null;
  const remoteActions = isRemoteFuzz && Array.isArray(obj.fuzz?.actions) ? obj.fuzz.actions : [];
  const remoteStep =
    remoteActions.length > 0
      ? Number.isInteger(violation.step) && violation.step >= 0 && violation.step < remoteActions.length
        ? remoteActions[violation.step]
        : remoteActions[remoteActions.length - 1]
      : null;
  const remoteFailingAction = remoteStep ? formatRemoteAction(remoteStep, redactOpts) : '';
  const violationId = redactOneLine(rawViolationId, {
    ...redactOpts,
    max: 120,
  });
  if (!violationId) return null;
  const failingAction = redactOneLine(
    violation.action || lastStep?.action || violation.command || remoteFailingAction || (isRemoteFuzz ? 'tui-action' : 'unknown'),
    { ...redactOpts, max: 120 }
  );
  const item = redactOneLine(violation.item || lastStep?.item || '', { ...redactOpts, max: 120 });
  const itemKind = redactOneLine(violation.kind || lastStep?.kind || '', { ...redactOpts, max: 60 });
  const command = redactOneLine(violation.command || '', { ...redactOpts, max: 120 });
  const rawDetail = toSafeString(violation.detail) || toSafeString(violation.message);
  const detail = redactTapeText(rawDetail, { ...redactOpts, max: MAX_DETAIL_CHARS });
  const normalizedError = normalizeError(detail);
  const { exactKey, exactSignature } = computeExactSignature({
    violationId,
    failingAction,
    normalizedError,
  });
  const shrunkActions = extractShrunkActions(obj, redactOpts);
  const originalSteps = Number.isInteger(obj.originalSteps) ? obj.originalSteps : null;
  const profile =
    typeof obj.plan?.env?.profile === 'string' && obj.plan.env.profile.trim()
      ? redactOneLine(obj.plan.env.profile, { ...redactOpts, max: 40 })
      : null;

  return {
    tapeId: redactOneLine(tapeId, { ...redactOpts, max: 260 }) || 'tape',
    kind,
    seed,
    os: osLabel,
    violationId: violationId || 'unknown',
    failingAction: failingAction || 'unknown',
    item,
    itemKind,
    command,
    detail,
    normalizedError,
    exactKey,
    exactSignature,
    originalSteps,
    shrunkActions,
    profile,
  };
}

/**
 * @typedef {{
 *   groupId: string,
 *   exactSignature: string,
 *   violationId: string,
 *   failingAction: string,
 *   normalizedError: string,
 *   oses: string[],
 *   representative: NormalizedTape,
 *   tapes: NormalizedTape[],
 * }} ExactGroup
 */

/**
 * Group tapes strictly by `(violationId, failingAction, normalizedError)` and compute the
 * baseline opportunity metrics before any Jev call.
 *
 * @param {NormalizedTape[]} tapes
 */
export function groupExactTapes(tapes) {
  /** @type {Map<string, NormalizedTape[]>} */
  const buckets = new Map();
  for (const tape of tapes) {
    const list = buckets.get(tape.exactSignature);
    if (list) list.push(tape);
    else buckets.set(tape.exactSignature, [tape]);
  }
  /** @type {ExactGroup[]} */
  const groups = [];
  let idx = 0;
  for (const [sig, members] of buckets.entries()) {
    idx += 1;
    const rep = members[0];
    const oses = [...new Set(members.map((m) => m.os))].sort();
    groups.push({
      groupId: `exact-${idx}`,
      exactSignature: sig,
      violationId: rep.violationId,
      failingAction: rep.failingAction,
      normalizedError: rep.normalizedError,
      oses,
      representative: rep,
      tapes: members,
    });
  }
  const totalTapes = tapes.length;
  const exactGroups = groups.length;
  const collapsed = Math.max(0, totalTapes - exactGroups);
  const reductionPct = totalTapes > 0 ? Number(((collapsed / totalTapes) * 100).toFixed(2)) : 0;
  const residualPairs = (exactGroups * (exactGroups - 1)) / 2;
  const crossOsExactGroups = groups.filter((g) => g.oses.filter((o) => o !== 'unknown').length >= 2).length;

  return {
    groups,
    baseline: {
      total_tapes: totalTapes,
      exact_groups: exactGroups,
      exact_collapsed_tapes: collapsed,
      exact_reduction_pct: reductionPct,
      residual_groups: exactGroups,
      residual_pairs: residualPairs,
      cross_os_exact_groups: crossOsExactGroups,
    },
  };
}

/**
 * Format one normalized tape into the redacted state sent to Jev.
 * @param {NormalizedTape} tape
 * @param {{ secrets?: string[], home?: string, user?: string, host?: string }} redactOpts
 */
function tapeStateForJev(tape, redactOpts) {
  return {
    os: redactOneLine(tape.os, { ...redactOpts, max: 40 }) || 'unknown',
    tape_kind: KNOWN_TAPE_KINDS.has(tape.kind) ? tape.kind : 'unknown',
    violation_id: redactOneLine(tape.violationId, { ...redactOpts, max: 120 }),
    failing_action: redactOneLine(tape.failingAction, { ...redactOpts, max: 120 }),
    item: tape.item ? redactOneLine(tape.item, { ...redactOpts, max: 120 }) : null,
    item_kind: tape.itemKind ? redactOneLine(tape.itemKind, { ...redactOpts, max: 60 }) : null,
    command: tape.command ? redactOneLine(tape.command, { ...redactOpts, max: 120 }) : null,
    profile: tape.profile ? redactOneLine(tape.profile, { ...redactOpts, max: 40 }) : null,
    detail: redactTapeText(tape.detail, { ...redactOpts, max: MAX_DETAIL_CHARS }),
    shrunk_actions: (tape.shrunkActions || [])
      .slice(0, MAX_ACTION_STEPS)
      .map((step) => redactOneLine(step, { ...redactOpts, max: MAX_ACTION_LABEL_CHARS }))
      .filter(Boolean),
  };
}

/**
 * Build the pinned `jev-1.14.0` single-`Noul` request body for comparing two failure tapes.
 *
 * @param {NormalizedTape} tapeA
 * @param {NormalizedTape} tapeB
 * @param {{ secrets?: string[], identity?: { home?: string, user?: string, host?: string } }} [opts]
 */
export function buildJevPairRequest(tapeA, tapeB, { secrets = [], identity = {} } = {}) {
  const redactOpts = { secrets, ...identity };
  return {
    model: JEV_MODEL,
    state: {
      failure_a: tapeStateForJev(tapeA, redactOpts),
      failure_b: tapeStateForJev(tapeB, redactOpts),
    },
    questions: JEV_QUESTIONS,
  };
}

/**
 * Validate a Jev `Noul` response with strict finite `[0, 1]` bounds check.
 * Returns `null` when the payload does not match the schema.
 *
 * @param {unknown} body
 * @returns {{ noul: number, model: string, inputTokens: number, outputTokens: number } | null}
 */
export function parseJevPairResponse(body) {
  const b = /** @type {any} */ (body);
  const ans = b?.answers?.investigate_together;
  if (!ans || ans.type !== 'noul') return null;
  const noul = ans.noul;
  if (typeof noul !== 'number' || !Number.isFinite(noul) || noul < 0 || noul > 1) return null;
  const rawIn = b?.usage?.input_tokens;
  const rawOut = b?.usage?.output_tokens;
  return {
    noul,
    model: typeof b?.model === 'string' && b.model ? b.model : JEV_MODEL,
    inputTokens: typeof rawIn === 'number' && Number.isFinite(rawIn) && rawIn >= 0 ? rawIn : 0,
    outputTokens: typeof rawOut === 'number' && Number.isFinite(rawOut) && rawOut >= 0 ? rawOut : 0,
  };
}

/**
 * Read a JSON response body while bounding total bytes buffered so oversized responses fail open.
 * @param {any} res
 * @param {number} [maxBytes]
 * @returns {Promise<{ ok: true, body: unknown } | { ok: false }>}
 */
async function readBoundedJsonResponse(res, maxBytes = MAX_JEV_RESPONSE_BYTES) {
  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        total += buf.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false };
        }
        chunks.push(buf);
      }
      return { ok: true, body: JSON.parse(Buffer.concat(chunks, total).toString('utf8')) };
    } catch {
      await reader.cancel().catch(() => {});
      return { ok: false };
    }
  }
  try {
    return { ok: true, body: await res.json() };
  } catch {
    return { ok: false };
  }
}

/**
 * Ask pinned `jev-1.14.0` whether one worker should investigate a residual tape pair together.
 * Never throws: every error/timeout/invalid response fails open with `{ status: 'error', reason }`.
 *
 * @param {object} request
 * @param {{ apiKey?: string, fetchImpl?: typeof fetch, timeoutMs?: number }} [opts]
 * @returns {Promise<
 *   | { status: 'ok', answer: NonNullable<ReturnType<typeof parseJevPairResponse>>, latencyMs: number }
 *   | { status: 'skipped' | 'error', reason: string, latencyMs: number }
 * >}
 */
export async function askJevPair(request, { apiKey, fetchImpl = globalThis.fetch, timeoutMs = JEV_TIMEOUT_MS } = {}) {
  if (!apiKey || !String(apiKey).trim()) {
    return { status: 'skipped', reason: 'no_api_key', latencyMs: 0 };
  }
  if (typeof fetchImpl !== 'function') {
    return { status: 'error', reason: 'no_fetch', latencyMs: 0 };
  }
  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : JEV_TIMEOUT_MS;
  const startedAt = Date.now();
  const elapsed = () => Math.max(0, Date.now() - startedAt);
  let res;
  try {
    res = await fetchImpl(JEV_URL, {
      method: 'POST',
      redirect: 'error',
      headers: {
        authorization: `Bearer ${String(apiKey).trim()}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(safeTimeout),
    });
  } catch (err) {
    const name = /** @type {any} */ (err)?.name;
    return {
      status: 'error',
      reason: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network',
      latencyMs: elapsed(),
    };
  }
  if (!res || res.status !== 200) {
    try {
      await res?.body?.cancel?.();
    } catch {
      // Ignore stream cancellation errors on already-closed HTTP error responses.
    }
    return { status: 'error', reason: `http_${Number(res?.status) || 0}`, latencyMs: elapsed() };
  }
  const parsedBody = await readBoundedJsonResponse(res, MAX_JEV_RESPONSE_BYTES);
  if (!parsedBody.ok) {
    return { status: 'error', reason: 'invalid_response', latencyMs: elapsed() };
  }
  const answer = parseJevPairResponse(parsedBody.body);
  return answer
    ? { status: 'ok', answer, latencyMs: elapsed() }
    : { status: 'error', reason: 'invalid_response', latencyMs: elapsed() };
}

/**
 * Bounded-concurrency async map preserving input order.
 * @template T, R
 * @param {T[]} items
 * @param {(item: T) => Promise<R>} fn
 * @param {number} [limit]
 * @returns {Promise<R[]>}
 */
async function pool(items, fn, limit = CONCURRENCY) {
  const out = Array.from({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Cluster exact groups into advisory groups using complete-linkage over Jev merge suggestions:
 * two clusters merge only when every cross-pair between them cleared `threshold`. This avoids
 * transitive chaining of unrelated defects and preserves every input tape in exactly one group.
 *
 * @param {ExactGroup[]} exactGroups
 * @param {Array<{ group_a: string, group_b: string, status: string, noul: number | null, verdict: string }>} pairEvaluations
 * @param {number} [threshold]
 */
export function buildAdvisoryGroups(exactGroups, pairEvaluations, threshold = DEFAULT_MERGE_THRESHOLD) {
  const pairKey = (a, b) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);
  /** @type {Map<string, number>} */
  const passingEdges = new Map();
  /** @type {Array<{ a: string, b: string, noul: number }>} */
  const candidates = [];

  for (const p of pairEvaluations) {
    if (p.status === 'ok' && typeof p.noul === 'number' && Number.isFinite(p.noul) && p.noul >= threshold) {
      const key = pairKey(p.group_a, p.group_b);
      passingEdges.set(key, p.noul);
      candidates.push({ a: p.group_a, b: p.group_b, noul: p.noul });
    }
  }
  candidates.sort((x, y) => y.noul - x.noul || x.a.localeCompare(y.a) || x.b.localeCompare(y.b));

  /** @type {Map<string, ExactGroup>} */
  const groupById = new Map(exactGroups.map((g) => [g.groupId, g]));
  /** @type {Map<string, Set<string>>} */
  const clusterOf = new Map();
  for (const g of exactGroups) {
    clusterOf.set(g.groupId, new Set([g.groupId]));
  }

  for (const edge of candidates) {
    const ca = clusterOf.get(edge.a);
    const cb = clusterOf.get(edge.b);
    if (!ca || !cb || ca === cb) continue;
    let complete = true;
    for (const idA of ca) {
      for (const idB of cb) {
        if (!passingEdges.has(pairKey(idA, idB))) {
          complete = false;
          break;
        }
      }
      if (!complete) break;
    }
    if (!complete) continue;
    const merged = new Set([...ca, ...cb]);
    for (const id of merged) clusterOf.set(id, merged);
  }

  /** @type {Set<Set<string>>} */
  const seen = new Set();
  const advisoryGroups = [];
  let idx = 0;
  for (const g of exactGroups) {
    const cluster = clusterOf.get(g.groupId);
    if (!cluster || seen.has(cluster)) continue;
    seen.add(cluster);
    idx += 1;
    const memberGroupIds = [...cluster];
    const memberGroups = memberGroupIds.map((id) => /** @type {ExactGroup} */ (groupById.get(id)));
    const tapes = memberGroups.flatMap((mg) => mg.tapes);
    const oses = [...new Set(tapes.map((t) => t.os))].sort();
    const jevMerges = [];
    for (let i = 0; i < memberGroupIds.length; i += 1) {
      for (let j = i + 1; j < memberGroupIds.length; j += 1) {
        const noul = passingEdges.get(pairKey(memberGroupIds[i], memberGroupIds[j]));
        if (noul !== undefined) {
          jevMerges.push({ group_a: memberGroupIds[i], group_b: memberGroupIds[j], noul });
        }
      }
    }
    advisoryGroups.push({
      advisory_group_id: `advisory-${idx}`,
      source: memberGroups.length > 1 ? 'exact+jev' : 'exact',
      exact_group_ids: memberGroupIds,
      exact_signatures: memberGroups.map((mg) => mg.exactSignature),
      violation_ids: [...new Set(tapes.map((t) => t.violationId))],
      oses,
      tape_count: tapes.length,
      tape_ids: tapes.map((t) => t.tapeId),
      jev_merges: jevMerges,
    });
  }
  return advisoryGroups;
}

/**
 * Run exact-first + optional Jev `Noul` advisory deduplication over normalized tapes.
 * Never drops any tape; fails open on missing API key or any Jev failure.
 *
 * @param {NormalizedTape[]} tapes
 * @param {{
 *   apiKey?: string,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   threshold?: number,
 *   maxPairs?: number,
 *   exactOnly?: boolean,
 *   concurrency?: number,
 *   secrets?: string[],
 *   identity?: { home?: string, user?: string, host?: string },
 * }} [opts]
 */
export async function dedupeTapes(
  tapes,
  {
    apiKey = '',
    fetchImpl = globalThis.fetch,
    timeoutMs = JEV_TIMEOUT_MS,
    threshold = DEFAULT_MERGE_THRESHOLD,
    maxPairs = DEFAULT_MAX_PAIRS,
    exactOnly = false,
    concurrency = CONCURRENCY,
    secrets = [],
    identity = {},
  } = {}
) {
  const startedAt = Date.now();
  const { groups: exactGroups, baseline } = groupExactTapes(tapes);

  const pairCap = Math.max(0, Math.trunc(Number.isFinite(maxPairs) ? maxPairs : DEFAULT_MAX_PAIRS));
  /** @type {Array<{ a: ExactGroup, b: ExactGroup }>} */
  const candidatePairs = [];
  if (!exactOnly && pairCap > 0) {
    outer: for (let i = 0; i < exactGroups.length; i += 1) {
      for (let j = i + 1; j < exactGroups.length; j += 1) {
        candidatePairs.push({ a: exactGroups[i], b: exactGroups[j] });
        if (candidatePairs.length >= pairCap) break outer;
      }
    }
  }
  const cappedPairs = exactOnly ? 0 : Math.max(0, baseline.residual_pairs - candidatePairs.length);

  const pairEvaluations = await pool(
    candidatePairs,
    async ({ a, b }) => {
      const request = buildJevPairRequest(a.representative, b.representative, { secrets, identity });
      const res = await askJevPair(request, { apiKey, fetchImpl, timeoutMs });
      if (res.status !== 'ok') {
        return {
          group_a: a.groupId,
          group_b: b.groupId,
          tape_a: a.representative.tapeId,
          tape_b: b.representative.tapeId,
          status: res.status,
          reason: res.reason,
          noul: null,
          verdict: 'separate',
          input_tokens: 0,
          output_tokens: 0,
          latency_ms: res.latencyMs,
        };
      }
      const merge = res.answer.noul >= threshold;
      return {
        group_a: a.groupId,
        group_b: b.groupId,
        tape_a: a.representative.tapeId,
        tape_b: b.representative.tapeId,
        status: 'ok',
        reason: null,
        model: res.answer.model,
        noul: res.answer.noul,
        verdict: merge ? 'suggest_merge' : 'separate',
        input_tokens: res.answer.inputTokens,
        output_tokens: res.answer.outputTokens,
        latency_ms: res.latencyMs,
      };
    },
    concurrency
  );

  const advisoryGroups = buildAdvisoryGroups(exactGroups, pairEvaluations, threshold);
  const inputTokens = pairEvaluations.reduce((n, p) => n + p.input_tokens, 0);
  const outputTokens = pairEvaluations.reduce((n, p) => n + p.output_tokens, 0);
  const jevLatencyMs = pairEvaluations.reduce((n, p) => n + p.latency_ms, 0);
  const jevSuggestedMerges = pairEvaluations.filter((p) => p.verdict === 'suggest_merge').length;
  const jevErrors = pairEvaluations.filter((p) => p.status === 'error').length;
  const jevSkipped = pairEvaluations.filter((p) => p.status === 'skipped').length;

  return {
    schema: 1,
    mode: exactOnly ? 'baseline-exact' : 'advisory',
    generated_at: new Date().toISOString(),
    model: JEV_MODEL,
    timeout_ms: timeoutMs,
    threshold,
    baseline,
    tapes: tapes.map((t) => ({
      tape_id: t.tapeId,
      kind: t.kind,
      seed: t.seed,
      os: t.os,
      violation_id: t.violationId,
      failing_action: t.failingAction,
      item: t.item || null,
      exact_signature: t.exactSignature,
      normalized_error: t.normalizedError,
      shrunk_steps: t.shrunkActions.length,
    })),
    exact_groups: exactGroups.map((g) => ({
      group_id: g.groupId,
      exact_signature: g.exactSignature,
      violation_id: g.violationId,
      failing_action: g.failingAction,
      normalized_error: g.normalizedError,
      oses: g.oses,
      tape_count: g.tapes.length,
      tape_ids: g.tapes.map((t) => t.tapeId),
    })),
    pair_evaluations: pairEvaluations,
    advisory_groups: advisoryGroups,
    totals: {
      total_tapes: tapes.length,
      exact_groups: exactGroups.length,
      advisory_groups: advisoryGroups.length,
      jev_groups_collapsed: Math.max(0, exactGroups.length - advisoryGroups.length),
      pairs_evaluated: pairEvaluations.length,
      pairs_capped: cappedPairs,
      jev_suggested_merges: jevSuggestedMerges,
      jev_errors: jevErrors,
      jev_skipped: jevSkipped,
      jev_input_tokens: inputTokens,
      jev_output_tokens: outputTokens,
      jev_est_usd: Number(((inputTokens / 1e6) * JEV_USD_PER_MTOK).toFixed(6)),
      jev_latency_ms: jevLatencyMs,
      latency_ms: Math.max(0, Date.now() - startedAt),
    },
  };
}

/**
 * Evaluate exact-first + Jev `Noul` locally against blind-labeled tape pairs before any CI wiring.
 * Labels (`sameDefect`) are held out and never sent to exact grouping or Jev.
 *
 * @param {Array<{ id: string, tapeA: NormalizedTape, tapeB: NormalizedTape, sameDefect: boolean, triageMinutes?: number }>} labeledPairs
 * @param {{
 *   apiKey?: string,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   threshold?: number,
 *   maxPairs?: number,
 *   exactOnly?: boolean,
 *   concurrency?: number,
 *   secrets?: string[],
 *   identity?: { home?: string, user?: string, host?: string },
 * }} [opts]
 */
export async function evaluateBlindPairs(
  labeledPairs,
  {
    apiKey = '',
    fetchImpl = globalThis.fetch,
    timeoutMs = JEV_TIMEOUT_MS,
    threshold = DEFAULT_MERGE_THRESHOLD,
    maxPairs = DEFAULT_MAX_PAIRS,
    exactOnly = false,
    concurrency = CONCURRENCY,
    secrets = [],
    identity = {},
  } = {}
) {
  const startedAt = Date.now();
  const pairCap = Math.max(0, Math.trunc(Number.isFinite(maxPairs) ? maxPairs : DEFAULT_MAX_PAIRS));
  let residualAssigned = 0;
  const workItems = labeledPairs.map((pair) => {
    const exactMatch = pair.tapeA.exactSignature === pair.tapeB.exactSignature;
    const withinCap = !exactMatch && !exactOnly && residualAssigned < pairCap;
    if (withinCap) residualAssigned += 1;
    return { pair, exactMatch, withinCap };
  });

  const rows = await pool(
    workItems,
    async ({ pair, exactMatch, withinCap }) => {
      const weight =
        typeof pair.triageMinutes === 'number' && Number.isFinite(pair.triageMinutes) && pair.triageMinutes > 0
          ? pair.triageMinutes
          : 1;
      if (exactMatch) {
        return {
          id: pair.id,
          same_defect: Boolean(pair.sameDefect),
          triage_weight: weight,
          exact_match: true,
          jev_invoked: false,
          jev_status: 'not_needed',
          jev_reason: null,
          noul: null,
          predicted_same: true,
          source: 'exact',
          input_tokens: 0,
          output_tokens: 0,
          latency_ms: 0,
        };
      }
      if (exactOnly) {
        return {
          id: pair.id,
          same_defect: Boolean(pair.sameDefect),
          triage_weight: weight,
          exact_match: false,
          jev_invoked: false,
          jev_status: 'skipped',
          jev_reason: 'exact_only',
          noul: null,
          predicted_same: false,
          source: 'separate',
          input_tokens: 0,
          output_tokens: 0,
          latency_ms: 0,
        };
      }
      if (!withinCap) {
        return {
          id: pair.id,
          same_defect: Boolean(pair.sameDefect),
          triage_weight: weight,
          exact_match: false,
          jev_invoked: false,
          jev_status: 'skipped',
          jev_reason: 'pair_cap',
          noul: null,
          predicted_same: false,
          source: 'separate',
          input_tokens: 0,
          output_tokens: 0,
          latency_ms: 0,
        };
      }
      const req = buildJevPairRequest(pair.tapeA, pair.tapeB, { secrets, identity });
      const res = await askJevPair(req, { apiKey, fetchImpl, timeoutMs });
      if (res.status !== 'ok') {
        return {
          id: pair.id,
          same_defect: Boolean(pair.sameDefect),
          triage_weight: weight,
          exact_match: false,
          jev_invoked: res.status !== 'skipped',
          jev_status: res.status,
          jev_reason: res.reason,
          noul: null,
          predicted_same: false,
          source: 'fail_open',
          input_tokens: 0,
          output_tokens: 0,
          latency_ms: res.latencyMs,
        };
      }
      const predictedSame = res.answer.noul >= threshold;
      return {
        id: pair.id,
        same_defect: Boolean(pair.sameDefect),
        triage_weight: weight,
        exact_match: false,
        jev_invoked: true,
        jev_status: 'ok',
        jev_reason: null,
        noul: res.answer.noul,
        predicted_same: predictedSame,
        source: predictedSame ? 'jev' : 'separate',
        input_tokens: res.answer.inputTokens,
        output_tokens: res.answer.outputTokens,
        latency_ms: res.latencyMs,
      };
    },
    concurrency
  );

  let exactTp = 0;
  let exactFp = 0;
  let exactFn = 0;
  let exactTn = 0;
  let jevTp = 0;
  let jevFp = 0;
  let jevFn = 0;
  let jevTn = 0;

  for (const r of rows) {
    if (r.exact_match) {
      if (r.same_defect) exactTp += 1;
      else exactFp += 1;
      continue;
    }
    if (r.same_defect) {
      exactFn += 1;
    } else {
      exactTn += 1;
    }
    if (r.predicted_same) {
      if (r.same_defect) {
        jevTp += 1;
      } else {
        jevFp += 1;
      }
    } else if (r.same_defect) {
      jevFn += 1;
    } else {
      jevTn += 1;
    }
  }

  // Measure investigation work before and after advisory grouping on the same holdout set so each
  // merged duplicate exact-group investigation is counted once (no double counting across pairs and
  // no inflating a 1-of-8 investigation drop to 25%).
  /** @type {Map<string, NormalizedTape>} */
  const uniqueTapesMap = new Map();
  /** @type {Map<string, number>} */
  const tapeWeightMap = new Map();
  for (let i = 0; i < labeledPairs.length; i += 1) {
    const pair = labeledPairs[i];
    const w = rows[i].triage_weight;
    const keyA = pair.tapeA.tapeId || `pair-${i}:a`;
    const keyB = pair.tapeB.tapeId || `pair-${i}:b`;
    if (!uniqueTapesMap.has(keyA)) uniqueTapesMap.set(keyA, pair.tapeA);
    if (!uniqueTapesMap.has(keyB)) uniqueTapesMap.set(keyB, pair.tapeB);
    tapeWeightMap.set(keyA, Math.max(tapeWeightMap.get(keyA) ?? 0, w));
    tapeWeightMap.set(keyB, Math.max(tapeWeightMap.get(keyB) ?? 0, w));
  }
  const { groups: holdoutExactGroups } = groupExactTapes([...uniqueTapesMap.values()]);
  /** @type {Map<string, string>} */
  const sigToGroupId = new Map(holdoutExactGroups.map((g) => [g.exactSignature, g.groupId]));
  /** @type {Map<string, number>} */
  const groupWeights = new Map();
  for (const g of holdoutExactGroups) {
    const gw = Math.max(...g.tapes.map((t) => tapeWeightMap.get(t.tapeId) ?? 1));
    groupWeights.set(g.groupId, gw);
  }
  // Build final advisory groups WITHOUT labels (matching production behavior), then verify every
  // labeled distinct pair against final group membership so indirect/group-level false merges
  // (e.g. A/A2 exact-grouped, A/B merged by Jev while A2/B is labeled distinct) always block.
  /** @type {Array<{ group_a: string, group_b: string, status: string, noul: number | null, verdict: string }>} */
  const allPredictedMergeEdges = [];
  /** @type {Array<{ group_a: string, group_b: string, status: string, noul: number | null, verdict: string }>} */
  const truePositivePairEdges = [];
  for (let i = 0; i < labeledPairs.length; i += 1) {
    const r = rows[i];
    if (!r.exact_match && r.predicted_same && typeof r.noul === 'number') {
      const gA = sigToGroupId.get(labeledPairs[i].tapeA.exactSignature);
      const gB = sigToGroupId.get(labeledPairs[i].tapeB.exactSignature);
      if (gA && gB && gA !== gB) {
        const edge = {
          group_a: gA,
          group_b: gB,
          status: 'ok',
          noul: r.noul,
          verdict: 'suggest_merge',
        };
        allPredictedMergeEdges.push(edge);
        if (r.same_defect) truePositivePairEdges.push(edge);
      }
    }
  }
  const finalAdvisoryGroups = buildAdvisoryGroups(holdoutExactGroups, allPredictedMergeEdges, threshold);
  /** @type {Map<string, string>} */
  const sigToFinalGroup = new Map();
  for (const ag of finalAdvisoryGroups) {
    for (const sig of ag.exact_signatures) {
      sigToFinalGroup.set(sig, ag.advisory_group_id);
    }
  }
  let groupFalseMerges = 0;
  for (let i = 0; i < labeledPairs.length; i += 1) {
    if (rows[i].same_defect) continue;
    const fA = sigToFinalGroup.get(labeledPairs[i].tapeA.exactSignature);
    const fB = sigToFinalGroup.get(labeledPairs[i].tapeB.exactSignature);
    if (fA && fB && fA === fB) groupFalseMerges += 1;
  }

  const postJevGroups = buildAdvisoryGroups(holdoutExactGroups, truePositivePairEdges, threshold);
  const exactInvestigationWork = holdoutExactGroups.reduce((sum, g) => sum + (groupWeights.get(g.groupId) ?? 1), 0);
  const postJevInvestigationWork = postJevGroups.reduce(
    (sum, ag) => sum + Math.max(...ag.exact_group_ids.map((id) => groupWeights.get(id) ?? 1)),
    0
  );
  const savedInvestigationWork = Math.max(0, exactInvestigationWork - postJevInvestigationWork);

  const totalTp = exactTp + jevTp;
  const totalFp = exactFp + jevFp;
  const effectiveFalseMerges = Math.max(totalFp, groupFalseMerges);
  const jevSuggested = jevTp + jevFp;
  const exactSuggested = exactTp + exactFp;
  const exactPrecision = exactSuggested > 0 ? exactTp / exactSuggested : null;
  const jevPrecision = jevSuggested > 0 ? jevTp / jevSuggested : null;
  const overallPrecision = totalTp + totalFp > 0 ? totalTp / (totalTp + totalFp) : null;
  const rawTriageTimeReductionPct =
    exactInvestigationWork > 0 ? (savedInvestigationWork / exactInvestigationWork) * 100 : 0;
  const triageTimeReductionPct = Number(rawTriageTimeReductionPct.toFixed(2));

  const meetsPrecision = jevPrecision !== null && jevPrecision >= ADOPTION_GATE.minPrecision;
  const zeroFalseMerges = effectiveFalseMerges <= ADOPTION_GATE.maxFalseMerges;
  const meetsTriageReduction = rawTriageTimeReductionPct >= ADOPTION_GATE.minTriageReductionPct;
  const adopt = meetsPrecision && zeroFalseMerges && meetsTriageReduction;

  const reasons = [];
  if (jevSuggested === 0) reasons.push('no Jev duplicate suggestions produced');
  else if (!meetsPrecision) {
    reasons.push(`Jev precision ${(jevPrecision * 100).toFixed(1)}% < ${ADOPTION_GATE.minPrecision * 100}%`);
  }
  if (!zeroFalseMerges) {
    reasons.push(
      `${effectiveFalseMerges} distinct defect(s) wrongly merged (exact: ${exactFp}, Jev: ${jevFp}, final-group: ${groupFalseMerges}; hard stop: 0 allowed)`
    );
  }
  if (!meetsTriageReduction) {
    reasons.push(`triage-time reduction ${rawTriageTimeReductionPct.toFixed(1)}% < ${ADOPTION_GATE.minTriageReductionPct}%`);
  }

  const inputTokens = rows.reduce((n, r) => n + r.input_tokens, 0);
  const outputTokens = rows.reduce((n, r) => n + r.output_tokens, 0);
  const jevCapped = rows.filter((r) => r.jev_reason === 'pair_cap').length;

  return {
    schema: 1,
    mode: 'blind-eval',
    generated_at: new Date().toISOString(),
    model: JEV_MODEL,
    timeout_ms: timeoutMs,
    threshold,
    pairs: rows,
    metrics: {
      total_pairs: rows.length,
      true_duplicates: exactTp + exactFn,
      true_distinct: exactFp + exactTn,
      exact_only: {
        tp: exactTp,
        fp: exactFp,
        fn: exactFn,
        tn: exactTn,
        precision: exactPrecision !== null ? Number(exactPrecision.toFixed(4)) : null,
      },
      jev_residual: {
        evaluated: rows.filter((r) => r.jev_invoked).length,
        capped: jevCapped,
        suggested_merges: jevSuggested,
        tp: jevTp,
        fp: jevFp,
        fn: jevFn,
        tn: jevTn,
        precision: jevPrecision !== null ? Number(jevPrecision.toFixed(4)) : null,
      },
      overall: {
        tp: totalTp,
        fp: totalFp,
        fn: jevFn,
        tn: jevTn,
        precision: overallPrecision !== null ? Number(overallPrecision.toFixed(4)) : null,
        exact_investigations: Number(exactInvestigationWork.toFixed(4)),
        post_jev_investigations: Number(postJevInvestigationWork.toFixed(4)),
        saved_investigations: Number(savedInvestigationWork.toFixed(4)),
        triage_time_reduction_pct: triageTimeReductionPct,
      },
      jev_input_tokens: inputTokens,
      jev_output_tokens: outputTokens,
      jev_est_usd: Number(((inputTokens / 1e6) * JEV_USD_PER_MTOK).toFixed(6)),
      latency_ms: Math.max(0, Date.now() - startedAt),
    },
    adoption_gate: {
      min_precision: ADOPTION_GATE.minPrecision,
      max_false_merges: ADOPTION_GATE.maxFalseMerges,
      min_triage_reduction_pct: ADOPTION_GATE.minTriageReductionPct,
      meets_precision: meetsPrecision,
      zero_false_merges: zeroFalseMerges,
      meets_triage_reduction: meetsTriageReduction,
      adopt,
      verdict: adopt ? 'ADOPT' : 'DEFER',
      reasons,
    },
  };
}

const cell = (v) =>
  String(v ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\\|`<>]/g, (c) => `\\${c}`);

/**
 * Markdown summary for an advisory deduplication or baseline report.
 * @param {any} report
 * @returns {string}
 */
export function formatDedupeSummary(report) {
  const b = report.baseline;
  const t = report.totals;
  const out = [
    '## Fuzz Monkey replay-tape deduplication (advisory)',
    '',
    'Advisory only: never alters CI verdicts or drops any replay tape.',
    '',
    `Tapes: ${b.total_tapes} · exact groups: ${b.exact_groups} (collapsed ${b.exact_collapsed_tapes}, ${b.exact_reduction_pct}%) · residual pairs: ${b.residual_pairs} · advisory groups: ${t.advisory_groups} · Jev merges: ${t.jev_suggested_merges} · Jev errors/skipped: ${t.jev_errors}/${t.jev_skipped} · tokens: ${t.jev_input_tokens} (~$${t.jev_est_usd.toFixed(5)})`,
    '',
  ];
  if (Array.isArray(report.advisory_groups) && report.advisory_groups.length) {
    out.push(
      '| Advisory group | Source | Violations | OSes | Tapes | Detail |',
      '| --- | --- | --- | --- | --- | --- |'
    );
    for (const g of report.advisory_groups) {
      const detail =
        g.jev_merges && g.jev_merges.length
          ? `Jev merges: ${g.jev_merges.map((m) => `${m.group_a}+${m.group_b} (noul=${m.noul.toFixed(2)})`).join(', ')}`
          : `exact signature ${g.exact_signatures.join(', ')}`;
      out.push(
        `| ${cell(g.advisory_group_id)} | ${cell(g.source)} | ${cell(g.violation_ids.join(', '))} | ${cell(g.oses.join(', '))} | ${g.tape_count} | ${cell(detail)} |`
      );
    }
  } else {
    out.push('No replay tapes found.');
  }
  if (report.scan_incomplete) {
    const reasons = [];
    if (report.scan_limits?.maxFilesHit) reasons.push('file cap reached');
    if (report.scan_limits?.maxDepthHit) reasons.push('max directory depth exceeded');
    out.push('', `Warning: directory scan incomplete (${reasons.join(', ') || 'limit reached'}).`);
  }
  if (Array.isArray(report.skipped_files) && report.skipped_files.length) {
    out.push(
      '',
      `Skipped non-tape/unreadable files: ${report.skipped_files.map((s) => `${cell(s.path)} (${cell(s.reason)})`).join(', ')}`
    );
  }
  return `${out.join('\n')}\n`;
}

/**
 * Markdown summary for a local blind-labeled evaluation report.
 * @param {any} evalReport
 * @returns {string}
 */
export function formatEvalSummary(evalReport) {
  const m = evalReport.metrics;
  const g = evalReport.adoption_gate;
  const jevPrec = m.jev_residual.precision === null ? 'n/a' : `${(m.jev_residual.precision * 100).toFixed(1)}%`;
  const out = [
    '## Fuzz Monkey deduplication blind evaluation (local)',
    '',
    `Verdict: **${g.verdict}** · pairs: ${m.total_pairs} (duplicates: ${m.true_duplicates}, distinct: ${m.true_distinct}) · exact TP: ${m.exact_only.tp} · Jev precision: ${jevPrec} (false merges: ${m.jev_residual.fp}) · triage reduction over exact: ${m.overall.triage_time_reduction_pct.toFixed(1)}%`,
    '',
  ];
  if (g.reasons.length) {
    out.push(`Gate notes: ${g.reasons.map(cell).join('; ')}`, '');
  }
  return `${out.join('\n')}\n`;
}
