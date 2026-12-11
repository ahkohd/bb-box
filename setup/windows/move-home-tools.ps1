param(
  [ValidateSet('check', 'move')] [string] $Mode,
  [string] $Pins
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. (Join-Path $PSScriptRoot 'home-tools.ps1')

$LayoutOf = @{
  'claude-code' = @((Join-Path $env:USERPROFILE '.local\share\claude\versions'), (Join-Path $UserBinOf['claude-code'] 'claude.exe'))
  'codex' = @((Join-Path $env:USERPROFILE '.codex\packages\standalone'), $UserBinOf['codex'])
  'pi' = @(Join-Path $UserBinOf['pi'] 'node_modules\@earendil-works\pi-coding-agent')
}
$DownloadTries = 3

function Write-Fields([string[]] $fields) { $fields -join "`t" }

function Get-VersionOf($copy) {
  try { $said = & $copy --version 2>$null | Select-Object -First 1 } catch { return '' }
  if ("$said" -match '\d+(\.\d+)+') { $Matches[0] } else { '' }
}

function Get-PinnedFile($pin, $stage) {
  $file = Join-Path $stage ([IO.Path]::GetFileName(([Uri] $pin.url).AbsolutePath))
  for ($try = 1; $try -le $DownloadTries; $try++) {
    try {
      Invoke-WebRequest $pin.url -OutFile $file -UseBasicParsing
      if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -eq $pin.sha256.ToUpperInvariant()) { return $file }
      $why = "$($pin.url) does not match its pinned SHA-256"
    } catch { $why = "could not download $($pin.url): $_" }
    Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
  }
  throw $why
}

function Move-HomeTool($pin, [string] $mode, [string] $stage) {
  $name = $pin.name
  $machineCopy = Join-Path $MachineCopies $MachineCopyOf[$name]
  $shadowsBefore = @((Get-ScopedPath 'Machine') -split ';' | Where-Object { $_ -and ($_.TrimEnd('\') -eq $machineCopy -or $_.StartsWith("$machineCopy\", 'OrdinalIgnoreCase')) })
  $hadCopy = Test-Path -LiteralPath $machineCopy
  $copy = Get-HomeCopy $name
  if ($copy) {
    if ($mode -eq 'move') {
      try { Install-HomeTool -Name $name -LeaveRunning | Out-Null }
      catch { return Write-Fields 'tool', $name, 'failed', '', ("$_" -replace '\s+', ' ') }
    }
    Write-Fields 'tool', $name, 'kept', (Get-VersionOf $copy), $copy
  } else {
    $busy = Get-ProgramsIn $LayoutOf[$name]
    if ($busy.Count) { return Write-Fields 'tool', $name, 'busy', '', ($LayoutOf[$name] -join ' '), $busy[0].Id, $busy[0].ProcessName }
    if ($mode -eq 'check') {
      Write-Fields 'tool', $name, 'would-install', $pin.version, $UserBinOf[$name]
    } else {
      try {
        $file = Get-PinnedFile $pin $stage
        Install-HomeTool -Name $name -File $file -Version $pin.version -LeaveRunning | Out-Null
        Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
      } catch { return Write-Fields 'tool', $name, 'failed', $pin.version, ("$_" -replace '\s+', ' ') }
      $copy = Get-HomeCopy $name
      if (-not $copy) { return Write-Fields 'tool', $name, 'failed', $pin.version, "$name was not in $env:USERNAME's home after its install" }
      Write-Fields 'tool', $name, 'installed', $pin.version, $copy
    }
  }
  $shadowsAfter = @((Get-ScopedPath 'Machine') -split ';')
  foreach ($entry in $shadowsBefore) {
    if ($mode -eq 'check') { Write-Fields 'shadow', $name, 'would-remove', $entry }
    elseif ($shadowsAfter -notcontains $entry) { Write-Fields 'shadow', $name, 'removed', $entry }
  }
  if (-not $hadCopy) { return }
  $running = Get-ProgramsIn $machineCopy
  if ($running.Count) { Write-Fields 'old', $name, 'in-use', $machineCopy, $running[0].Id, $running[0].ProcessName }
  elseif ($mode -eq 'check') { Write-Fields 'old', $name, 'would-remove', $machineCopy }
  elseif (-not (Test-Path -LiteralPath $machineCopy)) { Write-Fields 'old', $name, 'removed', $machineCopy }
}

function Move-HomeTools([string] $mode, [string] $pinsFile) {
  $stage = Join-Path ([IO.Path]::GetTempPath()) "bb-box-move-tools.$PID"
  New-Item -ItemType Directory -Force $stage | Out-Null
  try {
    foreach ($pin in (Get-Content -LiteralPath $pinsFile -Raw | ConvertFrom-Json).tools) {
      if ($MachineCopyOf.ContainsKey($pin.name)) { Move-HomeTool $pin $mode $stage }
    }
  } finally {
    Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
  }
  'moved tools read'
}

if ($MyInvocation.InvocationName -eq '.') { return }
if (-not $Mode -or -not $Pins) { throw 'usage: move-home-tools.ps1 -Mode check|move -Pins <pins.json>' }
Move-HomeTools $Mode $Pins
