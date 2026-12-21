export function backupAge(row) {
  if (row.noBackups) return 'none';
  const age = row.backupAgeSeconds;
  if (age == null) return '?';
  if (age < 60) return '<1m';
  if (age < 3600) return Math.floor(age / 60) + 'm';
  if (age < 86400) return Math.floor(age / 3600) + 'h';
  return Math.floor(age / 86400) + 'd';
}

export function metrics(row) {
  const updates = row.outdated == null ? '?' : String(row.outdated) + (row.unknownUpdates ? '+' : '');
  return [row.appVersion ?? '?', row.doctorScore ?? '?', row.drift == null ? '?' : row.drift + '%',
    backupAge(row), row.activeAgents ?? '?', updates];
}

export function toolsText(row) {
  return row.harnesses?.map(h => h.key + '@' + (h.version ?? '?')).join(' ') ?? '?';
}

export function formatFleet(report) {
  const rows = [['Host', 'State', 'hm', 'Doctor', 'Drift', 'Backup', 'Agents', 'Outdated', 'Harnesses'],
    ...report.rows.map(r => [r.name, r.status, ...metrics(r), toolsText(r)])];
  const widths = rows[0].map((_, i) => Math.max(...rows.map(row => String(row[i]).length)));
  return ['Fleet status  Gold: ' + report.gold, ...rows.map(row =>
    row.map((s, i) => String(s).padEnd(widths[i])).join('  ').trimEnd())].join('\n');
}
