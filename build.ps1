param(
    [switch]$Debug
)
# Builds the Delta Share engine's console driver:
#   build\share-cli.exe        the contract's timings
#   build\share-cli-fast.exe   the same code with short timeouts, for the tests only
# The window application will be added here later.
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Push-Location -LiteralPath $projectRoot
try {
    New-Item -ItemType Directory -Force -Path 'build' | Out-Null
    $compiler = (Get-Command gcc -ErrorAction Stop).Source
    $optimization = if($Debug) { '-O0' } else { '-O2' }
    $flags = @('-std=c11',$optimization,'-g','-Wall','-Wextra','-Werror','-DUNICODE','-D_UNICODE','-D_WIN32_WINNT=0x0A00','-D__USE_MINGW_ANSI_STDIO=0','-municode','-static','-static-libgcc')
    $sources = @('src/cli.c','src/share.c','src/http.c','src/names.c','src/json.c')
    $libraries = @('-lws2_32','-liphlpapi','-lbcrypt','-lm')
    $fast = @('-DSHARE_IDLE_MS=2000u','-DSHARE_GONE_MS=2500u','-DSHARE_TICKET_MS=2000u','-DSHARE_LOCKOUT_MS=2500u')

    & $compiler @flags '-Isrc' @sources '-o' 'build/share-cli.exe' @libraries
    if($LASTEXITCODE -ne 0) { throw 'Compilation failed' }
    & $compiler @flags @fast '-Isrc' @sources '-o' 'build/share-cli-fast.exe' @libraries
    if($LASTEXITCODE -ne 0) { throw 'Test-timing compilation failed' }
    Write-Host "Built build\share-cli.exe ($((Get-Item 'build/share-cli.exe').Length) bytes) and share-cli-fast.exe"
} finally { Pop-Location }
