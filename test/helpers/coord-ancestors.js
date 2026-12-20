import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { clearWindowsCoordParentCache } from '../../src/windows-coord-parent.js';
import { rmTemp } from './rm-temp.js';

// Sibling test workers change timestamps in the shared temp directory or Windows profile.
// Pin only those timestamps above the fixture. Keep its entire subtree and all identities live.
export function pinSharedAncestorTimes(t, root) {
  const pinnedAncestors = new Map();
  let cur = path.dirname(root);
  for (let i = 0; i < 64; i++) {
    const st = fs.lstatSync(cur, { bigint: true });
    pinnedAncestors.set(cur, { mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs });
    const next = path.dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  const origLstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (p, ...args) => {
    const st = origLstat(p, ...args);
    const pinned = st && typeof p === 'string' ? pinnedAncestors.get(p) : null;
    if (pinned) {
      return new Proxy(st, {
        get(target, prop, receiver) {
          if (prop === 'mtimeNs') return pinned.mtimeNs;
          if (prop === 'ctimeNs') return pinned.ctimeNs;
          const val = Reflect.get(target, prop, receiver);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }
    return st;
  });
}

// Windows lock checks use the account profile even when USERPROFILE is set.
// Give the test and its CLI children the same private profile, with real ACL checks.
export function bindCoordProfile(t, profile) {
  const userInfo = os.userInfo;
  t.mock.method(os, 'userInfo', (options) => ({ ...userInfo(options), homedir: profile }));
  pinSharedAncestorTimes(t, profile);
}

export function isolateCoordProfile(t, parent = os.userInfo().homedir) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'hm-coord-test-')));
  t.after(() => rmTemp(profile));
  bindCoordProfile(t, profile);
  const preload = path.join(profile, 'profile.mjs');
  fs.writeFileSync(preload, `
    import { mock } from 'node:test';
    import { bindCoordProfile } from ${JSON.stringify(import.meta.url)};
    bindCoordProfile({ mock }, ${JSON.stringify(profile)});
  `, { flag: 'wx' });
  return ['--import', pathToFileURL(preload).href];
}

// Windows wipe locks use the OS profile even with a private cacheDir. Other workers'
// lock files can invalidate the directory timestamps during a refresh.
export function isolateWindowsCoordProfile(t) {
  if (process.platform !== 'win32') return null;
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.userInfo().homedir, 'hm-coord-')));
  t.after(() => {
    clearWindowsCoordParentCache();
    rmTemp(profile);
  });
  bindCoordProfile(t, profile);
  return profile;
}
