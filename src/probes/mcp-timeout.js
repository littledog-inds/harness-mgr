import path from 'node:path';
import { redactSensitiveOutput } from '../redaction.js';

const RUNNER = /^(uvx|npx|bunx|pnpx|pipx)(?:\.(?:exe|cmd|bat|ps1))?$/i;

/**
 * Return only a known runner name, never a command path, argument or expanded env value.
 * @param {Record<string, any>} server
 */
export function mcpPackageRunner({ command, args }) {
  const basename = (value) => typeof value === 'string' ? path.win32.basename(value.trim()) : '';
  let name = basename(command);
  if (/^cmd(?:\.exe)?$/i.test(name) && /^\/c$/i.test(args?.[0])) {
    name = basename(args[1]);
  } else if (/^node(?:\.exe)?$/i.test(name)) {
    name = /^(npx|pnpx|bunx)-cli\.[cm]?js$/i.exec(basename(args?.[0]))?.[1] || '';
  }
  return RUNNER.exec(name)?.[1].toLowerCase() || null;
}

/** @param {Record<string, any>} item */
export function mcpTimeoutSteps(item) {
  const runner = mcpPackageRunner({ command: item.packageRunner ?? item.mcp?.command, args: item.mcp?.args });
  const remote = item.transport && item.transport !== 'stdio';
  const reason = remote
    ? 'Check network connectivity and the remote MCP endpoint response time.'
    : runner
      ? `On the first run, ${runner} may need extra time to resolve and download packages.`
      : 'Check the MCP server logs for a slow startup or a stalled handshake.';
  // The CLI accepts at most five minutes. Never suggest the same or a shorter wait.
  const elapsed = Number.isFinite(item.latencyMs) ? item.latencyMs : 0;
  const seconds = [30, 60, 120, 300].find(s => s * 1000 > elapsed);
  if (!seconds) return [reason, 'The probe reached the maximum timeout. Check the server logs before you retry.'];
  const retry = `hm doctor --live --timeout ${seconds}s`;
  return [reason, item.workspaceScoped
    ? `If you trust this workspace, retry with \`${retry} --allow-workspace-mcp\`.`
    : `Retry with \`${retry}\`.`];
}

// Only emit known diagnostic phrases and error codes. Pattern redaction alone cannot
// catch arbitrary child env values, bare credentials, or fragments at the tail boundary.
const DIAGNOSTIC = /\b(?:EAI_AGAIN|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EACCES|EPERM|ENOENT|ENOSPC|E401|E403|E404|ERESOLVE|ETARGET|EINTEGRITY|CERT_HAS_EXPIRED|unable to verify the first certificate|self[- ]signed certificate|permission denied|no space left on device|authentication failed|connection refused|connection reset|network is unreachable|timed out|no solution found|failed to (?:resolve|download|fetch|install|build|connect|start)|download failed|resolving|downloading|fetching|installing|building|retrying|starting server)\b/gi;

/** Keep only the last 4 KiB, including when a single write exceeds the limit. */
export function createMcpStderrTail() {
  const bytes = Buffer.alloc(4096);
  let used = 0;
  let truncated = false;
  return {
    /** @param {Buffer | string} chunk */
    push(chunk) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const overflow = used + data.length - bytes.length;
      if (overflow > 0) {
        truncated = true;
        bytes.copyWithin(0, Math.min(overflow, used), used);
        used = Math.max(0, used - overflow);
      }
      bytes.set(data.subarray(-bytes.length), used);
      used = Math.min(bytes.length, used + data.length);
    },
    /**
     * @param {string | null | undefined} homeDir
     * @param {Record<string, string>} childEnv
     */
    format(homeDir, childEnv) {
      const raw = bytes.subarray(0, used).toString('utf8');
      let safe = redactSensitiveOutput(raw, { homeDir, truncatedHead: truncated });
      for (const value of Object.values(childEnv)) {
        if (!value || !safe.includes(value)) continue;
        // Match literal values at word boundaries so LANG=C does not erase ECONNREFUSED.
        safe = safe.replaceAll(value, (match, offset, text) => {
          const insideWord = /^\w/.test(match) && /\w/.test(text.charAt(offset - 1));
          const continuesWord = /\w$/.test(match) && /\w/.test(text.charAt(offset + match.length));
          return insideWord || continuesWord ? match : ' ';
        });
      }
      const lines = safe.split('\n').filter(line => line.trim()).slice(-4);
      return lines.map(line => line.match(DIAGNOSTIC)?.slice(-3).join(' ') || '[REDACTED]').join(' / ');
    },
  };
}
