/** Accept legacy date-only versions and numbered daily revisions. */
export function dataVersion(value) {
  if (typeof value !== 'string' || !/^\d{4}\.\d{2}\.\d{2}(?:\.\d{1,53})?$/.test(value)) return null;
  const day = value.slice(0, 10).replaceAll('.', '-');
  const date = new Date(day);
  return Number.isFinite(+date) && date.toISOString().startsWith(day) ? value : null;
}

export function newerVersion(remote, local) {
  if (!dataVersion(remote) || !dataVersion(local)) return false;
  const day = remote.slice(0, 10);
  return day === local.slice(0, 10)
    ? BigInt(remote.slice(11) || 0) > BigInt(local.slice(11) || 0)
    : day > local.slice(0, 10);
}

export function updateNotice(remote, local) {
  if (local === null && dataVersion(remote)) return `Data update available: ${remote} (local: unversioned)`;
  return newerVersion(remote, local) ? `Data update available: ${remote} (local: ${local})` : null;
}

export function updatedNotice(previous, current) {
  return (previous == null && dataVersion(current)) || newerVersion(current, previous)
    ? `Data updated to ${current}` : null;
}
