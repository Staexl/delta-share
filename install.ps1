# Installs Delta Share for the current user (no admin rights needed):
#   - copies build\DeltaShare.exe to %LOCALAPPDATA%\Programs\Delta Share\DeltaShare.exe
#   - adds a Start menu shortcut (Start menu\Programs\Delta Share.lnk)
#
#   powershell -ExecutionPolicy Bypass -File install.ps1              install, or update in place
#   powershell -ExecutionPolicy Bypass -File install.ps1 -Uninstall   remove both again
#
# Windows asks once whether Delta Share may receive connections; allow it on networks you trust.
# Received files stay in Downloads\Delta Share and settings in %LOCALAPPDATA%\DeltaShare either way.
param(
    [switch]$Uninstall,
    [string]$Source = (Join-Path $PSScriptRoot 'build\DeltaShare.exe')
)
$ErrorActionPreference = 'Stop'

$installDir = Join-Path $env:LOCALAPPDATA 'Programs\Delta Share'
$exe = Join-Path $installDir 'DeltaShare.exe'
$shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) 'Delta Share.lnk'

$running = Get-Process -Name DeltaShare -ErrorAction SilentlyContinue | Where-Object { $_.Path -and ($_.Path -ieq $exe) }
if ($running) { throw 'Delta Share is open. Close it, then run this again.' }

if ($Uninstall) {
    if (Test-Path -LiteralPath $shortcut) { Remove-Item -LiteralPath $shortcut }
    if (Test-Path -LiteralPath $exe) { Remove-Item -LiteralPath $exe }
    if ((Test-Path -LiteralPath $installDir) -and -not (Get-ChildItem -LiteralPath $installDir -Force)) { Remove-Item -LiteralPath $installDir }
    Write-Host 'Delta Share is uninstalled: app and Start menu shortcut removed.'
    return
}

if (-not (Test-Path -LiteralPath $Source)) { throw "No build at $Source. Run build_app.ps1 first." }
New-Item -ItemType Directory -Force -Path $installDir | Out-Null
Copy-Item -LiteralPath $Source -Destination $exe -Force

$shell = New-Object -ComObject WScript.Shell
$link = $shell.CreateShortcut($shortcut)
$link.TargetPath = $exe
$link.WorkingDirectory = $installDir
$link.IconLocation = "$exe,0"
$link.Description = 'Send files between this PC and your phone'
$link.Save()

$version = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
Write-Host "Delta Share $version is installed in $installDir"
Write-Host 'Start menu: Delta Share.'
