import {
  COMMAND_SPECS,
  GLOBAL_FLAGS,
  GLOBAL_FLAG_SET,
  ROOT_ALLOWED_FLAGS,
  ROOT_FLAG_DESCRIPTIONS,
  FLAG_DESCRIPTIONS,
  VALUE_FLAGS,
  VALUE_FLAG_MAP,
  cleanSingleLine,
  findCommandSpec,
  CliError,
  throwMissingArgumentError,
} from './shared.js';
import { CONFIG_KEY_REGISTRY, getConfigValueCompletions } from '../config.js';
import { ALL_SUB_CATEGORIES } from '../catalog.js';
import { BUILTIN_THEMES } from '../themes.js';

const BUILTIN_THEME_IDS = Object.freeze(BUILTIN_THEMES.map((t) => t.id));
const DISCOVER_CATEGORY_SLUGS = Object.freeze(['all', ...ALL_SUB_CATEGORIES.map((c) => c.slug)]);

/**
 * Value-taking flags derived directly from `VALUE_FLAGS` in `src/cli/shared.js`.
 * Drives skip lists and argument completion across pwsh, bash, zsh, and fish.
 */
export const COMPLETION_VALUE_FLAGS = Object.freeze(VALUE_FLAGS.map((entry) => entry.flag));

// A value for these flags can be omitted before another option. The parser never
// consumes a dash-prefixed value for them, even on commands that require a value.
const OPTIONAL_VALUE_FLAGS = VALUE_FLAGS.filter((meta) => meta.optionalOnCommands?.length).map((meta) => meta.flag);
const REQUIRED_VALUE_FLAGS = COMPLETION_VALUE_FLAGS.filter((flag) => !OPTIONAL_VALUE_FLAGS.includes(flag));

const ROOT_ONLY_FLAGS = Object.freeze([...ROOT_ALLOWED_FLAGS].filter((f) => !GLOBAL_FLAG_SET.has(f)));

function resolveValueFlagChoices(meta, cmdName = null) {
  if (!meta) return null;
  if (meta.enumKind === 'theme') return BUILTIN_THEME_IDS;
  if (meta.enumKind === 'category') return DISCOVER_CATEGORY_SLUGS;
  if (cmdName && meta.valuesByCommand && Array.isArray(meta.valuesByCommand[cmdName]) && meta.valuesByCommand[cmdName].length > 0) {
    return meta.valuesByCommand[cmdName];
  }
  if (meta.flag === '--format' && cmdName) {
    const spec = findCommandSpec(cmdName);
    if (spec && !spec.allowedFlags.includes('--plain')) return ['text', 'json'];
  }
  if (meta.kind === 'enum' && Array.isArray(meta.values) && meta.values.length > 0) return meta.values;
  return null;
}

function resolveValuesByCommandMap(meta) {
  if (!meta?.valuesByCommand || typeof meta.valuesByCommand !== 'object') return null;
  if (meta.flag !== '--format') return meta.valuesByCommand;
  const map = { ...meta.valuesByCommand };
  for (const spec of COMMAND_SPECS) {
    if (!spec.allowedFlags.includes('--format') || map[spec.name]) continue;
    map[spec.name] = spec.allowedFlags.includes('--plain') ? ['text', 'json', 'plain'] : ['text', 'json'];
  }
  return map;
}

function getCommandAliases(cmdName) {
  const spec = COMMAND_SPECS.find((s) => s.name === cmdName);
  return spec ? [spec.name, ...spec.aliases] : [cmdName];
}

function zshLabelForMeta(meta) {
  if (meta?.flag === '--timeout') return 'duration';
  if (meta?.flag === '--on-drift') return 'policy';
  const name = String(meta?.flag || '').replace(/^-+/, '').trim();
  return name || 'value';
}

function buildConfigKeyValueCompletionEntries() {
  const seen = new Set();
  const entries = [];
  for (const spec of CONFIG_KEY_REGISTRY) {
    const vals = getConfigValueCompletions(spec.name, { themeIds: BUILTIN_THEME_IDS });
    if (vals.length === 0) continue;
    const keys = [spec.name, ...spec.aliases];
    for (const k of keys) {
      const lower = k.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      entries.push({ key: lower, values: vals });
    }
  }
  return entries;
}

export function generatePwshCompletion() {
  const esc = (s) => String(s).replace(/'/g, "''");
  const subEntries = COMMAND_SPECS.map((s) => `    '${esc(s.name)}' = '${esc(s.summary)}'`).join('\n');
  const flagMapEntries = COMMAND_SPECS.flatMap((s) => {
    const allFlags = [...new Set([...s.allowedFlags, ...GLOBAL_FLAGS])];
    const arr = allFlags.map((f) => `'${esc(f)}'`).join(', ');
    return [s.name, ...s.aliases].map((name) => `    '${esc(name)}' = @(${arr})`);
  }).join('\n');
  const subactionEntries = COMMAND_SPECS.filter((s) => Array.isArray(s.subactions) && s.subactions.length > 0)
    .flatMap((s) => {
      const arr = s.subactions.map((a) => `'${esc(a)}'`).join(', ');
      return [s.name, ...s.aliases].map((name) => `    '${esc(name)}' = @(${arr})`);
    })
    .concat([`    'help' = @(${COMMAND_SPECS.map((s) => `'${esc(s.name)}'`).join(', ')})`])
    .join('\n');
  const configValEntries = buildConfigKeyValueCompletionEntries()
    .map(({ key, values }) => `    '${esc(key)}' = @(${values.map((v) => `'${esc(v)}'`).join(', ')})`)
    .join('\n');
  const themeArr = BUILTIN_THEME_IDS.map((t) => `'${esc(t)}'`).join(', ');
  const categoryArr = DISCOVER_CATEGORY_SLUGS.map((c) => `'${esc(c)}'`).join(', ');
  const seenPwshFlagKeys = new Set();
  const flagDescEntries = Object.entries(FLAG_DESCRIPTIONS)
    .filter(([k]) => {
      const lower = k.toLowerCase();
      if (seenPwshFlagKeys.has(lower)) return false;
      seenPwshFlagKeys.add(lower);
      return true;
    })
    .map(([k, v]) => `    '${esc(k)}' = '${esc(v)}'`)
    .join('\n');
  const globalArr = GLOBAL_FLAGS.map((f) => `'${esc(f)}'`).join(', ');
  const rootOnlyArr = ROOT_ONLY_FLAGS.map((f) => `'${esc(f)}'`).join(', ');
  const rootFlagDescEntries = Object.entries(ROOT_FLAG_DESCRIPTIONS)
    .map(([k, v]) => `    '${esc(k)}' = '${esc(v)}'`)
    .join('\n');
  const pwshSkipExpr = REQUIRED_VALUE_FLAGS.map((f) => `$tok -eq '${esc(f)}'`).join(' -or ');
  const pwshEnumChecks = VALUE_FLAGS.map((meta) => {
    if (meta.enumKind === 'theme') {
      return `  if ($prevToken -eq '--theme') {\n    foreach ($th in $themeIds) {\n      if ($th -like "$wordToComplete*") {\n        $results += [System.Management.Automation.CompletionResult]::new($th, $th, 'ParameterValue', "Theme ($th)")\n      }\n    }\n    return $results\n  }`;
    }
    if (meta.enumKind === 'category') {
      return `  if ($prevToken -eq '--category') {\n    foreach ($cat in $categorySlugs) {\n      if ($cat -like "$wordToComplete*") {\n        $results += [System.Management.Automation.CompletionResult]::new($cat, $cat, 'ParameterValue', "Discover category ($cat)")\n      }\n    }\n    return $results\n  }`;
    }
    const vbc = resolveValuesByCommandMap(meta);
    if (meta.kind === 'enum' && vbc) {
      const label = esc(meta.flag.replace(/^--/, ''));
      const branches = Object.entries(vbc)
        .map(([cmdName, list]) => {
          const names = getCommandAliases(cmdName)
            .map((n) => `'${esc(n)}'`)
            .join(', ');
          const vals = list.map((v) => `'${esc(v)}'`).join(', ');
          return `      { @(${names}) -contains $_ } { @(${vals}) }`;
        })
        .join('\n');
      const fallbackVals = (meta.values || []).map((v) => `'${esc(v)}'`).join(', ');
      return `  if ($prevToken -eq '${esc(meta.flag)}') {\n    $enumVals = switch ($activeCmd) {\n${branches}\n      default { @(${fallbackVals}) }\n    }\n    foreach ($val in $enumVals) {\n      if ($val -like "$wordToComplete*") {\n        $results += [System.Management.Automation.CompletionResult]::new($val, $val, 'ParameterValue', "${label} ($val)")\n      }\n    }\n    return $results\n  }`;
    }
    if (meta.kind === 'enum' && Array.isArray(meta.values) && meta.values.length > 0) {
      const vals = meta.values.map((v) => `'${esc(v)}'`).join(', ');
      const label = esc(meta.flag.replace(/^--/, ''));
      return `  if ($prevToken -eq '${esc(meta.flag)}') {\n    foreach ($val in @(${vals})) {\n      if ($val -like "$wordToComplete*") {\n        $results += [System.Management.Automation.CompletionResult]::new($val, $val, 'ParameterValue', "${label} ($val)")\n      }\n    }\n    return $results\n  }`;
    }
    return null;
  })
    .filter(Boolean)
    .join('\n');

  return `# PowerShell completion for harness-mgr (hm)
# Opt-in install: add the line below to your PowerShell $PROFILE:
#   hm completion pwsh | Out-String | Invoke-Expression

Register-ArgumentCompleter -Native -CommandName @('hm', 'harness-mgr') -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)

  $subcommands = [ordered]@{
${subEntries}
  }
  $subcommandFlags = @{
${flagMapEntries}
  }
  $subcommandArgs = @{
${subactionEntries}
  }
  $configKeyValues = @{
${configValEntries}
  }
  $themeIds = @(${themeArr})
  $categorySlugs = @(${categoryArr})
  $flagDescriptions = @{
${flagDescEntries}
  }
  $rootFlagDescriptions = @{
${rootFlagDescEntries}
  }
  $globalFlags = @(${globalArr})
  $rootOnlyFlags = @(${rootOnlyArr})

  $results = @()
  $elementsBeforeCursor = @()
  foreach ($el in $commandAst.CommandElements | Select-Object -Skip 1) {
    if ($el.Extent.EndOffset -le $cursorPosition -and -not ($el.Extent.Text -eq $wordToComplete -and $el.Extent.EndOffset -eq $cursorPosition)) {
      $elementsBeforeCursor += $el.Extent.Text
    }
  }
  $prevToken = if ($elementsBeforeCursor.Count -gt 0) { $elementsBeforeCursor[$elementsBeforeCursor.Count - 1] } else { $null }

  $activeCmd = $null
  $positionalBeforeCursor = @()
  $skipNext = $false
  $optionalValue = $false
  foreach ($tok in $elementsBeforeCursor) {
    if ($optionalValue) {
      $optionalValue = $false
      if (-not $tok.StartsWith('-')) { continue }
    }
    if ($skipNext) { $skipNext = $false; continue }
    if (${OPTIONAL_VALUE_FLAGS.map((f) => `$tok -eq '${esc(f)}'`).join(' -or ')}) { $optionalValue = $true; continue }
    if (${pwshSkipExpr}) { $skipNext = $true; continue }
    if ($tok.StartsWith('-')) { continue }
    if (-not $activeCmd) {
      $activeCmd = $tok.ToLowerInvariant()
    } else {
      $positionalBeforeCursor += $tok
    }
  }
${pwshEnumChecks}

  if (-not $activeCmd) {
    if ($wordToComplete.StartsWith('-')) {
      foreach ($f in ($globalFlags + $rootOnlyFlags)) {
        if ($f -like "$wordToComplete*") {
          $tip = if ($rootFlagDescriptions.ContainsKey($f)) { $rootFlagDescriptions[$f] } elseif ($flagDescriptions.ContainsKey($f)) { $flagDescriptions[$f] } else { $f }
          $results += [System.Management.Automation.CompletionResult]::new($f, $f, 'ParameterName', $tip)
        }
      }
    } else {
      foreach ($kv in $subcommands.GetEnumerator()) {
        if ($kv.Key -like "$wordToComplete*") {
          $results += [System.Management.Automation.CompletionResult]::new($kv.Key, $kv.Key, 'Command', $kv.Value)
        }
      }
    }
    return $results
  }

  if ($wordToComplete.StartsWith('-')) {
    $flagsForCmd = if ($subcommandFlags.ContainsKey($activeCmd)) { $subcommandFlags[$activeCmd] } else { $globalFlags }
    foreach ($f in $flagsForCmd) {
      if ($f -like "$wordToComplete*") {
        $tip = if ($flagDescriptions.ContainsKey($f)) { $flagDescriptions[$f] } else { $f }
        $results += [System.Management.Automation.CompletionResult]::new($f, $f, 'ParameterName', $tip)
      }
    }
    return $results
  }

  if ($activeCmd -eq 'config' -and $positionalBeforeCursor.Count -eq 1) {
    $cfgKey = $positionalBeforeCursor[0].ToLowerInvariant()
    if ($configKeyValues.ContainsKey($cfgKey)) {
      foreach ($val in $configKeyValues[$cfgKey]) {
        if ($val -like "$wordToComplete*") {
          $results += [System.Management.Automation.CompletionResult]::new($val, $val, 'ParameterValue', "$cfgKey value ($val)")
        }
      }
    }
    return $results
  }

  if ($positionalBeforeCursor.Count -eq 0 -and $subcommandArgs.ContainsKey($activeCmd)) {
    foreach ($arg in $subcommandArgs[$activeCmd]) {
      if ($arg -like "$wordToComplete*") {
        $results += [System.Management.Automation.CompletionResult]::new($arg, $arg, 'ParameterValue', $arg)
      }
    }
  }
  return $results
}
`;
}

export function generateBashCompletion() {
  const allCmdNames = COMMAND_SPECS.map((s) => s.name).join(' ');
  const globalStr = GLOBAL_FLAGS.join(' ');
  const rootOnlyStr = ROOT_ONLY_FLAGS.join(' ');
  const themeStr = BUILTIN_THEME_IDS.join(' ');
  const categoryStr = DISCOVER_CATEGORY_SLUGS.join(' ');
  const bashSkipCase = COMPLETION_VALUE_FLAGS.join('|');
  const bashEnumChecks = VALUE_FLAGS.map((meta) => {
    const vbc = resolveValuesByCommandMap(meta);
    if (meta.kind === 'enum' && vbc) {
      const cases = Object.entries(vbc)
        .map(([cmdName, list]) => `      ${getCommandAliases(cmdName).join('|')}) flag_vals="${list.join(' ')}" ;;`)
        .join('\n');
      const fallback = Array.isArray(meta.values) ? meta.values.join(' ') : '';
      return `  if [[ "$prev" == "${meta.flag}" ]] || [[ "$prev" == "=" && "$COMP_CWORD" -ge 2 && "\${COMP_WORDS[COMP_CWORD-2]}" == "${meta.flag}" ]]; then\n    local flag_vals="${fallback}"\n    case "$cmd" in\n${cases}\n    esac\n    COMPREPLY=( $(compgen -W "$flag_vals" -- "$cur") )\n    return 0\n  fi`;
    }
    const wordExpr =
      meta.enumKind === 'theme'
        ? '"$theme_ids"'
        : meta.enumKind === 'category'
          ? '"$category_slugs"'
          : meta.kind === 'enum' && Array.isArray(meta.values) && meta.values.length > 0
            ? `"${meta.values.join(' ')}"`
            : null;
    if (!wordExpr) return null;
    return `  if [[ "$prev" == "${meta.flag}" ]] || [[ "$prev" == "=" && "$COMP_CWORD" -ge 2 && "\${COMP_WORDS[COMP_CWORD-2]}" == "${meta.flag}" ]]; then\n    COMPREPLY=( $(compgen -W ${wordExpr} -- "$cur") )\n    return 0\n  fi`;
  })
    .filter(Boolean)
    .join('\n\n');
  const flagCases = COMMAND_SPECS.map((s) => {
    const names = [s.name, ...s.aliases].join('|');
    const fl = [...new Set([...s.allowedFlags, ...GLOBAL_FLAGS])].join(' ');
    return `      ${names}) opts="${fl}" ;;`;
  }).join('\n');
  const argCases = COMMAND_SPECS.filter((s) => Array.isArray(s.subactions) && s.subactions.length > 0)
    .map((s) => {
      const names = [s.name, ...s.aliases].join('|');
      return `      ${names}) subargs="${s.subactions.join(' ')}" ;;`;
    })
    .concat([`      help) subargs="${allCmdNames}" ;;`])
    .join('\n');
  const configValCases = CONFIG_KEY_REGISTRY.map((spec) => {
    const vals = getConfigValueCompletions(spec.name, { themeIds: BUILTIN_THEME_IDS });
    if (vals.length === 0) return null;
    const names = [...new Set([spec.name.toLowerCase(), ...spec.aliases.map((a) => a.toLowerCase())])].join('|');
    return `        ${names}) cfgvals="${vals.join(' ')}" ;;`;
  })
    .filter(Boolean)
    .join('\n');

  return `# Bash completion for harness-mgr (hm)
# Opt-in install: eval "$(hm completion bash)"
# Or save to: "\${XDG_DATA_HOME:-$HOME/.local/share}/bash-completion/completions/hm"

_hm_completions() {
  local cur prev cmd i skip pos_count config_key
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"

  local commands="${allCmdNames}"
  local global_flags="${globalStr}"
  local root_flags="${rootOnlyStr}"
  local theme_ids="${themeStr}"
  local category_slugs="${categoryStr}"

  cmd=""
  config_key=""
  pos_count=0
  skip=0
  for ((i = 1; i < COMP_CWORD; i++)); do
    if ((skip > 0)); then
      skip=$((skip - 1))
      continue
    fi
    case "\${COMP_WORDS[i]}" in
      ${bashSkipCase})
        if [[ "\${COMP_WORDS[i+1]}" == -* ]]; then
          case "\${COMP_WORDS[i]}" in ${OPTIONAL_VALUE_FLAGS.join('|')}) continue ;; esac
        fi
        if [[ "\${COMP_WORDS[i+1]}" == "=" ]]; then
          skip=2
        else
          skip=1
        fi
        continue
        ;;
      -*) continue ;;
      *)
        if [[ -z "$cmd" ]]; then
          cmd="\${COMP_WORDS[i]}"
        else
          ((++pos_count))
          if ((pos_count == 1)); then
            config_key="\${COMP_WORDS[i]}"
          fi
        fi
        ;;
    esac
  done

${bashEnumChecks}

  if [[ -z "$cmd" ]]; then
    if [[ "$cur" == -* ]]; then
      COMPREPLY=( $(compgen -W "$global_flags $root_flags" -- "$cur") )
    else
      COMPREPLY=( $(compgen -W "$commands" -- "$cur") )
    fi
    return 0
  fi

  if [[ "$cur" == -* ]]; then
    local opts="$global_flags"
    case "$cmd" in
${flagCases}
    esac
    COMPREPLY=( $(compgen -W "$opts" -- "$cur") )
    return 0
  fi

  if [[ "$cmd" == "config" && "$pos_count" -eq 1 ]]; then
    local cfgvals=""
    local lc_key
    lc_key="$(printf '%s' "$config_key" | tr '[:upper:]' '[:lower:]')"
    case "$lc_key" in
${configValCases}
    esac
    if [[ -n "$cfgvals" ]]; then
      COMPREPLY=( $(compgen -W "$cfgvals" -- "$cur") )
    fi
    return 0
  fi

  if ((pos_count == 0)); then
    local subargs=""
    case "$cmd" in
${argCases}
    esac
    if [[ -n "$subargs" ]]; then
      COMPREPLY=( $(compgen -W "$subargs" -- "$cur") )
    fi
  fi
  return 0
}

complete -F _hm_completions hm harness-mgr
`;
}

export function generateZshCompletion() {
  const escZsh = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "'\\''").replace(/:/g, '\\:');
  const cmdDescs = COMMAND_SPECS.map((s) => `    '${escZsh(s.name)}:${escZsh(s.summary)}'`).join('\n');
  const formatZshFlagSpec = (f, cmdName = null, isRoot = false) => {
    const desc = (isRoot && ROOT_FLAG_DESCRIPTIONS[f]) || FLAG_DESCRIPTIONS[f] || f;
    const base = `${escZsh(f)}[${escZsh(desc)}]`;
    const meta = VALUE_FLAG_MAP.get(f);
    if (!meta || (cmdName && Array.isArray(meta.booleanOnCommands) && meta.booleanOnCommands.includes(cmdName))) {
      return `'${base}'`;
    }
    if (meta.optionalOnCommands?.includes(cmdName)) {
      return meta.kind === 'path' || meta.flag === '--diff'
        ? `'${base}::file:_files'`
        : `'${base}::${escZsh(zshLabelForMeta(meta))}: '`;
    }
    const choices = resolveValueFlagChoices(meta, cmdName);
    if (choices && choices.length > 0) {
      return `'${base}:${escZsh(zshLabelForMeta(meta))}:(${choices.join(' ')})'`;
    }
    if (meta.kind === 'dir') return `'${base}:directory:_directories'`;
    if (meta.kind === 'path') return `'${base}:file:_files'`;
    return `'${base}:${escZsh(zshLabelForMeta(meta))}: '`;
  };
  const globalSpecs = GLOBAL_FLAGS.map((f) => formatZshFlagSpec(f, null, false)).join(' ');
  const rootOnlySpecs = ROOT_ONLY_FLAGS.map((f) => formatZshFlagSpec(f, null, true)).join(' ');
  const zshConfigValCases = CONFIG_KEY_REGISTRY.map((spec) => {
    const vals = getConfigValueCompletions(spec.name, { themeIds: BUILTIN_THEME_IDS });
    if (vals.length === 0) return null;
    const names = [...new Set([spec.name.toLowerCase(), ...spec.aliases.map((a) => a.toLowerCase())])].join('|');
    return `            ${names})\n              _values 'config value' ${vals.join(' ')}\n              ;;`;
  })
    .filter(Boolean)
    .join('\n');
  const cases = COMMAND_SPECS.map((s) => {
    const names = [s.name, ...s.aliases].join('|');
    const fl = [...new Set([...s.allowedFlags, ...GLOBAL_FLAGS])]
      .map((f) => formatZshFlagSpec(f, s.name, false))
      .join(' ');
    const subvals =
      s.name === 'help'
        ? COMMAND_SPECS.map((cSpec) => cSpec.name)
        : Array.isArray(s.subactions)
          ? s.subactions
          : [];
    if (s.name === 'config') {
      return `      ${names})\n        local -a line\n        _arguments -s -C ${fl} '1:setting:(${subvals.join(' ')})' '2:value:->config_val'\n        if [[ "$state" == "config_val" ]]; then\n          case "\${line[1]:l}" in\n${zshConfigValCases}\n          esac\n        fi\n        ;;`;
    }
    const argPart = subvals.length > 0 ? ` '1:subaction:(${subvals.join(' ')})'` : '';
    return `      ${names})\n        _arguments -s ${fl}${argPart}\n        ;;`;
  }).join('\n');

  return `#compdef hm harness-mgr
# Zsh completion for harness-mgr (hm)
# Opt-in install: eval "$(hm completion zsh)"
# Or place in your $fpath as _hm

_hm() {
  local -a commands
  commands=(
${cmdDescs}
  )

  _arguments -C \\
    ${globalSpecs} \\
    ${rootOnlySpecs} \\
    '1:command:->cmd' \\
    '*::arg:->args'

  case "$state" in
    cmd)
      _describe -t commands 'hm command' commands
      ;;
    args)
      case "$words[1]" in
${cases}
      esac
      ;;
  esac
}

if [[ "$funcstack[1]" == "_hm" ]]; then
  _hm "$@"
elif (( $+functions[compdef] )); then
  compdef _hm hm harness-mgr
fi
`;
}

export function generateFishCompletion() {
  const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const flagLine = (flag, condition, cmdName = null, isRoot = false) => {
    const opt = flag.startsWith('--') ? `-l ${flag.slice(2)}` : `-s ${flag.slice(1)}`;
    const cond = condition ? (condition.includes(' ') ? ` -n '${condition}'` : ` -n ${condition}`) : '';
    const meta = VALUE_FLAG_MAP.get(flag);
    const takesValue = Boolean(
      meta && !(cmdName && Array.isArray(meta.booleanOnCommands) && meta.booleanOnCommands.includes(cmdName))
    );
    let value = '';
    if (meta?.optionalOnCommands?.includes(cmdName)) {
      value = meta.kind === 'path' || meta.flag === '--diff' ? ' -F' : '';
    } else if (takesValue) {
      const choices = resolveValueFlagChoices(meta, cmdName);
      if (choices && choices.length > 0) value = ` -x -a '${esc(choices.join(' '))}'`;
      else if (meta.kind === 'dir' || meta.kind === 'path') value = ' -r -F';
      else value = ' -x';
    }
    const desc = (isRoot && ROOT_FLAG_DESCRIPTIONS[flag]) || FLAG_DESCRIPTIONS[flag] || ROOT_FLAG_DESCRIPTIONS[flag] || '';
    return `complete -c hm${cond} ${opt}${value}${desc ? ` -d '${esc(desc)}'` : ''}`;
  };

  const commandLines = COMMAND_SPECS.map(
    (s) => `complete -c hm -n __hm_no_command -a '${esc(s.name)}' -d '${esc(s.summary)}'`
  ).join('\n');
  const rootFlagLines = ROOT_ONLY_FLAGS.map((f) => flagLine(f, '__hm_no_command', null, true)).join('\n');
  const globalLines = GLOBAL_FLAGS.map((f) => flagLine(f, '')).join('\n');
  const perCommandLines = COMMAND_SPECS.flatMap((s) => {
    const names = [s.name, ...s.aliases].join(' ');
    return [...new Set(s.allowedFlags)]
      .filter((f) => !GLOBAL_FLAG_SET.has(f))
      .map((f) => flagLine(f, `__hm_using_command ${names}`, s.name));
  }).join('\n');
  const subactionLines = COMMAND_SPECS.filter((s) => Array.isArray(s.subactions) && s.subactions.length > 0)
    .map((s) => ({ names: [s.name, ...s.aliases].join(' '), values: s.subactions }))
    .concat([{ names: 'help', values: COMMAND_SPECS.map((s) => s.name) }])
    .map(({ names, values }) => `complete -c hm -n '__hm_needs_subaction ${names}' -a '${esc(values.join(' '))}'`)
    .join('\n');
  const configValueLines = buildConfigKeyValueCompletionEntries()
    .map(({ key, values }) => `complete -c hm -n '__hm_config_value_for ${esc(key)}' -a '${esc(values.join(' '))}'`)
    .join('\n');

  return `# Fish completion for harness-mgr (hm)
# Opt-in install: hm completion fish | source
# Or save to: ~/.config/fish/completions/hm.fish

# Print the positional words typed so far (subcommand first), skipping flags and flag values.
function __hm_positionals
    set -l tokens (commandline -opc)
    set -e tokens[1]
    set -l skip 0
    set -l optional_value 0
    for tok in $tokens
        if test $optional_value -eq 1
            set optional_value 0
            string match -q -- '-*' "$tok"; or continue
        end
        if test $skip -eq 1
            set skip 0
            continue
        end
        switch $tok
            case ${OPTIONAL_VALUE_FLAGS.join(' ')}
                set optional_value 1
            case ${REQUIRED_VALUE_FLAGS.join(' ')}
                set skip 1
            case '-*'
                continue
            case '*'
                echo $tok
        end
    end
end

function __hm_no_command
    test (count (__hm_positionals)) -eq 0
end

function __hm_using_command
    set -l pos (__hm_positionals)
    test (count $pos) -ge 1; and contains -- $pos[1] $argv
end

function __hm_needs_subaction
    set -l pos (__hm_positionals)
    test (count $pos) -eq 1; and contains -- $pos[1] $argv
end

function __hm_config_value_for
    set -l pos (__hm_positionals)
    test (count $pos) -eq 2; and test "$pos[1]" = config; and test (string lower -- $pos[2]) = "$argv[1]"
end

complete -c hm -f
complete -c harness-mgr -w hm

# Subcommands
${commandLines}
${rootFlagLines}

# Global options
${globalLines}

# Subcommand options
${perCommandLines}

# Subcommand arguments
${subactionLines}

# Config values
${configValueLines}
`;
}

export function cmdCompletion(ctx) {
  const { positional } = ctx;
  const shell = positional[0]?.toLowerCase();
  if (shell === 'pwsh' || shell === 'powershell') {
    process.stdout.write(generatePwshCompletion());
    return;
  }
  if (shell === 'bash') {
    process.stdout.write(generateBashCompletion());
    return;
  }
  if (shell === 'zsh') {
    process.stdout.write(generateZshCompletion());
    return;
  }
  if (shell === 'fish') {
    process.stdout.write(generateFishCompletion());
    return;
  }
  const spec = findCommandSpec('completion');
  if (!shell) {
    throwMissingArgumentError(spec, 'Missing required shell <pwsh|bash|zsh|fish>.');
  }
  throw new CliError(`Unsupported shell "${cleanSingleLine(shell)}". Supported shells: pwsh (alias: powershell), bash, zsh, fish.`, {
    exitCode: 2,
    code: 'INVALID_ARG',
    usage: spec?.usage || 'hm completion <pwsh|bash|zsh|fish>',
    examples: spec?.examples?.slice(0, 2) || ['hm completion pwsh', 'hm completion bash'],
    hint: "Run 'hm completion --help' for details.",
  });
}
