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

// Keep quoted values distinct from JavaScript syntax, including braces in strings.
function matches(tokens, i, ...values) {
  return values.every((value, n) => tokens[i + n] === value);
}

function closing(tokens, start, open, close) {
  let depth = 1;
  for (let i = start + 1; i < tokens.length; i++) {
    if (tokens[i] === open || (open === '{' && tokens[i] === '${')) depth++;
    if (tokens[i] === close && --depth === 0) return i;
  }
  throw new Error('Unclosed scenario expression');
}

// The MCP suite dispatches named async helpers from its top-level sessions.
// Follow direct calls in that style, including returned promises. This is a
// structural check, not a general JS interpreter for dynamic dispatch.
function mcpCalls(tokens) {
  function extract(start, stop, parent, params = []) {
    const scope = { parent, params, helpers: new Map(), body: [] };
    const { helpers, body } = scope;
    for (let i = start; i < stop; i++) {
      let name, first, params;
      if (matches(tokens, i, 'async', 'function')) {
        name = tokens[i + 2];
        first = closing(tokens, i + 3, '(', ')') + 1;
        params = tokens.slice(i + 4, first - 1);
      } else if (['const', 'let', 'var'].includes(tokens[i]) && matches(tokens, i + 2, '=', 'async')) {
        const arrow = tokens[i + 4] === '(' ? closing(tokens, i + 4, '(', ')') + 1 : i + 5;
        if (tokens[arrow] === '=>') {
          name = tokens[i + 1];
          first = arrow + 1;
          params = tokens.slice(i + 4, arrow);
        }
      }
      if (!name) {
        body.push(tokens[i]);
      } else if (tokens[first] === '{') {
        const end = closing(tokens, first, '{', '}');
        helpers.set(name, extract(first + 1, end, scope, params));
        i = end;
      } else {
        // Single-expression arrow helper in a semicolon-terminated declaration.
        let end = first;
        for (; end < stop && tokens[end] !== ';'; end++) {
          if (tokens[end] === '(') end = closing(tokens, end, '(', ')');
          else if (tokens[end] === '[') end = closing(tokens, end, '[', ']');
          else if (tokens[end] === '{' || tokens[end] === '${') end = closing(tokens, end, '{', '}');
        }
        if (end >= stop) throw new Error('Expected a terminated MCP helper');
        helpers.set(name, extract(first, end, scope, params));
        i = end;
      }
    }
    return scope;
  }

  const reachable = new Set([extract(0, tokens.length, null)]);
  const active = [];
  for (const scope of reachable) {
    const { body } = scope;
    for (let i = 0; i < body.length; i++) {
      active.push(body[i]);
      if (body[i + 1] !== '(' || body[i - 1] === '.') continue;
      for (let owner = scope; owner; owner = owner.parent) {
        if (owner.params.includes(body[i])) break;
        const target = owner.helpers.get(body[i]);
        if (target) {
          // A method declaration has a body after its parameter list.
          if (body[closing(body, i + 1, '(', ')') + 1] !== '{') reachable.add(target);
          break;
        }
      }
    }
    active.push(';');
  }
  return active;
}

// Match tokens, never comments, example strings, or the MCP tools/list inventory.
function suiteTokens(suite, source) {
  const { tokens: parsed, errors } = tokenizeJsWithDiagnostics(source);
  if (errors.length) throw new Error(`Cannot tokenize scripts/${suite}.mjs at line ${errors[0].line}`);
  return parsed.map(t => t.type === 'string' ? ':' + t.value : t.value);
}

// The sandbox child dispatches a literal list of journeys. Only count captures
// inside those functions, and require actual configuration checks for settings.
function indexJourneys(source, add) {
  const tokens = suiteTokens('lib/smoke-journeys', source);
  const loop = tokens.findIndex((_, i) => matches(tokens, i, 'for', '(', 'const', 'journey', 'of', '['));
  if (loop < 0) return;
  const end = closing(tokens, loop + 5, '[', ']');
  if (!matches(tokens, end + 1, ')', '{')) return;
  const dispatch = tokens.slice(end + 3, closing(tokens, end + 2, '{', '}'));
  if (!dispatch.some((_, i) => matches(dispatch, i, 'await', 'journey', '(', 'ui', ')'))) return;
  const names = new Set(tokens.slice(loop + 6, end).filter(t => t !== ','));
  const record = (key, label) => add(key, 'smoke-remote:sandbox:' + label);
  for (let i = 0; i < tokens.length; i++) {
    if (!matches(tokens, i, 'async', 'function') || !names.has(tokens[i + 2])) continue;
    const start = closing(tokens, i + 3, '(', ')') + 1;
    if (tokens[start] !== '{') continue;
    const stop = closing(tokens, start, '{', '}');
    const body = tokens.slice(start + 1, stop);
    const has = (...parts) => body.some((_, j) => matches(body, j, ...parts));
    for (let j = 0; j < body.length; j++) {
      if (!matches(body, j, 'await', 'capture', '(') || !body[j + 3]?.startsWith(':') ||
          !matches(body, j + 4, ',') || !body[j + 5]?.startsWith(':') || body[j + 6] !== ',') continue;
      const label = body[j + 3].slice(1);
      const modal = body[j + 5].slice(1);
      record('modal:' + modal, label);
      if (modal === 'settings' && label === 'shortcut-reset' &&
          has('config', '(', ')', '.', 'keybindings', '?', '.', '[', ':doctor.askAgent', ']', '=', '=', '=', ':z') &&
          has('!', 'config', '(', ')', '.', 'keybindings', '?', '.', '[', ':doctor.askAgent', ']')) {
        record('setting:doctor.askAgent', label);
      }
    }
    const rows = body.findIndex((_, j) => matches(body, j, 'for', '(', 'const', '[', 'name', ',', 'value', ']', 'of', '['));
    if (rows >= 0) {
      const last = closing(body, rows + 9, '[', ']');
      if (!matches(body, last + 1, ')', '{')) continue;
      const steps = body.slice(last + 3, closing(body, last + 2, '{', '}'));
      const checks = (...parts) => steps.some((_, j) => matches(steps, j, ...parts));
      if (checks('await', 'capture', '(', ':settings-', '+', 'name', ',', ':settings', ',') &&
          checks('config', '(', ')', '[', 'name', ']', '=', '=', '=', 'value') &&
          checks('config', '(', ')', '[', 'name', ']', '=', '=', '=', 'DEFAULT_CONFIG', '[', 'name', ']')) {
        for (let j = rows + 10; j < last && body[j] === '['; j += 6) {
          if (body[j + 1]?.startsWith(':') && body[j + 2] === ',' && body[j + 4] === ']') {
            const key = body[j + 1].slice(1);
            record('setting:' + key, 'settings-' + key);
          }
        }
      }
    }
    i = stop;
  }
}

function indexSuite(suite, source, add, cli, read) {
  const values = suiteTokens(suite, source);
  const tokens = suite === 'e2e-mcp-smoke' ? mcpCalls(values) : values;
  const literal = i => tokens[i]?.startsWith(':') ? tokens[i].slice(1) : null;
  const at = (i, ...parts) => matches(tokens, i, ...parts);
  const has = (...parts) => tokens.some((_, i) => at(i, ...parts));

  function invocation(start, prefix = []) {
    const end = closing(tokens, start, '[', ']');
    const args = tokens.slice(start + 1, end);
    if (args.includes(':--help') || args.includes(':-h')) return;
    const [command, action] = [...prefix, literal(start + 1), literal(start + 3)];
    if (command) cli(suite, action && !action.startsWith('-') ? command + ' ' + action : command, [command, action]);
  }

  if (suite === 'smoke-remote' && has('await', 'runSandboxJourneys', '(') &&
      has('await', 'execAsync', '(', 'process', '.', 'execPath', ',', '[', 'path', '.', 'join', '(',
        '__dirname', ',', ':lib', ',', ':smoke-journeys.mjs', ')', ']')) {
    indexJourneys(read('lib/smoke-journeys'), add);
  }
  let preferences = false;
  for (let i = 0; i < tokens.length; i++) {
    if (suite === 'e2e-lifecycle-smoke' && at(i, 'runHm', '(', 'sandbox', ',', '[')) invocation(i + 4);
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
      if (at(i, 'runSandboxCli', '(', '[')) invocation(i + 2);
      // remoteJson can select RPC. Only explicit CLI calls count here.
      if (at(i, 'remoteCliJson', '(', '[')) invocation(i + 2, ['remote']);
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
        if (id === 'remote-spawn' && has('await', 'spawnOwnedHeadlessServer', '(') &&
            has('const', 'args', '=', '[', 'HM_BIN', ',', ':remote', ',', ':spawn', ',') &&
            has('spawn', '(', 'process', '.', 'execPath', ',', 'args')) {
          cli(suite, id, ['remote', 'spawn']);
        }
        if (id === 'view-mode-roundtrip' && at(i + 6, 'roundtrip', '.', 'ok')) add('setting:viewMode', suite + ':' + id);
        // New Preferences checks use the row key in the check ID.
        if (id.startsWith('setting:') && !at(i + 6, 'true')) add(id, suite + ':' + id);
      }
    }
    if (suite === 'pty-suite' && at(i, 'runPosixPtyScenario', '(', '{')) {
      const end = closing(tokens, i + 2, '{', '}');
      const steps = tokens.slice(i + 3, end);
      preferences = steps.some((_, j) => matches(steps, j, ':wait_screen', ',', 'contains', ':', ':Preferences')) &&
        steps.some((_, j) => matches(steps, j, ':wait_main_restored', ',', 'modalTitle', ':', ':Preferences'));
    }
    if (suite === 'pty-suite' && at(i, 'results', '.', 'push', '(', '{')) {
      if (preferences && at(i + 5, 'name', ':') && literal(i + 7)) add('modal:settings', suite + ':' + literal(i + 7));
      preferences = false;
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
  for (const { id, category, skipReason, args, expectExit } of cases) {
    if (expectExit?.length && expectExit.every(code => code === 2)) continue;
    if (skipReason || category === 'invalid' || category === 'help' || args.includes('--help') || args.includes('-h')) continue;
    cli('cli-matrix', id, args);
  }
  for (const suite of suites) indexSuite(suite, read(suite), add, cli, read);
  return index;
}
