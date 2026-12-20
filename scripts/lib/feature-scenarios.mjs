// Index executable cases without importing suites that start subprocesses on load.
import { fileURLToPath } from 'node:url';
import { COMMAND_SPECS, GLOBAL_FLAGS, VALUE_FLAGS, ROOT_ALLOWED_FLAGS } from '../../src/cli/shared.js';
import { readRegularFileNoFollowSafe } from '../../src/fs-safe.js';
import { buildExecutionMatrix, SETUP_BACKUP_ARGS, SETUP_BACKUP_CASE_ID } from '../cli-matrix.mjs';
import { tokenizeJsWithDiagnostics } from './js-tokenize.mjs';

export function matrixCases() {
  // Enumerate the same portable cases on every host. Supply the WSL result so
  // lint never runs a probe. No host-isolation opt-in for mutating cases.
  const meta = {
    commandSpecs: COMMAND_SPECS, globalFlags: GLOBAL_FLAGS,
    rootAllowedFlags: [...ROOT_ALLOWED_FLAGS], valueFlags: VALUE_FLAGS.map(({ flag }) => flag),
  };
  return [
    { id: SETUP_BACKUP_CASE_ID, args: SETUP_BACKUP_ARGS },
    ...buildExecutionMatrix(meta, { work: '.', outDir: '.' }, {
      platform: 'linux', seedBackupId: 'snapshot', wslDryRunExit: [0, 1],
    }),
  ];
}

const suites = ['e2e-lifecycle-smoke', 'e2e-mcp-smoke', 'smoke-remote', 'pty-suite'];

function readSuite(suite) {
  const file = fileURLToPath(new URL(`../${suite}.mjs`, import.meta.url));
  const { raw, truncated } = readRegularFileNoFollowSafe(file, { maxBytes: 2 * 1024 * 1024 });
  if (!raw || truncated) throw new Error(`Cannot read scripts/${suite}.mjs`);
  return raw;
}

// Match tokens, never comments, example strings, or the MCP tools/list inventory.
function indexSuite(suite, source, add, cli) {
  const { tokens, errors } = tokenizeJsWithDiagnostics(source);
  if (errors.length) throw new Error(`Cannot tokenize scripts/${suite}.mjs at line ${errors[0].line}`);
  const literal = i => tokens[i]?.type === 'string' ? tokens[i].value : null;
  const at = (i, ...values) => values.every((v, n) => {
    const token = tokens[i + n];
    return token && token.type !== 'string' && token.value === v;
  });
  for (let i = 0; i < tokens.length; i++) {
    if (suite === 'e2e-lifecycle-smoke' && at(i, 'runHm', '(', 'sandbox', ',', '[')) {
      const command = literal(i + 5);
      const action = literal(i + 7);
      if (command) cli(suite, action && !action.startsWith('-') ? command + ' ' + action : command, [command, action]);
    }
    if (suite === 'e2e-mcp-smoke') {
      if (at(i, 'server', '.', 'call', '(') && literal(i + 4)) {
        add('mcp:' + literal(i + 4), suite + ':' + literal(i + 4));
      }
      // runListMatrix dispatches a literal table through server.call(name).
      if (at(i, 'for', '(', 'const', '[', 'name', ',', 'key', ']', 'of', '[')) {
        const names = [];
        let j = i + 10;
        while (at(j, '[') && literal(j + 1) && at(j + 2, ',') && literal(j + 3) && at(j + 4, ']')) {
          names.push(literal(j + 1));
          j += at(j + 5, ',') ? 6 : 5;
        }
        if (at(j, ']', ')', '{', 'const', 'all', '=', 'await', 'server', '.', 'call', '(', 'name', ')')) {
          for (const name of names) add('mcp:' + name, suite + ':' + name);
        }
      }
    }
    if (suite === 'smoke-remote') {
      if (at(i, 'probeModal', '(', '{') || at(i, 'probePaletteModal', '(', '{')) {
        let frame, modal;
        let depth = 1;
        for (let j = i + 3; j < tokens.length && depth; j++) {
          if (at(j, '{') || at(j, '${')) depth++;
          if (at(j, '}')) depth--;
          if (depth !== 1) continue;
          if (at(j, 'frameLabel', ':')) frame = literal(j + 2);
          if (at(j, 'expectedModal', ':')) modal = literal(j + 2);
        }
        if (frame && modal) add('modal:' + modal, suite + ':' + frame);
      }
      if (at(i, 'recordCheck', '(', 'checks', ',') && literal(i + 4) && at(i + 5, ',')) {
        const id = literal(i + 4);
        if (id === 'remote-spawn') cli(suite, id, ['remote', 'spawn']);
        if (id === 'view-mode-roundtrip' && at(i + 6, 'roundtrip', '.', 'ok')) add('setting:viewMode', suite + ':' + id);
        // New Preferences checks use the row key in the check ID.
        if (id.startsWith('setting:') && !at(i + 6, 'true')) add(id, suite + ':' + id);
      }
    }
    if (suite === 'pty-suite' && at(i, 'results', '.', 'push', '(', '{', 'name', ':')) {
      const id = literal(i + 7);
      if (id === 'posix:utf8-paste-sgr-mouse') add('modal:settings', suite + ':' + id);
    }
  }
}

export function scenarioIndex(cases = matrixCases(), read = readSuite) {
  const index = new Map();
  function add(feature, ref) {
    if (!index.has(feature)) index.set(feature, new Set());
    index.get(feature).add(ref);
  }
  function cli(suite, id, [command, action]) {
    const ref = suite + ':' + id;
    add('cli:' + command, ref);
    if (action && !action.startsWith('-')) add('cli:' + command + ' ' + action, ref);
  }
  for (const { id, category, skipReason, args } of cases) {
    if (skipReason || category === 'invalid' || category === 'help' || args.includes('--help') || args.includes('-h')) continue;
    cli('cli-matrix', id, args);
  }
  for (const suite of suites) indexSuite(suite, read(suite), add, cli);
  return index;
}
