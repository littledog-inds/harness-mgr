// Backwards-compatible shim; canonical implementation lives in ./parsers/jsonc.js (#300).

export {
  stripJsoncComments,
  jsoncHasComments,
  parseJsoncSafe,
  parseJsonOrJsoncSafe,
  parseJsoncWithSpans,
  jsoncAstToPlain,
  parseUniqueJsoncWithSpans,
} from './parsers/jsonc.js';
