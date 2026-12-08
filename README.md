# Delta Share

Send files, photos, text and links between a Windows PC and a phone over your own network.
**The phone installs nothing:** scan the QR code and use the page that opens in its browser. Nothing goes through the
internet.

![The PC window, Ocean Drive theme, while files cross](docs/screenshots/window-ocean.png)

![The phone page in the four themes: Midnight, Caramella, Grid and Ocean Drive](docs/screenshots/phone-themes.png)

## How it works

1. Start Delta Share on the PC.
2. Scan the QR code with your phone's camera (the phone on the same Wi-Fi as the PC).
3. Click **Allow** on the PC.
4. Send photos and files from the phone (they land in `Downloads\Delta Share`), drag files onto the PC window for the
   phone to save, and send text or links either way.

Big files resume after a dropped connection or a locked screen. A link sent from the phone can go straight into
[Delta Downloader](https://github.com/Staexl/delta-downloader) if it is installed.

Four themes (Midnight, Caramella, Grid, Ocean Drive) draw every running file crossing a bridge between the two
devices, at its real progress. You pick the theme on the PC and the phone follows.

## Safety

A new random code each time, an "Allow this phone?" prompt on the PC, and only the files you add are offered.
**The traffic is not encrypted**, so use it on networks you trust. The first time, Windows asks whether Delta Share may
receive connections. Details: [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Build

Windows 10 or 11 with the WebView2 runtime, and `gcc` (WinLibs) on the path:

```powershell
powershell -ExecutionPolicy Bypass -File build_app.ps1
powershell -ExecutionPolicy Bypass -File install.ps1
```

`build_app.ps1` makes `build\DeltaShare.exe` (one portable file); `install.ps1` adds it to the Start menu
(`-Uninstall` removes it).

## Tests

```powershell
powershell -ExecutionPolicy Bypass -File build.ps1
python tests\test_server.py
node tests\e2e.mjs
node tests\test_qr.mjs
```

The server tests and the end-to-end run (the real phone page in a headless browser) stay on the local computer and open
no windows.

## Parts

`src\` the server and the window (C), `phone\` the page the phone loads, `ui\` the PC window's page.
`third_party\webview2` is Microsoft's WebView2 SDK, under its own licence there.

## Known limits

One phone at a time. Plain HTTP. Folders cannot be sent yet. If the PC changes network, restart the app.
iPhone Safari has not been tested.
