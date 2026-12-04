# Windows Direct update on quit

The approved scope is to install a prepared update after an ordinary close, reopen Vast after an explicit restart, and defer safely when Windows or another Vast process holds the installation.

- [x] Move the existing PowerShell handoff from startup to the end of the normal shutdown sequence. Preserve the staged update across offline runs. Carry the restart request in memory and clear it if the close is cancelled. Exercise the updater's default and opt-out behavior in `tests/main/updater-runtime.test.ts`.
- [x] Let the external worker own an installation-wide lock until NSIS exits. Queue launches during that time and display the Windows progress message outside Electron. On a safe deferral preserve the package and retry budget. Extend the Windows handoff suite to cover a silent close, a restart, a launch during installation, and an offline retry after a blocker clears.
- [x] Run the Windows handoff and download suites, type checking and the standard Node tests. Exercise two Windows builds against a local feed using an isolated profile. Review the diff against the pre-existing working tree changes.

The local NSIS run used a separate installation identity and profiles. The production process and registry guard ran in the Windows updater suite. The packaged run covered ordinary close, restart with the saved tab, an offline retry after a held executable, and delivery of a link opened during installation.
