// Tiny sync/async generator drivers so one traversal or workflow implementation can run
// against either synchronous (`fs.*Sync`) or promise-based (`fs.promises.*`) I/O adapters.

/**
 * Drive a generator synchronously. Yielded values are passed directly back into
 * `gen.next(val)` so one generator implementation can execute sync I/O adapters.
 *
 * @template T
 * @param {Generator<any, T, any>} gen
 * @returns {T}
 */
export function runSync(gen) {
  let step = gen.next();
  while (!step.done) {
    step = gen.next(step.value);
  }
  return step.value;
}

/**
 * Drive a generator asynchronously. Each yielded value is awaited before being
 * passed back into `gen.next(val)`, and rejections are forwarded via `gen.throw(err)`
 * so `try/catch/finally` inside the generator works identically in sync and async modes.
 *
 * @template T
 * @param {Generator<any, T, any>} gen
 * @returns {Promise<T>}
 */
export async function runAsync(gen) {
  let step = gen.next();
  while (!step.done) {
    let val;
    try {
      val = await step.value;
    } catch (err) {
      step = gen.throw(err);
      continue;
    }
    step = gen.next(val);
  }
  return step.value;
}
