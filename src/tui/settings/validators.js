import { sanitizeText } from '../../ansi.js';

/**
 * Redact embedded credentials (userinfo, ?query, #hash) from a registry URL for display/notices.
 * Returns `https://origin/path` (or `<redacted-url>` if malformed).
 */
export function redactRegistryUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return '';
  try {
    const u = new URL(url.trim());
    if (u.origin && u.origin !== 'null') {
      return sanitizeText(`${u.origin}${u.pathname}`);
    }
    return sanitizeText(`${u.protocol}//<redacted>`);
  } catch {
    return '<redacted-url>';
  }
}

export function hasRedactedUrlParts(url) {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    const u = new URL(url.trim());
    return Boolean(u.username || u.password || u.search || u.hash);
  } catch {
    return true;
  }
}

export function formatRegistryUrlSummary(url) {
  if (typeof url !== 'string' || !url.trim()) return 'Default (GitHub)';
  return redactRegistryUrl(url);
}

/**
 * Validate a custom registry URL.
 * Empty input resets to null (built-in default). Non-empty input MUST be a strict https:// URL.
 *
 * @param {string} raw
 * @returns {{ ok: true, value: string | null } | { ok: false, error: string }}
 */
export function validateRegistryUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: 'URL must not contain whitespace or control characters.' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid URL format. Expected https://host/path/registry.json' };
  }
  if (parsed.protocol !== 'https:') {
    return {
      ok: false,
      error: `Only https:// URLs are allowed (${parsed.protocol} is rejected).`,
    };
  }
  if (!parsed.hostname) {
    return { ok: false, error: 'URL must include a valid hostname.' };
  }
  return { ok: true, value: parsed.toString() };
}

export function maskUrlInput(value) {
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(value)?.[0] || '';
  return scheme + '*'.repeat(value.length - scheme.length);
}

export function sanitizeEditableText(text) {
  return sanitizeText(text)
    .replace(/[\r\n\t]/g, '')
    .replace(/[\x00-\x1f\x7f]/g, '');
}

export function sanitizeSearchPaste(text) {
  return sanitizeText(String(text ?? '').replace(/[\r\n\t]+/g, ' '))
    .replace(/[\x00-\x1f\x7f]/g, '');
}
