//! Vast's Windows updater.
//!
//! * `handoff` installs a downloaded update after Vast quits (Electron).
//! * `prepare` decodes the changed files of a downloaded update in the background.
//! * `update` is the standalone in-place updater shipped in update archives.
//! * `recover` restores an installation left half-swapped (run from RunOnce).
//!
//! `VastUpdater-<version>.exe` is the separate `vast-updater-bootstrapper` binary.

#![deny(unsafe_code)]

use std::{path::PathBuf, process::ExitCode};
use vast_updater::{args::Arguments, direct, handoff, standalone};

const PROTOCOL_VERSION: u32 = 1;

fn run() -> Result<i32, String> {
    let mut arguments = std::env::args().skip(1);
    let command = arguments.next().unwrap_or_default();
    match command.as_str() {
        "--protocol-version" => {
            println!("{PROTOCOL_VERSION}");
            Ok(0)
        }
        "handoff" => {
            let parsed = Arguments::parse(arguments, &["restart", "worker", "handshake"])?;
            let options = handoff::Options {
                record: parsed.path("record")?,
                launch: parsed.path("launch")?,
                arguments: parsed.path("arguments")?,
                lock: parsed.path("lock")?,
                parent: parsed.value("parent").unwrap_or("0").parse().map_err(|_| "Invalid --parent.")?,
                restart: parsed.flag("restart"),
                worker: parsed.flag("worker"),
                ready_token: parsed.value("readytoken").map(str::to_owned),
            };
            Ok(if options.worker { handoff::worker(&options) } else { handoff::handshake(&options) })
        }
        "prepare" => {
            let parsed = Arguments::parse(arguments, &[])?;
            let log = parsed.value("log").map(PathBuf::from);
            Ok(handoff::prepare(&parsed.path("record")?, &parsed.path("installdir")?, log.as_deref()))
        }
        "recover" => {
            // Registered in RunOnce while an in-place swap is in progress.
            let parsed = Arguments::parse(arguments, &[])?;
            Ok(direct::recover(parsed.value("installdir").map(std::path::Path::new)))
        }
        "update" => {
            // -TargetEdition and the legacy edition/targetEdition config fields are accepted
            // for old launchers and configs, and intentionally have no effect.
            let parsed = Arguments::parse(arguments, &["forceclose", "noninteractive", "dryrun"])?;
            let text = |name: &str| parsed.value(name).unwrap_or_default().to_string();
            let options = standalone::Options {
                install_path: text("installpath"),
                payload_path: text("payloadpath"),
                user_data_root: text("userdataroot"),
                backup_root: text("backuproot"),
                config_path: text("configpath"),
                log_path: text("logpath"),
                target_version: text("targetversion"),
                target_channel: text("targetchannel"),
                force_close: parsed.flag("forceclose"),
                non_interactive: parsed.flag("noninteractive"),
                dry_run: parsed.flag("dryrun"),
                result_path: text("resultpath"),
            };
            Ok(standalone::run(&options))
        }
        _ => Err("Usage: vast-updater (handoff | prepare | update | recover | --protocol-version) [options]".into()),
    }
}

fn main() -> ExitCode {
    match run() {
        Ok(code) => ExitCode::from(code.clamp(0, 255) as u8),
        Err(message) => {
            eprintln!("{message}");
            ExitCode::from(2)
        }
    }
}
