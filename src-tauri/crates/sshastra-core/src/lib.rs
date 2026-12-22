//! Domain logic for sshastra. This crate must never depend on Tauri: the app
//! crate is a thin IPC bridge on top of it, and everything here is testable
//! with plain `cargo test`.

pub mod agent;
pub mod credentials;
pub mod edit;
pub mod files;
pub mod forward;
mod fs_util;
pub mod host_import;
pub mod hosts;
pub mod known_hosts;
pub mod monitor;
pub mod proxy;
pub mod run_folder;
pub mod settings;
pub mod snippets;
pub mod ssh;
pub mod ssh_config;
pub mod ssh_config_export;
pub mod ssh_keys;
pub mod sync;
pub mod terminal;
pub mod text_diff;
pub mod text_file;
pub mod util;
mod wildcard;
#[cfg(windows)]
pub mod windows_access;

#[cfg(test)]
mod implicit_assumptions_tests;
#[cfg(test)]
mod prop_bug_regressions;
