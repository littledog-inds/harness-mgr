import {
  COMMAND_SPECS,
  GLOBAL_FLAGS,
  ROOT_FLAG_DESCRIPTIONS,
  FLAG_DESCRIPTIONS,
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
  $globalFlags = @(${globalArr})

  $tokens = @()
  foreach ($el in $commandAst.CommandElements | Select-Object -Skip 1) {
    $tokens += $el.Extent.Text
  }

  $results = @()
  $elementsBeforeCursor = @()
  foreach ($el in $commandAst.CommandElements | Select-Object -Skip 1) {
    if ($el.Extent.EndOffset -le $cursorPosition -and -not ($el.Extent.Text -eq $wordToComplete -and $el.Extent.EndOffset -eq $cursorPosition)) {
      $elementsBeforeCursor += $el.Extent.Text
    }
  }
  $prevToken = if ($elementsBeforeCursor.Count -gt 0) { $elementsBeforeCursor[$elementsBeforeCursor.Count - 1] } else { $null }
  if ($prevToken -eq '--timeout') {
    foreach ($dur in @('5s', '10s', '30s', '60s', '2m')) {
      if ($dur -like "$wordToComplete*") {
        $results += [System.Management.Automation.CompletionResult]::new($dur, $dur, 'ParameterValue', "Network timeout ($dur)")
      }
    }
    return $results
  }
  if ($prevToken -eq '--theme') {
    foreach ($th in $themeIds) {
      if ($th -like "$wordToComplete*") {
        $results += [System.Management.Automation.CompletionResult]::new($th, $th, 'ParameterValue', "Theme ($th)")
      }
    }
    return $results
  }
  if ($prevToken -eq '--format') {
    foreach ($fmt in @('text', 'json', 'github')) {
      if ($fmt -like "$wordToComplete*") {
        $results += [System.Management.Automation.CompletionResult]::new($fmt, $fmt, 'ParameterValue', "Output format ($fmt)")
      }
    }
    return $results
  }
  if ($prevToken -eq '--scope') {
    foreach ($scope in @('focused', 'full')) {
      if ($scope -like "$wordToComplete*") {
        $results += [System.Management.Automation.CompletionResult]::new($scope, $scope, 'ParameterValue', "Diagnostic scope ($scope)")
      }
    }
    return $results
  }
  if ($prevToken -eq '--category') {
    foreach ($cat in $categorySlugs) {
      if ($cat -like "$wordToComplete*") {
        $results += [System.Management.Automation.CompletionResult]::new($cat, $cat, 'ParameterValue', "Discover category ($cat)")
      }
    }
    return $results
  }

  $activeCmd = $null
  $positionalBeforeCursor = @()
  $skipNext = $false
  foreach ($tok in $elementsBeforeCursor) {
    if ($skipNext) { $skipNext = $false; continue }
    if ($tok -eq '--theme' -or $tok -eq '--limit' -or $tok -eq '--timeout' -or $tok -eq '--diff' -or $tok -eq '--category' -or $tok -eq '--note' -or $tok -eq '--action' -or $tok -eq '--cwd' -or $tok -eq '--format' -or $tok -eq '--scope' -or $tok -eq '--title' -or $tok -eq '--description' -or $tok -eq '--save' -or $tok -eq '--url' -or $tok -eq '--token-file' -or $tok -eq '--ca' -or $tok -eq '--pid' -or $tok -eq '--session' -or $tok -eq '--cols' -or $tok -eq '--rows' -or $tok -eq '--out' -or $tok -eq '--actions' -or $tok -eq '--thresholds' -or $tok -eq '--scenario' -or $tok -eq '--remote-listen' -or $tok -eq '--remote-tls-cert' -or $tok -eq '--remote-tls-key' -or $tok -eq '--remote-ttl' -or $tok -eq '--tab' -or $tok -eq '--modal' -or $tok -eq '--text' -or $tok -eq '--source' -or $tok -eq '--targets' -or $tok -eq '--on-drift' -or $tok -eq '--days' -or $tok -eq '--repo') { $skipNext = $true; continue }
    if ($tok.StartsWith('-')) { continue }
    if (-not $activeCmd) {
      $activeCmd = $tok.ToLowerInvariant()
    } else {
      $positionalBeforeCursor += $tok
    }
  }

  if (-not $activeCmd) {
    if ($wordToComplete.StartsWith('-')) {
      foreach ($f in $globalFlags) {
        if ($f -like "$wordToComplete*") {
          $tip = if ($flagDescriptions.ContainsKey($f)) { $flagDescriptions[$f] } else { $f }
          $results += [System.Management.Automation.CompletionResult]::new($f, $f, 'ParameterName', $tip)
        }
      }
      if ('--update' -like "$wordToComplete*") {
        $results += [System.Management.Automation.CompletionResult]::new('--update', '--update', 'ParameterName', '${esc(ROOT_FLAG_DESCRIPTIONS['--update'])}')
      }
      if ('-U' -like "$wordToComplete*") {
        $results += [System.Management.Automation.CompletionResult]::new('-U', '-U', 'ParameterName', '${esc(ROOT_FLAG_DESCRIPTIONS['-U'])}')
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
  const themeStr = BUILTIN_THEME_IDS.join(' ');
  const categoryStr = DISCOVER_CATEGORY_SLUGS.join(' ');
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
  local theme_ids="${themeStr}"
  local category_slugs="${categoryStr}"

  if [[ "$prev" == "--timeout" ]] || [[ "$prev" == "=" && "$COMP_CWORD" -ge 2 && "\${COMP_WORDS[COMP_CWORD-2]}" == "--timeout" ]]; then
    COMPREPLY=( $(compgen -W "5s 10s 30s 60s 2m" -- "$cur") )
    return 0
  fi

  if [[ "$prev" == "--theme" ]] || [[ "$prev" == "=" && "$COMP_CWORD" -ge 2 && "\${COMP_WORDS[COMP_CWORD-2]}" == "--theme" ]]; then
    COMPREPLY=( $(compgen -W "$theme_ids" -- "$cur") )
    return 0
  fi

  if [[ "$prev" == "--format" ]] || [[ "$prev" == "=" && "$COMP_CWORD" -ge 2 && "\${COMP_WORDS[COMP_CWORD-2]}" == "--format" ]]; then
    COMPREPLY=( $(compgen -W "text json github" -- "$cur") )
    return 0
  fi

  if [[ "$prev" == "--scope" ]] || [[ "$prev" == "=" && "$COMP_CWORD" -ge 2 && "\${COMP_WORDS[COMP_CWORD-2]}" == "--scope" ]]; then
    COMPREPLY=( $(compgen -W "focused full" -- "$cur") )
    return 0
  fi

  if [[ "$prev" == "--category" ]] || [[ "$prev" == "=" && "$COMP_CWORD" -ge 2 && "\${COMP_WORDS[COMP_CWORD-2]}" == "--category" ]]; then
    COMPREPLY=( $(compgen -W "$category_slugs" -- "$cur") )
    return 0
  fi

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
      --theme|--limit|--timeout|--diff|--category|--note|--action|--cwd|--format|--scope|--title|--description|--save|--url|--token-file|--ca|--pid|--session|--cols|--rows|--out|--actions|--thresholds|--scenario|--remote-listen|--remote-tls-cert|--remote-tls-key|--remote-ttl|--tab|--modal|--text|--source|--targets|--on-drift|--days|--repo)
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

  if [[ -z "$cmd" ]]; then
    if [[ "$cur" == -* ]]; then
      COMPREPLY=( $(compgen -W "$global_flags --update -U" -- "$cur") )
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
  const themeStr = BUILTIN_THEME_IDS.join(' ');
  const categoryStr = DISCOVER_CATEGORY_SLUGS.join(' ');
  const formatZshFlagSpec = (f) => {
    const base = `${escZsh(f)}[${escZsh(FLAG_DESCRIPTIONS[f] || f)}]`;
    if (f === '--timeout') return `'${base}:duration:(5s 10s 30s 60s 2m)'`;
    if (f === '--theme') return `'${base}:theme:(${themeStr})'`;
    if (f === '--format') return `'${base}:format:(text json github)'`;
    if (f === '--scope') return `'${base}:scope:(focused full)'`;
    if (f === '--category') return `'${base}:category:(${categoryStr})'`;
    if (f === '--cwd') return `'${base}:directory:_directories'`;
    if (f === '--save' || f === '--out' || f === '--thresholds') return `'${base}:file:_files'`;
    if (f === '--source') return `'${base}:file:_files'`;
    if (f === '--on-drift') return `'${base}:policy:(keep-local pull overwrite)'`;
    return `'${base}'`;
  };
  const globalSpecs = GLOBAL_FLAGS.map(formatZshFlagSpec).join(' ');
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
      .map(formatZshFlagSpec)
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
    '--update[${escZsh(ROOT_FLAG_DESCRIPTIONS['--update'])}]' \\
    '-U[${escZsh(ROOT_FLAG_DESCRIPTIONS['-U'])}]' \\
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

/**
 * Value-taking flags, in the order of the pwsh and bash skip lists above (a unit test keeps the three equal).
 * Fish uses the list to skip flag values when it counts positionals and to mark flags that need an argument.
 */
export const COMPLETION_VALUE_FLAGS = Object.freeze([
  '--theme', '--limit', '--timeout', '--diff', '--category', '--note', '--action', '--cwd', '--format', '--scope', '--title',
  '--description', '--save', '--url', '--token-file', '--ca', '--pid', '--session', '--cols', '--rows', '--out', '--actions', '--thresholds', '--scenario',
  '--remote-listen', '--remote-tls-cert', '--remote-tls-key', '--remote-ttl', '--tab', '--modal', '--text', '--source',
  '--targets', '--on-drift', '--days', '--repo',
]);

const FISH_PATH_VALUE_FLAGS = new Set([
  '--cwd', '--save', '--source', '--token-file', '--ca', '--remote-tls-cert', '--remote-tls-key', '--repo', '--out', '--thresholds',
]);

export function generateFishCompletion() {
  const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const themeStr = BUILTIN_THEME_IDS.join(' ');
  const fixedValues = {
    '--timeout': '5s 10s 30s 60s 2m',
    '--theme': themeStr,
    '--format': 'text json github',
    '--scope': 'focused full',
    '--on-drift': 'keep-local pull overwrite',
  };
  // `--session` takes a value on `hm remote` and is a boolean launch target on `hm launch`.
  const takesValue = (flag, cmdName) =>
    COMPLETION_VALUE_FLAGS.includes(flag) && !(flag === '--session' && cmdName === 'launch');
  const flagLine = (flag, condition, cmdName = null) => {
    const opt = flag.startsWith('--') ? `-l ${flag.slice(2)}` : `-s ${flag.slice(1)}`;
    const cond = condition ? ` -n '${condition}'` : '';
    let value = '';
    if (takesValue(flag, cmdName)) {
      if (fixedValues[flag]) value = ` -x -a '${esc(fixedValues[flag])}'`;
      else if (FISH_PATH_VALUE_FLAGS.has(flag)) value = ' -r -F';
      else value = ' -x';
    }
    const desc = FLAG_DESCRIPTIONS[flag] || ROOT_FLAG_DESCRIPTIONS[flag] || '';
    return `complete -c hm${cond} ${opt}${value}${desc ? ` -d '${esc(desc)}'` : ''}`;
  };

  const globalSet = new Set(GLOBAL_FLAGS);
  const commandLines = COMMAND_SPECS.map(
    (s) => `complete -c hm -n __hm_no_command -a '${esc(s.name)}' -d '${esc(s.summary)}'`
  ).join('\n');
  const globalLines = GLOBAL_FLAGS.map((f) => flagLine(f, '')).join('\n');
  const perCommandLines = COMMAND_SPECS.flatMap((s) => {
    const names = [s.name, ...s.aliases].join(' ');
    return [...new Set(s.allowedFlags)]
      .filter((f) => !globalSet.has(f))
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
    for tok in $tokens
        if test $skip -eq 1
            set skip 0
            continue
        end
        switch $tok
            case ${COMPLETION_VALUE_FLAGS.join(' ')}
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
complete -c hm -n __hm_no_command -l update -d '${esc(ROOT_FLAG_DESCRIPTIONS['--update'])}'
complete -c hm -n __hm_no_command -s U -d '${esc(ROOT_FLAG_DESCRIPTIONS['-U'])}'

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
