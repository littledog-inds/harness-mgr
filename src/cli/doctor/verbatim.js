import { asciiVerbatimData } from '../../ansi.js';
import { cleanSingleLine } from '../shared.js';

/**
 * A Doctor item's detail prose with its data kept verbatim under `--ascii`: `code spans`
 * (commands to copy) and the item's own path (#331).
 * @param {{ detail?: unknown, path?: unknown } | null | undefined} it
 * @returns {string}
 */
export function detailVerbatim(it) {
  return asciiVerbatimData(cleanSingleLine(it?.detail || ''), [cleanSingleLine(it?.path || '')]);
}

/**
 * A fix result or planning-error line with the record's own paths kept verbatim under `--ascii`
 * (#331).
 * @param {unknown} text
 * @param {any} record
 * @returns {string}
 */
export function recordTextVerbatim(text, record) {
  return asciiVerbatimData(
    cleanSingleLine(text),
    [record?.targetPath, record?.backupPath, record?.manifestPath, record?.path].map((v) =>
      typeof v === 'string' ? cleanSingleLine(v) : ''
    )
  );
}

/**
 * A fix-plan summary or preview line with the plan's paths and removal command kept verbatim
 * under `--ascii`: the confirmation must name the real target (#331).
 * @param {unknown} text
 * @param {any} plan
 * @returns {string}
 */
export function planTextVerbatim(text, plan) {
  const item = plan?.item;
  return asciiVerbatimData(
    cleanSingleLine(text),
    [
      plan?.targetPath,
      plan?.filePath,
      item?.path,
      item?.harness?.activePath,
      item?.duplicate?.path,
      item?.duplicate?.removeAction?.label,
    ].map((v) => (typeof v === 'string' ? cleanSingleLine(v) : ''))
  );
}
