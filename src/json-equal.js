/**
 * Return true when `val` is a plain JSON object (non-null, non-array, `Object.prototype` or `null` prototype).
 *
 * @param {unknown} val
 * @returns {val is Record<string, any>}
 */
export function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

/**
 * Deep equality of two parsed JSON values; object key order does not matter.
 *
 * @param {any} a
 * @param {any} b
 * @returns {boolean}
 */
export function jsonDeepEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keysA = Object.keys(a);
  return keysA.length === Object.keys(b).length && keysA.every((k) => Object.hasOwn(b, k) && jsonDeepEqual(a[k], b[k]));
}
