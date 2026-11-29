## What changed since 0.6.0

- **Built-in password manager.** Vast offers to save a login once it worked, updates a changed password and remembers "Never" per site. Saved accounts appear in a list under login fields that the page cannot read. Sign-up forms get a strong suggested password. Manage everything in `vast://passwords` or Settings > Security: search, edit, delete, CSV import and export, and a checkup for weak or reused passwords. Revealing or copying a password asks for Windows Hello. Passwords are encrypted with the operating system's key store. When a password-manager extension turns off browser password saving, Vast's own manager steps aside.
- **Site sign-in and certificates.** HTTP and proxy sign-in use a Vast dialog that can fill from and save to the password manager. When a site asks for a client certificate, Vast lets you choose one instead of sending the first one silently.
- **Screen sharing.** A new picker offers Tab, Window and Entire screen. You can share another open tab, with a live preview and its audio. System audio is opt-in on Windows.
- **Mouse lock, keyboard lock and multiple displays.** Games and remote-desktop sites can lock the mouse and keyboard, as in Chrome. Press Esc to release the mouse, and hold Esc to leave a keyboard-locked full screen. Sites can ask to open full screen on another display. Each of these is a site permission with its own setting.
- **Browser essentials.** Open local files with Ctrl+O, by dropping them on the address bar or tab strip, or with Windows "Open with". Other additions: Save Page As, View Source, hard reload, back and forward history menus, Copy Link to Highlight, switch to an open tab from the address bar, Paste and go, and custom search engines. Sites can warn before you leave a page with unsaved changes. Edits to PDF forms are saved. USB, HID, serial, Bluetooth and passkey requests show a chooser.
- **Security.** HTTPS-First, Secure DNS and spellcheck are available. The connection security shown matches the page that actually loaded, and certificate errors can no longer be bypassed. Tabs show when a site uses your camera, microphone or screen, with a Stop button. Back and forward history survives a restart.
- **Faster, sturdier profile storage.** Your profile now lives in a SQLite database that saves only what changed and survives crashes and power loss. Exports and imports run in the background with progress, and you can cancel them.
- **Tabs.** Dragging a tab shows exactly where it will land between two tabs. Opening and closing tabs animates smoothly, without tabs overlapping or jumping. The moon icon now marks only tabs whose page was unloaded and will reload when opened. The tabs you just left stay loaded, even when memory is low.
- **Look and feel.** The Vast wordmark and the New Tab page were redesigned. Command search and a collapse button now sit at the top of the sidebar. Address suggestions stay attached to the address bar and follow your appearance settings. Notifications are more compact and close when clicked. The notes list scrolls independently of the editor. Window controls line up with the toolbar. Settings > About shows the release channel next to the version.

## Important upgrade information

The first launch of 1.1.0 moves your profile into the new database. Your tabs, workspaces, bookmarks, history, notes and settings are kept. Vast also keeps a portable copy, `vast-data.json`, and refreshes it on every normal exit. If you go back to 0.6.0, it opens that copy. Changes you make in 0.6.0 afterwards are not carried back into 1.1.0 automatically. To keep them, export your data in 0.6.0 and import it in 1.1.0.

Installed 0.6.x Direct clients update automatically through `stable-v2.yml`. Linux AppImages update through `latest-linux.yml`. Portable and Microsoft Store installations use their own update paths.

## Known limitations

Older Manifest V2 extensions that block web requests (for example classic ad blockers installed from the Chrome Web Store or imported from another browser) stay installed but are not loaded, because they stop pages from loading on the current browser engine. The Extensions page shows the reason. The built-in ad blocker is not affected. Use the Manifest V3 version of such an extension where one exists.

On Linux, Vast uses the standard Electron 45.3.4 runtime. The patched runtime, which provides full Chrome Web Store compatibility for extensions such as password managers and keyboard lock inside web pages, is Windows-only for now. On Linux the password manager needs a system key store (GNOME Keyring or KWallet). Video & Audio is Windows-only.

The direct Windows installer, portable executable and standalone updater are intentionally unsigned. Windows may display Unknown publisher or SmartScreen warnings. Microsoft Defender may hold the first launch of a new build for up to a minute while it scans it. Microsoft Store uses a separate package and Store-managed updates.

The exhaustive formal password-manager gate is still open; this release does not claim every website or workflow is certified. Do not include vault contents, credentials, cookies or tokens in issue reports.
