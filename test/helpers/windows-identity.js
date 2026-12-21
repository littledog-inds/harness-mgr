// A loaded Windows worker can time out in PowerShell before the session exists (#1241).
// Only retry that setup failure. Never retry a failed shutdown or an ownership rejection.
export async function retryWindowsIdentityTimeout(start, platform = process.platform) {
  try {
    return await start();
  } catch (err) {
    if (platform !== 'win32' || !/Windows identity check failed: [^\r\n]*\b(?:ETIMEDOUT|timed out)\b/.test(err?.message)) throw err;
    return start();
  }
}
