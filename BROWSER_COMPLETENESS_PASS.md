# Vast — Browser Completeness, Security & Compatibility Pass

Spec: [BROWSER_FEATURE_PARITY.md](BROWSER_FEATURE_PARITY.md) (P0.01–P0.31, P1.01–P1.33). Behavioural reference: Chrome.
Branch: `feat/tab-sharing-and-input-locks`, on top of `7cc3d44`. Nothing in this pass is committed.
Runtime: Electron 45.5.0 with the electron-45.5.0-vast-r1 patch set (the vast-r2 patches rebased). Each item says whether it works on the stock runtime or needs the patched one.

## How to read the status table

| Status | Meaning |
|---|---|
| **Done** | Implemented in this pass (or an earlier commit on this branch), tested where it can be tested without hardware. |
| **Partial** | Part is implemented. What is missing is stated in the row. |
| **Blocked** | Cannot be done correctly on Electron's public API. What would unblock it is stated. |
| **Unchanged** | Already implemented before this pass and only touched to keep it consistent. |

"Verified" means a unit or source-contract test in `npm test` covers it. "Manual" means it still needs the hardware or OS check listed under [Manual verification](#manual-verification). No end-to-end (Electron-driven) scripts were run in this pass, and no feature was clicked through in a live build.

## Status: P0

| ID | Finding | Status | What changed / what remains | Runtime |
|---|---|---|---|---|
| P0.01 | `file://` and local HTML, text, images, media | **Done** | New `vast-file:` scheme ([src/main/local-files.ts](src/main/local-files.ts)). Folders are granted by token; pages are served under a CSP sandbox with an opaque origin; byte ranges, directory listings, MIME sniffing and View Source are supported. The address bar shows the real `file:///…` URL. See [Local files](#local-files-p001p004). Limit: links to files outside the opened folder need that folder opened too. | Stock |
| P0.02 | OS file drop | **Done** | Any viewable file dropped on the omnibox opens in the current tab; drops on the tab strip (vertical, horizontal, Purist) open new tabs. Links dropped on the tab strip open new tabs. Internal tab drags are kept separate ([use-external-tab-drop.ts](src/renderer/lib/use-external-tab-drop.ts)). | Stock |
| P0.03 | Ctrl+O / Cmd+O | **Done** | Ctrl/Cmd+O shows the open-file dialog, and the command palette has Open file and Open folder. The page gets the shortcut first, as in Chrome (see [Page-first shortcuts](#page-first-shortcuts)). | Stock |
| P0.04 | OS file associations and launch | **Partial** | The Windows NSIS installer now adds "Open with Vast" (additive `OpenWithProgids`; the default is never changed) for `.htm .html .shtml .xht .xhtml .svg`. Default Apps capabilities list the same types. Command-line and second-instance paths open any viewable local file, and UNC paths and switches are refused. **Remaining:** MSIX manifest associations, macOS `CFBundleDocumentTypes`, Linux `.desktop` MIME types. The routing works on every OS; only the packaging metadata is missing, and it needs a cold/warm-launch check on each OS. | Stock |
| P0.05 | Pointer Lock | Unchanged | Moved onto the shared permission model (stored Allow/Block, default allow, query name). | Stock |
| P0.06 | Keyboard Lock | **Done** | Permission kind with stored decisions; the exclusive-access notice ("press and hold Esc") comes from the earlier vast-r2 commit. Manual: system-key capture in fullscreen. | Patched (vast-r2) |
| P0.07 | Fullscreen and Window Management | **Done** | `window-management` is its own Ask kind with stored decisions; multi-display placement came from the earlier vast-r2 commit. Manual: two-monitor placement. | Patched (vast-r2) |
| P0.08 | File System Access | **Done** | `file-system-access-restricted` is handled: a visit-scoped "Allow" for the exact path or a parent folder, sensitive folders are refused, and nothing is granted silently. | Stock |
| P0.09 | WebUSB | **Done** | Browser chooser for `select-usb-device`, built on the existing prompt ([device-chooser.ts](src/main/device-chooser.ts)). A chosen device lasts until Vast quits (Chrome persists it; see limitations). Manual: real device. | Stock |
| P0.10 | WebHID | **Done** | Same chooser for `select-hid-device`. Manual: real device. | Stock |
| P0.11 | Web Serial | **Done** | Same chooser for `select-serial-port`. Manual: real port. | Stock |
| P0.12 | Web Bluetooth | **Done** | Chooser for `select-bluetooth-device` (results update while scanning) and a pairing handler on Windows/Linux. macOS pairing is handled by the OS. Manual: real device. | Stock |
| P0.13 | Local Network Access | **Partial** | `local-network` is an Ask kind with its own prompt, stored decisions and the Permissions API name. Whether Chromium 140 in Electron 45 sends LNA requests to the permission handler depends on the runtime's feature state. **Unverified** without a fixture against a real private-network address. | Stock (verify) |
| P0.14 | Loopback permission | **Partial** | `loopback-network` has its own prompt ("Connect to apps on this device?") and shares the Local network setting. Same verification gap as P0.13. | Stock (verify) |
| P0.15 | Common prompts and one-time grants | **Done** | Pure, tested permission model ([permission-model.ts](src/main/permissions/permission-model.ts)) with three prompt shapes: "Allow this time / every visit / never", "Allow / Block", and visit-only. Visit grants end on cross-document navigation. Three dismissals put a kind under embargo. Prompts in background tabs wait for that tab; stale answers fail closed; a timeout denies without counting as a dismissal. | Stock |
| P0.16 | Persistent decisions and private lifecycle | **Done** | Decisions are owned by main, and renderer autosave can no longer overwrite them. Private workspaces keep decisions in memory keyed by the Session object, and they end with the workspace (visit grants, embargo, HTTPS exemptions, client-certificate choices). | Stock |
| P0.17 | Worker permissions | **Done** | A service or shared worker may read only a durable Allow for a worker-visible kind (notifications/push). It never gets a one-time grant and never a third-party context. | Stock |
| P0.18 | `PermissionStatus`, change events and reset | **Done** | Live states are delivered at document start and on change (`permissionStates` in the guest bridge); `change` events fire; "Reset permissions" / "Forget this site" clears stored decisions, visit grants and embargo and notifies open tabs. | Stock |
| P0.19 | Screen Wake Lock | **Done** | Allowed for visible documents without a prompt, as in Chrome; queryable. | Stock |
| P0.20 | Storage Access API and embedded sign-in | **Done** | `storage-access` is keyed by embedded origin plus top-level site. A granted request now lets that pair's cookies through Vast's third-party cookie filter. Manual: a real embedded sign-in. | Stock |
| P0.21 | Explicit WebAuthn and platform passkeys | **Partial** | New account chooser for `select-webauthn-account` (several discoverable credentials). Windows Hello goes through Chromium's native Windows WebAuthn path. **Blocked on macOS:** platform passkeys need `app.configureWebAuthn` plus an Apple keychain-access-group entitlement on a signed build, so it is deliberately not enabled. | Stock (Windows) |
| P0.22 | Roaming security keys | **Partial** | On Windows, keys go through Windows' WebAuthn UI, PIN included. On macOS and Linux, Chromium's own CTAP UI (PIN entry, touch prompts, key reset) is not part of Electron. **Native Chromium.** | Stock (Windows) |
| P0.23 | Window and entire-screen sharing | Unchanged | Picker from the earlier vast-r2 commit. This pass adds capture indicators and Stop (P1.24). | Patched (vast-r2) |
| P0.24 | Tab sharing and audio | Unchanged | From the earlier vast-r2 commit. | Patched (vast-r2) |
| P0.25 | System and window audio | **Partial** | Windows: `loopback` system audio with the "Share audio" option. macOS window/system audio needs the native ScreenCaptureKit audio path. **Native Chromium.** | Patched (vast-r2) |
| P0.26 | Capture options and surface control | **Blocked** | Electron 45's display-media handler does not pass `preferCurrentTab`, `selfBrowserSurface`, `displaySurface`, `systemAudio`, `surfaceSwitching` or `monitorTypeSurfaces` to the app, and has no Captured Surface Control. Vast keeps its conservative fixed rules and does not grant `captured-surface-control`. Needs a runtime patch that exposes the constraints, or native Chromium's picker. | — |
| P0.27 | Leave-page confirmation, form-loss protection | **Done** | A browser-owned "Leave site?" dialog ([unload-guard.ts](src/main/unload-guard.ts)) covers navigation, reload, tab close (`waitForBeforeUnload` and the internal veto), window close (each interacted tab is asked; Stay cancels) and discard. Smart Unload never discards a tab with form interaction. Unsaved PDF form edits also ask. | Stock |
| P0.28 | Page `alert` and `confirm` | **Done** | Tab-modal dialogs that name the origin ([page-dialogs.ts](src/main/page-dialogs.ts)) instead of Electron's app-modal box. They wait while the tab is in the background, offer to suppress repeated dialogs, are dropped on navigation, and a page can never answer its own. | Stock |
| P0.29 | Navigation and link dispositions | **Partial** | Added Open link in new window, Open link in private workspace, Save link as and Copy link text, plus Alt+Enter for a new tab from the omnibox. **Remaining:** verification against real input of Ctrl/Cmd-click, middle-click, Shift-click and Alt-click-save, and a blocked-pop-up indicator. These go through the existing window-open policy, which this pass did not change. | Stock |
| P0.30 | Page `prompt()` | **Done** | `prompt()` now works: same dialog with a text field (Electron rejected it before). | Stock |
| P0.31 | Audio output selection and device UX | **Partial** | `speaker-selection` is its own permission kind and prompt. `setSinkId` checks still accept an existing microphone grant, as Chromium does for exposed devices. **Remaining:** a `selectAudioOutput()` chooser (Electron 45 does not deliver it to the app) and a browser default camera/microphone picker. Manual: hot-plug. | Stock |

## Status: P1

| ID | Finding | Status | What changed / what remains | Runtime |
|---|---|---|---|---|
| P1.01 | Omnibox and URL/search input | **Done** | Local paths and `file:` URLs go to the file opener, never to search. `view-source:` is accepted for http(s). `%`, `#` and `?` in paths are kept literally. F6 focuses the omnibox. | Stock |
| P1.02 | Autocomplete and switch to tab | **Done** | "Switch to tab" rows for open tabs in the same workspace (up to 3) come first, deduplicated against bookmarks and history. | Stock |
| P1.03 | Custom search engines and site search | **Done** | Settings → Search: add a name, keyword and URL with `%s` (https only, or http on localhost), remove engines, or make one the default. Typing "keyword query" in the omnibox uses it. Validated on save and on load ([custom-search-engines.ts](src/shared/custom-search-engines.ts)). | Stock |
| P1.04 | Paste and Go / Paste and Search | **Done** | The omnibox context menu has Cut, Copy, Paste, "Paste and go" / "Paste and search", and Select all. The clipboard is read over IPC only for that right-click. | Stock |
| P1.05 | Save Page As | **Done** | Ctrl/Cmd+S, the page menu and the palette all save as "Webpage, complete" (HTML) or "Webpage, single file" (MHTML) via `webContents.savePage`, with a safe file name from the page title. | Stock |
| P1.06 | View Source | **Done** | Ctrl/Cmd+U opens `view-source:` for http(s). A local page shows its source as text/plain, and the address bar reads `view-source:file:///…`. | Stock |
| P1.07 | Hard reload | **Done** | Ctrl/Cmd+Shift+R and Shift+F5 call `reloadIgnoringCache`; there is also a palette command. | Stock |
| P1.08 | Keyboard commands and focus traversal | **Done** | Added F6, F3/Shift+F3, Ctrl+O, Ctrl+S, Ctrl+U and hard reload, all rebindable in Settings. Page-first handling covers find, print, open, save and view source. | Stock |
| P1.09 | History menus and find | **Done** | Right-click or long-press (500 ms) on Back/Forward lists up to 15 entries, and clicking one jumps there. Find next/previous (F3) works in pages and PDFs. | Stock |
| P1.10 | Link context menu | **Done** | Open in new tab / new window / private workspace, Save link as, Copy link address, Copy link text. Links to `vast-file:` are offered only from local pages. | Stock |
| P1.11 | Image context menu | **Done** | Copy image, Save image to files, Copy image address, Open image in new tab. | Stock |
| P1.12 | Video and audio context menus | **Done** | Play/Pause, Mute, Loop, Show controls, Picture in picture, Save as, Copy address (run at the clicked element with a user gesture). | Stock |
| P1.13 | Selected text and editable menu | **Done** | Spelling suggestions, Add to dictionary, Paste as plain text, Search {engine} for "…". Password fields hide Cut and Copy. | Stock |
| P1.14 | Page/background and frame menus | **Done** | Back/Forward/Reload, Save page as, Print, View page source, Inspect (developer mode). | Stock |
| P1.15 | Copy Link to Highlight | **Done** | Builds a `#:~:text=` directive with `-` encoded, a prefix when the start text appears more than once, and start,end for long selections. | Stock |
| P1.16 | Native drag, cross-window tab movement | **Partial** | Drag-out-to-new-window is unchanged. **Native Chromium:** moving a live WebContents between windows with its form, audio and capture state; Electron can only recreate the guest. | — |
| P1.17 | Native drag payloads and drop dispositions | **Partial** | Added link → tab strip, file → tab strip and file → omnibox. **Remaining:** URL → bookmarks bar, and dragging completed downloads out to the OS (`webContents.startDrag` is possible; not done in this pass). | Stock |
| P1.18 | Tab multi-select and bulk actions | **Not done** | No Ctrl/Shift selection model in this pass. It needs one selection state shared by three tab-strip layouts, plus bulk move/pin/group/close with one undo. Feasible in Electron; deferred. | — |
| P1.19 | Resumable downloads | **Done** | Interrupted downloads that Chromium can resume (`canResume()`) show Resume and continue through Chromium's own validated resume (range plus validators). Others show "Download again", which starts a fresh download. **Nothing is ever appended to a partial file:** after a restart every stored item is not resumable. | Stock |
| P1.20 | Certificate viewer, indicators, TLS errors | **Done** | Connection security now reflects what was committed ([connection-security.ts](src/main/connection-security.ts)). The verify procedure only records Chromium's result and returns its verdict (`-3`). Certificate errors show "Your connection is not private" with **no bypass**. Restored tabs never show a stale padlock. Site information shows subject, issuer, validity and fingerprint. | Stock |
| P1.21 | HTTPS-first and HTTPS-only | **Done** | When an http→https upgrade that Vast made fails, the error page offers "Continue to HTTP site". That exempts the host for the session only (a private workspace forgets it at the end). It is never offered for a URL Vast did not upgrade, and HSTS is unaffected. | Stock |
| P1.22 | Spellcheck and custom dictionary | **Done** | Settings toggle; language choice on Windows/Linux (macOS uses the system languages); Add to dictionary; a list of added words that can be removed. Applied to every browser session. | Stock |
| P1.23 | Site permission management | **Done** | Site information and Settings use the main-owned store; reset is per site and per kind; private decisions are shown but never written. | Stock |
| P1.24 | Active capture indicators and Stop | **Done** | Indicators in the tab strips and address bar ([CaptureIndicator.tsx](src/renderer/components/ui/CaptureIndicator.tsx)). The tab stays marked from the grant until every track ends, so a page that hides its tracks still shows as capturing. A browser-owned Stop ends all tracked tracks. | Stock |
| P1.25 | PDF viewing, navigation, printing | Unchanged | Find next/previous and Ctrl/Cmd+S added. | Stock |
| P1.26 | PDF forms and saving edits | **Done** | Filled form fields are saved with `saveDocument()` through a validated IPC (`%PDF-` header, at most 1 GB). Without edits, the original bytes are saved. Closing a PDF tab with unsaved edits asks first. | Stock |
| P1.27 | PDF annotations and signing | **Not done** | Annotation storage is now wired (it is what form saving uses), but there is no highlight/ink/text toolbar. Adding PDF.js editor modes (`annotationEditorMode`) is feasible later; digital signing is out of scope. | — |
| P1.28 | Client certificates and HTTP auth | **Done** | Ownership is validated before the cache is used; choices are keyed by the actual Session (not a shared `memory` key); private sessions forget them; a closed or crashed tab cancels the handshake. Manual: a real client certificate. | Stock |
| P1.29 | Safe Browsing, phishing, download reputation | **Not claimed** | Not implemented, and **no Safe Browsing parity is claimed**. Vast keeps its local download checks and dangerous-file warnings. A real URL reputation service needs an authorized provider, an API key and a privacy contract; none is configured. | — |
| P1.30 | Default browser and web protocol handlers | **Partial** | Windows Default Apps now also lists the HTML types. **Blocked:** `navigator.registerProtocolHandler` has no Electron hook to receive or persist site claims (Chromium's ProtocolHandlerRegistry is not exposed). macOS/Linux default-browser entry points are not done. | — |
| P1.31 | Private profiles and window identity | **Partial** | When a private workspace ends, it now also clears permission decisions, embargo, visit grants, HTTPS exemptions and client-certificate choices, and private tabs are never persisted (including their history). **Remaining:** Chrome's profile CRUD and last-incognito-window semantics; Vast's workspace model differs by design. | Stock |
| P1.32 | Secure DNS | **Done** | Settings → Security → Secure DNS: Automatic (default, as in Chrome), Cloudflare, Google, Quad9, Custom (validated https DoH template), or Off, applied with `app.configureHostResolver`. An invalid custom template falls back to Automatic. | Stock |
| P1.33 | Session restore and reopen | **Done** (history) | Each tab saves up to 50 web entries of its Back/Forward list. After a restart or discard, the tab starts blank and rebuilds the list with `navigationHistory.restore`, so the page loads once with its history. Main refuses a restore into a tab that already has history, and only http(s) entries are accepted. **Remaining:** form state, scroll position (`pageState` is not saved) and recently-closed windows. | Stock |

## Fixes and architecture decisions

### Local files (P0.01–P0.04)
- **Why not `file://`:** Vast's fuses keep `GrantFileProtocolExtraPrivileges` on (the packaged renderer needs it), so any `file://` document would get universal file and cross-origin access. Real `file://` is therefore never loaded in tabs.
- **The `vast-file:` scheme:** `vast-file://<32-hex token>/<path>`. Each token is a capability for one folder, created only when the person opens a file or folder (dialog, drop, omnibox, OS launch).
- **Serving:** main serves files with `Content-Security-Policy: sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock allow-presentation`. There is no `allow-same-origin`, so the page has an opaque origin, like Chrome's `file://`. The scheme has no fetch, CORS, service workers or secure context.
- **Refused requests:**
  - `.` or `..` segments, NUL bytes, `:` in segments
  - symlinks that escape the folder (checked with realpath)
  - UNC paths
  - requests with an http(s) referrer
  - any method except GET or HEAD
- **Navigation:** guards allow a `vast-file:` URL only for a main frame that is already on a local page.
- **Grants:** stored in `userData/local-file-grants.json` (at most 256), never for private workspaces.
- **Display:** the renderer maps tokens to the real `file:///…` URL.

### Page-first shortcuts
Find, find next/previous, print, open, save and view source go to the page first. Main waits 150 ms; the guest preload reports `defaultPrevented` from a capture-phase listener, and the browser action is cancelled if the page handled the key. Web editors that bind Ctrl+S or Ctrl+U keep working, as in Chrome.

### Permissions (P0.05–P0.20)
- **One model:** a pure model holds the kinds, prompt shapes, durations, embargo and visit grants, and a single Electron controller applies it ([site-permissions.ts](src/main/permissions/site-permissions.ts)).
- **Keys:** decisions are keyed by top-level origin (Chrome's delegation; Chromium enforces Permissions Policy first), workspace scope and, for private sessions, the Session object.
- **Lifecycle:** request validity is re-checked when the answer arrives (same document, same navigation).

### Dialogs and unload (P0.27–P0.30)
Electron's stock `-run-dialog` and `-before-unload-fired` hooks route page dialogs and beforeunload into Vast's tab-modal prompt. Both were confirmed in the Electron 45 source at `C:\VastElectron45\src`. No runtime patch was needed.

### Downloads (P1.19)
Resume only goes through `DownloadItem.resume()` when `canResume()` is true in the same process. Chromium sends the stored validators (ETag / Last-Modified with If-Range) and restarts the download from zero if they no longer match. Vast never appends bytes itself.

### Session history (P1.33)
- **Source:** main includes a bounded snapshot of the tab's history (`tabHistorySnapshot`) in the navigation-state message.
- **Storage:** the renderer stores it on the tab; the storage validator rejects any snapshot with a non-web entry.
- **Restore:** reuses the existing about:blank-then-replay mount path, so there is no extra page load.

## Security changes
- Local documents are sandboxed and unprivileged: no `webSecurity` change, no Node integration, no preload bridge beyond the standard guest preload, and an opaque origin.
- Web content cannot reach local files: navigation guard, link context-menu guard, unguessable per-folder tokens and the referrer check. UNC paths are refused (no NTLM leak).
- Certificate validation, HSTS and the network stack are not weakened. The verify procedure returns Chromium's verdict, certificate errors have no bypass, and the HTTPS-First fallback only reverses Vast's own upgrade.
- No powerful permission is granted automatically. Devices, FSA, LNA and loopback need an explicit choice; workers get only durable grants; one-time grants end on navigation.
- Private workspaces: permission decisions, embargo, HTTPS exemptions and client-certificate choices live in memory only and end with the workspace. Folders opened from a private workspace are never written to disk; their grants stay in memory until Vast quits.
- New IPC is validated in main:
  - integer ids, resolved to a guest owned by the sender's window
  - dictionary words `^\S{1,99}$`
  - at most 32 dropped paths
  - PDF bytes need the `%PDF-` header and are at most 1 GB
  - search templates must be https, with no credentials
  - DoH templates must be https
  - history entries must be http(s), with at most 50
- The clipboard is read only from Vast's own window for the omnibox menu; pages have no path to that IPC.
- The Windows installer adds additive "Open with" entries only. It never writes `UserChoice` and never takes over an existing default.

## Tests actually run

All commands ran on Windows 11 in `C:\Users\jnowa\Vast-recovery` with `ELECTRON_RUN_AS_NODE` unset.

| Command | Result |
|---|---|
| `npm test` (`scripts/run-node-tests.cjs`, all `tests/**/*.test.ts` plus the listed `.cjs`) | **1318 tests: 1317 passed, 0 failed, 1 skipped** (that skip was already in the suite) |
| `npm run lint` (radius guard + `tsc --noEmit`) | **Passed** |
| `npm run build` | **Passed** (exit 0; only Node's DEP0190 deprecation warning from the build script) |

- **First run:** 8 failures. Four were source-contract tests asserting the old code text: address-bar submit, navigation-state `updateTab`, and two preload harnesses without a stub for the new `capture-tracker` import. Updating them kept their intent.
- **Second run:** clean.
- **New tests:**
  - `tests/shared/browser-completeness.test.ts`, 16 tests: local-file URL helpers, view-source rules, omnibox path detection and encoding, command-line file arguments, secure DNS mapping, custom search engines end-to-end through the omnibox resolver, tab-history windowing and validation, HTTPS-First per-session exemptions, Save Page As names and format, Back/Forward menu entries, and source contracts for the sandbox CSP, download resume, WebAuthn and the certificate path.
  - `tests/main/default-browser-uninstall.test.ts`: HTML "Open with" install and uninstall.
  - Earlier in this pass: a rewritten `tests/main/permission-policy.test.ts`, plus `tests/main/connection-security.test.ts`, `permission-prompt-state`, `guest-document-start`, `call-devices`, `display-capture-permission` and `exclusive-access-permissions` updates.
- **Not run:**
  - the Electron e2e scripts under `scripts/*-e2e.cjs`
  - any hardware test
  - the Windows PowerShell installer tests (`tests/*.test.ps1`)
  - a packaged installer build

## Performance notes
- **No polling added.** Capture state is event-driven (track `ended` events); page-first shortcuts use one 150 ms timer per key press only for those seven commands.
- **Omnibox:** "Switch to tab" reads the store once per keystroke instead of subscribing, so tab progress never re-ranks suggestions. At most 3 tab rows.
- **History snapshot:** computed on navigate and stop only. Capped at 50 entries, compared before storing, so persistence writes only when the list changes.
- **Session restore:** about:blank first and then one load of the real page, so no double load.
- **Local files:** streamed with `Readable.toWeb(createReadStream)` and range support; large media never sit in memory.
- **Bundle size (built output):**
  - renderer `index` 1.40 MB
  - `SettingsModal` chunk 191 KB
  - `PdfViewerPage` chunk 1.51 MB (PDF.js)
  - guest preload 22.7 KB
  - No new dependencies.

## Limitations and blockers
- **P0.26 capture hints / Captured Surface Control:** not exposed by Electron's display-media handler. Needs a runtime patch or native Chromium.
- **P0.21 macOS platform passkeys:** need `app.configureWebAuthn` plus a keychain-access-group entitlement on a signed build. Not enabled.
- **P0.22 security-key PIN/touch UI on macOS/Linux:** Chromium's authenticator UI is not part of Electron.
- **P0.25 macOS system/window audio:** needs ScreenCaptureKit audio support in the runtime.
- **P0.09–P0.12 device choices** last until Vast quits; there is no persistent device-permission store yet (`setDevicePermissionHandler` is not used).
- **P0.13/P0.14 LNA:** the prompts exist, but whether the runtime sends these requests is unverified.
- **P0.04:** MSIX, macOS and Linux association metadata are missing.
- **P0.29:** modifier and middle-click dispositions are not verified; there is no blocked-pop-up indicator.
- **P1.16:** live WebContents transfer between windows is not possible in Electron.
- **P1.18:** tab multi-select is not implemented.
- **P1.27:** no PDF annotation editor.
- **P1.29:** no reputation service, and no parity claimed.
- **P1.30:** `registerProtocolHandler` has no Electron hook.
- **Local files:** pages cannot `fetch()` or XHR other local files (Chrome also blocks this by default). Links outside the opened folder need that folder opened; directory listings are generated by Vast, not Chromium.
- **Session restore:** scroll and form state are not restored, and recently-closed windows are not covered.

## Manual verification
Run these on a built app, off-screen where scripted (`VAST_TEST_WINDOW_MODE=background`).
1. **Local files:**
   - Ctrl+O an `.html` file that has relative images and a script. The images load and the script runs.
   - `location.origin` is `null`, and `fetch('/')` fails.
   - The address bar shows `file:///…`.
   - Ctrl+U shows the source.
   - Opening the folder shows a listing.
   - A symlink pointing out of the folder returns 404.
2. **Drops:** drop a PDF, an image and two HTML files on the omnibox and on each tab-strip layout. Drop a link on the tab strip.
3. **Windows "Open with":**
   - Install the NSIS build. Right-click an `.html` file → Open with → Vast, cold and warm.
   - The default app is unchanged.
   - Uninstall removes only the Vast entries.
4. **Leave site:** type in a form on a page with `beforeunload`, then navigate, reload, close the tab and close the window. Stay keeps everything; Leave proceeds.
5. **Dialogs:**
   - `alert`/`confirm`/`prompt` name the origin, wait in a background tab and are dropped on navigation.
   - A loop of dialogs offers to stop them.
6. **Permissions:**
   - Allow this time, then navigate away and back: it asks again.
   - Dismiss three times: the kind is embargoed.
   - In a private workspace, grant something, end the workspace and reopen it: nothing is remembered.
7. **Devices:** WebHID, WebUSB, Web Serial and Web Bluetooth choosers with real devices. Cancelling gives a NotFoundError.
8. **WebAuthn:** on Windows, Hello and a USB key with a PIN, and a site with two passkeys (the account chooser appears).
9. **Capture:** camera, microphone and screen share each show the indicator; Stop ends the tracks; the indicator clears.
10. **Downloads:**
    - Pull the network mid-download from a server with ETag/Range: Resume continues.
    - Repeat with a server without validators: "Download again".
    - Restart mid-download: "Download again".
11. **HTTPS:** with HTTPS-only on, open an http-only host. "Continue to HTTP site" works for this session only. An expired-certificate site shows no bypass.
12. **Secure DNS:** pick each provider and Custom, and check `chrome://net-internals`-equivalent behaviour by blocking UDP 53. Custom with a bad template stays on Automatic.
13. **Spellcheck:** misspell a word, use a suggestion, add a word to the dictionary, remove it in Settings, and change the language (Windows).
14. **Omnibox:** Switch to tab, Paste and go / Paste and search, Alt+Enter, a custom keyword search, F6.
15. **Session restore:** browse A→B→C, go back to B and restart. Back goes to A and Forward to C.
16. **PDF:** fill a form, then Ctrl+S. Reopen it: the values are there. Closing with unsaved edits asks first.

## Left for native Chromium
- P0.26 capture hints and Captured Surface Control, Region/Element Capture.
- P0.22 authenticator UI on macOS/Linux; P0.21 macOS platform passkeys (or a signed build with the entitlement).
- P0.25 macOS system/window audio.
- P1.16 live tab transfer between windows (TabStripModel).
- P1.18 native tab selection model (or an Electron-side implementation; it is feasible).
- P1.27 maintained PDF annotation tools.
- P1.29 Safe Browsing interstitials and download danger types, with an authorized service.
- P1.30 ProtocolHandlerRegistry for `registerProtocolHandler`.
- P1.31 off-the-record profiles.
- P1.33 full session restore (page state, windows, groups).
