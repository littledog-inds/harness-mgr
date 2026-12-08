import {
  COMMAND_SPECS,
  GLOBAL_FLAGS,
  FLAG_DESCRIPTIONS,
  cleanSingleLine,
  findCommandSpec,
  CliError,
  throwMissingArgumentError,
} from './shared.js';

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

  $activeCmd = $null
  $skipNext = $false
  foreach ($tok in $tokens) {
    if ($skipNext) { $skipNext = $false; continue }
    if ($tok -eq '--theme' -or $tok -eq '--limit' -or $tok -eq '--timeout') { $skipNext = $true; continue }
    if ($tok -eq $wordToComplete) { continue }
    if (-not $tok.StartsWith('-')) {
      $activeCmd = $tok.ToLowerInvariant()
      break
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

  if ($subcommandArgs.ContainsKey($activeCmd)) {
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

  return `# Bash completion for harness-mgr (hm)
# Opt-in install: eval "$(hm completion bash)"
# Or save to: "\${XDG_DATA_HOME:-$HOME/.local/share}/bash-completion/completions/hm"

_hm_completions() {
  local cur prev cmd i skip
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"

  local commands="${allCmdNames}"
  local global_flags="${globalStr}"

  if [[ "$prev" == "--timeout" ]] || [[ "$prev" == "=" && "$COMP_CWORD" -ge 2 && "\${COMP_WORDS[COMP_CWORD-2]}" == "--timeout" ]]; then
    COMPREPLY=( $(compgen -W "5s 10s 30s 60s 2m" -- "$cur") )
    return 0
  fi

  cmd=""
  skip=0
  for ((i = 1; i < COMP_CWORD; i++)); do
    if ((skip > 0)); then
      ((skip--))
      continue
    fi
    case "\${COMP_WORDS[i]}" in
      --theme|--limit|--timeout)
        if [[ "\${COMP_WORDS[i+1]}" == "=" ]]; then
          skip=2
        else
          skip=1
        fi
        continue
        ;;
      -*) continue ;;
      *) cmd="\${COMP_WORDS[i]}"; break ;;
    esac
  done

  if [[ -z "$cmd" ]]; then
    if [[ "$cur" == -* ]]; then
      COMPREPLY=( $(compgen -W "$global_flags" -- "$cur") )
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

  local subargs=""
  case "$cmd" in
${argCases}
  esac
  if [[ -n "$subargs" ]]; then
    COMPREPLY=( $(compgen -W "$subargs" -- "$cur") )
  fi
  return 0
}

complete -F _hm_completions hm harness-mgr
`;
}

export function generateZshCompletion() {
  const escZsh = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "'\\''").replace(/:/g, '\\:');
  const cmdDescs = COMMAND_SPECS.map((s) => `    '${escZsh(s.name)}:${escZsh(s.summary)}'`).join('\n');
  const formatZshFlagSpec = (f) => {
    const base = `${escZsh(f)}[${escZsh(FLAG_DESCRIPTIONS[f] || f)}]`;
    if (f === '--timeout') return `'${base}:duration:(5s 10s 30s 60s 2m)'`;
    return `'${base}'`;
  };
  const globalSpecs = GLOBAL_FLAGS.map(formatZshFlagSpec).join(' ');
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

export function cmdCompletion(ctx) {
  const { positional } = ctx;
  const shell = positional[0]?.toLowerCase();
  if (shell === 'pwsh') {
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
  const spec = findCommandSpec('completion');
  if (!shell) {
    throwMissingArgumentError(spec, 'Missing required shell <pwsh|bash|zsh>.');
  }
  throw new CliError(`Unsupported shell "${cleanSingleLine(shell)}". Supported shells: pwsh, bash, zsh.`, {
    exitCode: 2,
    code: 'INVALID_ARG',
    usage: spec?.usage || 'hm completion <pwsh|bash|zsh>',
    examples: spec?.examples?.slice(0, 2) || ['hm completion pwsh', 'hm completion bash'],
    hint: "Run 'hm completion --help' for details.",
  });
}
