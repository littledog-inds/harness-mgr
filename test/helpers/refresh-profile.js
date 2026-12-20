import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from './rm-temp.js';

// Windows takes the lock parent from os.userInfo(), not USERPROFILE or HM_CACHE_DIR.
// Give each child a private profile before any probe starts. Keep the real ACL checks.
export function refreshProfile(t, parent = os.userInfo().homedir, entry = new URL('../../bin/hm.js', import.meta.url)) {
  const profile = fs.mkdtempSync(path.join(parent, 'hm-refresh-'));
  t.after(() => rmTemp(profile));
  const hmBin = path.join(profile, 'refresh.mjs');
  fs.writeFileSync(hmBin, `
    import os from 'node:os';
    const userInfo = os.userInfo;
    os.userInfo = (options) => ({ ...userInfo(options), homedir: ${JSON.stringify(profile)} });
    await import(${JSON.stringify(entry.href)});
  `);
  return hmBin;
}
