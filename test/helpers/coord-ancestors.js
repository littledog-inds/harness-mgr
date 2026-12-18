import fs from 'node:fs';
import path from 'node:path';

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
