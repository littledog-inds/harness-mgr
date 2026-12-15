// The one override policy for destructive actions after a failed backup (#259, #644). It has no
// imports, so a TUI action can use it without loading the backup modules at startup.

/**
 * Gate for destructive TUI actions: a failed backup blocks the first attempt, and repeating the
 * same action (same `key`) is the explicit override.
 */
export function createDestructiveGate({ ttlMs = 2 * 60_000, now = Date.now } = {}) {
  const blocked = new Map();
  return (key, result) => {
    const since = blocked.get(key);
    blocked.delete(key);
    if (result?.ok) return { proceed: true };
    // An abandoned override expires, so a much later attempt is warned afresh.
    if (since !== undefined && now() - since <= ttlMs) return { proceed: true, overridden: true };
    blocked.set(key, now());
    return {
      proceed: false,
      error: `Backup failed (${result?.error || 'unknown error'}); nothing was removed. Repeat the action to proceed without a backup.`,
    };
  };
}
