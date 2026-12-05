# Background updates

## Installed Windows Direct

Vast checks for updates after startup and downloads an available update in the background. Installed Direct releases from 0.4.3 onward use `stable-v2.yml`. The legacy `latest.yml` is pinned to 0.4.2. To upgrade an installation on 0.4.2, close Vast and run the current installer or standalone updater once.

Starting in 1.2.4, close Vast normally to apply a prepared update. **Restart and update** from the update notification also opens Vast again. Vast flushes its profile and applies any **Clear when Vast closes** selections before handing off to the native updater. An already prepared update can install offline.

The pending update is scoped to the current installation and profile. The native updater verifies the payload and waits for Vast to exit before replacing application files. If another Vast process or Windows blocks installation, Vast retains the pending update for a later close. Protected install locations can require elevation. The user profile remains separate from the application files.

## Other packages

- **Windows Portable:** close Vast and replace the executable. Keep the existing portable data directory.
- **Linux AppImage:** Vast checks `latest-linux.yml` and replaces the file in place on close if the file and its folder are writable. [Linux guide](LINUX.md)
- **Microsoft Store:** Microsoft Store handles package updates.
- **Standalone Windows updater:** use it to update an existing Direct install. It verifies the public update manifest and archive before replacing the runtime. [Installation and updates](https://docs.vastbrowser.com/get-started/installation-and-updates/)

The 1.2.4 Windows Direct executables are unsigned. Check published hashes when downloading files manually. [Official release](https://github.com/vstxx/vast-public/releases/tag/v1.2.4)
