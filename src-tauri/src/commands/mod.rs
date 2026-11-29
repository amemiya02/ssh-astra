//! Tauri commands, one module per domain. Each command is a few lines that
//! translate IPC arguments into a `sshastra-core` call.

pub mod agent;
pub mod auto_upload;
pub mod backup;
pub mod clipboard;
pub mod command_history;
pub mod connections;
pub mod credentials;
pub mod diagnostics;
pub mod durable;
pub mod edit;
pub mod files;
pub mod forwards;
pub mod home;
pub mod host_run;
pub mod hosts;
pub mod in_terminal_transfer;
pub mod known_hosts;
pub mod notifications;
pub mod privacy;
pub mod resources;
pub mod screens;
mod session_folder;
pub mod settings;
pub mod snippets;
pub mod ssh_config_export;
pub mod sync;
pub mod terminal;
pub mod text_file;
pub mod transfers;
mod watch;
