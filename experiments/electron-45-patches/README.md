# Electron 45 compatibility patch queue

Base: Electron `v45.5.0` (`432a0b266147fa71bca3bbc1300746c9ace2340b`), Chromium `156.0.8078.109`. The pinned patchset in `patches/extension-compatibility-runtime.json` is `electron-45.5.0-vast-r1`. It holds the same eight patches as `electron-45.3.4-vast-r2`, with `0004` rebased.

Apply in order: `0004`, `0006`, `0007`, `0008`, `0011` to `src/electron`; `0005`, `0010`, `0012` to `src` (after Electron's own patches, i.e. after `gclient runhooks`). Build with `../electron-44-patches/vast-release-profile-args.gn`.

## Rebase from 45.3.4 to 45.5.0 (2026-11-30)

Security update for Vast 1.2.0. Electron `v45.5.0` (`432a0b266147fa71bca3bbc1300746c9ace2340b`, tagged 2026-11-24) is the newest 45 stable. It moves Chromium from 156.0.8078.100 to 156.0.8078.109 (`f8ec2e9b4054b80e455132faba2ce1a3548be61b`) and adds 77 upstream security cherry-picks (Chromium, V8, ANGLE, Dawn, Skia and others). Node.js stays 24.22.3. V8 goes from 15.6.75.57 to 15.6.75.63.

CVE-2026-134401 (Chromium b:554051967: the Variations seed fetch could fall back to HTTP) does not affect Vast. Electron's `variations_service()` returns null, so no `VariationsService` is created and no seed is ever fetched. The seed URL is not even linked into `electron.exe`. Electron 45.5.0 does not carry that backport, and it would change nothing here.

`0005`, `0006`, `0007`, `0008`, `0010`, `0011` and `0012` apply unchanged. The Chromium files that `0005`, `0010` and `0012` touch are byte-identical between .100 and .109, and no Electron patch touches them.

`0004` was re-applied with a three-way merge. The one conflict is in `electron_browser_client.cc`, `WillCreateURLLoaderFactory`. Upstream #55826 now runs non-network worker main-script factories (`file:`, `chrome-extension:` and so on) through this function. Those factories have neither a frame nor a renderer process. `0004` composes Electron's and the extensions' `webRequest` inside `ProxyingURLLoaderFactory`, and the extension router needs a renderer process for anything that is not a navigation. The rebased `ShouldDispatchToExtensions` therefore leaves out frameless navigations, as before, and also worker main-resource loads with an invalid renderer process ID. That mirrors upstream's own `is_browser_process_request` check. Upstream #55922 (webRequest header removals applied on redirects) applies cleanly next to `0004`: it changes only the app-side header path.

Every patch is still needed on 45.5.0:

- `0004`: Electron still runs app and extension `webRequest` as exclusive routes.
- `0005`: the alarm, lifecycle and auth hooks are unchanged upstream.
- `0006`: the messaging delegate still lacks `split_view_id`.
- `0007`: `action.openPopup` is still unsupported.
- `0008`: Electron has no `reloadExtension`.
- `0010`: `AppendFallback` still keeps the leading space.
- `0011`: `<webview>` still rejects Keyboard Lock and ignores the fullscreen display.
- `0012`: `RenderWidgetHostViewChildFrame` still has `NOTIMPLEMENTED` keyboard lock.

On the app side, the `findNext` adapter in `src/shared/find-in-page.ts` stays: `electron_api_web_contents.cc` still reads `findNext` into `new_session`.

Release-profile build (official, PGO, ThinLTO; about 6.5 h at `-j16`, `C:\VastElectron45\pipeline-45.5.0.ps1`). `verify-electron-release-profile.cjs --require-binary` passes:

- `electron.exe` is 250,585,600 bytes, SHA-256 `617fe0db718cdd3313a5e2c752958010814502d1f3611ffa5794d1438f6858dd`.
- Patchset SHA-256 `2de7602f…`.
- The binary reports V8 `15.6.75.63-electron.46fec525e2404bf6`. Since 45.5.0, Electron sets the V8 embedder string to a fingerprint of its own V8 patches; the npm Electron 45.5.0 reports the same string.

The CI cache is `ci-cache-electron-617fe0db718cdd33`, archive `electron-45.5.0-vast-r1-win32-x64.zip`, SHA-256 `5f4462e7…`. A local restore reproduced the distribution file for file. Evidence: `audit/evidence/vast-electron-45.5.0-vast-r1-runtime-manifest.json`.

## vast-r2: Keyboard Lock in tabs (2026-11-19)

Pinned in `patches/extension-compatibility-runtime.json` (patchset SHA-256 `f5662d8e…`). The CI cache is `ci-cache-electron-c1b1a7c05dd4c4bf`, archive SHA-256 `e85c6708…`; a restore from the uploaded asset reproduced the local distribution file for file. Evidence: `audit/evidence/vast-electron-45.3.4-vast-r2-runtime-manifest.json`.

- `0011` (`src/electron`): `<webview>` guests opt in to Keyboard Lock (`AllowKeyboardLockForInnerContents`). Chromium otherwise rejects `navigator.keyboard.lock()` in a tab with `InvalidStateError` before the permission handler is asked. The patch also emits `html-fullscreen-display` with the display that `Element.requestFullscreen({ screen })` names, so Vast can move the window there. Electron ignores that display id.
- `0012` (`src`): `RenderWidgetHostViewChildFrame` forwards `LockKeyboard`/`UnlockKeyboard`/`IsKeyboardLocked` to the root view, which owns the system key hook. Without it the base class is `NOTIMPLEMENTED` and an allowed lock captures nothing.

Built incrementally on the r1 output directory (about 9 minutes: 53 steps and a relink). `electron.exe` is 250,075,136 bytes, SHA-256 `c1b1a7c05dd4c4bfbd9b1ecf2109e4169624d42170ce1290737d4c69eda6be84`. Verified on it:

- `npm run test:exclusive-access:e2e`: lock prompt, bubbles, Esc behaviour, F11/Ctrl+T/Esc delivered to a keyboard-locked tab, and the window-management prompt answered with a real click over full screen.
- `npm run test:screen-share:e2e`.
- The native patch gate (`run-matrix.cjs` with the ten acceptance scenarios in one batch, then `verify-patch-gate.cjs`) passes on this binary.
- A probe with OS-injected keys showed Esc, Alt and Tab reaching a locked tab while it stayed in full screen. Synthetic OS input was unreliable on this desktop, so check Alt+Tab and the Windows key once with a physical keyboard.

Linux uses stock Electron, so Keyboard Lock in tabs stays unavailable there; the mouse lock and window management work without the patch.

## Rebase from 45.2.3 (2026-11-19)

Security update: 45.3.0 to 45.3.4 bring Chromium 156.0.8078.100 with upstream Chromium, V8, ANGLE, Dawn and Skia backports, distrust of eMudhra's revoked intermediates and Node.js 24.22.3.

`0005`, `0006`, `0007`, `0008` and `0010` apply unchanged.

`0004` was re-applied with a three-way merge. The only conflict is in `proxying_url_loader_factory.h`: upstream #55656 adds `redirect_count_` next to `redirect_url_`, where `0004` adds its extension-router fields. Both are kept. The redirect limit lives in `ContinueToBeforeRedirect`, which the extension router path also goes through, so `net::URLRequest::kMaxRedirects` bounds extension-driven redirects too.

Release-profile build (official, PGO, ThinLTO, about 5.5 h at `-j16`): `electron.exe` is 250,072,576 bytes, SHA-256 `976eb139a42d130f19dcaeadc4cf8fe7ebe0e06c33ae118ce14d916d3c3cba64`. The CI cache is `ci-cache-electron-976eb139a42d130f`, archive SHA-256 `ca233f55…`. The native patch gate (`verify-patch-gate.cjs`) passes on this binary. It covers HTTP and WebSocket webRequest composition, app-authoritative auth with extension fallback, install, update, startup and alarm lifecycle events.

## Rebase from 45.0.0 (2026-11-07)

`0006`, `0007`, `0008` and `0010` are unchanged. Their target files did not change upstream.

`0004` was cherry-picked onto 45.2.3 with a three-way merge. The extension loader conflicted only in its includes: upstream split `FinishExtensionLoad` to unregister a stale extension service worker first. Our install/update/startup logic now runs in upstream's `AddLoadedExtension`. Removed from `0004`:

- the extension `StateStore`. Upstream now creates the state, rules and dynamic-scripts stores itself, and also handles in-memory sessions.
- the extension service-worker `EventRouter` binder. Upstream #55154 binds it.
- the `[vast-compat]` diagnostic logging.

`0005` loses its logging-only `alarm_manager.cc` and `runtime_api.cc` hunks.

Kept from upstream and not touched by the queue:
- #55271: `WebRequestHost` binders for frames and extension workers. Without them, blocking `chrome.webRequest` listeners stall requests. Electron 45.0.0 lacked this fix.
- `HasWebRequestAPIProxy`.
- Real `tabId`s in extension `webRequest` details (`GetTabAndWindowIdForWebContents`).
- Extension service-worker registration policy (`AllowServiceWorker`, `MayDeleteServiceWorkerRegistration`).
- Sandboxed extension pages in their own process.
- `chrome.storage.sync`.

`0010` is still needed: `StyleCascade::TokenSequence::AppendFallback` in 156.0.8078.80 still does not strip leading whitespace.
