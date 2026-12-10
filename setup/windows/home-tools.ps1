param(
  [Parameter(Mandatory)] [ValidateSet('claude-code', 'codex', 'pi')] [string] $Name,
  [Parameter(Mandatory)] [string] $File,
  [Parameter(Mandatory)] [string] $Version
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$MachineCopies = 'C:\Program Files\bb-box-tools'
$MachineCopyOf = @{ 'claude-code' = 'claude'; 'codex' = 'codex'; 'pi' = 'pi' }
$UserBinOf = @{
  'claude-code' = Join-Path $env:USERPROFILE '.local\bin'
  'codex' = Join-Path $env:LOCALAPPDATA 'Programs\OpenAI\Codex\bin'
  'pi' = Join-Path $env:APPDATA 'npm'
}
$CodexElevatedBin = Join-Path $env:LOCALAPPDATA 'bb-box\codex-elevated'
$UserPathOf = @{
  'claude-code' = @($UserBinOf['claude-code'])
  'codex' = @($UserBinOf['codex'], $CodexElevatedBin)
  'pi' = @($UserBinOf['pi'])
}
$CodexThroughCurrent = @'
$current = Join-Path $env:USERPROFILE '.codex\packages\standalone\current'
$release = @((Get-Item -LiteralPath $current -Force -ErrorAction Stop).Target)[0]
$untrustedForThisSession = -not (Test-Path -LiteralPath (Join-Path $current 'bin'))
if ($untrustedForThisSession) { New-Item -ItemType Junction -Path $current -Target $release -Force | Out-Null }
$codex = Join-Path $release 'bin\codex.exe'
if ($MyInvocation.ExpectingInput) { $input | & $codex @args } else { & $codex @args }
exit $LASTEXITCODE
'@
$CodexCmdThroughPs1 = '@"%ProgramFiles%\PowerShell\7\pwsh.exe" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0codex.ps1" %*'
$Npm = 'C:\Program Files\nodejs\npm.cmd'

function Stop-ProgramsIn([string[]] $dirs) {
  $within = @($dirs | ForEach-Object { $_.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar })
  $running = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $path = $_.Path; $path -and @($within | Where-Object { $path.StartsWith($_, 'OrdinalIgnoreCase') }).Count })
  if (-not $running.Count) { return }
  $running | Stop-Process -Force
  $running | Wait-Process -Timeout 30
}

function Set-Release($staging, $release) {
  $old = "$release.old.$PID"
  if (Test-Path -LiteralPath $release) {
    try { Rename-Item -LiteralPath $release (Split-Path $old -Leaf) -ErrorAction Stop }
    catch { throw "could not move the old release at $release aside, so it is left as it was: $_" }
  }
  [IO.Directory]::Move($staging, $release)
  if (Test-Path -LiteralPath $old) {
    try { Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction Stop }
    catch { throw "installed $release, but could not remove the old release at ${old}: $_" }
  }
}

function Stop-Program($path) {
  Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and [string]::Equals($_.Path, $path, 'OrdinalIgnoreCase') } | Stop-Process -Force
}

function Remove-LinkOrFolder($path) {
  $item = Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
  if (-not $item) { return }
  if ($item.LinkType) { $item.Delete() } else { Remove-Item -LiteralPath $path -Recurse -Force }
}

function Install-ClaudeNative {
  $versions = Join-Path $env:USERPROFILE '.local\share\claude\versions'
  $bin = $UserBinOf['claude-code']
  New-Item -ItemType Directory -Force $versions, $bin | Out-Null
  $claude = Join-Path $bin 'claude.exe'
  Stop-Program $claude
  Copy-Item -LiteralPath $File (Join-Path $versions $Version) -Force
  Copy-Item -LiteralPath $File $claude -Force
  Get-ChildItem -LiteralPath $versions | Where-Object Name -ne $Version | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
  Join-Path $versions $Version
}

function Install-CodexStandalone {
  $root = Join-Path $env:USERPROFILE '.codex\packages\standalone'
  $releases = Join-Path $root 'releases'
  $staging = Join-Path $releases ".staging.$PID"
  Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force $staging | Out-Null
  try {
    & "$env:SystemRoot\System32\tar.exe" -xzf $File -C $staging
    if ($LASTEXITCODE) { throw "tar could not unpack $File (exit $LASTEXITCODE)" }
    $package = Get-Content -LiteralPath (Join-Path $staging 'codex-package.json') -Raw | ConvertFrom-Json
    if ($package.version -ne $Version) { throw "the package is codex $($package.version), not $Version" }
    foreach ($program in 'bin\codex.exe', 'bin\codex-code-mode-host.exe') {
      if (-not (Test-Path -LiteralPath (Join-Path $staging $program) -PathType Leaf)) { throw "codex $Version has no $program" }
    }
    $release = Join-Path $releases "$Version-$($package.target)"
    Stop-ProgramsIn $root, $UserBinOf['codex']
    Set-Release $staging $release
  } finally {
    Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
  }
  $current = Join-Path $root 'current'
  Remove-LinkOrFolder $current
  New-Item -ItemType Junction -Path $current -Target $release | Out-Null
  $visible = $UserBinOf['codex']
  New-Item -ItemType Directory -Force (Split-Path $visible -Parent) | Out-Null
  Remove-LinkOrFolder $visible
  New-Item -ItemType Junction -Path $visible -Target (Join-Path $current 'bin') | Out-Null
  New-Item -ItemType Directory -Force $CodexElevatedBin | Out-Null
  Set-Content -LiteralPath (Join-Path $CodexElevatedBin 'codex.ps1') $CodexThroughCurrent -Encoding utf8
  Set-Content -LiteralPath (Join-Path $CodexElevatedBin 'codex.cmd') $CodexCmdThroughPs1 -Encoding ascii
  Get-ChildItem -LiteralPath $releases -Directory | Where-Object { $_.FullName -ne $release } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
  $release
}

function Install-NpmGlobal {
  $prefix = $UserBinOf['pi']
  & $Npm config set prefix $prefix --location=user | Out-Host
  if ($LASTEXITCODE) { throw "npm could not set the box user's prefix (exit $LASTEXITCODE)" }
  $package = Join-Path $prefix 'node_modules\@earendil-works\pi-coding-agent'
  Stop-ProgramsIn $package
  $cache = Join-Path ([IO.Path]::GetTempPath()) "bb-box-npm-cache.$PID"
  try {
    & $Npm install -g --cache $cache --ignore-scripts --no-fund --no-audit --no-update-notifier --loglevel=error $File | Out-Host
    if ($LASTEXITCODE) { throw "npm could not install pi $Version (exit $LASTEXITCODE)" }
  } finally {
    Remove-Item -LiteralPath $cache -Recurse -Force -ErrorAction SilentlyContinue
  }
  if (-not (Test-Path -LiteralPath (Join-Path $prefix 'pi.cmd'))) { throw "npm did not install pi.cmd in $prefix" }
  $package
}

function Set-FirstOnUserPath([string[]] $dirs) {
  $rest = @([Environment]::GetEnvironmentVariable('Path', 'User') -split ';' | Where-Object { $_ -and $dirs -notcontains $_.TrimEnd('\') })
  [Environment]::SetEnvironmentVariable('Path', ((@($dirs) + $rest) -join ';'), 'User')
}

function Remove-MachineCopy($dir) {
  $kept = @([Environment]::GetEnvironmentVariable('Path', 'Machine') -split ';' | Where-Object {
      $_ -and $_.TrimEnd('\') -ne $dir -and -not $_.StartsWith("$dir\", 'OrdinalIgnoreCase')
    })
  [Environment]::SetEnvironmentVariable('Path', ($kept -join ';'), 'Machine')
  if (Test-Path -LiteralPath $dir) {
    Stop-ProgramsIn $dir
    Remove-Item -LiteralPath $dir -Recurse -Force
    "removed $dir"
  }
}

$where = switch ($Name) {
  'claude-code' { Install-ClaudeNative }
  'codex' { Install-CodexStandalone }
  'pi' { Install-NpmGlobal }
}
Set-FirstOnUserPath $UserPathOf[$Name]
Remove-MachineCopy (Join-Path $MachineCopies $MachineCopyOf[$Name])
"installed $Name $Version for $env:USERNAME in $where"
