import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { resolveAuthoritativeWindowsSystemRoot } from '../platform.js';
import { redactSensitiveOutput } from '../redaction.js';
import {
  AUTH_DIR_SEGMENTS,
  EPHEMERAL_CACHE_BASENAMES,
  EXCLUDED_DIR_SEGMENTS,
  PORTABLE_DIR_SPECS,
  PORTABLE_FILE_SPECS,
  SQLITE_OR_HISTORY_BASENAMES,
} from '../backup-policy.js';
import {
  MAX_DIR_DEPTH,
  MAX_DIR_ENTRIES,
  MAX_DOTFILE_BYTES,
  SCRIPT_LIKE_EXT_RE,
  WSL_PROBE_STATUSES,
  WSL_PROBE_STDOUT_BYTES,
  WSL_PROBE_TOTAL_BYTES,
} from './constants.js';
import { execCapture } from './deps.js';
import {
  isExcludedDotfilePath,
  isSafeRelativePath,
  sha256Hex,
} from './paths.js';
import { redactDotfileContent } from './redact.js';

// Basenames the WSL probe never reads; with the patterns in the probe script they mirror the host
// rules (`isProtectedAuthFile`, `isProtectedBackupAuthPath`, `classifyDotfilePathExclusion`), so a
// protected file's content never leaves the distro.
const WSL_PROBE_PROTECTED_BASENAMES = new Set([
  'hosts.yml',
  'authorized_keys',
  'known_hosts',
  'secring.gpg',
  'pubring.kbx',
  'trustdb.gpg',
  'hm-dotfiles.json',
  ...SQLITE_OR_HISTORY_BASENAMES,
  ...EPHEMERAL_CACHE_BASENAMES,
]);
const WSL_PROBE_EXCLUDED_REL_DIRS = ['.claude/skills/synced'];

const WSL_EXE_UNRESOLVED = 'Unable to resolve wsl.exe under the authoritative Windows system root.';

/**
 * Absolute path of `wsl.exe` under the authoritative Windows system root (NT kernel `\\SystemRoot`,
 * independent of `PATH`, the working directory and `SystemRoot`/`windir` env vars). `wsl.exe` is never
 * spawned by bare name: a `wsl.exe` planted earlier on the search path would receive dotfile contents.
 *
 * @param {{ systemRootFs?: any }} [opts] `systemRootFs` replaces `fs` for the lookup (tests).
 * @returns {string | null} `null` when the root or the binary cannot be resolved (callers fail closed).
 */
export function resolveWslExePath(opts = {}) {
  const fsOps = opts.systemRootFs || fs;
  const root = resolveAuthoritativeWindowsSystemRoot(opts.systemRootFs ? { fs: opts.systemRootFs } : {});
  if (!root) return null;
  // `Sysnative` is how a 32-bit process reaches the 64-bit `System32`, where `wsl.exe` lives.
  for (const dir of ['System32', 'Sysnative']) {
    const candidate = `${root}\\${dir}\\wsl.exe`;
    try {
      if (fsOps.statSync(candidate).isFile()) return candidate;
    } catch {
      // Absent (`Sysnative` does not exist for a 64-bit process) or unreadable: try the next
      // candidate. Callers fail closed with WSL_EXE_UNRESOLVED when none resolves; nothing is spawned.
    }
  }
  return null;
}

/**
 * List WSL distributions and their state WITHOUT starting stopped distros (`wsl.exe --list --verbose`
 * through the resolved absolute path, `shell: false`).
 *
 * @param {{ signal?: AbortSignal | null, wslExec?: Function, systemRootFs?: any }} [opts]
 * @returns {Promise<{ available: boolean, error: string | null, distros: Array<{ name: string, state: string, version: string, isDefault: boolean, running: boolean }> }>}
 * @feature wsl-probe
 * @boundary Runs the resolved wsl.exe --list --verbose without starting stopped distros.
 */
export async function listWslDistrosResolved(opts = {}) {
  const wslExe = resolveWslExePath(opts);
  if (!wslExe) return { available: false, error: WSL_EXE_UNRESOLVED, distros: [] };
  const runner = typeof opts.wslExec === 'function' ? opts.wslExec : execCapture;
  const res = await runner(wslExe, ['--list', '--verbose'], {
    timeoutMs: 4000,
    encoding: 'utf16le',
    signal: opts.signal || null,
  });
  if (!res || res.code !== 0) {
    return { available: false, error: cleanWslError(res?.stderr || res?.stdout || res?.error || 'WSL unavailable'), distros: [] };
  }
  /** @param {unknown} stdout @returns {string[]} */
  const toLines = (stdout) =>
    String(stdout || '')
      .replace(/^\uFEFF/, '')
      .replace(/\0/g, '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  // The STATE column of `--list --verbose` is localized. `--list --running --quiet` prints only
  // the names of running distros (and still starts none), so it decides `running` on every display
  // language. When it fails (older WSL, or no running distro) the English state label is the fallback.
  const runningRes = await runner(wslExe, ['--list', '--running', '--quiet'], {
    timeoutMs: 4000,
    encoding: 'utf16le',
    signal: opts.signal || null,
  });
  const runningNames = runningRes && runningRes.code === 0 ? new Set(toLines(runningRes.stdout).map((n) => n.toLowerCase())) : null;
  const distros = [];
  for (const line of toLines(res.stdout).slice(1)) {
    const parts = line.replace(/^\*\s*/, '').trim().split(/\s{2,}/);
    if (parts.length >= 3) {
      const name = parts[0].trim();
      const state = parts[1].trim();
      distros.push({
        name,
        state,
        version: parts[2].trim(),
        isDefault: line.startsWith('*'),
        running: runningNames ? runningNames.has(name.toLowerCase()) : state.toLowerCase() === 'running',
      });
    }
  }
  return { available: true, error: null, distros };
}

/** @param {string} text @returns {string} */
function shellSingleQuote(text) {
  return `'${String(text).replace(/'/g, `'\\''`)}'`;
}

// Fixed read-only probe. `__SPECS__`, `__DIRS__`, `__SKIPDIRS__`, `__MAX__`, `__TOTAL__`, `__DEPTH__` and
// `__ENTRIES__` are replaced with JSON/number literals. It never follows a symlinked leaf or a redirected
// parent and reports one explicit status per path. Each file is opened once without following links;
// its type, size and bytes come from that descriptor, and at most the remaining byte budget is read. Allowlisted directories (`__DIRS__`: hooks, skills,
// themes, ...) are walked without following symlinks; each regular file is reported under
// `<repoKey>/<relative path>`, and `dirs[repoKey]` says whether that walk was complete (`ok`/`missing`).
// The probe frames its JSON so text a login profile prints on stdout (a banner) is not parsed.
const WSL_PROBE_BEGIN = '<<<HM_DOTFILES_PROBE_BEGIN>>>';
const WSL_PROBE_END = '<<<HM_DOTFILES_PROBE_END>>>';
const WSL_PROBE_SCRIPT_TEMPLATE = String.raw`
const fs=require("fs"),path=require("path"),os=require("os"),crypto=require("crypto");
const specs=__SPECS__,dirSpecs=__DIRS__,skipDirs=new Set(__SKIPDIRS__),skipRelDirs=new Set(__SKIPRELDIRS__);
const skipNames=new Set(__SKIPNAMES__);
const skipRes=[/^\.env(\..*)?$/i,/^\.(netrc|npmrc|pypirc)$/i,/^id_(rsa|ed25519|ecdsa|dsa)/i,
/\.(key|pem|p12|pfx|jks|keystore|kdbx|gpg|asc|pgp|ppk)$/i,
/(^|[\W_])(auth|oauth|cred(ential)?s?|tokens?|secrets?|api[-_]?keys?|private[-_]?keys?|passwd|password)($|[\W_])/i,
/(^|[\W_])keys?(\.(json|jsonc|yaml|yml|toml|ini|conf|cfg|txt|env))?$/i,
/\.(sqlite|sqlite3|sqlite-wal|sqlite-shm|db|db-wal|db-shm|ldb|vscdb|log|jsonl)$/i];
const skipFile={test:(n)=>skipNames.has(n.toLowerCase())||skipRes.some((re)=>re.test(n))};
let home=os.homedir();
try{home=fs.realpathSync(home);}catch(_){}
const out={home,files:{},statuses:{},dirs:{}};
let total=0;
const openFlags=fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0)|(fs.constants.O_NONBLOCK||0);
const readOne=(key,rel,p)=>{
  let status="unreadable",fd=null;
  try{
    fd=fs.openSync(p,openFlags);
    const st=fs.fstatSync(fd);
    const budget=Math.min(__MAX__,__TOTAL__-total);
    if(!st.isFile())status="unreadable";
    else if(fs.realpathSync(path.dirname(p))!==path.dirname(p))status="symlink";
    else if(st.size>budget)status="oversized";
    else{
      const buf=Buffer.allocUnsafe(Math.min(budget,st.size)+1);
      let n=0;
      for(;n<buf.length;){const r=fs.readSync(fd,buf,n,buf.length-n,null);if(r<=0)break;n+=r;}
      if(n>budget)status="oversized";
      else if(n>st.size)status="unreadable";
      else if(buf.subarray(0,Math.min(n,8192)).includes(0))status="binary";
      else{
        const data=buf.subarray(0,n);
        total+=n;
        status="ok";
        out.files[key]={wslRel:rel,sha256:crypto.createHash("sha256").update(data).digest("hex"),b64:data.toString("base64")};
      }
    }
  }catch(e){
    const code=e&&e.code;
    status=code==="ENOENT"?"missing":(code==="ELOOP"||code==="EMLINK")?"symlink":"unreadable";
  }finally{
    if(fd!==null){try{fs.closeSync(fd);}catch(_){}}
  }
  out.statuses[key]=status;
};
for(const s of specs)readOne(s.repoKey,s.wslRel,path.join(home,...s.wslRel.split("/")));
for(const d of dirSpecs){
  const root=path.join(home,...d.wslRel.split("/"));
  let dirStatus="ok";
  try{
    const lst=fs.lstatSync(root);
    if(lst.isSymbolicLink()||fs.realpathSync(root)!==root)dirStatus="symlink";
    else if(!lst.isDirectory())dirStatus="unreadable";
  }catch(e){
    dirStatus=e&&e.code==="ENOENT"?"missing":"unreadable";
  }
  if(dirStatus==="ok"){
    let seen=0;
    const stack=[{abs:root,rel:"",depth:0}];
    while(stack.length){
      const cur=stack.pop();
      let names;
      try{names=fs.readdirSync(cur.abs).sort();}catch(_){dirStatus="unreadable";break;}
      for(const name of names){
        seen+=1;
        if(seen>__ENTRIES__){dirStatus="truncated";break;}
        const rel=cur.rel?cur.rel+"/"+name:name;
        const key=d.repoKey+"/"+rel;
        const abs=path.join(cur.abs,name);
        if(name.includes("\\")){out.statuses[key]="unreadable";continue;}
        let lst;
        try{lst=fs.lstatSync(abs);}catch(_){out.statuses[key]="unreadable";continue;}
        if(lst.isSymbolicLink())out.statuses[key]="symlink";
        else if(lst.isDirectory()){
          const wslRelDir=(d.wslRel+"/"+rel).toLowerCase();
          if(skipDirs.has(name.toLowerCase())||skipRelDirs.has(wslRelDir)||cur.depth+1>__DEPTH__)out.statuses[key]="unreadable";
          else stack.push({abs,rel,depth:cur.depth+1});
        }
        else if(!lst.isFile()||skipFile.test(name))out.statuses[key]="unreadable";
        else readOne(key,d.wslRel+"/"+rel,abs);
      }
      if(dirStatus!=="ok")break;
    }
  }
  out.dirs[d.repoKey]=dirStatus;
}
process.stdout.write("\n__BEGIN__"+JSON.stringify(out)+"__END__\n");
`;

// Fixed writer. The request ({ rel, action, b64, expectSha, stamp, exec }) arrives as JSON on stdin, never in argv.
// It refuses symlinked/redirected parents and leaves. Order of an update:
//   1. stage the replacement in an exclusive temp sibling;
//   2. move the existing file aside (rename), so the file that is checked is the file that was displaced;
//   3. stop and put it back unless it is a regular file whose hash is the probed one (`expectSha`, required);
//   4. write its bytes to a NEW, exclusively created in-distro backup file (an independent copy, never a
//      hard link: a process that still has the original open cannot change the backup) under backup
//      directories that are created one component at a time, never through a symlink, and check the copy's hash;
//   5. link() the staged file into place, which never clobbers a file that appeared meanwhile.
// A create is step 1 followed by step 5.
const WSL_WRITER_SCRIPT = String.raw`
const fs=require("fs"),path=require("path"),os=require("os"),crypto=require("crypto");
const done=(o)=>{process.stdout.write(JSON.stringify(o));process.exit(o.ok?0:1);};
const sha=(b)=>crypto.createHash("sha256").update(b).digest("hex");
let raw="";
process.stdin.setEncoding("utf8");
process.stdin.on("data",(d)=>{raw+=d;});
process.stdin.on("end",()=>{
  let tmp=null,held=null,dst=null;
  const dropTmp=()=>{if(tmp){try{fs.unlinkSync(tmp);}catch(_){/* best-effort temp cleanup */}tmp=null;}};
  const putBack=(error)=>{
    dropTmp();
    if(!held)return done({ok:false,error});
    try{fs.linkSync(held,dst);}
    catch(_){
      try{fs.copyFileSync(held,dst,fs.constants.COPYFILE_EXCL);}
      catch(_2){return done({ok:false,error:error+"; original-preserved-at "+held});}
    }
    try{fs.unlinkSync(held);}catch(e){if(!e||(e.code!=="ENOENT"&&e.code!=="ENOTDIR"))error+="; aside-copy-left-at "+held+" ("+String((e&&e.code)||(e&&e.message)||e)+")";}
    done({ok:false,error});
  };
  try{
    const req=JSON.parse(raw);
    const segs=String(req.rel||"").split("/");
    if(segs.some((s)=>!s||s==="."||s===".."||/[\\\0]/.test(s)))return done({ok:false,error:"unsafe-path"});
    const home=fs.realpathSync(os.homedir());
    let dir=home;
    for(const seg of segs.slice(0,-1)){
      dir=path.join(dir,seg);
      let st=null;
      try{st=fs.lstatSync(dir);}catch(e){if(e.code!=="ENOENT")throw e;}
      if(!st){fs.mkdirSync(dir,{mode:0o700});continue;}
      if(st.isSymbolicLink()||!st.isDirectory())return done({ok:false,error:"symlink-or-non-directory-parent"});
    }
    if(fs.realpathSync(dir)!==dir)return done({ok:false,error:"redirected-parent"});
    dst=path.join(dir,segs[segs.length-1]);
    let cur=null;
    try{cur=fs.lstatSync(dst);}catch(e){if(e.code!=="ENOENT")throw e;}
    if(cur&&(cur.isSymbolicLink()||!cur.isFile()))return done({ok:false,error:"symlink-or-non-regular-destination"});
    if(req.action==="create"&&cur)return done({ok:false,error:"destination-exists"});
    if(req.action!=="create"&&!cur)return done({ok:false,error:"destination-missing"});
    if(cur&&!req.expectSha)return done({ok:false,error:"missing-expected-hash"});
    const buf=Buffer.from(String(req.b64||""),"base64");
    const rand=process.pid+"."+crypto.randomBytes(6).toString("hex");
    tmp=path.join(dir,".hm-dotfiles."+rand+".tmp");
    const fd=fs.openSync(tmp,"wx",cur?(cur.mode&0o777):(req.exec?0o700:0o600));
    try{let off=0;while(off<buf.length)off+=fs.writeSync(fd,buf,off);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    let backupPath=null;
    if(cur){
      const aside=path.join(dir,".hm-dotfiles."+rand+".orig");
      fs.renameSync(dst,aside);
      held=aside;
      const st=fs.lstatSync(aside);
      if(st.isSymbolicLink()||!st.isFile())return putBack("changed-since-probe");
      const orig=fs.readFileSync(aside);
      if(sha(orig)!==req.expectSha)return putBack("changed-since-probe");
      const stamp=String(req.stamp||Date.now()).replace(/[^0-9A-Za-z_-]/g,"")||"backup";
      let bdir=home;
      for(const seg of [".local","state","harness-mgr","dotfiles-wsl-backups",stamp,...segs.slice(0,-1)]){
        bdir=path.join(bdir,seg);
        let bst=null;
        try{bst=fs.lstatSync(bdir);}catch(e){if(e.code!=="ENOENT")throw e;}
        if(!bst){fs.mkdirSync(bdir,{mode:0o700});continue;}
        if(bst.isSymbolicLink()||!bst.isDirectory())return putBack("redirected-backup-dir");
      }
      if(fs.realpathSync(bdir)!==bdir)return putBack("redirected-backup-dir");
      backupPath=path.join(bdir,segs[segs.length-1]);
      let bfd;
      try{bfd=fs.openSync(backupPath,"wx",0o600);}
      catch(e){return putBack(e.code==="EEXIST"?"backup-exists":String(e.code||e.message));}
      try{let off=0;while(off<orig.length)off+=fs.writeSync(bfd,orig,off);fs.fsyncSync(bfd);}finally{fs.closeSync(bfd);}
      if(sha(fs.readFileSync(backupPath))!==req.expectSha||sha(fs.readFileSync(aside))!==req.expectSha){
        try{fs.unlinkSync(backupPath);}catch(_){/* best-effort cleanup of mismatched backup */}
        return putBack("changed-during-backup");
      }
    }
    try{fs.linkSync(tmp,dst);}catch(e){return putBack(e.code==="EEXIST"?"destination-recreated":String(e.code||e.message));}
    dropTmp();
    let warning=null,asidePath=null,asideError=null;
    if(held){try{fs.unlinkSync(held);}catch(e){if(!e||(e.code!=="ENOENT"&&e.code!=="ENOTDIR")){asidePath=held;asideError=String((e&&e.code)||(e&&e.message)||e);warning="The replaced original could not be removed and is kept at "+held+" ("+asideError+").";}}held=null;}
    done(warning?{ok:true,backupPath,warning,asidePath,asideError}:{ok:true,backupPath});
  }catch(e){
    putBack(String((e&&e.code)||(e&&e.message)||e));
  }
});
`;

/**
 * Build a read-only Linux probe command that inspects ONLY allowlisted non-secret dotfiles under
 * `$HOME` inside a WSL distro: the `PORTABLE_FILE_SPECS` files and every file below the
 * `PORTABLE_DIR_SPECS` directories (hooks, skills, themes, ...). It prints JSON
 * `{ home, files, statuses, dirs }`: one explicit status per path (`missing`, `ok`, `oversized`,
 * `binary`, `unreadable`, `symlink`), one walk status per directory, and base64 content for `ok`
 * files, bounded per file (`MAX_DOTFILE_BYTES`) and in total (`WSL_PROBE_TOTAL_BYTES`).
 *
 * @returns {string}
 */
export function buildWslDotfilesProbeScript() {
  /** @param {{ repoRel: string, wslRel: string | null, category: string }} s */
  const toProbeSpec = (s) => ({ repoKey: s.repoRel, wslRel: s.wslRel, category: s.category });
  const allowlistedFiles = PORTABLE_FILE_SPECS.filter((s) => Boolean(s.wslRel)).map(toProbeSpec);
  const allowlistedDirs = PORTABLE_DIR_SPECS.filter((s) => Boolean(s.wslRel)).map(toProbeSpec);
  const script = WSL_PROBE_SCRIPT_TEMPLATE.replace('__SPECS__', () => JSON.stringify(allowlistedFiles))
    .replace('__DIRS__', () => JSON.stringify(allowlistedDirs))
    .replace('__SKIPDIRS__', () => JSON.stringify([...new Set([...EXCLUDED_DIR_SEGMENTS, ...AUTH_DIR_SEGMENTS])]))
    .replace('__SKIPRELDIRS__', () => JSON.stringify(WSL_PROBE_EXCLUDED_REL_DIRS))
    .replace('__SKIPNAMES__', () => JSON.stringify([...WSL_PROBE_PROTECTED_BASENAMES]))
    .replace('__BEGIN__', WSL_PROBE_BEGIN)
    .replace('__END__', WSL_PROBE_END)
    .replace(/__MAX__/g, String(MAX_DOTFILE_BYTES))
    .replace(/__TOTAL__/g, String(WSL_PROBE_TOTAL_BYTES))
    .replace(/__DEPTH__/g, String(MAX_DIR_DEPTH))
    .replace(/__ENTRIES__/g, String(MAX_DIR_ENTRIES));
  return `node -e ${shellSingleQuote(script)}`;
}

/**
 * Build the fixed WSL writer command. It carries no path and no content: both arrive on stdin.
 *
 * @returns {string}
 */
export function buildWslDotfilesWriterScript() {
  return `node -e ${shellSingleQuote(WSL_WRITER_SCRIPT)}`;
}

/**
 * Spawn a command (`shell: false`) and stream `input` to its stdin, with bounded output, timeout and abort.
 *
 * @param {string} cmd
 * @param {string[]} args
 * @param {string} input
 * @param {{ timeoutMs?: number, signal?: AbortSignal | null }} [opts]
 * @returns {Promise<{ code: number, stdout: string, stderr: string, error: string | null }>}
 * @feature subprocess
 * @boundary Spawns a command with shell: false, streams input over stdin, and enforces output, timeout, and abort limits.
 */
function execWithStdin(cmd, args, input, opts = {}) {
  return new Promise((resolve) => {
    const signal = opts.signal || null;
    if (signal?.aborted) {
      resolve({ code: -1, stdout: '', stderr: '', error: 'aborted' });
      return;
    }
    /** @type {any[]} */
    const outChunks = [];
    /** @type {any[]} */
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let settled = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;
    /** @type {any} */
    let child = null;

    /** @param {{ code: number, stdout: string, stderr: string, error: string | null }} result */
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve(result);
    };
    const kill = () => {
      try {
        child?.kill();
      } catch {
        // best-effort: the child already exited; the abort/timeout result is reported either way
      }
    };
    function onAbort() {
      kill();
      finish({ code: -1, stdout: '', stderr: '', error: 'aborted' });
    }

    try {
      child = spawn(cmd, args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      finish({ code: -1, stdout: '', stderr: '', error: err?.message || String(err) });
      return;
    }
    timer = setTimeout(() => {
      kill();
      finish({ code: -1, stdout: '', stderr: '', error: 'timed out' });
    }, opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 15_000);
    signal?.addEventListener?.('abort', onAbort, { once: true });

    child.stdout?.on('data', (/** @type {Buffer} */ d) => {
      if (outLen < 65536) outChunks.push(d);
      outLen += d.length;
    });
    child.stderr?.on('data', (/** @type {Buffer} */ d) => {
      if (errLen < 65536) errChunks.push(d);
      errLen += d.length;
    });
    child.on('error', (err) => finish({ code: -1, stdout: '', stderr: '', error: err?.message || String(err) }));
    child.on('close', (code) =>
      finish({
        code: typeof code === 'number' ? code : -1,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        error: null,
      })
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

/**
 * Write one file inside a WSL distro through the fixed stdin-fed writer (resolved absolute `wsl.exe`, `shell: false`).
 *
 * @param {string} distroName
 * @param {{ rel: string, action: 'create' | 'update', content: string, expectSha: string | null, stamp: string }} request
 * @param {{ signal?: AbortSignal | null, wslExecWithStdin?: Function, systemRootFs?: any }} [opts]
 * @returns {Promise<{ ok: boolean, backupPath: string | null, warning?: string, asidePath?: string, error?: string }>}
 */
export async function writeWslDotfile(distroName, request, opts = {}) {
  const runner = typeof opts.wslExecWithStdin === 'function' ? opts.wslExecWithStdin : execWithStdin;
  const wslExe = resolveWslExePath(opts);
  if (!wslExe) return { ok: false, backupPath: null, error: WSL_EXE_UNRESOLVED };
  const payload = JSON.stringify({
    rel: request.rel,
    action: request.action,
    b64: Buffer.from(request.content, 'utf8').toString('base64'),
    expectSha: request.expectSha,
    stamp: request.stamp,
    // A created hook/script keeps the owner execute bit; an update keeps the mode of the file it replaces.
    exec: SCRIPT_LIKE_EXT_RE.test(request.rel) || request.content.startsWith('#!'),
  });
  const res = await runner(
    wslExe,
    ['-d', distroName, '--', 'bash', '-lc', buildWslDotfilesWriterScript()],
    payload,
    { timeoutMs: 15_000, signal: opts.signal || null }
  );
  let parsed = null;
  try {
    const stdout = String(res?.stdout || '');
    parsed = JSON.parse(stdout.slice(stdout.lastIndexOf('{"ok"')));
  } catch (err) {
    // Unframed or truncated output is reported as a failed write below; nothing else is expected here.
    if (!(err instanceof SyntaxError)) throw err;
  }
  if (!res || res.code !== 0 || !parsed || parsed.ok !== true) {
    const detail = parsed?.error || res?.error || String(res?.stderr || '').trim() || 'WSL write failed';
    return { ok: false, backupPath: null, error: cleanWslError(detail) };
  }
  const asidePath = typeof parsed.asidePath === 'string' && parsed.asidePath ? parsed.asidePath : null;
  const asideError = typeof parsed.asideError === 'string' && parsed.asideError.trim() ? cleanWslError(parsed.asideError) : null;
  const warning = asidePath ? `The replaced original could not be removed and is kept at ${asidePath} (${asideError || 'error'}).` : typeof parsed.warning === 'string' && parsed.warning.trim() ? cleanWslError(parsed.warning) : null;
  return { ok: true, backupPath: typeof parsed.backupPath === 'string' ? parsed.backupPath : null, ...(warning ? { warning } : {}), ...(asidePath ? { asidePath } : {}) };
}

/** @param {unknown} detail @returns {string} */
export function cleanWslError(detail) {
  return redactSensitiveOutput(String(detail ?? '')).replace(/\s+/g, ' ').trim().slice(0, 300) || 'WSL command failed';
}

/**
 * Probe allowlisted dotfiles inside a single WSL distro using the resolved absolute `wsl.exe` (`shell: false`).
 * The stdout bound is explicit (`WSL_PROBE_STDOUT_BYTES`), so large rules files are never cut by the
 * default 64 KiB capture limit; anything the bound still cuts fails JSON parsing and is reported as an error.
 *
 * @param {string} distroName
 * @param {{ signal?: AbortSignal | null, wslAdapter?: any, wslExec?: Function, systemRootFs?: any }} [opts]
 * @returns {Promise<{ ok: boolean, home?: string, files: Record<string, { wslRel: string, sha256: string, rawSha256: string | null, text: string }>, statuses: Record<string, string>, dirs?: Record<string, string>, error?: string }>}
 * @feature wsl-probe
 * @boundary Runs a read-only dotfile probe inside one WSL distro through the resolved wsl.exe with shell: false.
 */
export async function probeWslDistroDotfiles(distroName, opts = {}) {
  /** @type {any} */
  let parsed;
  if (opts.wslAdapter && typeof opts.wslAdapter.probeDistro === 'function') {
    parsed = await opts.wslAdapter.probeDistro(distroName, opts);
    if (!parsed || parsed.ok === false) {
      return { ok: false, files: {}, statuses: {}, error: cleanWslError(parsed?.error || 'WSL probe failed') };
    }
  } else {
    const runner = typeof opts.wslExec === 'function' ? opts.wslExec : execCapture;
    const wslExe = resolveWslExePath(opts);
    if (!wslExe) return { ok: false, files: {}, statuses: {}, dirs: {}, error: WSL_EXE_UNRESOLVED };
    const res = await runner(wslExe, ['-d', distroName, '--', 'bash', '-lc', buildWslDotfilesProbeScript()], {
      timeoutMs: 20_000,
      signal: opts.signal || null,
      maxStdoutBytes: WSL_PROBE_STDOUT_BYTES,
      maxCombinedBytes: WSL_PROBE_STDOUT_BYTES + 65536,
    });
    if (!res || res.code !== 0) {
      return {
        ok: false,
        files: {},
        statuses: {},
        error: cleanWslError(res?.stderr || res?.error || 'WSL probe failed'),
      };
    }
    try {
      const stdout = String(res.stdout || '');
      const begin = stdout.lastIndexOf(WSL_PROBE_BEGIN);
      const end = stdout.lastIndexOf(WSL_PROBE_END);
      parsed = JSON.parse(begin !== -1 && end > begin ? stdout.slice(begin + WSL_PROBE_BEGIN.length, end) : stdout);
    } catch {
      return { ok: false, files: {}, statuses: {}, error: 'WSL probe output was truncated or is not valid JSON.' };
    }
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, files: {}, statuses: {}, error: 'WSL probe returned no result.' };
  }

  const home = typeof parsed.home === 'string' ? parsed.home : '';
  const rawFiles = parsed.files && typeof parsed.files === 'object' ? parsed.files : {};
  const rawStatuses = parsed.statuses && typeof parsed.statuses === 'object' ? parsed.statuses : {};
  /** @type {Record<string, string>} */
  const statuses = {};
  for (const [repoKey, status] of Object.entries(rawStatuses)) {
    statuses[repoKey] = WSL_PROBE_STATUSES.has(String(status)) ? String(status) : 'unreadable';
  }
  /** @type {Record<string, { wslRel: string, sha256: string, rawSha256: string | null, text: string }>} */
  const safeFiles = {};
  for (const [repoKey, info] of Object.entries(rawFiles)) {
    if (!info || typeof info !== 'object') continue;
    const rec = /** @type {any} */ (info);
    const wslRel = String(rec.wslRel || '');
    if (!isSafeRelativePath(wslRel) || wslRel.includes('\\') || isExcludedDotfilePath(wslRel)) {
      statuses[repoKey] = 'unreadable';
      continue;
    }
    const rawText =
      typeof rec.b64 === 'string' ? Buffer.from(rec.b64, 'base64').toString('utf8') : typeof rec.text === 'string' ? rec.text : '';
    const { content, refused } = redactDotfileContent(rawText, repoKey, { homeDir: home || '/home' });
    if (refused) {
      statuses[repoKey] = 'unreadable';
      continue;
    }
    statuses[repoKey] = 'ok';
    safeFiles[repoKey] = {
      wslRel,
      sha256: sha256Hex(content),
      rawSha256: typeof rec.b64 === 'string' && typeof rec.sha256 === 'string' ? rec.sha256 : null,
      text: content,
    };
  }
  /** @type {Record<string, string>} */
  const dirs = {};
  if (parsed.dirs && typeof parsed.dirs === 'object') {
    for (const [repoKey, status] of Object.entries(parsed.dirs)) dirs[repoKey] = String(status);
  }
  return { ok: true, home, files: safeFiles, statuses, dirs };
}
