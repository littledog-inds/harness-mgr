// Remote-control kill-switch, environment hygiene, and network admission rules (#495)

import net from 'node:net';
import { loadRemoteControlConfig } from '../config.js';

export const DEFAULT_INSECURE_LAN_TTL_MS = 8 * 3600_000;
export const MAX_REMOTE_TTL_MS = 7 * 24 * 3600_000;
export const MIN_LAN_TOKEN_LENGTH = 32;

const OFF_VALUES = new Set(['', '0', 'false', 'no', 'off']);
const ON_VALUES = new Set(['1', 'true', 'yes', 'on']);
const REMOTE_ENV_RE = /^HM_REMOTE_/i;
const TTL_UNITS = { s: 1000, m: 60_000, h: 3600_000, d: 24 * 3600_000 };

export const isRemoteControlEnvOn = (env) => ON_VALUES.has(String(env?.HM_REMOTE_CONTROL ?? '').trim().toLowerCase());

export const readRemoteControlConfig = () => loadRemoteControlConfig();

/**
 * Why remote control is disabled, or `null` when it is allowed. `HM_NO_REMOTE` always wins.
 *
 * @param {{ env?: Record<string, string | undefined>, config?: any }} [opts]
 * @returns {string | null}
 * @feature remote-control
 * @boundary Hard kill-switch: HM_NO_REMOTE (non-overridable), remoteControlEnabled: false, or an unparseable config.json disables every remote server and client entry point.
 */
export function getRemoteDisableReason({ env = process.env, config } = {}) {
  // Either lock disables: a caller-supplied env can add one but never lift the process's own.
  const locked = [env?.HM_NO_REMOTE, process.env.HM_NO_REMOTE].some(
    (v) => !OFF_VALUES.has(String(v ?? '').trim().toLowerCase())
  );
  if (locked) {
    return 'Remote control is disabled by the HM_NO_REMOTE environment lock.';
  }
  // The file on disk is always consulted; a caller's in-memory config can only restrict further.
  const persisted = readRemoteControlConfig();
  if (persisted.unreadable) return 'Remote control is disabled because config.json or its revocation marker cannot be read.';
  if (persisted.remoteControlEnabled === false || config?.remoteControlEnabled === false) {
    return 'Remote control is disabled in configuration (enable with `hm config remote-control on`).';
  }
  return null;
}

export function assertRemoteControlEnabled(opts) {
  const reason = getRemoteDisableReason(opts);
  if (reason) throw Object.assign(new Error(reason), { exitCode: 2, code: 'REMOTE_DISABLED' });
}

/** Delete every `HM_REMOTE_*` variable from `env` in place so no child process can inherit a bearer token. */
export function deleteRemoteEnv(env) {
  for (const key of Object.keys(env || {})) {
    if (REMOTE_ENV_RE.test(key)) delete env[key];
  }
  return env;
}

/** Copy of `env` without any `HM_REMOTE_*` variable. */
export const scrubRemoteEnv = (env) => deleteRemoteEnv({ ...env });

/** Milliseconds for `<n>[s|m|h|d]` (bare numbers are seconds), or `null` when invalid or over 7 days. */
export function parseRemoteTtl(raw) {
  const m = /^(\d{1,9})([smhd])?$/.exec(String(raw ?? '').trim().toLowerCase());
  if (!m) return null;
  const ms = Number(m[1]) * TTL_UNITS[m[2] || 's'];
  return ms > 0 && ms <= MAX_REMOTE_TTL_MS ? ms : null;
}

/** Sanity floor for LAN tokens: 32+ characters, varied, and not one short sequence repeated. */
export function isStrongRemoteToken(token) {
  const text = String(token ?? '');
  const chars = [...text];
  if (chars.length < MIN_LAN_TOKEN_LENGTH || `${text}${text}`.indexOf(text, 1) < text.length) return false;
  const counts = new Map();
  for (const ch of chars) counts.set(ch, (counts.get(ch) || 0) + 1);
  let entropy = 0;
  for (const n of counts.values()) entropy -= (n / chars.length) * Math.log2(n / chars.length);
  return counts.size >= 10 && entropy >= 3;
}

const privateSources = new net.BlockList();
for (const [addr, prefix] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['169.254.0.0', 16], ['127.0.0.0', 8]]) {
  privateSources.addSubnet(addr, prefix, 'ipv4');
}
privateSources.addAddress('::1', 'ipv6');
privateSources.addSubnet('fc00::', 7, 'ipv6');
privateSources.addSubnet('fe80::', 10, 'ipv6');

const wildcards = new net.BlockList();
wildcards.addAddress('0.0.0.0', 'ipv4');
wildcards.addAddress('::', 'ipv6');
wildcards.addAddress('::ffff:0.0.0.0', 'ipv6');

/** Compares by address value, so `0:0::0` and `::ffff:0:0` count as wildcards too. */
export function isWildcardAddress(host) {
  const family = net.isIP(host);
  return family !== 0 && wildcards.check(host, family === 6 ? 'ipv6' : 'ipv4');
}

function normalizeAddress(address) {
  const bare = String(address ?? '').split('%')[0].toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(bare);
  return mapped ? mapped[1] : bare;
}

/** RFC1918, ULA, link-local, or loopback source address. */
export function isLanSourceAllowed(address) {
  const addr = normalizeAddress(address);
  const family = net.isIP(addr);
  return family !== 0 && privateSources.check(addr, family === 6 ? 'ipv6' : 'ipv4');
}

/** Rate-limit bucket for a client: IPv4 address, or the IPv6 /64 an attacker can rotate within. */
export function rateLimitKey(address) {
  const addr = normalizeAddress(address);
  if (net.isIP(addr) !== 6) return addr || 'unknown';
  const [head, tail] = addr.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => Number.parseInt(g || '0', 16).toString(16)).join(':')}::/64`;
}
