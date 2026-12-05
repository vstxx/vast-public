# Feature status

This document describes the current product boundaries at a high level. Detailed behavior is defined by the implementation and focused documentation rather than by old release worklogs.

## Default browser surface

- Chromium web navigation in sandboxed Electron webviews
- Vertical and horizontal tab layouts, groups, pinned tabs, split view, session restore, and smart tab unloading
- Workspaces, bookmarks, history, downloads, reading list, quick links, and site memory
- Settings, editable shortcuts, privacy controls, site-data review, Focus Reader, PDF viewing, and local notes
- Command palette and browser/search shortcuts
- Chromium-compatible extensions, local `.vext` packages, and Vast Extensions Hub packages
- Export/import, SQLite profile storage, recovery backups, and updater/release verification
- Per-workspace history modes, configurable browsing-data deletion and clear-on-exit, and download destination controls for web and PDF downloads
- Saved HTTP Basic and Digest sign-ins in Settings → Security. Website form passwords use extensions. [Migration from 1.1.0](https://docs.vastbrowser.com/labs/password-manager/)

## Optional Labs surface

Vast Labs features have individual switches. Fresh setup offers Video & Audio, Network Devices, Automation, Advanced Diagnostics, and Spoofing. Agentic Use starts off and requires a separate opt-in and approval for a local session.

Turning a Labs feature off hides and blocks its active surface while retaining its local data. [Vast Labs guide](https://docs.vastbrowser.com/labs/vast-labs/)

## Data and privacy

Normal Vast product data is local to the selected profile/data root. Vast does not collect browsing telemetry.

When Relay is enabled, its operational check-in is limited to a random installation UUID, running Vast version, cumulative launch count, and instance type. Relay derives first-seen and last-seen timestamps and does not receive browsing history, URLs, searches, tabs, bookmarks, account identity, hardware fingerprints, or message-interaction events.

See [PRIVACY.md](PRIVACY.md) and [DATA_MIGRATION_AND_STORAGE.md](DATA_MIGRATION_AND_STORAGE.md).

## Distribution support

Direct releases ship a Windows x64 installer and Portable build, and a [Linux x64 AppImage](LINUX.md). Windows uses Vast's patched Electron runtime. Linux uses standard Electron. The patched extension runtime and Video & Audio are Windows-only.

Windows Direct updates apply on quit. Portable updates replace the executable, writable AppImages update in place, and the Microsoft Store manages its own updates. Installed Direct, Store, and Portable use separate default profile roots. Use full export/import to transfer data between them. [Installation and updates](https://docs.vastbrowser.com/get-started/installation-and-updates/)

The distributed desktop app uses Electron. The `chromium-port/` tree is an experimental upstream Chromium port.

## Known limits

- JSON remains part of the current product-storage model; storage changes must preserve recovery and export/import compatibility.
- Focus Reader is a browser reading/focus treatment, not a claim of perfect article extraction or offline archiving.
- Experimental Labs features carry narrower support guarantees than the default browser surface.
- Code-signature status depends on the specific release route; users should follow the signature and verification note attached to the release they download.
