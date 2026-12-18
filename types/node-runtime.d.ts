// Minimal ambient declarations for Node.js built-ins and globals so `tsc`
// can type-check JS/MJS modules via `jsconfig.typecheck.json` without adding
// `@types/node` or any `node_modules` directory to this zero-dependency repo.

declare var process: {
  argv: string[];
  env: Record<string, string | undefined>;
  platform: string;
  arch: string;
  execPath: string;
  pid: number;
  ppid: number;
  versions: Record<string, string | undefined>;
  version: string;
  exitCode?: number | string;
  stdin: any;
  stdout: any;
  stderr: any;
  cwd(): string;
  chdir(directory: string): void;
  exit(code?: number | string | null): never;
  on(event: string, listener: (...args: any[]) => void): any;
  once(event: string, listener: (...args: any[]) => void): any;
  off(event: string, listener: (...args: any[]) => void): any;
  removeListener(event: string, listener: (...args: any[]) => void): any;
  kill(pid: number, signal?: string | number): boolean;
  hrtime: {
    (time?: [number, number]): [number, number];
    bigint(): bigint;
  };
  nextTick(cb: (...args: any[]) => void, ...args: any[]): void;
  [key: string]: any;
};

interface Error {
  code?: string;
  errno?: number;
  syscall?: string;
  path?: string;
}

interface NodeBuffer extends Uint8Array {
  toString(encoding?: string, start?: number, end?: number): string;
  subarray(start?: number, end?: number): NodeBuffer;
  slice(start?: number, end?: number): NodeBuffer;
  copy(target: Uint8Array, targetStart?: number, sourceStart?: number, sourceEnd?: number): number;
  equals(otherBuffer: Uint8Array): boolean;
  swap16(): NodeBuffer;
  swap32(): NodeBuffer;
  readUInt8(offset?: number): number;
  readUInt16LE(offset?: number): number;
  readUInt16BE(offset?: number): number;
  readUInt32LE(offset?: number): number;
  readUInt32BE(offset?: number): number;
  readInt32LE(offset?: number): number;
  readInt32BE(offset?: number): number;
  readBigUInt64BE(offset?: number): bigint;
  readBigUInt64LE(offset?: number): bigint;
  indexOf(value: string | number | Uint8Array, byteOffset?: number, encoding?: string): number;
  includes(value: string | number | Uint8Array, byteOffset?: number, encoding?: string): boolean;
  [key: string]: any;
}

interface BufferConstructor {
  from(value: any, encodingOrOffset?: any, length?: number): NodeBuffer;
  alloc(size: number, fill?: any, encoding?: string): NodeBuffer;
  allocUnsafe(size: number): NodeBuffer;
  compare(a: Uint8Array, b: Uint8Array): number;
  concat(list: readonly (Uint8Array | NodeBuffer)[], totalLength?: number): NodeBuffer;
  isBuffer(obj: any): obj is NodeBuffer;
  byteLength(string: any, encoding?: string): number;
}
declare var Buffer: BufferConstructor;
type Buffer = NodeBuffer;

declare var console: {
  log(...data: any[]): void;
  info(...data: any[]): void;
  warn(...data: any[]): void;
  error(...data: any[]): void;
  debug(...data: any[]): void;
  dir(item?: any, options?: any): void;
  [key: string]: any;
};

declare function setTimeout(callback: (...args: any[]) => void, ms?: number, ...args: any[]): any;
declare function clearTimeout(timeoutId: any): void;
declare function setInterval(callback: (...args: any[]) => void, ms?: number, ...args: any[]): any;
declare function clearInterval(intervalId: any): void;
declare function setImmediate(callback: (...args: any[]) => void, ...args: any[]): any;
declare function clearImmediate(immediateId: any): void;
declare function fetch(input: any, init?: any): Promise<any>;
declare function structuredClone<T>(value: T, options?: any): T;

declare class URL {
  constructor(url: string | URL, base?: string | URL);
  href: string;
  origin: string;
  protocol: string;
  username: string;
  password: string;
  host: string;
  hostname: string;
  port: string;
  pathname: string;
  search: string;
  searchParams: URLSearchParams;
  hash: string;
  toString(): string;
  toJSON(): string;
}

declare class URLSearchParams {
  constructor(init?: any);
  append(name: string, value: string): void;
  delete(name: string, value?: string): void;
  get(name: string): string | null;
  getAll(name: string): string[];
  has(name: string, value?: string): boolean;
  set(name: string, value: string): void;
  sort(): void;
  toString(): string;
  [Symbol.iterator](): IterableIterator<[string, string]>;
}

declare class AbortSignal {
  readonly aborted: boolean;
  readonly reason: any;
  addEventListener(type: string, listener: (...args: any[]) => void, options?: any): void;
  removeEventListener(type: string, listener: (...args: any[]) => void, options?: any): void;
  throwIfAborted(): void;
  static abort(reason?: any): AbortSignal;
  static timeout(milliseconds: number): AbortSignal;
  static any(signals: Iterable<AbortSignal>): AbortSignal;
}

declare class AbortController {
  readonly signal: AbortSignal;
  abort(reason?: any): void;
}

declare class TextEncoder {
  readonly encoding: string;
  encode(input?: string): Uint8Array;
}

declare class TextDecoder {
  constructor(label?: string, options?: { fatal?: boolean; ignoreBOM?: boolean });
  readonly encoding: string;
  readonly fatal: boolean;
  readonly ignoreBOM: boolean;
  decode(input?: ArrayBufferView | ArrayBuffer | null, options?: { stream?: boolean }): string;
}

declare module 'node:async_hooks' {
  export class AsyncLocalStorage<T> {
    getStore(): T | undefined;
    run<R>(store: T, callback: () => R): R;
  }
}

declare module 'node:fs' {
  const fs: any;
  export default fs;
  export const constants: Record<string, number>;
  export const promises: any;
  export function existsSync(p: any): boolean;
  export function readFileSync(p: any, options?: any): any;
  export function writeFileSync(p: any, data: any, options?: any): void;
  export function readdirSync(p: any, options?: any): any[];
  export function statSync(p: any, options?: any): any;
  export function lstatSync(p: any, options?: any): any;
  export function fstatSync(fd: number, options?: any): any;
  export function mkdirSync(p: any, options?: any): any;
  export function rmSync(p: any, options?: any): void;
  export function unlinkSync(p: any): void;
  export function renameSync(oldPath: any, newPath: any): void;
  export function chmodSync(p: any, mode: number): void;
  export function openSync(p: any, flags: any, mode?: number): number;
  export function readSync(fd: number, buffer: any, offset: number, length: number, position: number | null): number;
  export function writeSync(fd: number, data: any, ...rest: any[]): number;
  export function closeSync(fd: number): void;
  export function accessSync(p: any, mode?: number): void;
  export const realpathSync: any;
  export function readlinkSync(p: any, options?: any): any;
}

declare module 'node:fs/promises' {
  const fsPromises: any;
  export default fsPromises;
  export const readFile: any;
  export const writeFile: any;
  export const stat: any;
  export const lstat: any;
  export const readdir: any;
  export const mkdir: any;
  export const rm: any;
  export const rename: any;
  export const realpath: any;
}

declare module 'node:path' {
  const pathMod: any;
  export default pathMod;
  export const sep: string;
  export const delimiter: string;
  export const posix: any;
  export const win32: any;
  export function join(...paths: string[]): string;
  export function resolve(...paths: string[]): string;
  export function relative(from: string, to: string): string;
  export function dirname(p: string): string;
  export function basename(p: string, suffix?: string): string;
  export function extname(p: string): string;
  export function normalize(p: string): string;
  export function isAbsolute(p: string): boolean;
  export function parse(p: string): { root: string; dir: string; base: string; ext: string; name: string };
}

declare module 'node:os' {
  const osMod: any;
  export default osMod;
  export function homedir(): string;
  export function tmpdir(): string;
  export function platform(): string;
  export function arch(): string;
  export function release(): string;
  export function type(): string;
  export function cpus(): any[];
  export function totalmem(): number;
  export function freemem(): number;
  export const EOL: string;
}

declare module 'node:child_process' {
  const cp: any;
  export default cp;
  export function spawn(command: string, args?: readonly string[], options?: any): any;
  export function spawnSync(command: string, args?: readonly string[], options?: any): any;
  export function execFile(file: string, args?: any, options?: any, callback?: any): any;
  export function execFileSync(file: string, args?: readonly string[], options?: any): any;
}

declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string;
  export function pathToFileURL(path: string): URL;
}

declare module 'node:timers/promises' {
  export function setTimeout(delay?: number, value?: undefined, options?: { signal?: AbortSignal; ref?: boolean }): Promise<void>;
}

declare module 'node:util' {
  export function isDeepStrictEqual(a: unknown, b: unknown): boolean;
  export function parseArgs(config?: any): any;
  export function stripVTControlCharacters(str: string): string;
  export function promisify(fn: any): any;
  export function inspect(object: any, options?: any): string;
}

declare module 'node:crypto' {
  const cryptoMod: any;
  export default cryptoMod;
  export function createHash(algorithm: string): any;
  export function randomBytes(size: number): Buffer;
  export function randomUUID(): string;
}

declare module 'node:readline' {
  const rl: any;
  export default rl;
  export interface Key {
    sequence?: string;
    name?: string;
    ctrl?: boolean;
    meta?: boolean;
    shift?: boolean;
    code?: string;
  }
  export function createInterface(options: any): any;
  export function emitKeypressEvents(stream: any, iface?: any): void;
}

declare module 'node:readline/promises' {
  const rlPromises: any;
  export default rlPromises;
  export function createInterface(options: any): any;
}

declare module 'node:worker_threads' {
  export class Worker {
    constructor(filename: string | URL, options?: any);
    on(event: string, listener: (...args: any[]) => void): this;
    once(event: string, listener: (...args: any[]) => void): this;
    off(event: string, listener: (...args: any[]) => void): this;
    postMessage(value: any): void;
    terminate(): Promise<number>;
  }
  export const parentPort: any;
  export const workerData: any;
  export const isMainThread: boolean;
}

declare module 'node:events' {
  export class EventEmitter {
    on(event: string, listener: (...args: any[]) => void): this;
    once(event: string, listener: (...args: any[]) => void): this;
    off(event: string, listener: (...args: any[]) => void): this;
    emit(event: string, ...args: any[]): boolean;
  }
  export function setMaxListeners(n?: number, ...eventTargets: any[]): void;
}

declare module 'node:http' {
  const http: any;
  export default http;
  export const createServer: any;
  export const request: any;
  export const get: any;
}

declare module 'node:https' {
  const https: any;
  export default https;
  export const request: any;
  export const get: any;
}

declare module 'node:test' {
  const testFn: any;
  export default testFn;
  export const describe: any;
  export const it: any;
  export const before: any;
  export const after: any;
  export const beforeEach: any;
  export const afterEach: any;
}

declare module 'node:assert/strict' {
  const assertStrict: any;
  export default assertStrict;
}

declare module 'node:stream' {
  const streamMod: any;
  export default streamMod;
  export const Readable: any;
  export const Writable: any;
  export const PassThrough: any;
}

declare module 'node:string_decoder' {
  export class StringDecoder {
    constructor(encoding?: string);
    write(buffer: Uint8Array): string;
    end(buffer?: Uint8Array): string;
  }
}

declare module 'node:tls' {
  const tls: any;
  export default tls;
}

declare module 'node:net' {
  const net: any;
  export default net;
}

declare module 'node:zlib' {
  const zlib: any;
  export default zlib;
}
