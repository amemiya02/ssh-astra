//! The SSH keys in this computer's `~/.ssh`, and Key sign-in setup for a
//! saved Host. The front end names a key by its file name only, and no private
//! key or passphrase goes back to it. Agent access has no way to any of this.

use std::path::PathBuf;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use sshastra_core::hosts::{HostId, ResolvedHost};
use sshastra_core::ssh::key_setup::{KeyInstall, KeySetupError, KeySignIn};
use sshastra_core::ssh::{ConnectError, ConnectionManager, Prompter};
use sshastra_core::ssh_keys::{KeyFolder, KeyFolderError, LocalSshKey, NewSshKey, SshKeyKind};
use tauri::ipc::Channel;
use tauri::{Manager, State, WebviewWindow};
use zeroize::Zeroizing;

use super::connections::{configured_connections, connect_host, schedule_os_detection};
use super::hosts::{local_username, HostsState};
use crate::error::{CommandError, CommandResult};
use crate::prompts::{ChannelPrompter, PromptRequest};
use crate::windows;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshKeyFolder {
    dir: String,
    suggested_comment: String,
    keys: Vec<LocalSshKey>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshKeyRequest {
    name: String,
    kind: SshKeyKind,
    comment: String,
    passphrase: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum SignIn {
    Accepted,
    AcceptedWithMore,
    Refused,
    /// The check could not finish, which says nothing about the key.
    Unchecked,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeySetupOutcome {
    installed: KeyInstall,
    sign_in: SignIn,
    /// What stopped an `Unchecked` check.
    error: Option<CommandError>,
    /// The Host as saved with the key, once the server accepted it.
    host: Option<ResolvedHost>,
}

/// The `.ssh` folder `~/` in a Host's key file leads to.
fn key_folder(connections: &ConnectionManager) -> CommandResult<KeyFolder> {
    let home = connections
        .home_dir()
        .ok_or_else(CommandError::open_ssh_home_unavailable)?;
    Ok(KeyFolder::new(home.join(".ssh")))
}

/// Runs `f` on the folder off the async workers: it reads files, and making
/// an RSA key takes a while.
async fn with_folder<T: Send + 'static>(
    folder: KeyFolder,
    f: impl FnOnce(&KeyFolder) -> Result<T, KeyFolderError> + Send + 'static,
) -> CommandResult<T> {
    let result = tauri::async_runtime::spawn_blocking(move || f(&folder))
        .await
        .map_err(std::io::Error::other)?;
    Ok(result?)
}

fn suggested_comment() -> String {
    let user = whoami::username().unwrap_or_else(|_| local_username());
    match whoami::hostname() {
        Ok(computer) => format!("{user}@{computer}"),
        Err(_) => user,
    }
}

/// The private keys in `~/.ssh`; a missing folder has none.
#[tauri::command]
pub async fn ssh_keys_list(
    connections: State<'_, ConnectionManager>,
) -> CommandResult<SshKeyFolder> {
    let folder = key_folder(&connections)?;
    let dir = folder.dir().to_string_lossy().into_owned();
    let keys = with_folder(folder, KeyFolder::list).await?;
    Ok(SshKeyFolder {
        dir,
        suggested_comment: suggested_comment(),
        keys,
    })
}

/// Makes a key pair in `~/.ssh`, never replacing a file.
#[tauri::command]
pub async fn ssh_key_create(
    connections: State<'_, ConnectionManager>,
    request: SshKeyRequest,
) -> CommandResult<LocalSshKey> {
    let new = NewSshKey {
        name: request.name,
        kind: request.kind,
        comment: request.comment,
        passphrase: request.passphrase.map(Zeroizing::new),
    };
    with_folder(key_folder(&connections)?, move |folder| folder.create(&new)).await
}

/// Opens `~/.ssh` in the file manager.
#[tauri::command]
pub async fn ssh_keys_reveal(connections: State<'_, ConnectionManager>) -> CommandResult<()> {
    let dir = key_folder(&connections)?.dir().to_owned();
    tauri::async_runtime::spawn_blocking(move || tauri_plugin_opener::open_path(dir, None::<&str>))
        .await
        .map_err(std::io::Error::other)?
        .map_err(std::io::Error::other)?;
    Ok(())
}

/// Sets saved Host `host_id` up to sign in with key `key_name`: connects as
/// usual, adds the public key for the login user, signs in once more with
/// that key alone, and only if the server accepts it saves the Host with it.
/// Questions arrive on `on_prompt`.
#[tauri::command]
pub async fn host_key_setup(
    window: WebviewWindow,
    hosts: State<'_, HostsState>,
    host_id: HostId,
    key_name: String,
    on_prompt: Channel<PromptRequest>,
) -> CommandResult<KeySetupOutcome> {
    let app = window.app_handle();
    hosts.open_ssh().wait_for_startup().await;
    let route = hosts.with(|store| Ok(store.jump_chain(&host_id)?))?;
    let (host, jump_hosts) = route
        .split_last()
        .expect("a jump chain ends with the Host itself");
    let folder = key_folder(&app.state::<ConnectionManager>())?;
    let key = with_folder(folder, move |folder| folder.find(&key_name)).await?;
    let public_key = key.public_key.ok_or(KeySetupError::InvalidKey)?;
    let identity_file = PathBuf::from(key.path);

    let prompter: Arc<dyn Prompter> =
        Arc::new(ChannelPrompter::new(windows::prompts(&window)?, on_prompt));
    let connection = connect_host(app, jump_hosts, host, Arc::clone(&prompter)).await?;
    schedule_os_detection(app, &host.id, &connection);
    let manager = configured_connections(app);
    let installed = manager
        .install_public_key(&connection, jump_hosts, host, &public_key)
        .await?;
    let checked = manager
        .check_key(jump_hosts, host, identity_file.clone(), prompter)
        .await;
    // Held until here so that the check found the Jump hosts connected.
    drop(connection);

    let (sign_in, error) = sign_in(checked);
    let host = match sign_in {
        SignIn::Accepted | SignIn::AcceptedWithMore => {
            let saved = hosts.edit(|store| {
                store.use_key_file(&host_id, identity_file, &route)?;
                Ok(store.resolve(&host_id)?)
            });
            Some(saved.map_err(CommandError::key_setup_not_saved)?)
        }
        SignIn::Refused | SignIn::Unchecked => None,
    };
    Ok(KeySetupOutcome {
        installed,
        sign_in,
        error,
        host,
    })
}

/// The check's answer, with what stopped it if it could not finish.
fn sign_in(checked: Result<KeySignIn, ConnectError>) -> (SignIn, Option<CommandError>) {
    match checked {
        Ok(KeySignIn::Accepted) => (SignIn::Accepted, None),
        Ok(KeySignIn::AcceptedWithMore) => (SignIn::AcceptedWithMore, None),
        Ok(KeySignIn::Refused) => (SignIn::Refused, None),
        Err(error) => (SignIn::Unchecked, Some(error.into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_request_names_the_kind_of_key_as_the_front_end_does() {
        for (kind, expected) in [
            ("ed25519", SshKeyKind::Ed25519),
            ("rsa4096", SshKeyKind::Rsa4096),
        ] {
            let request: SshKeyRequest = serde_json::from_value(json!({
                "name": "id_web", "kind": kind, "comment": "", "passphrase": null,
            }))
            .unwrap();
            assert_eq!(request.kind, expected);
        }
    }

    #[test]
    fn a_check_that_did_not_finish_is_unchecked_with_its_reason() {
        let wire = |checked| {
            let (sign_in, error) = sign_in(checked);
            serde_json::to_value(KeySetupOutcome {
                installed: KeyInstall::AlreadyPresent,
                sign_in,
                error,
                host: None,
            })
            .unwrap()
        };
        assert_eq!(
            wire(Err(ConnectError::TimedOut)),
            json!({
                "installed": "alreadyPresent",
                "signIn": "unchecked",
                "error": { "kind": "timedOut", "message": "the host did not answer in time" },
                "host": null,
            })
        );
        for (answer, expected) in [
            (KeySignIn::Accepted, "accepted"),
            (KeySignIn::AcceptedWithMore, "acceptedWithMore"),
            (KeySignIn::Refused, "refused"),
        ] {
            let wire = wire(Ok(answer));
            assert_eq!(wire["signIn"], expected);
            assert_eq!(wire["error"], json!(null));
        }
    }
}
