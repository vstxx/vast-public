## What changed since 1.1.0

- **Website passwords are left to password-manager extensions.** Vast 1.1.0 saved and filled passwords on web pages. 1.2.0 takes that back out: Vast's own sign-in manager now covers only sites that ask for a username and password in Vast's sign-in dialog (HTTP sign-in), with Remember and Forget, and a list of saved sign-ins in Settings > Security. For website accounts, use a password-manager extension such as Bitwarden, 1Password or iCloud Passwords. Website passwords you saved in 1.1.0 are not deleted: Settings > Security lists them once, with Export (CSV) and Delete.
- **Security update.** Vast now runs on Electron 45.5.0 (Chromium 156.0.8078.109) with Vast's eight native compatibility patches rebased onto it. This brings in the Chromium and Electron security fixes released since 45.3.4. CVE-2026-134401 (a Chromium Variations seed fetch fallback) was reviewed: Vast never runs that service and was not affected.
- **Delete browsing data.** Settings > Privacy has a new Delete browsing data card. Choose a time range (last hour, 24 hours, 7 days, 4 weeks or all time) and what to remove: browsing history, download history, Site Memory, session snapshots, recently closed tabs, cookies, site storage, cached files and site permissions. It applies to every workspace. It also removes the same data from Vast's automatic backups and startup recovery copies, so a restore cannot bring it back. Extension data, bookmarks and saved sign-ins are kept.
- **Clear when Vast closes.** Choose which of the same kinds of data Vast clears every time it closes. If Vast does not close normally, the selected data is cleared the next time it starts, before any page loads. Extensions keep their own storage, so password managers stay signed in. If you had "Clear cookies/site data on exit" turned on, cookies, site storage and cached files stay selected.
- **Address bar suggestions.** Sites you visit often and recently now rank higher, including visit counts imported from Chrome, Edge, Brave, Opera, Vivaldi or Firefox. A bookmark that you also visit often ranks by its visits too.
- **Lower CPU use.** Vast 1.1.0 kept its window busy even when nothing was happening, using up to one processor core. 1.2.0 is idle when you are, which also helps laptop battery life.
- **Extension updates.** An extension update that waits for your approval stays waiting when an update check fails offline. A release that failed to install is not downloaded again in the background; Check for updates retries it. If an update fails and the previous version cannot be put back right away, Vast rebuilds it from its verified copy.

## Important upgrade information

Your profile, tabs, workspaces, bookmarks, history, notes, extensions and settings carry over from 1.1.0 unchanged. Website passwords saved by 1.1.0 stay on disk, are no longer filled, and can be exported from Settings > Security; export them before deleting them if they are not saved anywhere else. Installed 1.1.0 Direct clients update automatically.

Releases are now published as GitHub immutable releases: once published, their files and tag can no longer be changed.

## Known limitations

Cookies, site storage and cached files carry no dates, so Delete browsing data removes them for all time even when a shorter range is selected. History keeps one entry per address; an address visited in the chosen range is removed with all of its visits.

Older Manifest V2 extensions that block web requests stay installed but are not loaded, because they stop pages from loading on the current browser engine. Use the Manifest V3 version of such an extension where one exists.

On Linux, Vast uses the standard Electron runtime. The patched runtime, which provides full Chrome Web Store compatibility for extensions such as password managers and keyboard lock inside web pages, is Windows-only for now. Video & Audio is Windows-only.

When a web page locks the keyboard in full screen (as games and remote-desktop pages do), it receives Alt+Tab, Esc and Vast's own shortcuts. The Windows key is blocked, so it cannot open the Start menu, but it is not passed on to the page either.

The direct Windows installer, portable executable and standalone updater are intentionally unsigned. Windows may display Unknown publisher or SmartScreen warnings.

The exhaustive formal password-manager gate is still open; this release does not claim every website or workflow is certified. Do not include vault contents, credentials, cookies or tokens in issue reports.
