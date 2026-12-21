import { padRight, truncateVisible, theme } from '../ansi.js';
import { metrics, toolsText } from '../fleet/display.js';
import { getInputSource } from '../remote/capability.js';

export function createFleetController(state, render, credentials, load = () => import('../fleet/status.js')) {
  let pending;
  let changeGold;
  function cancel() {
    if (!pending) return;
    pending.abort();
    state.fleet = null;
    pending = null;
  }
  async function refresh() {
    if (pending || getInputSource() !== 'local') return;
    const controller = new AbortController();
    pending = controller;
    const gold = state.fleet?.report?.gold;
    state.fleet = { loading: true };
    render();
    try {
      const { collectFleetStatus, applyGold } = await load();
      if (controller.signal.aborted) return;
      changeGold = applyGold;
      const report = await collectFleetStatus({ signal: controller.signal, env: { ...process.env, ...credentials } });
      if (controller.signal.aborted) return;
      if (gold && gold !== report.gold && report.rows.some(row => row.name === gold)) {
        report.gold = gold;
        report.rows = changeGold(report.rows, gold);
      }
      state.fleet = { report, index: 0, tool: 0 };
    } catch (err) {
      if (!controller.signal.aborted) state.fleet = { error: err?.code === 'REMOTE_DISABLED'
        ? 'Remote control disabled.' : 'Fleet unavailable. Check hm fleet list.' };
    } finally {
      if (pending === controller) {
        pending = null;
        render();
      }
    }
  }
  function keypress(str, key) {
    if (['/', ' ', 'I'].includes(str) || ['return', 'enter', 'space'].includes(key?.name)) return true;
    if (str === 'r') { void refresh(); return true; }
    const { report, index } = state.fleet || {};
    if (!report) return false;
    const { rows } = report;
    if (key?.name === 'pagedown' || key?.name === 'pageup') {
      const last = Math.max(0, (rows[index].harnesses?.length || 0) - 1);
      const step = key.name === 'pagedown' ? 1 : -1;
      state.fleet.tool = Math.min(last, Math.max(0, (state.fleet.tool || 0) + step));
    } else if (str === 'g') {
      report.gold = rows[index].name;
      report.rows = changeGold(rows, report.gold);
    } else if (key?.name === 'down' || str === 'j') state.fleet.index = Math.min(rows.length - 1, index + 1);
    else if (key?.name === 'up' || str === 'k') state.fleet.index = Math.max(0, index - 1);
    else if (key?.name === 'home') state.fleet.index = 0;
    else if (key?.name === 'end') state.fleet.index = rows.length - 1;
    else return false;
    if (index !== state.fleet.index) state.fleet.tool = 0;
    render();
    return true;
  }
  return { cancel, refresh, keypress };
}

export function renderFleet(fleet, width, height) {
  const { report, index = 0, error, loading } = fleet || {};
  const lines = [];
  if (!report) {
    lines.push(error || (loading ? 'Checking fleet...' : 'Press r locally to check the fleet.'));
  } else {
    const { rows, gold } = report;
    const selected = rows[index];
    const widths = [Math.min(33, width - 47), 10, 8, 7, 7, 7, 5];
    const format = values => values.map((v, i) => padRight(truncateVisible(String(v), widths[i] - 1), widths[i])).join('');
    lines.push(theme.muted(' Gold: ' + gold + '   ' + report.generatedAt));
    lines.push('  ' + format(['Host', 'hm', 'Doctor', 'Drift', 'Backup', 'Agents', 'Upd']));
    const start = Math.max(0, index - height + 6);
    for (const [i, row] of rows.slice(start, start + height - 5).entries()) {
      const prefix = start + i === index ? '> ' : '  ';
      lines.push(prefix + (row.status === 'offline' ? row.name + '  offline' : format([row.name, ...metrics(row)])));
    }
    lines.push('', ' ' + selected.name + '  ' + selected.kind + '  ' + selected.status + '  hm ' + (selected.appVersion ?? '?'));
    const tools = toolsText(selected).split(' ');
    const offset = fleet.tool || 0;
    lines.push((tools.length > 1 ? ' PgUp/Dn ' + (offset + 1) + '/' + tools.length + ' ' : ' ') + tools.slice(offset).join(' '));
  }
  return Array.from({ length: height }, (_, i) => padRight(truncateVisible(lines[i] || '', width), width));
}
