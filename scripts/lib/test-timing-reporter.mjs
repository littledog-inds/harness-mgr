// Zero-dependency node:test reporter emitting deterministic NDJSON timing events (#1137).
// Compatible with Node >= 20 ESM test runner (`--test-reporter=<fileURL>`).

/**
 * Stream node:test runner events as compact NDJSON records.
 *
 * @param {AsyncIterable<any>} source
 * @returns {AsyncGenerator<string, void, unknown>}
 */
export default async function* testTimingReporter(source) {
  for await (const event of source) {
    if (event.type === 'test:pass' || event.type === 'test:fail') {
      yield `${JSON.stringify({
        type: event.type,
        name: event.data?.name ?? '',
        file: event.data?.file ?? null,
        nesting: event.data?.nesting ?? 0,
        detailsType: event.data?.details?.type ?? null,
        durationMs: event.data?.details?.duration_ms ?? 0,
        skip: Boolean(event.data?.skip),
        todo: Boolean(event.data?.todo),
      })}\n`;
    } else if (event.type === 'test:summary') {
      yield `${JSON.stringify({
        type: 'test:summary',
        file: event.data?.file ?? null,
        durationMs: event.data?.duration_ms ?? 0,
        counts: event.data?.counts ?? null,
      })}\n`;
    }
  }
}
