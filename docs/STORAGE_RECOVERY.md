# Storage Recovery

The Rust profile helper stores live browser data in `userData/ProfileStorage/profile.sqlite`. Electron keeps `vast-data.json` as a portable checkpoint.

## Backup Types

- `rolling`: written at most once per minute before normal storage writes.
- `manual`: created by the main-process storage backup helper.
- `invalid`: created when the active storage file is rejected during load.
- `pre-import`: created before replacing data from JSON import.
- `pre-restore`: created before restoring a backup.

Backups live under `userData/storage-backups`. Rolling backups are trimmed to the 12 newest and manual backups to the 24 newest.

## Recovery behavior

When SQLite reports corruption, Vast closes the helper and quarantines the database directory and WAL together under `ProfileStorage.invalid-*`. Recovery uses the newest valid checkpoint or rolling backup. A corrupt legacy JSON file is preserved as an `invalid-*` backup before recovery. Transient I/O failures and unsupported database formats surface as storage errors. Recovery and restore validate the profile before the Rust helper commits it.

There is currently no renderer UI or IPC for listing, creating, or restoring individual storage backups (tracked on the roadmap). The user-facing backup surface is the full `.vastbackup` export/import in Settings -> Data; see [DATA_MIGRATION_AND_STORAGE.md](DATA_MIGRATION_AND_STORAGE.md).

## Operational Notes

Updater scripts must not overwrite Electron `userData`. Runtime replacement should touch application files only. If an update fails, the updater should roll back runtime files and leave `userData` untouched.
