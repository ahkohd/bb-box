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
$Npm = 'C:\Program Files\nodejs\npm.cmd'

function Stop-ProgramsIn($dir) {
  $within = $dir.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
  Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($within, 'OrdinalIgnoreCase') } | Stop-Process -Force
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
  & "$env:SystemRoot\System32\tar.exe" -xzf $File -C $staging
  if ($LASTEXITCODE) { throw "tar could not unpack $File (exit $LASTEXITCODE)" }
  $package = Get-Content -LiteralPath (Join-Path $staging 'codex-package.json') -Raw | ConvertFrom-Json
  if ($package.version -ne $Version) { throw "the package is codex $($package.version), not $Version" }
  foreach ($program in 'bin\codex.exe', 'bin\codex-code-mode-host.exe') {
    if (-not (Test-Path -LiteralPath (Join-Path $staging $program) -PathType Leaf)) { throw "codex $Version has no $program" }
  }
  $release = Join-Path $releases "$Version-$($package.target)"
  Stop-ProgramsIn $root
  Remove-Item -LiteralPath $release -Recurse -Force -ErrorAction SilentlyContinue
  Move-Item -LiteralPath $staging $release
  $current = Join-Path $root 'current'
  Remove-LinkOrFolder $current
  New-Item -ItemType Junction -Path $current -Target $release | Out-Null
  $visible = $UserBinOf['codex']
  New-Item -ItemType Directory -Force (Split-Path $visible -Parent) | Out-Null
  Remove-LinkOrFolder $visible
  New-Item -ItemType Junction -Path $visible -Target (Join-Path $current 'bin') | Out-Null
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

function Set-FirstOnUserPath($dir) {
  $rest = @([Environment]::GetEnvironmentVariable('Path', 'User') -split ';' | Where-Object { $_ -and $_.TrimEnd('\') -ne $dir })
  [Environment]::SetEnvironmentVariable('Path', ((@($dir) + $rest) -join ';'), 'User')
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
Set-FirstOnUserPath $UserBinOf[$Name]
Remove-MachineCopy (Join-Path $MachineCopies $MachineCopyOf[$Name])
"installed $Name $Version for $env:USERNAME in $where"
