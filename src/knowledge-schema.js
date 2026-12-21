import { sanitizeNpmPkgName } from './package-names.js';
import { knowledgeHttpsUrl } from './knowledge-url.js';
import { isPlainObject } from './json-equal.js';
import { validateInstallAction, VALID_PLATFORMS } from './registry.js';
import { compareSemver } from './versions.js';
import { isWindowsReservedDeviceName } from './win-device-names.js';

export const MAX_KNOWLEDGE_BYTES = 512 * 1024;
export const SUPPORTED_KNOWLEDGE_CAPABILITIES = new Set([
  'harnesses.overrides.v1', 'desktop.signatures.v1', 'doctor.advisories.v1',
  'doctor.env.v1', 'doctor.limits.v1', 'deprecations.v1', 'runtime.requirements.v1',
]);

const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
const control = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const roots = new Set(['$HOME', '$APPDATA', '$LOCALAPPDATA', '$PROGRAMFILES', '$XDG_CONFIG_HOME']);
const matches = (re) => (s) => typeof s === 'string' && re.test(s);
const text = (limit) => (s) => typeof s === 'string' && s.length <= limit && !!s.trim();
const list = (check, limit = 16) => (v) => Array.isArray(v) && v.length <= limit && v.every(check);
const id = matches(/^[a-z0-9][a-z0-9._-]{0,63}$/i);
const envName = matches(/^[A-Z][A-Z0-9_]{1,63}$/);
const platforms = (v) => list(p => VALID_PLATFORMS.includes(p), 4)(v) && v.length > 0;
const severity = (v) => ['info', 'warn', 'error'].includes(v);
function action(value) {
  const validated = validateInstallAction(value);
  return !!validated && validated.cmd === value.cmd && Object.keys(value).every(k => k === 'cmd' || k === 'args');
}

function semver(s) {
  if (!text(128)(s)) return false;
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+([\w.-]+))?$/.exec(s);
  if (!m || s.includes('_')) return false;
  const numeric = n => (n === '0' || !n.startsWith('0')) && Number.isSafeInteger(Number(n));
  return m.slice(1, 4).every(numeric) && !m[4]?.split('.').some(n => !n || (/^\d+$/.test(n) && !numeric(n)))
    && !m[5]?.split('.').includes('');
}

function pathTemplate(s) {
  if (!text(200)(s) || s.includes('..')) return false;
  const [root, ...parts] = s.split('/');
  return roots.has(root) && parts.length > 0 && parts.every(p =>
    /^[a-z0-9._+() -]+$/i.test(p) && !/[. ]$/.test(p) && !isWindowsReservedDeviceName(p));
}

// Check even fields unknown to this build before dropping them.
function safeTree(value, depth = 0) {
  if (depth > 24) return false;
  if (typeof value === 'string') return !control.test(value);
  if (Array.isArray(value)) return value.every(v => safeTree(v, depth + 1));
  if (!isPlainObject(value)) return value === null || typeof value === 'boolean' || Number.isFinite(value);
  if ('cmd' in value && !action(value)) return false;
  return Object.entries(value).every(([k, v]) =>
    !forbidden.has(k) && !control.test(k) && !/^(?:command|shell|script|exec|run)$/i.test(k)
    && (!/(?:url|homepage)$/i.test(k) || !!knowledgeHttpsUrl(v))
    && safeTree(v, depth + 1));
}

function versionExpression(value) {
  return text(80)(value) && (value === '*' || value.trim().split(/\s+/).every(term =>
    semver(term.replace(/^(?:>=|<=|>|<|=)?v?/, ''))));
}

const versionFields = {
  version: semver, range: versionExpression, versions: list(semver), minVersion: semver, maxVersion: semver,
  versionRange: v => versionExpression(v) || (isPlainObject(v) && Object.keys(v).length > 0 &&
    Object.entries(v).every(([k, value]) => ['min', 'max'].includes(k) && semver(value))),
};
const brokenFields = {
  reason: text(240), platforms, fixedIn: semver, docsUrl: knowledgeHttpsUrl,
  ...versionFields,
};
const broken = v => isPlainObject(v) && text(240)(v.reason)
  && Object.entries(v).every(([k, val]) => Object.hasOwn(brokenFields, k) && brokenFields[k](val));
const npmPackage = pkg => sanitizeNpmPkgName(pkg) === pkg && action({ cmd: 'npm', args: ['install', '-g', pkg] });
const brew = (cask) => pkg => action({ cmd: 'brew', args: cask ? ['install', '--cask', pkg] : ['install', pkg] });
const harness = v => v === '*' || id(v);

// Identity and gate fields are never patchable. Use the same validators for base and override values.
const sections = {
  harnesses: {
    npmPackages: list(npmPackage), brewCask: brew(true), brewFormula: brew(false),
    wingetId: pkg => action({ cmd: 'winget', args: ['install', '--id', pkg, '-e'] }),
    githubRepo: matches(/^[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99}$/i),
    homepage: knowledgeHttpsUrl, knownBrokenVersions: list(broken, 128),
    install: action, defaultInstall: action, installWin: action, installMac: action, installLinux: action, installUnix: action,
  },
  desktopApps: {
    harnessId: v => v === null || id(v), appxNames: list(text(120)), processNames: list(text(80)),
    // MSIX package identity name and 13-character publisher ID, without wildcards or paths.
    appxFamilyName: matches(/^[a-z0-9.-]{3,50}_[a-z0-9]{13}$/i),
    sharedAppx: v => isPlainObject(v) && ['name', 'exeName', 'displayName'].every(k =>
      text(120)(v[k]) && /^[a-z0-9][a-z0-9. +_()-]*$/i.test(v[k])) && /[.]exe$/i.test(v.exeName),
    macAppNames: list(matches(/^[a-z0-9][a-z0-9 ._+-]{0,62}\.app$/i)),
    macBundleIds: list(matches(/^[a-z0-9][a-z0-9._*-]{1,127}$/i)), relativeExePaths: list(pathTemplate),
  },
  'doctor.advisories': {
    ...versionFields, title: text(160), remediation: text(360), severity, docsUrl: knowledgeHttpsUrl, platforms, harnessId: harness,
  },
  'doctor.authEnvVars': { label: text(80), harnessId: id },
  'doctor.providerOverrideEnvVars': { label: text(80), kind: id, harnessIds: list(id), severity },
  'doctor.limits': { harnessId: harness, metric: id, warnThreshold: n => Number.isFinite(n) && n > 0 },
  'doctor.deprecatedConfigKeys': {
    harnessId: id, keyPath: s => matches(/^[a-z0-9_.-]{1,128}$/i)(s) && !s.split('.').some(k => forbidden.has(k)),
    replacement: text(160), docsUrl: knowledgeHttpsUrl,
  },
  deprecations: { message: text(280), docsUrl: knowledgeHttpsUrl, severity, targetId: id, targetKind: id,
    sunsetAt: text(48), sunsetDate: text(48), replacement: text(160), replacementId: id, platforms },
  runtimeRequirements: { targetId: id, runtime: id, minVersion: semver, platforms },
};
const required = {
  'doctor.advisories': ['title', 'remediation'], 'doctor.authEnvVars': ['label', 'harnessId'],
  'doctor.providerOverrideEnvVars': ['label'], 'doctor.limits': ['warnThreshold'],
  'doctor.deprecatedConfigKeys': ['harnessId', 'keyPath'], deprecations: ['message'], runtimeRequirements: ['minVersion'],
};

function check(valid) {
  if (!valid) throw new Error('Invalid knowledge pack');
}

function range(min, max) {
  check((min == null || semver(min)) && (max == null || semver(max)));
  check(!min || !max || compareSemver(min, max) === -1);
}

function gates(row) {
  const { hmVersion, requiresCapabilities } = row;
  if (hmVersion !== undefined) {
    check(isPlainObject(hmVersion) && Object.keys(hmVersion).every(k => k === 'min' || k === 'max'));
    range(hmVersion.min, hmVersion.max);
  }
  if (requiresCapabilities !== undefined) check(list(matches(/^[a-z][a-z0-9_.-]{0,63}$/))(requiresCapabilities));
  return { ...(hmVersion && { hmVersion }), ...(requiresCapabilities && { requiresCapabilities }) };
}

function fields(section, obj) {
  check(isPlainObject(obj));
  const result = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!Object.hasOwn(sections[section], key)) continue;
    check(sections[section][key](value));
    result[key] = value;
  }
  return result;
}

function validatedRows(section, rows) {
  check(Array.isArray(rows));
  const seen = new Set();
  const key = section.endsWith('EnvVars') ? 'name' : 'id';
  return rows.map(row => {
    check(isPlainObject(row) && (key === 'id' ? id : envName)(row[key]) && !seen.has(row[key]));
    seen.add(row[key]);
    check((required[section] || []).every(k => Object.hasOwn(row, k)));
    const overrides = row.versionOverrides === undefined ? [] : row.versionOverrides;
    check(Array.isArray(overrides));
    return {
      [key]: row[key], ...fields(section, row), ...gates(row),
      versionOverrides: overrides.map(o => {
        check(isPlainObject(o));
        return { ...gates(o), patch: fields(section, o.patch) };
      }),
    };
  });
}

function mapSections(pack, transform) {
  const { schemaVersion, dataVersion, updatedAt, minHmVersion, maxHmVersion } = pack;
  const result = { schemaVersion, dataVersion, updatedAt, minHmVersion: minHmVersion ?? null, maxHmVersion: maxHmVersion ?? null, doctor: {} };
  for (const section of Object.keys(sections)) {
    const [, nested] = section.split('.');
    if (nested) result.doctor[nested] = transform(section, pack.doctor[nested]);
    else result[section] = transform(section, pack[section]);
  }
  return result;
}

/** Return allowlisted declarative data, or null on any invalid field, including inactive patches.
 * @feature network
 * @boundary Reject unsafe knowledge fields before caching or applying version overrides.
 */
export function validateKnowledgePack(raw) {
  try {
    check(isPlainObject(raw) && raw.schemaVersion === 1 && isPlainObject(raw.doctor));
    check(safeTree(raw) && Buffer.byteLength(JSON.stringify(raw)) <= MAX_KNOWLEDGE_BYTES);
    check(text(64)(raw.dataVersion) && matches(/^\d{4}\.\d{2}\.\d{2}(?:\.\d+)?$/)(raw.dataVersion));
    const day = raw.dataVersion.slice(0, 10).replaceAll('.', '-');
    check(new Date(day).toISOString().slice(0, 10) === day);
    check(matches(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/)(raw.updatedAt));
    check(new Date(raw.updatedAt).toISOString().slice(0, 19) === raw.updatedAt.slice(0, 19));
    range(raw.minHmVersion, raw.maxHmVersion);
    return mapSections(raw, validatedRows);
  } catch {
    return null;
  }
}

export function compatible(pack, version) {
  return !!pack && semver(version) && (!pack.minHmVersion || compareSemver(version, pack.minHmVersion) >= 0)
    && (!pack.maxHmVersion || compareSemver(version, pack.maxHmVersion) < 0);
}

/** Resolve only validated rows. A build older than its bundled envelope activates no entries. */
export function resolveValidated(pack, version, capabilities) {
  const supported = compatible(pack, version);
  const counts = () => ({ active: 0, skippedByVersion: 0, skippedByCapability: 0 });
  const stats = counts();
  const sections = {};
  function skip(row) {
    if (!supported || !compatible({ minHmVersion: row.hmVersion?.min, maxHmVersion: row.hmVersion?.max }, version))
      return 'skippedByVersion';
    return row.requiresCapabilities?.some(c => !capabilities.has(c)) ? 'skippedByCapability' : null;
  }
  const resolved = mapSections(pack, (section, rows) => {
    const count = sections[section] = counts();
    const active = [];
    for (const row of rows) {
      const reason = skip(row);
      count[reason || 'active']++;
      stats[reason || 'active']++;
      if (reason) continue;
      const { hmVersion: _range, requiresCapabilities: _caps, versionOverrides, ...entry } = row;
      for (const override of versionOverrides) if (!skip(override)) Object.assign(entry, override.patch);
      active.push(entry);
    }
    return active;
  });
  return { resolved, stats, sections };
}
