// In-process CLI runner helper (#1138).
// Mirrors bin/hm.js startup, output filtering, error handling, and exit codes without spawning a Node process.

import {
  cErr,
  getIconMode,
  setIconMode,
  getTheme,
  setTheme,
  resolveThemeSelection,
  listThemes,
  resolveStreamColorPolicy,
  setColorPolicy,
  isColorEnabled,
  isStderrColorEnabled,
  setOscProgressEnabled,
  isOscProgressConfigEnabled,
  setAsciiMode,
} from '../../src/ansi.js';
import {
  asciiFold,
  installAsciiOutputFilter,
  isAsciiMode,
  setAsciiLiterals,
  setAsciiTextMode,
} from '../../src/text.js';
import { loadConfig, loadConfigReadOnly, DEFAULT_CONFIG } from '../../src/config.js';
import { setLegacyMigrationSuspended } from '../../src/platform.js';
import {
  getCliOfflineMode,
  setCliOfflineMode,
  getConfigOfflineMode,
  setConfigOfflineMode,
  getConfigUseGithubToken,
  setConfigUseGithubToken,
  getDefaultCliTimeoutMs,
  setDefaultCliTimeoutMs,
  getConfigNetworkTimeoutMs,
  setConfigNetworkTimeoutMs,
  isTraceNetEnabled,
  setCliTraceNet,
  setNetworkDebugLogger,
} from '../../src/net.js';
import {
  getAppVersion,
  createCliContext,
  applyNetworkStartupPolicy,
  cleanSingleLine,
  sanitizeCliErrorText,
  redactMultilineText,
  linkUrl,
  buildBugReportUrl,
  isDebugEnabled,
  CliError,
  renderCliError,
  isAbortError,
  applyCliAsciiTextMode,
  isExplicitAsciiRequest,
  recordCliFailure,
  isNoInputMode,
  setNoInputMode,
} from '../../src/cli/shared.js';
import { getNodeDeprecationNotice } from '../../src/cli/node-deprecation.js';
import { parseStartupArgs, analyzeStartup, runHelpOrVersion, dispatchCommand } from '../../src/cli/dispatch.js';

let mutexTail = Promise.resolve();
let asciiFilterInstalled = false;

/**
 * Return a shallow copy of `env` with `HM_NO_AUTO_BACKUP=1` unless already specified.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<string, string | undefined>}
 */
export function withNoAutoBackup(env = process.env) {
  if (Object.hasOwn(env, 'HM_NO_AUTO_BACKUP')) return { ...env };
  return { ...env, HM_NO_AUTO_BACKUP: '1' };
}

function snapshotEnv() {
  return { ...process.env };
}

function restoreEnv(savedEnv) {
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(savedEnv, key)) {
      delete process.env[key];
    }
  }
  for (const [key, val] of Object.entries(savedEnv)) {
    if (val === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = val;
    }
  }
}

function applyEnv(nextEnv, defaultNoAutoBackup) {
  if (nextEnv && typeof nextEnv === 'object') {
    for (const key of Object.keys(process.env)) {
      if (!Object.hasOwn(nextEnv, key)) {
        delete process.env[key];
      }
    }
    for (const [key, val] of Object.entries(nextEnv)) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = String(val);
      }
    }
    if (defaultNoAutoBackup && !Object.hasOwn(nextEnv, 'HM_NO_AUTO_BACKUP')) {
      process.env.HM_NO_AUTO_BACKUP = '1';
    }
  } else if (defaultNoAutoBackup && !Object.hasOwn(process.env, 'HM_NO_AUTO_BACKUP')) {
    process.env.HM_NO_AUTO_BACKUP = '1';
  }
}

function setStreamProp(stream, prop, value) {
  const hadOwn = Object.hasOwn(stream, prop);
  const prevDesc = hadOwn ? Object.getOwnPropertyDescriptor(stream, prop) : null;
  Object.defineProperty(stream, prop, {
    configurable: true,
    writable: true,
    enumerable: true,
    value,
  });
  return () => {
    if (hadOwn && prevDesc) {
      Object.defineProperty(stream, prop, prevDesc);
    } else {
      delete stream[prop];
    }
  };
}

function isNodeTestV8Frame(chunk, isChildV8Worker) {
  return (
    isChildV8Worker &&
    Buffer.isBuffer(chunk) &&
    chunk.length >= 8 &&
    chunk[0] === 0xff &&
    chunk[1] === 0x0f &&
    chunk[6] === 0xff &&
    chunk[7] === 0x0f
  );
}

function formatWriteChunk(chunk, encoding) {
  let str;
  if (typeof chunk === 'string') {
    str = isAsciiMode() ? asciiFold(chunk) : chunk;
  } else if (Buffer.isBuffer(chunk)) {
    str = chunk.toString(typeof encoding === 'string' ? /** @type {BufferEncoding} */ (encoding) : 'utf8');
  } else if (ArrayBuffer.isView(chunk)) {
    str = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('utf8');
  } else {
    str = String(chunk ?? '');
  }
  return str;
}

/**
 * Run `hm` CLI commands in-process with isolated stdout/stderr/env/cwd and full global state restoration.
 * Returns a `spawnSync`-compatible `{ status, stdout, stderr, signal: null, error: undefined }` result.
 *
 * @param {string[]} argv
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   cwd?: string,
 *   isTTY?: boolean,
 *   stderrIsTTY?: boolean,
 *   columns?: number,
 *   rows?: number,
 *   defaultNoAutoBackup?: boolean,
 *   runAutoBackup?: boolean,
 * }} [opts]
 * @returns {Promise<{ status: number, stdout: string, stderr: string, signal: null, error: undefined }>}
 */
export function runCliInProcess(argv, opts = {}) {
  const run = async () => {
    // Install ASCII output filter once before intercepting stream.write so our temporary
    // capture wrapper is never permanently captured inside `asciiFilteredStreams`.
    if (!asciiFilterInstalled) {
      installAsciiOutputFilter([process.stdout, process.stderr]);
      asciiFilterInstalled = true;
    }

    const savedEnv = snapshotEnv();
    const isChildV8Worker = savedEnv.NODE_TEST_CONTEXT === 'child-v8';
    const savedCwd = process.cwd();
    const savedExitCode = process.exitCode;
    const savedStdoutWrite = process.stdout.write;
    const savedStderrWrite = process.stderr.write;

    const savedState = {
      stdoutColor: isColorEnabled(),
      stderrColor: isStderrColorEnabled(),
      iconMode: getIconMode(),
      themeId: getTheme().id,
      oscProgress: isOscProgressConfigEnabled(),
      asciiMode: isAsciiMode(),
      noInput: isNoInputMode(),
      cliOffline: getCliOfflineMode(),
      configOffline: getConfigOfflineMode(),
      configGithubAuth: getConfigUseGithubToken(),
      cliTimeout: getDefaultCliTimeoutMs(),
      configTimeout: getConfigNetworkTimeoutMs(),
      cliTraceNet: isTraceNetEnabled({ env: {} }),
    };

    let stdout = '';
    let stderr = '';
    const restoreProps = [];

    const defaultNoAutoBackup = opts.defaultNoAutoBackup !== false;
    applyEnv(opts.env, defaultNoAutoBackup);
    if (typeof opts.cwd === 'string' && opts.cwd) {
      process.chdir(opts.cwd);
    }

    restoreProps.push(setStreamProp(process.stdout, 'isTTY', Boolean(opts.isTTY)));
    restoreProps.push(setStreamProp(process.stderr, 'isTTY', Boolean(opts.stderrIsTTY ?? opts.isTTY)));
    if (Number.isInteger(opts.columns)) restoreProps.push(setStreamProp(process.stdout, 'columns', opts.columns));
    if (Number.isInteger(opts.rows)) restoreProps.push(setStreamProp(process.stdout, 'rows', opts.rows));

    process.exitCode = undefined;

    process.stdout.write = (chunk, encodingOrCb, maybeCb) => {
      if (isNodeTestV8Frame(chunk, isChildV8Worker)) {
        return savedStdoutWrite.call(process.stdout, chunk, encodingOrCb, maybeCb);
      }
      const cb = typeof encodingOrCb === 'function' ? encodingOrCb : typeof maybeCb === 'function' ? maybeCb : null;
      const enc = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
      stdout += formatWriteChunk(chunk, enc);
      if (cb) cb();
      return true;
    };

    process.stderr.write = (chunk, encodingOrCb, maybeCb) => {
      const cb = typeof encodingOrCb === 'function' ? encodingOrCb : typeof maybeCb === 'function' ? maybeCb : null;
      const enc = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
      stderr += formatWriteChunk(chunk, enc);
      if (cb) cb();
      return true;
    };

    // Reset per-invocation global flags before running
    setNoInputMode(false);
    setAsciiMode(false);
    setAsciiTextMode(false);
    setAsciiLiterals([]);
    setCliOfflineMode(null);
    setConfigOfflineMode(false);
    setConfigUseGithubToken(true);
    setDefaultCliTimeoutMs(null);
    setConfigNetworkTimeoutMs(null);
    setCliTraceNet(false);
    setNetworkDebugLogger(null);
    setLegacyMigrationSuspended(false);

    try {
      const parsed = parseStartupArgs(Array.isArray(argv) ? [...argv] : []);
      const { cmd, flags, positional } = parsed;
      const DEBUG_ENABLED = isDebugEnabled(flags, process.env);

      const startup = analyzeStartup(parsed);
      const {
        isHelpFlag,
        isReadOnlyInvocation,
        isMetaHelpOrVersion,
        dumbTerminal,
        resolvedCmdName,
        isProjectDoctorFastPath,
        isMcpServerReadOnly,
        shouldSkipConfigLoad,
        isPureVersionFastPath,
        willLaunchTui,
      } = startup;
      let { startupError } = startup;
      setLegacyMigrationSuspended(isReadOnlyInvocation);

      const initialConfig = shouldSkipConfigLoad
        ? isPureVersionFastPath || isProjectDoctorFastPath
          ? { ...DEFAULT_CONFIG }
          : loadConfigReadOnly()
        : loadConfig();

      const formatLower = typeof parsed.cliFormat === 'string' ? parsed.cliFormat.trim().toLowerCase() : null;
      const isMachineFormat = formatLower === 'json' || formatLower === 'github';
      const colorPolicy = resolveStreamColorPolicy({
        flags,
        env: process.env,
        stdout: process.stdout,
        stderr: process.stderr,
        configNoColor: initialConfig.noColor === true,
      });
      if (isMachineFormat || isMcpServerReadOnly) {
        colorPolicy.stdout = false;
      }
      if (flags.has('--ci') && !flags.has('--color')) {
        colorPolicy.stdout = false;
        colorPolicy.stderr = false;
      }
      setColorPolicy(colorPolicy);
      setOscProgressEnabled(!flags.has('--ci') && !isMcpServerReadOnly && initialConfig.oscProgress !== false);

      const deprecation = getNodeDeprecationNotice({
        nodeVersion: process.versions.node,
        flags,
        env: process.env,
        resolvedCmdName,
        isMachineFormat,
      });
      if (deprecation) {
        process.stderr.write(`${cErr.yellow(deprecation)}\n`);
      }

      const applyAsciiTextMode = (explicitAscii) =>
        applyCliAsciiTextMode(explicitAscii, {
          flags,
          positional,
          resolvedCmdName,
          isMetaHelpOrVersion,
          isMachineFormat,
          willLaunchTui,
        });

      const ctx = createCliContext(parsed, {
        debugEnabled: DEBUG_ENABLED,
        appVersion: getAppVersion(),
        signal: null,
      });

      let customThemesReloaded = false;
      async function ensureThemeAndIconsConfigured() {
        const shouldSkipCustomThemes = isProjectDoctorFastPath || isPureVersionFastPath || startupError !== null;
        if (!shouldSkipCustomThemes && !customThemesReloaded) {
          const { reloadCustomThemes } = await import('../../src/themes.js');
          reloadCustomThemes();
          customThemesReloaded = true;
        }
        if (!startupError && parsed.cliThemeOverride !== null) {
          const allThemes = listThemes();
          const matchedTheme = allThemes.find((t) => t.id === parsed.cliThemeOverride.toLowerCase());
          if (!matchedTheme && isHelpFlag) {
            parsed.cliThemeOverride = null;
            ctx.cliThemeOverride = null;
          } else if (!matchedTheme) {
            const safeVal = cleanSingleLine(parsed.cliThemeOverride);
            startupError = new CliError(`Unknown theme "${safeVal}" for \`--theme\`.`, {
              exitCode: 2,
              code: 'INVALID_OPTION',
              hint: `Run 'hm config theme list' to see all ${allThemes.length} themes.`,
            });
          } else {
            parsed.cliThemeOverride = matchedTheme.id;
            ctx.cliThemeOverride = matchedTheme.id;
          }
        }
        if (isProjectDoctorFastPath) {
          if (!startupError) {
            const envBuiltIn =
              !ctx.cliThemeOverride && typeof process.env.HM_THEME === 'string'
                ? listThemes().find((t) => t.id === process.env.HM_THEME.trim().toLowerCase())
                : null;
            if (ctx.cliThemeOverride || envBuiltIn) {
              setTheme(ctx.cliThemeOverride || envBuiltIn.id);
            }
          }
          const envIcon = String(process.env.HM_ICONS || '').trim().toLowerCase();
          const validEnvIcon = envIcon === 'nerd' || envIcon === 'unicode' || envIcon === 'ascii' ? envIcon : null;
          setIconMode(
            ctx.cliIconOverride ||
              validEnvIcon ||
              (flags.has('--json') ||
              flags.has('--plain') ||
              isMachineFormat ||
              flags.has('--ci') ||
              dumbTerminal ||
              !process.stdout.isTTY
                ? 'ascii'
                : 'unicode')
          );
          applyAsciiTextMode((ctx.cliIconOverride || validEnvIcon) === 'ascii');
          ctx.debugLog('ui', { icons: getIconMode(), theme: getTheme().id });
          return;
        }
        const { resolveIconMode } = await import('../../src/fonts.js');
        const resolvedIcons = resolveIconMode(initialConfig.icons, ctx.cliIconOverride, {
          env: process.env,
          isTTY: Boolean(process.stdout.isTTY) && !flags.has('--ci'),
          json: flags.has('--json') || isMachineFormat,
          plain: flags.has('--plain'),
        });
        setIconMode(resolvedIcons.mode);
        applyAsciiTextMode(resolvedIcons.setting === 'ascii');
        const themeSelection = resolveThemeSelection({
          cliTheme: ctx.cliThemeOverride,
          envTheme: process.env.HM_THEME,
          configTheme: initialConfig.theme,
          themes: listThemes(),
        });
        setTheme(themeSelection.theme.id);
        if (themeSelection.warning) {
          ctx.debugLog('theme:fallback', { envTheme: process.env.HM_THEME, fallback: themeSelection.theme.id });
          if (
            !flags.has('--json') &&
            !flags.has('--plain') &&
            !flags.has('-q') &&
            !flags.has('--quiet') &&
            !isMachineFormat &&
            !isMetaHelpOrVersion &&
            !willLaunchTui &&
            startupError === null
          ) {
            process.stderr.write(`${cErr.yellow('Warning:')} ${themeSelection.warning}\n`);
          }
        }
      }

      applyNetworkStartupPolicy(parsed, initialConfig, { debugEnabled: DEBUG_ENABLED, debugLog: ctx.debugLog });
      ctx.debugLog('startup', {
        version: ctx.appVersion,
        node: process.versions.node,
        platform: process.platform,
        arch: process.arch,
        color: colorPolicy.stdout,
        stderrColor: colorPolicy.stderr,
        tty: Boolean(process.stdout.isTTY),
        cmd: cmd || (willLaunchTui ? '(tui)' : 'status'),
        ...(ctx.noInput ? { noInput: true } : {}),
        ...(ctx.cliTimeoutOverride ? { timeout: ctx.cliTimeoutOverride } : {}),
      });

      try {
        if (isExplicitAsciiRequest(ctx.cliIconOverride, initialConfig.icons)) {
          setIconMode('ascii');
          applyAsciiTextMode(true);
        }
        const uiConfigured = parsed.cliThemeOverride !== null;
        if (uiConfigured) await ensureThemeAndIconsConfigured();
        if (startupError) throw startupError;

        if (!runHelpOrVersion(ctx, cmd)) {
          if (!uiConfigured) await ensureThemeAndIconsConfigured();
          if (startupError) throw startupError;

          await dispatchCommand(ctx, cmd, {
            dumbTerminal,
            willLaunchTui,
            skipTelemetryWrite: shouldSkipConfigLoad,
          });

          if (opts.runAutoBackup === true && !process.exitCode && !willLaunchTui) {
            const { isEligibleForCliAutoBackup, maybeRunCliAutoBackup } = await import('../../src/cli/backup-auto.js');
            if (isEligibleForCliAutoBackup(ctx, startup, initialConfig, process.env)) {
              await maybeRunCliAutoBackup(ctx, startup, initialConfig);
            }
          }
        }
      } catch (err) {
        if (isAbortError(err)) {
          const errExitCode = Number.isInteger(err?.exitCode) ? err.exitCode : null;
          process.exitCode = errExitCode ?? 130;
        } else {
          const mayRecord =
            !isReadOnlyInvocation && !isProjectDoctorFastPath && !isPureVersionFastPath && !isMcpServerReadOnly;
          if (err instanceof CliError) {
            if (mayRecord && err.exitCode !== 2 && err.exitCode !== 130) {
              recordCliFailure(err, resolvedCmdName, ctx);
            }
            process.exitCode = renderCliError(err, ctx);
          } else {
            if (mayRecord) recordCliFailure(err, resolvedCmdName, ctx, 'exception');
            const ver = ctx.appVersion;
            const safeMsg = sanitizeCliErrorText(err?.message || String(err));
            console.error(cErr.red(`hm v${ver} — Fatal error: ${safeMsg}`));
            if (DEBUG_ENABLED && err?.stack) {
              console.error(cErr.gray(redactMultilineText(err.stack)));
            }
            const safeIssueUrl = sanitizeCliErrorText(buildBugReportUrl(err, cmd)).replace(/[\r\n\x00-\x1f\x7f]+/g, '');
            process.stderr.write(`\nPlease report this bug: ${linkUrl(safeIssueUrl, safeIssueUrl, process.stderr)}\n`);
            console.error(`Or run 'hm bug-report --open' to send full redacted diagnostics.`);
            process.exitCode = 1;
          }
        }
      }

      const status = typeof process.exitCode === 'number' ? process.exitCode : 0;
      return { status, stdout, stderr, signal: null, error: undefined };
    } finally {
      process.stdout.write = savedStdoutWrite;
      process.stderr.write = savedStderrWrite;
      for (let i = restoreProps.length - 1; i >= 0; i--) {
        restoreProps[i]();
      }
      process.exitCode = savedExitCode;
      try {
        process.chdir(savedCwd);
      } catch {
        // Ignore if temp cwd was removed by caller
      }
      restoreEnv(savedEnv);

      setLegacyMigrationSuspended(false);
      setNoInputMode(savedState.noInput);
      setAsciiMode(savedState.asciiMode);
      setAsciiTextMode(savedState.asciiMode);
      setAsciiLiterals([]);
      setColorPolicy({ stdout: savedState.stdoutColor, stderr: savedState.stderrColor });
      setIconMode(savedState.iconMode);
      setTheme(savedState.themeId);
      setOscProgressEnabled(savedState.oscProgress);
      setCliOfflineMode(savedState.cliOffline);
      setConfigOfflineMode(savedState.configOffline);
      setConfigUseGithubToken(savedState.configGithubAuth);
      setDefaultCliTimeoutMs(savedState.cliTimeout);
      setConfigNetworkTimeoutMs(savedState.configTimeout);
      setCliTraceNet(savedState.cliTraceNet);
      setNetworkDebugLogger(null);
    }
  };

  const next = mutexTail.then(run, run);
  mutexTail = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}
