param(
    [switch]$Debug,
    [string]$OutputPath = 'build\DeltaShare.exe'
)
# Builds the Delta Share window program: the WebView2 host and the server engine in C, with the window page
# (ui\ without mock.js), the phone page (phone\) and WebView2Loader.dll embedded: one portable executable.
# The console driver for tests is built by build.ps1.
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Push-Location -LiteralPath $projectRoot
try {
    $work = 'build\app'
    New-Item -ItemType Directory -Force -Path $work | Out-Null
    $output = $OutputPath.Replace('\','/')
    $compiler = (Get-Command gcc -ErrorAction Stop).Source
    $loader = 'third_party/webview2/x64/WebView2Loader.dll'
    if(-not (Test-Path -LiteralPath $loader)) { throw "Missing $loader" }

    # The icon is the Delta mark, drawn here (PNG frames inside an .ico).
    Add-Type -AssemblyName System.Drawing
    $frames = foreach($size in 16,20,24,32,48,64,256) {
        $bitmap = New-Object System.Drawing.Bitmap $size,$size
        $g = [System.Drawing.Graphics]::FromImage($bitmap)
        $g.SmoothingMode = 'AntiAlias'
        $s = $size / 24.0
        $tile = New-Object System.Drawing.Drawing2D.GraphicsPath
        $d = 10 * $s
        $tile.AddArc(0, 0, $d, $d, 180, 90); $tile.AddArc($size - $d, 0, $d, $d, 270, 90)
        $tile.AddArc($size - $d, $size - $d, $d, $d, 0, 90); $tile.AddArc(0, $size - $d, $d, $d, 90, 90)
        $tile.CloseFigure()
        $g.FillPath((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255,11,29,54))), $tile)
        $point = { param($x,$y) New-Object System.Drawing.PointF ([single](($x * 0.8 + 2.4) * $s)), ([single](($y * 0.8 + 2.2) * $s)) }
        $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(255,188,216,255)), ([single]([Math]::Max(1.2, 1.7 * $s)))
        $pen.LineJoin = 'Round'
        $g.DrawPolygon($pen, [System.Drawing.PointF[]]@((& $point 12 2.8), (& $point 22.2 21), (& $point 1.8 21)))
        $g.FillPolygon((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255,242,217,166))),
            [System.Drawing.PointF[]]@((& $point 12 10.4), (& $point 16.4 18), (& $point 7.6 18)))
        $g.Dispose()
        $stream = New-Object System.IO.MemoryStream
        $bitmap.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
        $bitmap.Dispose()
        ,@($size, $stream.ToArray())
    }
    $ico = New-Object System.IO.MemoryStream
    $writer = New-Object System.IO.BinaryWriter $ico
    $writer.Write([uint16]0); $writer.Write([uint16]1); $writer.Write([uint16]$frames.Count)
    $offset = 6 + 16 * $frames.Count
    foreach($frame in $frames) {
        $side = [byte]($frame[0] % 256)
        $writer.Write($side); $writer.Write($side); $writer.Write([byte]0); $writer.Write([byte]0)
        $writer.Write([uint16]1); $writer.Write([uint16]32); $writer.Write([uint32]$frame[1].Length); $writer.Write([uint32]$offset)
        $offset += $frame[1].Length
    }
    foreach($frame in $frames) { $writer.Write([byte[]]$frame[1]) }
    $writer.Flush()
    [System.IO.File]::WriteAllBytes((Join-Path $projectRoot "$work\app.ico"), $ico.ToArray())

    # Resources: "id<TAB>folder/name" lines tell the program where to unpack each file.
    $ascii = New-Object System.Text.ASCIIEncoding
    $resources = New-Object System.Collections.Generic.List[string]
    $resources.Add('#include "src/app.rc"')
    $manifest = New-Object System.Text.StringBuilder
    $pages = @(
        @{ source = 'ui/index.html'; target = 'ui/index.html' }, @{ source = 'ui/style.css'; target = 'ui/style.css' },
        @{ source = 'ui/app.js'; target = 'ui/app.js' }, @{ source = 'ui/qr.js'; target = 'ui/qr.js' },
        @{ source = 'ui/themes.css'; target = 'ui/themes.css' }, @{ source = 'ui/theme.js'; target = 'ui/theme.js' },
        @{ source = 'ui/bridge.js'; target = 'ui/bridge.js' }, @{ source = 'ui/scene-midnight.js'; target = 'ui/scene-midnight.js' },
        @{ source = 'ui/scene-caramella.js'; target = 'ui/scene-caramella.js' }, @{ source = 'ui/scene-grid.js'; target = 'ui/scene-grid.js' },
        @{ source = 'ui/scene-ocean.js'; target = 'ui/scene-ocean.js' },
        @{ source = 'phone/index.html'; target = 'web/index.html' }, @{ source = 'phone/app.js'; target = 'web/app.js' },
        @{ source = 'phone/style.css'; target = 'web/style.css' })
    $id = 300
    foreach($page in $pages) {
        if(-not (Test-Path -LiteralPath $page.source)) { throw "Missing $($page.source)" }
        $resources.Add("$id RCDATA `"$($page.source)`"")
        [void]$manifest.Append("$id`t$($page.target)`n")
        $id++
    }
    [System.IO.File]::WriteAllText((Join-Path $projectRoot "$work\pages.txt"), $manifest.ToString(), $ascii)
    $resources.Add('299 RCDATA "build/app/pages.txt"')
    $resources.Add("250 RCDATA `"$loader`"")
    [System.IO.File]::WriteAllLines((Join-Path $projectRoot "$work\app-full.rc"), $resources, $ascii)
    & windres '-I.' '-Isrc' '-Ibuild/app' "$work/app-full.rc" '-O' 'coff' '-o' "$work/app.res"
    if($LASTEXITCODE -ne 0) { throw 'Resource compilation failed' }

    # The live preview of the window (build\preview\window, served by any static server) shows the same ui\ files.
    # Its own preview.js stands in for the host and is never embedded.
    $preview = 'build\preview\window'
    if(Test-Path -LiteralPath "$preview\preview.js") {
        foreach($page in $pages) {
            if($page.source -like 'ui/*') { Copy-Item -LiteralPath $page.source -Destination "$preview\$(Split-Path -Leaf $page.source)" -Force }
        }
        $utf8 = New-Object System.Text.UTF8Encoding $false
        $html = [System.IO.File]::ReadAllText((Join-Path $projectRoot 'ui\index.html'), $utf8)
        $app = '<script src="app.js" defer></script>'
        [System.IO.File]::WriteAllText((Join-Path $projectRoot "$preview\index.html"), $html.Replace($app, "<script src=`"preview.js`" defer></script>`n$app"), $utf8)
    }

    $optimization = if($Debug) { '-O0' } else { '-O2' }
    $flags = @('-std=c11',$optimization,'-g','-Wall','-Wextra','-Werror','-Wno-unused-parameter','-DUNICODE','-D_UNICODE',
        '-D_WIN32_WINNT=0x0A00','-D__USE_MINGW_ANSI_STDIO=0','-municode','-mwindows','-static','-static-libgcc')
    $sources = @('src/main.c','src/host.c','src/share.c','src/http.c','src/names.c','src/json.c')
    $libraries = @('-lws2_32','-liphlpapi','-lbcrypt','-lole32','-luuid','-lshell32','-lshlwapi','-ldwmapi','-lgdi32','-luser32','-ladvapi32','-lm')
    & $compiler @flags '-Isrc' '-Ithird_party/webview2/include' @sources "$work/app.res" '-o' $output @libraries
    if($LASTEXITCODE -ne 0) { throw 'Application compilation failed' }
    Write-Host "Built $output ($((Get-Item -LiteralPath $output).Length) bytes)"
} finally { Pop-Location }
