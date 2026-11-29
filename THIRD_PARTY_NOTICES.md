# Third-party notices

Vast-owned source is licensed under GNU GPL version 3 only (`GPL-3.0-only`). This does not replace, erase, or relicense the upstream terms or copyright notices of third-party components. Release builders must preserve every required third-party license and notice. The combined Vast Browser distribution is provided under GPL-3.0-only where the GPL applies, while each third-party component remains available under its own upstream terms.

## Desktop JavaScript runtime

The locked npm dependency tree contains permissive licenses including MIT, ISC, BSD, Apache-2.0, BlueOak-1.0.0, Python-2.0, CC-BY-4.0, 0BSD, and compatible multi-license choices. Important shipped components include:

| Component | License | Distribution requirement |
| --- | --- | --- |
| Electron | MIT, plus Chromium and bundled third-party notices | Retain Electron's license and Chromium's generated third-party credits in binary distributions. |
| Chromium within Electron | BSD-style plus many component-specific licenses | Retain the Chromium license and bundled credits/notices. |
| `electron-chrome-extensions` 4.9.0 | GPL-3.0 | Vast selects the upstream GPL-3.0 licensing path. Retain the upstream GPL text, copyright attribution, exact version/source identity, and Vast's modification patch/source. No Patron/commercial license path is used. |
| `pdfjs-dist` | Apache-2.0 | Retain its license and applicable notices. |
| React / React DOM / Zustand / Electron Toolkit / electron-updater | MIT | Retain copyright and license notices. |
| Lucide React / semver | ISC | Retain copyright and license notices. |
| `fflate` | MIT | Retain its copyright and MIT license notice; used for bounded ZIP deflate/inflate after Vast's own strict ZIP validation. |
| `tldts` / `tldts-core` | MIT | Retain copyright and license notices; used with the Public Suffix List for site-boundary classification. |

The authoritative versions are pinned in `package-lock.json`. `node_modules` is not committed.

## Vast backup helper

The native backup executable uses flate2 and zlib-rs for DEFLATE, crc32fast and sha2 for integrity checks, and serde and serde_json for metadata. Exact versions and registry checksums are recorded in `tools/vast-backup/Cargo.lock`. The build includes the locked crates’ upstream license files in the helper’s packaged licenses directory.

The native profile executable uses rusqlite and bundled SQLite, which is in the public domain. Its exact dependency versions and registry checksums are recorded in `tools/vast-profile/Cargo.lock`. The packaged helper includes the applicable upstream license files.

## Onboarding provider identifiers

The locally bundled Google, DuckDuckGo, Brave Search, Perplexity, Chrome, Edge, and Firefox icons identify those third-party services in onboarding. Their respective owners retain all rights in the names and marks; no affiliation or endorsement is implied. Exact provider-hosted source URLs are recorded in `assets/logos/onboarding/README.md`. These trademarked images are not relicensed as Vast-owned GPL source.

## Video & Audio runtime

Vast installers do not include this runtime. It is distributed separately as the signed, optionally downloaded Video & Audio module (see `docs/AVIDAE_MODULE.md`). `scripts/prepare-avidae-runtime.cjs` inventories and hashes the license files copied into the module, and every module archive carries them.

| Component | License or status | Notes |
| --- | --- | --- |
| Flask and Werkzeug family | BSD-3-Clause | License files are copied from installed distributions. |
| Flask-SocketIO, python-socketio, python-engineio, simple-websocket, wsproto, h11, pyee, greenlet | MIT or equivalent permissive terms | Exact metadata and notices are copied at build time. |
| Playwright for Python | Apache-2.0 | Preserve its LICENSE, NOTICE, and ThirdPartyNotices files. |
| Playwright Chromium / headless shell | Chromium BSD-style plus bundled third-party terms | Preserve `LICENSE.headless_shell` and browser notices. |
| Pillow | MIT-CMU | Preserve its license. |
| python-dotenv | BSD-3-Clause | Preserve its license. |
| yt-dlp | Unlicense | Preserve the supplied license file. |
| bidict | MPL-2.0 | Preserve its file-level MPL notice and make modified MPL-covered files available when required. It does not relicense unrelated Vast source. |
| PyInstaller | GPL-2.0-or-later with the PyInstaller bootloader exception | Used as build tooling. The exception permits generated executables to use the application's license, subject to licenses of bundled dependencies. |
| Vast self-built FFmpeg 9.0.1 (`ffmpeg.exe`, `ffprobe.exe`) with x264, libvpx, Opus, libogg, libvorbis and LAME | GPLv3 overall; component and compiler-runtime licenses are inventoried with the runtime | These are separate executables shipped only in the Video & Audio module. Each module release includes the license texts and publishes the hash-bound complete corresponding-source archive, including signed sources/package recipes for linked compiler runtime code, beside the module archive; the signed module manifest pins its digest. |

FFmpeg's GPL terms apply to the self-built FFmpeg executables; they do not change the license of Vast-owned source merely because Vast launches those executables as separate processes. This distinction does not remove FFmpeg redistribution obligations. Exact build and source provenance is in `third_party/ffmpeg/ffmpeg-build.lock.json` and the module's `ffmpeg-build-provenance.json`.

## Chromium-port overlay

`chromium-port/` contains Vast-authored patches and tooling for an experimental open Chromium build. Applying those patches creates a combined Chromium source/build tree governed by Chromium's BSD-style license and the many third-party licenses recorded by Chromium, in addition to GPL-3.0-only for Vast-owned additions. A staged Chromium package must include `LICENSE.chromium.txt` and Chromium's generated credits.

See [docs/OPEN_SOURCE_LICENSE_AUDIT.md](docs/OPEN_SOURCE_LICENSE_AUDIT.md) for the decision record and current blockers.
