// Redacted in-memory flight recorder and deterministic replay for remote sessions (#447)

import crypto from 'node:crypto';
import { redactSecretsText } from '../redaction.js';
import { redactHomePaths } from './ansi-render.js';

export const TAPE_SCHEMA_VERSION = 1;
export const MAX_TAPE_EVENTS = 40;
export const MAX_TAPE_BYTES = 4 * 1024 * 1024;
// Whole-tape budget for optional event frames; the margin under MAX_TAPE_BYTES (and the RPC
// response cap) covers the envelope and pretty-printing.
const TAPE_FRAME_BUDGET_BYTES = MAX_TAPE_BYTES - 512 * 1024;
const REPLAYABLE = new Set(['resize', 'key', 'keys', 'mouse', 'action']);
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// Long mixed letter+digit runs are treated as credentials even without a known prefix.
const OPAQUE_TOKEN_RE = /(?=[A-Za-z0-9_+=-]*\d)(?=[A-Za-z0-9_+=-]*[A-Za-z])[A-Za-z0-9_+=-]{20,}/g;

function scrubValue(value) {
  const str = String(value);
  if (!str) return str;
  return redactHomePaths(redactSecretsText(str)).replace(OPAQUE_TOKEN_RE, '[REDACTED]');
}

const isPrintableKey = (key) => [...key].length === 1 || key.toLowerCase() === 'space';

/**
 * Reduce an RPC payload to what is safe to keep. Typed and pasted text is never stored.
 *
 * @param {string} type RPC method
 * @param {Record<string, any>} params
 * @param {{ textEntry?: boolean[] }} [opts] per key: was the TUI taking free text when it arrived?
 * @feature remote-control
 * @feature secret-redaction
 * @boundary Redacts remote input on ingest: typed/pasted text is dropped, keys entered into text fields are masked, and action values are secret- and home-path-redacted.
 */
export function redactRecordedPayload(type, params = {}, { textEntry = [] } = {}) {
  if (type === 'type' || type === 'paste') {
    return { length: String(params.text ?? '').length, redacted: true };
  }
  if (type === 'resize') return { cols: Number(params.cols), rows: Number(params.rows) };
  if (type === 'mouse') {
    return { action: scrubValue(params.action || 'click'), col: Number(params.col), row: Number(params.row) };
  }
  if (type === 'key' || type === 'keys') {
    const keys = (type === 'key' ? [params.key ?? params.value] : params.keys || []).map((k) => String(k ?? ''));
    const joined = keys.map((k) => (isPrintableKey(k) ? (k.length === 1 ? k : ' ') : '\n')).join('');
    const secretRun = scrubValue(joined) !== joined;
    let redacted = false;
    const safe = keys.map((k, i) => {
      if (!isPrintableKey(k) || !(secretRun || textEntry[i])) return k;
      redacted = true;
      return '*';
    });
    const base = type === 'key' ? { key: safe[0] } : { keys: safe };
    if (type === 'keys' && params.delayMs !== undefined) base.delayMs = Number(params.delayMs) || 0;
    return redacted ? { ...base, redacted: true } : base;
  }
  let redacted = false;
  const clean = (v) => {
    const safe = scrubValue(v);
    if (safe !== String(v)) redacted = true;
    return safe;
  };
  // Keys come from the remote caller: never let one reach the prototype.
  const out = Object.fromEntries(
    Object.entries(params).flatMap(/** @returns {[string, unknown][]} */ ([key, value]) => {
      if (UNSAFE_KEYS.has(key)) return [];
      if (Array.isArray(value)) return [[key, value.map(clean)]];
      if (typeof value === 'string') return [[key, clean(value)]];
      return typeof value === 'number' || typeof value === 'boolean' ? [[key, value]] : [];
    })
  );
  return redacted ? { ...out, redacted: true } : out;
}

export function sha256Short(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex').slice(0, 16);
}

/** Hash of the navigation state only: no timers, spinners, or notices, so replays are comparable. */
export function computeStateHash(state) {
  return sha256Short(
    JSON.stringify([
      state.activeTab,
      state.activeModal,
      Boolean(state.filtering),
      state.filter || '',
      state.tabFilter?.[state.activeTab] ?? null,
      state.tabSort?.[state.activeTab] ?? null,
      state.selectedIndex,
      state.selectedItem?.id || state.selectedItem?.name || null,
    ])
  );
}

export function createFlightRecorder({ maxEvents = MAX_TAPE_EVENTS, cols = 0, rows = 0 } = {}) {
  const events = [];
  let seq = 0;
  // Terminal size in force before the oldest retained event.
  let baseline = { cols, rows };
  return {
    record(event) {
      seq += 1;
      events.push({ seq, ts: new Date().toISOString(), ...event });
      while (events.length > maxEvents) {
        const evicted = events.shift();
        baseline = { cols: evicted.cols, rows: evicted.rows };
      }
    },
    /** Per-event screen frames are returned only on request, newest first until the byte budget is spent. */
    snapshot({ tail = maxEvents, frames = false, reservedBytes = 0 } = {}) {
      const selected = events.slice(-Math.max(1, tail));
      const bare = selected.map(({ frame: _frame, ...event }) => event);
      let budget = TAPE_FRAME_BUDGET_BYTES - reservedBytes - Buffer.byteLength(JSON.stringify(bare, null, 2));
      const kept = selected
        .reverse()
        .map(({ frame, ...event }) => {
          if (!frames || frame === undefined) return event;
          budget -= Buffer.byteLength(JSON.stringify(frame));
          return budget >= 0 ? { ...event, frame } : event;
        })
        .reverse();
      return { baseline: { ...baseline }, events: kept };
    },
  };
}

function invalidTape(reason) {
  return Object.assign(new Error(`Invalid flight-recorder tape: ${reason}.`), { code: 'INVALID_TAPE' });
}

export function parseTape(raw) {
  let tape;
  try {
    tape = JSON.parse(String(raw));
  } catch {
    throw invalidTape('not valid JSON');
  }
  if (tape?.schemaVersion !== TAPE_SCHEMA_VERSION) throw invalidTape(`expected schemaVersion ${TAPE_SCHEMA_VERSION}`);
  if (!Array.isArray(tape.events) || tape.events.length > MAX_TAPE_EVENTS) {
    throw invalidTape(`events must be an array of at most ${MAX_TAPE_EVENTS}`);
  }
  if (!tape.events.every((e) => typeof e?.type === 'string' && e.payload && typeof e.payload === 'object' && !Array.isArray(e.payload))) {
    throw invalidTape('every event needs a type and a payload');
  }
  return tape;
}

function compareStep(expected, actual) {
  const differences = [];
  if (!actual) return ['not recorded by target'];
  // A tape written after a crash has the inputs but no observed state to compare.
  if (expected.stateHash !== undefined && expected.stateHash !== actual.stateHash) differences.push('stateHash');
  if (expected.cols !== undefined && (expected.cols !== actual.cols || expected.rows !== actual.rows)) differences.push('size');
  if (expected.geometry && actual.geometry) {
    if (expected.geometry.ok !== actual.geometry.ok) differences.push('geometry.ok');
    if (expected.geometry.boxCount !== actual.geometry.boxCount) differences.push('geometry.boxCount');
  }
  return differences;
}

/**
 * Replay a tape's resize/key/keys/mouse/action steps in order. Redacted steps cannot be
 * reproduced and are skipped.
 *
 * @param {any} tape parsed tape
 * @param {{ call: (method: string, params: object) => Promise<any> }} target
 */
export async function replayTape(tape, { call }) {
  const steps = [];
  const { cols, rows } = tape.baseline || {};
  if (cols && rows) {
    // Every later comparison depends on this size, so a rejection must not be reported as divergence.
    await call('resize', { cols, rows }).catch((err) => {
      throw new Error(`Cannot apply the tape's baseline size ${cols}x${rows}: ${err?.message || err}`);
    });
  }
  for (const event of tape.events) {
    const step = { seq: event.seq, type: event.type, payload: event.payload };
    const quits = event.type === 'action' && String(event.payload.action).toLowerCase() === 'quit';
    if (!REPLAYABLE.has(event.type) || event.payload.redacted || quits) {
      steps.push({ ...step, status: 'skipped', differences: [] });
      continue;
    }
    let differences;
    try {
      await call(event.type, event.payload);
      const after = await call('record', { tail: 1, frame: false });
      differences = compareStep(event, after.events?.at(-1));
    } catch (err) {
      differences = [`error: ${err?.message || err}`];
    }
    steps.push({ ...step, status: differences.length ? 'diverged' : 'match', differences });
  }
  const count = (status) => steps.filter((s) => s.status === status).length;
  return {
    ok: count('diverged') === 0,
    matched: count('match'),
    diverged: count('diverged'),
    skipped: count('skipped'),
    steps,
  };
}
