param(
  [ValidateSet('claude-code', 'codex', 'pi')] [string] $Name,
  [string] $File,
  [string] $Version,
  [switch] $LeaveRunning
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

function Get-ScopedPath($scope) { [Environment]::GetEnvironmentVariable('Path', $scope) }

function Set-ScopedPath($scope, $value) { [Environment]::SetEnvironmentVariable('Path', $value, $scope) }

function Get-ProgramsIn([string[]] $paths) {
  $exact = @($paths | ForEach-Object { $_.TrimEnd('\', '/') })
  $within = @($exact | ForEach-Object { $_ + [IO.Path]::DirectorySeparatorChar })
  @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
      $path = $_.Path
      $path -and (@($exact | Where-Object { [string]::Equals($path, $_, 'OrdinalIgnoreCase') }).Count -or @($within | Where-Object { $path.StartsWith($_, 'OrdinalIgnoreCase') }).Count)
    })
}

function Get-RunningWords($running) {
  (@($running) | Select-Object -First 3 | ForEach-Object { "$($_.ProcessName) ($($_.Id))" }) -join ', '
}

function Stop-ProgramsIn([string[]] $paths) {
  $running = Get-ProgramsIn $paths
  if (-not $running.Count) { return }
  if ($LeaveRunning) { throw "$(Get-RunningWords $running) runs from $($paths -join ' or '), so it is left as it was" }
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
  Stop-ProgramsIn $claude
  Copy-Item -LiteralPath $File (Join-Path $versions $Version) -Force
  Copy-Item -LiteralPath $File $claude -Force
  Get-ChildItem -LiteralPath $versions | Where-Object Name -ne $Version | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
  Join-Path $versions $Version
}

function Set-ContentWhenItDiffers($path, $text, $encoding) {
  $now = Get-Content -LiteralPath $path -Raw -ErrorAction SilentlyContinue
  if ($null -eq $now -or $now.TrimEnd() -ne $text.TrimEnd()) { Set-Content -LiteralPath $path $text -Encoding $encoding }
}

function Set-CodexElevated {
  New-Item -ItemType Directory -Force $CodexElevatedBin | Out-Null
  Set-ContentWhenItDiffers (Join-Path $CodexElevatedBin 'codex.ps1') $CodexThroughCurrent utf8
  Set-ContentWhenItDiffers (Join-Path $CodexElevatedBin 'codex.cmd') $CodexCmdThroughPs1 ascii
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
  Set-CodexElevated
  Get-ChildItem -LiteralPath $releases -Directory | Where-Object { $_.FullName -ne $release } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
  $release
}

function Install-NpmGlobal {
  $prefix = $UserBinOf['pi']
  & $Npm config set prefix $prefix --location=user | Out-Host
  if ($LASTEXITCODE) { throw "npm could not set the box user's prefix (exit $LASTEXITCODE)" }
  $package = Join-Path $prefix 'node_modules\@earendil-works\pi-coding-agent'
  Stop-ProgramsIn $package
  $cache = Join-Path ([IO.Path]::GetTempPath()) 'bb-box-npm-cache'
  Remove-Item -LiteralPath $cache -Recurse -Force -ErrorAction SilentlyContinue
  try {
    & $Npm install -g --cache $cache --ignore-scripts --no-fund --no-audit --no-update-notifier --loglevel=error $File | Out-Host
    if ($LASTEXITCODE) { throw "npm could not install pi $Version (exit $LASTEXITCODE)" }
  } finally {
    Remove-Item -LiteralPath $cache -Recurse -Force -ErrorAction SilentlyContinue
  }
  if (-not (Test-Path -LiteralPath (Join-Path $prefix 'pi.cmd'))) { throw "npm did not install pi.cmd in $prefix" }
  $package
}

function Get-HomeCopy($name) {
  $npm = Join-Path $UserBinOf['pi'] "$($MachineCopyOf[$name]).cmd"
  $own = switch ($name) {
    'claude-code' { Join-Path $UserBinOf['claude-code'] 'claude.exe' }
    'codex' {
      $current = Get-Item -LiteralPath (Join-Path $env:USERPROFILE '.codex\packages\standalone\current') -Force -ErrorAction SilentlyContinue
      if ($current) { Join-Path $(if ($current.LinkType) { @($current.Target)[0] } else { $current.FullName }) 'bin\codex.exe' }
    }
    'pi' { $npm }
  }
  foreach ($copy in @($own, $npm)) { if ($copy -and (Test-Path -LiteralPath $copy -PathType Leaf)) { return $copy } }
}

function Set-FirstOnUserPath([string[]] $dirs) {
  $rest = @((Get-ScopedPath 'User') -split ';' | Where-Object { $_ -and $dirs -notcontains $_.TrimEnd('\') })
  $path = (@($dirs) + $rest) -join ';'
  if ($path -ne (Get-ScopedPath 'User')) { Set-ScopedPath 'User' $path }
}

function Remove-MachineCopy($dir) {
  $now = Get-ScopedPath 'Machine'
  $kept = @($now -split ';' | Where-Object {
      $_ -and $_.TrimEnd('\') -ne $dir -and -not $_.StartsWith("$dir\", 'OrdinalIgnoreCase')
    })
  if (($kept -join ';') -ne $now) { Set-ScopedPath 'Machine' ($kept -join ';') }
  $aside = "$dir.removing"
  Remove-Item -LiteralPath $aside -Recurse -Force -ErrorAction SilentlyContinue
  if (-not (Test-Path -LiteralPath $dir)) { return }
  $running = Get-ProgramsIn $dir
  if ($running.Count -and $LeaveRunning) { "left $dir, as $(Get-RunningWords $running) runs from it"; return }
  Stop-ProgramsIn $dir
  try { Rename-Item -LiteralPath $dir (Split-Path $aside -Leaf) -ErrorAction Stop }
  catch {
    if ($LeaveRunning) { "left $dir whole, as it could not be moved aside: $_"; return }
    throw "could not move $dir aside to remove it, so it is left whole: $_"
  }
  try { Remove-Item -LiteralPath $aside -Recurse -Force -ErrorAction Stop }
  catch { "removed $dir from its place; what is left of it in $aside goes at the next run"; return }
  "removed $dir"
}

function Install-HomeTool {
  param(
    [Parameter(Mandatory)] [ValidateSet('claude-code', 'codex', 'pi')] [string] $Name,
    [string] $File,
    [string] $Version,
    [switch] $LeaveRunning
  )
  $userPath = $UserPathOf[$Name]
  if ($File) {
    if (-not $Version) { throw "home-tools.ps1 installs $Name from $File only with its -Version" }
    $where = switch ($Name) {
      'claude-code' { Install-ClaudeNative }
      'codex' { Install-CodexStandalone }
      'pi' { Install-NpmGlobal }
    }
    $did = "installed $Name $Version for $env:USERNAME in $where"
  } else {
    $where = Get-HomeCopy $Name
    if (-not $where) { throw "$Name has no copy in $env:USERNAME's home to keep: give -File and -Version to install it" }
    if ((Split-Path $where -Parent) -eq $UserBinOf['pi']) { $userPath = @($UserBinOf['pi']) }
    elseif ($Name -eq 'codex') { Set-CodexElevated }
    $did = "kept $Name for $env:USERNAME in $where"
  }
  Set-FirstOnUserPath $userPath
  Remove-MachineCopy (Join-Path $MachineCopies $MachineCopyOf[$Name])
  $did
}

if ($MyInvocation.InvocationName -eq '.') { return }
if (-not $Name) { throw 'home-tools.ps1 needs -Name: claude-code, codex or pi' }
Install-HomeTool -Name $Name -File $File -Version $Version -LeaveRunning:$LeaveRunning
