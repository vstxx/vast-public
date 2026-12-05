# Vast Data Migration And Storage

This note documents profile storage, export and import, and custom data directories.

## Authoritative Data Root

Vast uses one authoritative user data root.

- Default installed direct root: `%APPDATA%\Vast`.
- Default Microsoft Store root: `%APPDATA%\Vast Store` (possibly redirected
  into the package's Roaming container by Windows). Local development Store
  packages use `Vast Store Development` instead.
- Portable root: `Vast Data` beside the portable executable.
- Dev/test root: `VAST_TEST_USER_DATA_DIR`, `VAST_DEV_USER_DATA_DIR`, or `%APPDATA%\Vast Dev`.
- Custom root: stored in `data-root.json` under the channel's default root as
  `customDataRoot`, or in the portable `Vast Data` root for portable builds.

The custom root is read before the app is ready and applied with `app.setPath('userData', ...)`, so Chromium profile state and Vast-owned files stay under the selected directory. The renderer cannot write arbitrary paths directly; export, import, folder open, and data directory changes go through validated main-process IPC.

## Current Persistent Data

Vast-owned data under the data root includes:

- `ProfileStorage/profile.sqlite` and its SQLite sidecars hold live Vast profile data. The Rust helper owns a single writer and commits revisioned changes with WAL and full synchronization.
- `vast-data.json` is the portable compatibility snapshot. Vast refreshes it during migration, full export, history clearing, and graceful shutdown. Ordinary saves write only changed records, settings, and order information to SQLite.
- `storage-backups/`: rolling/manual/pre-restore storage JSON backups.
- `vast-network-devices.json`: remembered local Network Devices aliases, cache, and logs.
- `integrations.json`: optional local integration credentials/config if the user created it.
- `avidae/`: local Video & Audio data directory (legacy compatibility name).
- `Logs/`: diagnostic logs such as OAuth popup/spoofing logs.
- Chromium profile files/directories such as `Local State`, `Preferences`, `Local Storage`, `IndexedDB`, `Session Storage`, `Sessions`, `Service Worker`, cookies, and related browser state.

Updater scratch/log data lives under `%LOCALAPPDATA%\Vast\UpdaterDownloads` and `%LOCALAPPDATA%\Vast\UpdaterLogs`; it is not part of normal profile migration.

The portable JSON schema is version 9. On first open, Vast validates the existing JSON profile, migrates it in one SQLite transaction, and retains a portable checkpoint. Subsequent launches read SQLite. The renderer receives startup-critical data first and loads notes, macro logs, and session snapshots after the shell starts. Saves preserve main-owned downloads and permission decisions and check the import generation before committing.

An older Vast build reads the last portable checkpoint. Edits made by that build require a new export and import to carry them into an existing SQLite profile. Keep the live data root on a filesystem that supports SQLite WAL.

## Full Export

Settings -> Data -> Export all Vast data writes a `.vastbackup` file. The archive is ZIP-formatted and contains:

- `manifest.json` with product, app id, format version, app version, platform, creation time, source data path, included/excluded sections, checksums, and warnings.
- `README.md` with human-readable migration notes.
- `data/` with exportable Vast profile files.

The export includes a current portable JSON snapshot, recovery backups, and browser profile state where present. SQLite files stay in the live profile. An imported archive initializes a fresh database from its verified JSON snapshot.

Vast starts its bundled Rust backup helper on demand. The helper streams ZIP compression and integrity checks from staged files. Settings shows progress and allows cancellation before the finished archive replaces the destination.

New exports exclude the deprecated `license-cache.json` and `license-device.json` files. Older archives that declare those entries still receive full ZIP, checksum, and manifest verification during import, but the two files are intentionally not restored.

The export intentionally skips volatile and recoverable caches and updater scratch data, including `Cache`, `Code Cache`, `GPUCache`, `DawnCache`, `ShaderCache`, `Crashpad`, `Cache Storage`, `blob_storage`, `grshadercache`, `Media Cache`, `ScriptCache`, `Logs`, `UpdaterDownloads`, `UpdaterLogs`, `Temp`, and `Tmp`. Excluded caches are rebuilt by Chromium and do not hold the only copy of user data.

## Full Import

Settings -> Data -> Import Vast data validates the `.vastbackup` manifest, creates a full pre-import `.vastbackup` of the current profile, extracts into a new data directory under the current channel's configuration root (`imports/`), writes the custom data-root config, and restarts Vast into the imported profile.

The current profile is not deleted during import. This avoids overwriting locked Chromium files while the app is running and provides rollback by keeping the previous root plus the pre-import backup.

Restore streams and verifies each file in a staging directory on the destination volume. Vast activates the imported directory only after verification succeeds and updates the profile location atomically.

## Changing Data Directory

Settings -> Data -> Change Vast data directory:

- asks the user for a target directory,
- rejects unsafe targets such as filesystem roots, Windows system directories, Program Files, the app install directory, or folders inside the active data root,
- creates a full backup,
- copies the current data root with a fresh JSON snapshot and skips volatile caches and SQLite files,
- writes `data-root.json` under the current channel's configuration root,
- restarts Vast.

The old data directory is left in place.

## Installer And Updater

The Windows NSIS installer allows the application install directory to be changed. User data remains separate from application files.

The updater detects the install directory separately from the user data root. It reads `%APPDATA%\Vast\data-root.json` and prioritizes the configured custom data root before default/legacy roots, then backs up critical user data before replacing app runtime files. It does not delete profile data.

Website session continuity is handled explicitly:

- Existing installs that used Electron's default session are migrated once into `Partitions/vast-default` before Chromium opens its databases.
- Missing stores such as cookies, local storage, IndexedDB, service workers, and workspace partitions are copied without overwriting stores already created in the target partition.
- If both old and new cookie stores contain data, missing cookies are merged through Electron's cookie API and current target cookies win.
- On Windows, Vast closes and flushes profile and session storage before handing off a prepared update. The normal shutdown runs any configured **Clear when Vast closes** cleanup, including during **Restart and update**.
- Standalone updater backups treat `ProfileStorage/`, the default Chromium stores, and `Partitions/` as critical profile data.
- The updater addresses its pre-update backup and copy operations through `\\?\` extended-length paths, so profiles nested deeper than the classic 260-character Windows path limit are backed up and restored correctly.

## Machine-Bound And Sensitive Data

- Website form passwords saved in 1.1.0 can be exported from **Settings → Security**. Import the CSV into an extension, verify the import, and delete the unencrypted export. [Password migration guide](https://docs.vastbrowser.com/labs/password-manager/)
- Website sessions/cookies: Chromium profile state is included where present, but website login sessions are not guaranteed to transfer across computers or OS accounts.
- `integrations.json`: can contain local provider credentials. If present, keep backups private.

## Migration limits

- Import currently uses the safe "import into a new data directory and restart" path. In-place replacement and merge modes are not exposed yet.
- Choose the application install path in the Windows installer and the profile path in **Settings → Data**.
- Website session portability depends on OS/browser encryption behavior and should not be presented as guaranteed.
