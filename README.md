# BackQuant Terminal for macOS and Windows

The [BackQuant Terminal](https://terminal.backquant.com) in its own desktop window, running on
Chromium. The app is a thin shell: the terminal itself loads from the web, so every
update to the terminal reaches the app immediately. Data, accounts and plans all stay
on BackQuant's servers; nothing runs locally.

## What it adds over a browser tab

- **Chromium engine.** Charts, heatmaps and the order book stay smooth on a full desk.
- **Alerts in the background.** Closing the window keeps the app running in the menu bar
  (Mac) or system tray (Windows), so Watch alerts still arrive as notifications. It can
  open at login.
- **Sign in as usual.** Email, Google, GitHub or Discord. Social sign-in opens in your
  default browser and returns to the app.
- **Pop-out panels** open as real windows; **downloads** go to your Downloads folder.
- **Browser wallet.** Exchanges you connect with a wallet (MetaMask, Rabby, Phantom...) use the
  wallet in your default browser: the app opens a page there for each approval, shows what is
  asked, and your wallet answers. The trading key stays in the app. Picked the wrong
  wallet or closed the page? Choose another wallet or cancel there, or cancel from the bar
  at the bottom of the app: nothing waits.
- **Updates.** When a new version is out, it tells you. On Windows (and a signed Mac build),
  Update Now installs it and restarts the app; otherwise it opens the download. If something is
  still running in the terminal (an algo, a watched stop), the app asks before it quits,
  reloads or restarts for an update.
- **Crash recovery.** If the terminal page stops unexpectedly, the app reloads it. If the
  connection drops while it loads, it keeps trying by itself.

## Install

### macOS

1. Open `BackQuant-Terminal.dmg` and drag BackQuant Terminal into Applications.
2. Open it. macOS says it cannot verify the developer: click Done.
3. Open System Settings > Privacy & Security, scroll down, click **Open Anyway** next to
   BackQuant Terminal and confirm. It opens normally from then on.

Requires macOS 12 or later, Apple Silicon or Intel.

### Windows

1. Run `BackQuant-Terminal-Setup.exe`. It installs for your user only, no admin rights
   needed, and adds Start menu and desktop shortcuts.
2. Windows may show "Windows protected your PC": click **More info**, then **Run anyway**.
   This happens once, because the installer is not code-signed.

Uninstall from Settings > Apps like any other app. Requires Windows 10 or 11 (64-bit).

## Build from source

```
npm install
npm test           # the app's rules (URLs, updates, windows, the wallet relay, releases)
npm run dist       # on a Mac:     release/BackQuant-Terminal.dmg
npm run dist:win   # on Windows:   release/BackQuant-Terminal-Setup.exe
```

**macOS:** `npm run dist` builds a universal app with electron-builder, then
`build/make-dmg.sh` packs it into the installer, letting Finder lay out the window designed
in `build/dmg-design/background.html` (re-render with `node build/dmg-design/render.mjs`).
The app is ad-hoc signed by `build/after-pack.js`.

**Releases:** see [SIGNING.md](SIGNING.md). A tag `vX.Y.Z` on main builds both installers into a
draft release (the **Release** workflow), signs them when the signing secrets are set, and checks
the draft has every file; a person publishes it. Windows updates itself from `latest.yml` (and a
signed Mac build from `latest-mac.yml`), offered first to a share of installs (staged rollout).
A version withdrawn after release goes in `release-policy.json`.

**Windows:** the installer is built on Windows (the NSIS installer compiler does not run on
Apple Silicon): the release workflow does it on a Windows runner. `build/after-pack.js` stamps
the app's icon and version details into `BackQuant Terminal.exe`. On a Mac you can still build
a portable zip of the Windows app: `npx electron-builder --config electron-builder.config.js --win zip --x64`.

Icons: `build/icon-win.png` / `build/icon-win.ico` and the tray icons in `app/` come from
`build/win-icons/` (`node build/win-icons/render.mjs`, then `node build/win-icons/make-ico.mjs`).
