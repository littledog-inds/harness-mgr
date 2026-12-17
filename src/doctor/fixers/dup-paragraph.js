// Doctor fixers: I/O bundles for the duplicate-paragraph and finding fixers (logic in doctor-fix-dup-paragraph.js and ../fix-*.js).
// Split from src/doctor-fixers.js (#485). Zero runtime dependencies; shell: false everywhere.

import { parseJsoncWithSpans } from '../../parsers/jsonc.js';
import { planText } from '../fix-text.js';
import {
  MAX_FIX_TEXT_BYTES,
  buildRedactedUnifiedDiff,
  invokeBackupStrict,
  mergeExtraAllowedRoots,
  readFileSingleFd,
  verifyNoSymlinkedAncestors,
} from './shared.js';

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2: duplicate instruction paragraphs (#459, logic in doctor-fix-dup-paragraph.js)
// ═════════════════════════════════════════════════════════════════════════════

export const DUP_PARAGRAPH_IO = {
  readFileSingleFd,
  verifyNoSymlinkedAncestors,
  buildRedactedUnifiedDiff,
  invokeBackupStrict,
  mergeExtraAllowedRoots,
  maxBytes: MAX_FIX_TEXT_BYTES,
};

export const FINDING_IO = {
  ...DUP_PARAGRAPH_IO,
  parseJsoncWithSpans,
  planText: (item, opts, spec) => planText(item, opts, spec, DUP_PARAGRAPH_IO),
};
