# Chromium capability parity audit

Status: 2026-11-19, Vast 0.6.0 on Electron 45.3.4 (Chromium 156.0.8078.100), vast-r2 patchset.

This lists the browser features Chrome provides around a web page: permissions, choosers, capture,
security prompts and so on. For each one it records what Vast does today and what is missing.
Electron gives an app the web platform but almost none of Chrome's browser UI. Every prompt, chooser,
indicator and interstitial is something Vast must build or explicitly decide against.

How each status was established:

- **code**: read from Vast's handlers (`src/main/sessions.ts`, `src/main/permission-policy.ts`, the
  webview event wiring). An Electron hook that Vast never registers means Electron's default applies.
- **e2e**: exercised in the real app (for example `npm run test:screen-share:e2e`).
- **verify**: depends on Electron or Chromium internals that need a manual test before work starts.

Legend: ✅ works like Chrome · 🟡 partial · ❌ missing or denied · ➖ out of scope for a desktop browser.

## 1. Screen sharing (`getDisplayMedia`)

### Done in this change (e2e)

| Feature | Notes |
|---|---|
| Picker with **Tab / Window / Entire screen** panes | Replaces the old window/screen grid. Keyboard: arrows move, Enter/Space pick, Enter shares. Nothing is pre-selected. |
| **Share a tab** | Other open tabs in the same browsing session (workspace or private session), most recently used first. The calling tab is left out, as in Chrome. Re-checked when Share is pressed. |
| **Audio switch** | Tab audio is on by default and works on every platform. System audio (Windows loopback) is opt-in and explains that it includes every sound. Shown only when the site asked for audio. |
| Live tab preview | The selected tab is painted behind the visible tab and refreshed every 1.5 s. |
| Shared background tab keeps rendering | A tab shared from the background stays laid out behind the active tab, inert, until `isBeingCaptured()` turns false. It is also protected from discarding. |
| Shared tab keeps playing sound locally | `enableLocalEcho`; Electron would otherwise mute it. |
| Wayland (Linux) | The Window and Entire screen panes hand off to the desktop portal dialog only when chosen. **verify** on KDE and GNOME; not testable on Windows. |

### Still missing

| # | Gap | Chrome behaviour | Why Vast lacks it | Priority |
|---|---|---|---|---|
| S1 | Sharing indicator on both tabs, plus a **Stop sharing** bar | "Sharing this tab to meet.google.com · Stop sharing" bar and a tab-strip icon | Not built. Window/screen capture has no end event in Electron; needs a guest-preload hook on the stream's tracks. | P0 |
| S2 | Switch to the shared tab after picking it | Chrome activates the captured tab by default (Conditional Focus can opt out) | Not built. The opt-out (`CaptureController.setFocusBehavior`) is not visible to Electron. | P0 |
| S3 | **Share this tab instead** (dynamic switching) | Button on every other tab while sharing | Electron cannot retarget a running capture; native patch. | P1 |
| S4 | Constraint hints: `preferCurrentTab`, `selfBrowserSurface`, `displaySurface`, `systemAudio`, `surfaceSwitching`, `monitorTypeSurfaces`, `suppressLocalAudioPlayback`, `restrictOwnAudio` | Honoured | Electron's handler does not receive them; native patch (vast-r2). Sharing the current tab is impossible until then. | P1 |
| S5 | Cancel rejects with `NotAllowedError` | `NotAllowedError` | Electron 45 always returns `AbortError` for an empty answer (e2e); native patch. Some sites report an error instead of a quiet cancel. | P1 |
| S6 | Captured Surface Control (scroll and zoom the shared tab from the call) | Prompted permission `captured-surface-control` | Denied by the default branch. | P2 |
| S7 | Region Capture / Element Capture | Works on self-capture | Needs S4 (current tab). | P2 |
| S8 | Shared tab keeps sending frames while the Vast window is minimized | Yes | **verify**. The root compositor stops when minimized. | P2 |
| S9 | Live window/screen thumbnails; favicons for `http:` tabs | Live | Static thumbnails. The app CSP allows only `https:`/`data:` icons. | P3 |

## 2. Site permissions

`permissionPolicy()` knows seven kinds: camera, microphone, media, geolocation, notifications,
clipboard and fullscreen. **Every other permission silently falls through to `block`** (code). The site
gets a denial with no prompt and no setting.

| Permission | Chrome | Vast | Impact | Priority |
|---|---|---|---|---|
| Camera / microphone | Prompt | ✅ Prompt; Allow once / Always / Block; per workspace | | |
| Speaker selection | Follows mic | ✅ | | |
| Geolocation | Prompt | ✅ Prompt. **verify** that the location provider returns a position on Linux without a Google API key. | | P2 |
| Notifications | Prompt | ✅ Prompt and OS notifications. ❌ **Push API**: no push service, so web push never arrives while a site is closed. | Gmail, Slack and Discord background alerts | P2 |
| Clipboard read | Prompt | ✅ | | |
| Fullscreen | Allowed | ✅ Setting | | |
| `pointerLock` | Allowed, with an "Esc to exit" bubble | ✅ Allowed by default (setting and per-site Allow/Ask/Block). "Press Esc to show your cursor" bubble; Esc releases it (e2e) | | Done |
| `keyboardLock` | Allowed in fullscreen | ✅ Allowed by default in full screen with the "Press and hold Esc" bubble; Vast's shortcuts and F11 go to the page. Windows needs the vast-r2 runtime (patches `0011`/`0012`); Linux uses stock Electron, which refuses it in tabs (e2e on the r2 candidate) | | Done (ships with r2) |
| `screen-wake-lock` | Allowed | ❌ Denied | Recipe sites, presentations, video calls; the screen dims | **P0 quick win** |
| `fileSystem` (File System Access write) | Prompt | ❌ Denied | vscode.dev, Photopea, Excalidraw "save to file" | **P0** |
| Local Network Access (`local-network-access`, `local-network`, `loopback-network`) | Prompt (Chrome 142+) | ❌ Denied | **verify**: public sites that talk to LAN devices (router UIs, Home Assistant cloud, Plex, printer setup) may break | **P0 verify** |
| `window-management` | Prompt | ✅ Prompt (setting and per-site). `requestFullscreen({ screen })` moves the window to that display and back (r2); not yet tested with two displays | | Done |
| `storage-access`, `top-level-storage-access` | Prompt or heuristics | ❌ Denied | Embedded sign-ins break when third-party cookies are blocked | P1 |
| `midi`, `midiSysex` | Prompt | ❌ Denied | Web DAWs, synth editors | P2 |
| `captured-surface-control` | Prompt | ❌ Denied | See S6 | P2 |
| `web-app-installation` (PWA) | Install UI | ❌ | No "Install app" | P2 |
| `local-fonts` | Prompt | ❌ Denied | Figma and other design tools' font menus | P3 |
| `idle-detection` | Prompt | ❌ Denied | Chat "away" status | P3 |
| `persistent-storage` | Heuristic grant | ❌ Denied | Offline web apps can be evicted | P3 |
| `background-sync`, `periodic-background-sync` | Allowed | ❌ Denied | Offline send queues | P3 |
| `sensors` | Allowed | ❌ Denied | Rare on desktop | P3 |
| `automatic-fullscreen` | Prompt | ❌ Denied | Rare | P3 |
| `mediaKeySystem` (DRM) | Allowed, with Widevine | ❌ Denied, and **no Widevine CDM is bundled** | Netflix, Disney+, Prime Video and the Spotify web player do not play | P1 product decision |
| `payment-handler` | Prompt | ❌ | Rare | P3 |
| `ar`, `vr`, `hand-tracking` | Prompt | ❌ | Rare on desktop | P3 |
| `hid`, `serial`, `usb`, Bluetooth | Chooser | ❌ See section 3 | | P1 |
| `nfc`, `smart-card`, `web-printing` | Android / Isolated Web Apps | ➖ | | |

Permission UX gaps, independent of the table:

- Site information and Site Data list only these seven kinds; there is no "Reset permissions".
- No in-use icons in the address bar or tab for camera, microphone, location or screen.
- Prompts are modal dialogs. Chrome uses an anchored bubble or chip, and a quiet UI for notification spam.
- No embargo after repeated dismissals, and no automatic revocation for unused sites (Chrome Safety Check).

## 3. Device choosers (WebHID, WebSerial, WebUSB, Web Bluetooth)

Vast registers none of `select-hid-device`, `select-serial-port`, `select-usb-device`,
`select-bluetooth-device`, `setDevicePermissionHandler` or the Bluetooth pairing handler (code), and the
matching permissions are denied. `navigator.hid.requestDevice()` and its siblings therefore fail.
Affected: keyboard configurators (VIA, Vial), Arduino and ESP web flashers, Ledger and Trezor, micro:bit,
heart-rate straps.

Plan: one chooser dialog reused by all four APIs, live device add/remove, per-origin grants stored like
site permissions, and revocation in Site Data. About one week. **P1.**

## 4. Security UI

| Feature | Chrome | Vast | Priority |
|---|---|---|---|
| HTTP Basic/Digest auth (`login` event) | Sign-in dialog | ✅ Vast's sign-in dialog (realm, not-private warning, proxies), filled from and saved to the password manager (e2e) | Done |
| Client certificates (`select-client-certificate`) | Chooser | ✅ Certificate chooser (subject, issuer, expiry); the choice is remembered for the site until restart. No end-to-end test (needs a client certificate) | Done |
| Certificate errors (`certificate-error`) | Interstitial with "Proceed (unsafe)" | ❌ The load just fails, with no explanation and no override | P1 |
| Safe Browsing (phishing/malware) | Built in | ❌ Electron has none (Vast blocks trackers, not malware) | P1 |
| Password manager | Save, fill, generate, breach check | ✅ Built in (e2e): save/update offers after a working login, account dropdown drawn by the browser, generated passwords on sign-up, `vast://passwords` with Windows Hello re-auth, CSV import/export, weak/reused checkup, "Never" list, encrypted with safeStorage. Turned off when a password-manager extension takes over through `chrome.privacy`. Still missing: logins inside cross-origin iframes, the Credential Management API (`navigator.credentials.get({ password })`), FedCM, and a compromised-password (breach) check | P2 for the rest |
| Passkeys / WebAuthn | Full UI | 🟡 **verify**. Windows uses the Windows Hello dialog; Linux has no authenticator UI, so security-key PIN entry likely fails. | P1 |
| Address and card autofill | Yes | ❌ | P2 |
| Payment Request | Yes | ❌ | P3 |
| HSTS, mixed content, site isolation | Built in | ✅ (Chromium) | |

## 5. Media and tabs

| Feature | Vast | Priority |
|---|---|---|
| Audio-playing indicator and tab mute | 🟡 Mute works; the indicator follows `media-started-playing`, not "audible" | P3 |
| Camera / mic / screen in-use indicators on tabs | ❌ (state exists in main for tab retention only) | **P0** (with S1) |
| Video Picture-in-Picture | **verify** | P2 |
| Document Picture-in-Picture (Meet's floating call window) | **verify**, probably unsupported in Electron | P2 |
| Global media controls / OS media keys | ❌ / **verify** | P2 |
| Cast, Presentation API, Remote Playback | ❌ | P3 |
| Live Caption | ❌ | P3 |
| Spell-check suggestions in the context menu | ❌ (`dictionarySuggestions` are not used) | P2 |
| `navigator.share` (Web Share) | **verify**, probably unsupported in Electron on desktop | P3 |
| EyeDropper API | **verify** | P3 |
| `registerProtocolHandler` (mailto: opening Gmail) | ❌ | P2 |
| `beforeunload` confirmation and `alert`/`confirm`/`prompt` in tabs | **verify** (`will-prevent-unload` is unhandled; a leave-page warning may never appear) | P1 verify |
| Find in page, print, PDF viewer, downloads, zoom | ✅ | |

## 6. Chrome Remote Desktop (remotedesktop.google.com)

| Part | Needs | Vast |
|---|---|---|
| Remote Access setup (install a host) | CRD extension + native messaging host `com.google.chrome.remote_desktop` | 🟡 Extensions and native messaging exist. **verify** the CWS install and host manifest discovery. |
| Client session | WebRTC | ✅ |
| | Pointer Lock (relative mouse, games) | ✅ |
| | Keyboard Lock (Alt+Tab, Win, Esc go to the remote machine) | ✅ Windows with vast-r2; ❌ Linux |
| | Async clipboard sync | ✅ Clipboard prompt |
| | Fullscreen | ✅ |
| | Multi-monitor | ✅ `window-management` prompt |
| | "Install app" (PWA) | ❌ |
| | File transfer | ✅ File input and downloads |
| Remote Support (share this computer with a code) | Same native host as Remote Access | 🟡 **verify** |

With the mouse lock, keyboard lock and window management in place, Remote Desktop still needs a
verified native-host install (and keyboard lock on Linux).

Also fixed with this work: Vast's permission and screen-sharing prompts were hidden while a tab was
in HTML full screen, so a request made there timed out. They now open as a modal `<dialog>` in the
top layer, above the full-screen tab, and stay clickable. A decision made in the prompt also updates
the page's `navigator.permissions` state without a reload.

## 7. Recommended order

1. **Quick permission wins (1–2 days):** ~~mouse lock, keyboard lock, HTTP auth dialog, client-certificate
   chooser~~ (done); allow `screen-wake-lock` the way Chrome does; prompt for `fileSystem`; test Local Network
   Access and add a prompt.
2. **Sharing UX (2–3 days):** in-use indicators (S1), the Stop sharing bar, switching to the shared tab
   (S2), camera/mic tab icons, and the minimized-window check (S8). Run the Wayland path on KDE and GNOME.
3. **Devices and more prompts (about 1 week):** the unified HID/Serial/USB/Bluetooth chooser, MIDI,
   `storage-access` prompts (~~window-management~~ done), and all of them in Site Data with reset.
4. **Security:** certificate interstitial, Safe Browsing, a Linux passkey check, and the
   `beforeunload`/dialog check.
5. **vast-r2 native patches:** pass the `getDisplayMedia` constraints to the handler (S4), return
   `NotAllowedError` on cancel (S5), retarget a running capture for dynamic switching (S3), and keep
   captured tabs rendering while minimized (S8).
6. **Product decisions:** Widevine/DRM, a built-in password manager, PWA install, web push, Cast.
