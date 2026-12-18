import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from './rm-temp.js';

// Doctor's snapshot, rollback and artifact cleanup paths can use the process
// defaults. Keep their locks and activity logs inside this test's temp tree.
export function isolateDoctorStore(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-doctor-store-')));
  for (const [key, dir] of [['HM_BACKUP_DIR', 'backups'], ['HM_CONFIG_DIR', 'hm-config']]) {
    const previous = process.env[key];
    process.env[key] = path.join(root, dir);
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  t.after(() => rmTemp(root));
}
