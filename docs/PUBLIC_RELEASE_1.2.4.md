# What changed since Vast 1.1.0

- **Website passwords.** Use a password-manager extension such as Bitwarden, Proton Pass or iCloud Passwords for website forms. Vast still remembers HTTP Basic and Digest credentials entered in its own sign-in dialog. Manage those in Settings > Security. Website passwords saved by 1.1.0 can be exported to CSV from the same section before you delete them from Vast.
- **Delete browsing data.** Open it in Settings > Privacy or from the command palette. Choose a time range and delete history, download records, Site Memory, session snapshots, recently closed tabs, cookies, site storage, cache or site permissions across your workspaces. Matching data is removed from Vast backups and recovery copies. Extension data, bookmarks, saved sign-ins and downloaded files are kept.
- **Clear when Vast closes.** Choose the data to clear on every exit. After a crash, Vast clears it before restoring tabs on the next launch. If you previously enabled clearing cookies on exit, cookies, site storage and cache are selected automatically.
- **Workspace history.** Each workspace can record visits, pause recording or show a generated cover history. Cover history supports three routines, English and Polish, and 7-, 14- or 30-day ranges. When you resume recording, the workspace shows its saved visits again.
- **Address bar and bookmarks.** Suggestions weigh visit frequency and recency, including history imported from Chrome, Edge, Brave, Opera, Vivaldi and Firefox. Bookmarks open in the current tab on an ordinary click. The bookmarks bar defaults to the New Tab page in new profiles.
- **Downloads and PDFs.** Choose a download folder or ask where to save each file. Downloads from pages, media menus and the PDF viewer use the same settings. The download list reflects changes to saved files and keeps a separate record of each download.
- **Appearance and responsiveness.** Vast reduces idle CPU use and does less work as you type in the address bar. Settings, dropdowns, tab loading, New Tab backgrounds and notifications behave more consistently. New profiles use the updated dark appearance and start with Standard motion.
- **Windows updates.** A prepared Direct update installs when you quit. Restart to update opens Vast again after installation. If Windows or another Vast process blocks the update, Vast keeps the prepared files and retries on a later close. The Windows updater uses native executables.
- **Extension updates.** Checks account for time spent asleep. Updates awaiting permission approval remain pending through offline checks. If an update fails to activate, Vast tries to restore the previous version from a verified copy. Use Check for updates to retry the failed version.
- **Extension catalog.** This release includes updated packages for Adblocker for Vast, Translator for Vast, Bitwarden and Proton Pass, and Hub support for the iCloud Passwords listing. Translator improves page and selection translation and model storage. Adblocker updates its engine and bundled filter lists. Catalog availability depends on the Hub deployment.
- **Agentic Use in Vast Labs.** This opt-in feature lets a local agent request access to browser tabs and supported Vast features through the bundled command-line tool. Approve access in Vast and end the session from the browser controls.
- **Browser engine.** Windows uses Electron 45.5.0 and Chromium 156.0.8078.109 with Vast’s runtime patches. This includes upstream security fixes since the 1.1.0 runtime.

## Upgrade notes

Your existing profile carries over, including tabs, workspaces, bookmarks, history, notes and extensions. Before deleting passwords saved by 1.1.0, export them from Settings > Security and import them into your extension. Cover history changes what appears in Vast’s history panel. Saved visits are kept, and sites and networks can still observe activity.

Cookies, site storage and cache can only be cleared for all time. History keeps one entry per address in each workspace. If that entry matches the selected time range, all visits recorded under it are deleted.

Older Manifest V2 extensions that block web requests remain installed but may need to be replaced with Manifest V3 versions to run on the current engine. On Linux, Vast uses standard Electron. The patched extension runtime and Video & Audio are available on Windows. The Windows key is blocked during full-screen keyboard lock and is not passed to the page.

The exhaustive formal password-manager gate is still open.
