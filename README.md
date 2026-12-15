![AI Switchboard](assets/wordmark.png)

# AI Switchboard Desktop 0.7.2

A Windows x64 and Linux x64 workspace for AI websites. The app includes a searchable library of 179 services and a single shared browser profile. Websites still require their own internet access and may require accounts, payment or a supported browser.

## Start on Windows

1. Extract the complete Windows ZIP into a writable folder.
2. Run AI-Switchboard.exe. Keep its neighboring files and folders together.
3. Open Library. Search for a task such as coding, then combine category, pricing, privacy and login filters. Select Enable to put a service on the toolbar. Starred services can remain disabled.
4. Choose Enabled to move services with the arrow buttons. Scroll the toolbar when it fills up. Settings controls startup, memory, theme, downloads, protection, catalog updates and local CSS.

Home opens the selected service’s configured website, including the path for a custom service. Refresh (Ctrl+R) reloads the current page. Both keep your browser session.

Icons load automatically for toolbar services and library cards as they come into view. The app contacts public HTTPS sites and their icon hosts without sending browser cookies. It caches validated PNGs under data/app-icons and checks for changes after seven days. A globe indicates a missing or unavailable icon.

The library combines the [official AI Switchboard catalog](https://github.com/astran-107/AI-Switchboard-Data) with desktop entries. See CATALOG-LICENSE.txt for the upstream MIT notice. Service descriptions, pricing and login requirements are catalog labels and can change. Check with the service before sharing sensitive information.

## Start on Linux

Use a Linux x64 desktop with FUSE 2 compatibility and Chromium sandbox support. Download and extract the GitHub Actions artifact. In its directory, verify the checksum and make the AppImage executable.

```bash
sha256sum --check AI-Switchboard-*-Linux-x64.AppImage.sha256
chmod +x AI-Switchboard-*-Linux-x64.AppImage
./AI-Switchboard-0.7.2-Linux-x64.AppImage
```

Linux uses the AI Switchboard/data directory under XDG_CONFIG_HOME (normally ~/.config). This keeps the browser profile and settings writable across AppImage updates. AI_SWITCHBOARD_PORTABLE_ROOT overrides the parent of data on either platform. Use a separate data directory for each operating system.

## GitHub Actions

Commit the extracted files at the root of your repository, including .github/workflows and assets. When replacing an older checkout, remove the superseded ci.yml and release.yml workflows. Push the changes to your default branch.

In **Actions**, choose **Windows** or **Linux AppImage**, then select **Run workflow**. Leave **publish** unchecked to build without publishing. Download the matching artifact from the completed run and extract it once. Each contains the platform package and a SHA-256 checksum. Windows produces a portable ZIP and Linux produces an AppImage. Artifacts are retained for 30 days.

Windows also checks branch pushes and pull requests. Pushing a matching version tag such as v0.7.2 runs both workflows and publishes their packages to the same GitHub Release. Manual publishing requires selecting an existing matching tag and checking **publish**. Release jobs need permission to write repository contents. Existing assets are never overwritten.

## Upgrade Windows safely

Exit the old app. Back up your existing data folder privately. Extract this release to a new folder and copy the old data folder beside the new executable before first launch. Do not mix executable files from two releases.

The first run backs up legacy settings under data/settings/settings.json.pre-v2-*. Existing site profile folders stay untouched. Old sign-ins cannot be merged reliably, so expect a fresh login. Websites now use data/browser-profiles/shared.v2. Compatible services can reuse cookies according to browser rules. Local Storage and IndexedDB remain specific to each origin.

The default limit is three live pages including the current page. Older inactive pages will reload at their last safe address when possible. Unsaved forms and page history may be lost. Disabling a service or removing a custom entry does not clear website data.

Open the ••• menu on a library card. Clear cache removes cached resources for that origin, including offline Cache Storage. Cookies, local storage and IndexedDB are preserved. Partitioned and shared resources may remain. Clear site data also clears web storage, service workers and Cache Storage and attempts to remove that host's cookies. Shared logins can affect other services and parent-domain cookies may remain. In Settings, Clear cache for all sites clears the browser HTTP cache. Clear all browser data signs you out globally after confirmation. It does not erase the old profile folders or downloaded files.

Settings export includes custom sites, preferences and local CSS. It excludes browser cookies, website storage, download folders and saved page URLs. Keep the full data folder private. Only import backups and CSS you trust.

## Catalog and development

Startup uses the last valid catalog or the bundled copy. The official catalog is checked in the background every three days by default. Choose Settings → Catalog to change the interval, switch to manual checks or check now. See [catalog publishing](docs/rebuild/CATALOG.md) or CATALOG.md in the portable ZIP. The old catalog-url.txt file is ignored.

The Recent tab lists your last five available services. Retry opens the failed destination. Home returns to the service website. Browser data is shared under normal website cookie rules. An unavailable site or a server limit does not require clearing your profile.

Use Windows x64, Node 24 and npm. From the project folder run:

```powershell
npm ci
npm run lint
npm run build
npm run test:electron-runtime
npm run package:portable
pwsh -File scripts/package-portable.ps1
```

To build the AppImage locally on Linux x64, use the Node version in .node-version, run npm ci, then npm run package:appimage. The output is in release/. The assets folder contains the required source icons and catalog license.

The runtime test uses a disposable data folder and local fixture pages. Run npm start after building for local use. Development storage defaults to the existing project data folder if present, or AI Switchboard Development in AppData. Set AI_SWITCHBOARD_PORTABLE_ROOT to a separate directory for testing. The packaging script excludes the data folder. See docs/rebuild/PROGRESS.md for verification and remaining limitations.
