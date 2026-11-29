param(
  [Parameter(Mandatory=$true)][ValidateSet('start','stop')][string]$Action
)

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

$node = Get-Command node.exe -CommandType Application -All -ErrorAction SilentlyContinue |
  Where-Object { [IO.Path]::IsPathRooted($_.Source) } |
  Select-Object -First 1
if (-not $node) {
  [Console]::Error.WriteLine('Node.js was not found. Install Node.js 24 or later (https://nodejs.org/) and reopen the launcher.')
  exit 1
}
if ($PSVersionTable.PSVersion.Major -ge 7) { $PSNativeCommandUseErrorActionPreference = $false }
$version = & $node.Source --version
$major = ($version -replace '^v', '').Split('.')[0]
if ($LASTEXITCODE -ne 0 -or [int]$major -lt 24) {
  [Console]::Error.WriteLine('Install Node.js 24 or later (https://nodejs.org/), then reopen this launcher.')
  exit 1
}

$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$mutex = [Threading.Mutex]::new($false, "Global\AgentAutoloopConsole-$sid")
$locked = $false
try {
  try { $locked = $mutex.WaitOne(120000) }
  catch [Threading.AbandonedMutexException] { $locked = $true }
  if (-not $locked) {
    [Console]::Error.WriteLine('Another Agent Autoloop launcher is still working. Wait for it to finish and try again.')
    exit 1
  }
  $env:PATH = (Split-Path -Parent $node.Source) + ';' + $env:PATH
  & $node.Source (Join-Path $PSScriptRoot 'windows-launch.ts') $Action
  exit $LASTEXITCODE
} finally {
  if ($locked) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
