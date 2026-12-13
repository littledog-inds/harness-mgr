# Windows builds a fresh PATH from the machine entries followed by the user entries.
# Resolve only for this lookup: later checks still need the runner's tools on PATH.
function Test-HmOnPath {
  param(
    [Parameter(Mandatory)][string]$ExpectedExe,
    [string]$MachinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine'),
    [string]$UserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  )
  $originalPath = $env:PATH
  try {
    if ($IsWindows) {
      $entries = @($MachinePath, $UserPath) | Where-Object { $_ }
      $env:PATH = [Environment]::ExpandEnvironmentVariables($entries -join ';')
      $name = 'hm'
    } else {
      # The POSIX test fixture puts hm.exe on the process PATH; it has no PATHEXT.
      $name = 'hm.exe'
    }
    $command = Get-Command -Name $name -CommandType Application,ExternalScript -TotalCount 1 -ErrorAction SilentlyContinue
    if ($null -eq $command) { return $false }
    if ($IsWindows) { return $command.Path -ieq $ExpectedExe }
    return $command.Path -ceq $ExpectedExe
  } finally {
    $env:PATH = $originalPath
  }
}
