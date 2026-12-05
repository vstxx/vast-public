<div align="center">
  <img src="assets/logos/vasticon.png" alt="Vast Browser" width="96" />
  <h1>Vast Browser</h1>
  <p><strong>A local-first desktop browser built for deep customization and fast workflows.</strong></p>
  <p>
    <a href="https://vastbrowser.com">Website</a> ·
    <a href="https://github.com/vstxx/vast-public/releases">Releases</a> ·
    <a href="https://docs.vastbrowser.com">Documentation</a> ·
    <a href="docs/PRIVACY.md">Privacy</a> ·
    <a href="SECURITY.md">Security</a>
  </p>
</div>

Vast combines Chromium page rendering through Electron with a React application shell built around workspaces, flexible tab layouts, local tools, privacy controls, and a deliberately configurable interface.

> [!WARNING]
> **Vast is beta software under active development.** Bugs, regressions, incomplete features, and unexpected behavior may occur. If you run into an issue, please report it so it can be investigated and improved.

## What Vast focuses on

- Vertical, horizontal, and experimental Purist tab layouts
- Workspaces, tab groups, pinned tabs, split view, session restore, and smart tab unloading
- Local bookmarks, history, notes, reading list, downloads, quick links, and session data
- Command palette, editable shortcuts, search-engine shortcuts, Focus Reader, PDF viewing, and site-data controls
- Chromium-compatible extensions, local `.vext` packages, the Vast Extensions Hub, and Vast Native API support
- Optional local tools for automation, LAN device discovery, diagnostics, and Video & Audio workflows
- Export/import, storage backups, update verification, and hardened Windows packaging

## Download

The [latest Direct release](https://github.com/vstxx/vast-public/releases/latest) includes the Windows x64 installer and Portable build, plus the Linux x64 AppImage. Get the right package from the [download page](https://vastbrowser.com/releases).

| Package | Install and update |
| --- | --- |
| Windows installer | Run `Vast-Setup-<version>.exe`. Installed Direct copies from 0.4.3 onward update automatically. On 0.4.2, run the current installer or standalone updater once. |
| Windows Portable | Close Vast, replace `Vast-<version>-Portable.exe`, and keep the existing `Vast Data` folder. |
| Linux AppImage | Run `Vast-<version>-x86_64.AppImage`. Vast updates it in place when it can write to the file and its folder. |
| Microsoft Store | Install and update through the [Store listing](https://apps.microsoft.com/detail/9MTWRJCKMDTX). Store releases have their own rollout. |

The 1.2.4 Windows Direct installer, Portable build, and standalone updater are unsigned. Windows may show **Unknown publisher** or a SmartScreen warning. Compare the SHA-256 of your download with the matching release checksum before running it. [Installation, updates, and verification](https://docs.vastbrowser.com/get-started/installation-and-updates/)

## Upgrading from 1.1.0 to 1.2.4

Your existing profile carries over. If you saved website passwords in 1.1.0, go to **Settings → Security → Website passwords from Vast 1.1** and export them. Import the CSV into your password-manager extension, verify the import, and delete the unencrypted CSV. Vast still remembers HTTP Basic and Digest credentials through its own sign-in dialog. [Password migration guide](https://docs.vastbrowser.com/labs/password-manager/)

Vast 1.2.4 also adds **Delete browsing data**, **Clear when Vast closes**, per-workspace history modes, and shared download settings for pages and PDFs. A prepared Windows Direct update now installs on quit. [Vast 1.2.4 release notes](https://docs.vastbrowser.com/releases/1-2-4/)

## Privacy

Vast stores normal browser and product data locally. It does not collect browsing telemetry.

When Vast Relay is enabled for a build, its bounded operational check-in contains a random installation UUID, the running Vast version, a cumulative launch count, and an instance type (packaged, development, test, or unknown for older clients). Relay derives first-seen and last-seen timestamps server-side. It does **not** receive visited URLs, searches, tabs, history, bookmarks, account identity, hardware fingerprints, extension activity, or message-interaction events.

The complete model is documented in [docs/PRIVACY.md](docs/PRIVACY.md).

## Project status

Windows x64 is the primary tested release target. The Linux x64 AppImage uses standard Electron. The patched extension runtime and Video & Audio are Windows-only. [Linux installation and updates](docs/LINUX.md)

Browse the Chrome Web Store on the patched runtime and use **Install in Vast**, or install from a listing URL in Extensions. For older Manifest V2 extensions that block web requests, use a Manifest V3 version where available. Compatibility varies by extension and workflow. [Extensions guide](https://docs.vastbrowser.com/extensions/extensions/)

Vast Labs features have individual switches. Setup offers Video & Audio, Network Devices, Automation, Advanced Diagnostics, and Spoofing. Agentic Use starts off and requires enabling it in Settings and approving a session in Vast. [Vast Labs](https://docs.vastbrowser.com/labs/vast-labs/)

The experimental Chromium-port overlay lives under `chromium-port/`. Current desktop releases use Electron. [Feature status](docs/FEATURE_STATUS.md) → [Roadmap](ROADMAP.md)

## Develop locally

Prerequisites:

- Node.js 24 and npm
- Rust and Cargo 1.85 or newer, plus the native linker for the target OS
- Python 3 for Video & Audio development
- Windows and PowerShell for updater integration tests or Windows packaging. The public release workflows also install .NET 8.

Install locked dependencies:

```bash
npm ci
npm ci --prefix relay
python -m pip install -r resources/avidae/requirements.txt -r resources/avidae/requirements-build.txt
```

Run the application:

```bash
npm run dev
```

`npm run dev` starts this checkout on the approved patched Electron runtime prepared by `scripts/prepare-patched-electron-dist.cjs` (override with `VAST_PATCHED_ELECTRON_DIST`). `npm run dev:stock` starts it on the npm Electron instead.

Build without producing an installer:

```bash
npm run build
```

Run the normal validation baseline:

```bash
npm run lint
npm test
npm run audit:ci
npm run release:audit
npm run test:app
```

Updater and Relay work have additional checks:

```bash
npm run updater:stage
npm run test:updater
npm run check --prefix relay
```

Release packaging is intentionally separate from ordinary development builds. See [RELEASE.md](RELEASE.md) before producing or distributing release artifacts.

## Architecture

```text
src/
  main/        Electron lifecycle, windows, sessions, storage, IPC, downloads
  preload/     context-isolated renderer bridge
  renderer/    React application shell and browser UI
  shared/      types, constants, policy, and trust metadata
resources/
  avidae/      Video & Audio service source
  first-party-extensions/  first-party extension sources
extensions-hub/  extension catalog, publisher, signing, and review services
relay/         Relay Workers, migrations, control panel, and tests
scripts/       build, audit, release, updater, and test tooling
tests/         unit, contract, Electron, Relay, updater, and packaging coverage
chromium-port/ experimental upstream-Chromium overlay and migration tooling
```

Web content does not receive Node.js or the Vast preload API. Persistent product data is owned through the main-process storage boundary. See [the security architecture](docs/SECURITY_ARCHITECTURE.md), [IPC notes](docs/IPC_SECURITY.md), and [storage documentation](docs/DATA_MIGRATION_AND_STORAGE.md) for details.

## Public source model

`vstxx/vast-public` is Vast's official public source and release repository. Release source snapshots are exported from the canonical development repository and bound to the originating source commit. `.vast-source-provenance.json` records that source SHA together with intentionally excluded private, deployment-only, or operator-only material.

The public `main` branch can also contain repository-hygiene commits on top of the latest exported snapshot. Version tags remain the source anchors for their matching releases.

This model keeps release provenance explicit without publishing credentials, private operator state, internal release worklogs, or deployment-only verification material.

## Contributing

Contribution guidance is in [CONTRIBUTING.md](CONTRIBUTING.md). The public documentation index is in [docs/README.md](docs/README.md).

Security-sensitive reports must follow [SECURITY.md](SECURITY.md). Do not put exploitable details, credentials, or private user data in a normal public issue.

## Licensing

Vast-owned source code is licensed under [GNU GPL version 3 only](LICENSE) (`GPL-3.0-only`). Third-party components and assets retain their original licenses and copyright notices. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and [docs/OPEN_SOURCE_LICENSE_AUDIT.md](docs/OPEN_SOURCE_LICENSE_AUDIT.md) for the maintained license and corresponding-source record.
