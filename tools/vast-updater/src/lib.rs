//! Vast's Windows updater: the quit-time handoff, background preparation,
//! the standalone in-place updater and the downloadable bootstrapper.

#![deny(unsafe_code)]

pub mod archive;
pub mod args;
pub mod bootstrap;
pub mod common;
pub mod direct;
pub mod handoff;
pub mod hash;
pub mod progress;
pub mod standalone;
pub mod time;
pub mod win;
