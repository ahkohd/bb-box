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
$WindowsSharingViolation = 32
$UnixLockHeld = 11
$RunName = '^[0-9a-f]{12}$'
$MinutesARunTakesToStart = 30

function Write-Fields([string[]] $fields) { $fields -join "`t" }

function Get-VersionOf($copy) {
  try { $said = & $copy --version 2>$null | Select-Object -First 1 } catch { return '' }
  if ("$said" -match '\d+(\.\d+)+') { $Matches[0] } else { '' }
}

function Get-PinnedFile($pin, $stage) {
  $file = Join-Path $stage ([IO.Path]::GetFileName(([Uri] $pin.url).AbsolutePath))
  for ($try = 1; ; $try++) {
    try { Invoke-WebRequest $pin.url -OutFile $file -UseBasicParsing; break }
    catch {
      Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
      if ($try -ge $DownloadTries) { throw "could not download $($pin.url): $_" }
    }
  }
  if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -eq $pin.sha256.ToUpperInvariant()) { return $file }
  Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
  throw "$($pin.url) does not match its pinned SHA-256"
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
  elseif (Test-Path -LiteralPath $machineCopy) { Write-Fields 'old', $name, 'left', $machineCopy }
  else { Write-Fields 'old', $name, 'removed', $machineCopy }
}

function Lock-Move([string] $stage) {
  try { [IO.File]::Open("$stage.lock", 'OpenOrCreate', 'ReadWrite', 'None') }
  catch {
    $why = $_.Exception.GetBaseException()
    if ($why -is [IO.IOException] -and ($why.HResult -band 0xFFFF) -in $WindowsSharingViolation, $UnixLockHeld) { throw 'another move of the tools is running in this box: run this again once it has ended' }
    throw "could not open the move's lock file $stage.lock: $($why.Message)"
  }
}

function Remove-EndedRuns {
  $runs = Split-Path $PSScriptRoot -Parent
  if ((Split-Path $runs -Leaf) -ne 'move-tools') { return }
  $startedBefore = (Get-Date).AddMinutes(-$MinutesARunTakesToStart)
  foreach ($dir in @(Get-ChildItem -LiteralPath $runs -Directory -ErrorAction SilentlyContinue)) {
    if ($dir.FullName -eq $PSScriptRoot -or $dir.Name -notmatch $RunName -or $dir.LastWriteTime -gt $startedBefore) { continue }
    if (@(Get-Process -ErrorAction SilentlyContinue | Where-Object { "$($_.CommandLine)".Contains($dir.FullName) }).Count) { continue }
    Remove-Item -LiteralPath $dir.FullName -Recurse -Force -ErrorAction SilentlyContinue
  }
}

function Move-HomeTools([string] $mode, [string] $pinsFile) {
  $stage = Join-Path ([IO.Path]::GetTempPath()) 'bb-box-move-tools'
  try {
    $lock = if ($mode -eq 'move') { Lock-Move $stage }
    try {
      if ($lock) {
        New-Item -ItemType Directory -Force $stage | Out-Null
        Remove-EndedRuns
      }
      foreach ($pin in (Get-Content -LiteralPath $pinsFile -Raw | ConvertFrom-Json).tools) {
        if ($MachineCopyOf.ContainsKey($pin.name)) { Move-HomeTool $pin $mode $stage }
      }
    } finally {
      if ($lock) {
        Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
        $lock.Dispose()
      }
    }
  } catch {
    [Console]::Error.WriteLine("move-home-tools: $($_.Exception.Message)")
    exit 1
  }
  'moved tools read'
}

if ($MyInvocation.InvocationName -eq '.') { return }
if (-not $Mode -or -not $Pins) { throw 'usage: move-home-tools.ps1 -Mode check|move -Pins <pins.json>' }
Move-HomeTools $Mode $Pins
