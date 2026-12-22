use serde::Serialize;
use serde_json::{json, Value};
use sshastra_core::credentials::VaultError;
use sshastra_core::edit::EditError;
use sshastra_core::files::FsError;
use sshastra_core::forward::ForwardError;
use sshastra_core::hosts::HostStoreError;
use sshastra_core::known_hosts::KnownHostsError;
use sshastra_core::monitor::SignalError;
use sshastra_core::settings::SettingsError;
use sshastra_core::snippets::SnippetStoreError;
use sshastra_core::ssh::durable::DurableUnavailable;
use sshastra_core::ssh::key_setup::KeySetupError;
use sshastra_core::ssh::{ConnectError, ExecError, HostKeyRecord};
use sshastra_core::ssh_config_export::ExportError;
use sshastra_core::ssh_keys::KeyFolderError;
use sshastra_core::terminal::TerminalError;

/// The error every command returns. Serialized to the front end as
/// `{ kind, message, details? }` so the UI can branch on `kind`, show
/// `message`, and render structured `details` where a kind has them.
#[derive(Debug, Clone, Serialize)]
pub struct CommandError {
    kind: &'static str,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    details: Option<Value>,
}

impl CommandError {
    fn new(kind: &'static str, err: impl ToString) -> Self {
        Self {
            kind,
            message: err.to_string(),
            details: None,
        }
    }

    /// A File panel id that is not (or no longer) open.
    pub fn not_open() -> Self {
        Self::new("notOpen", "the File panel's SFTP session is closed")
    }

    /// Key sign-in setup whose key works, but not saved with the Host.
    pub fn key_setup_not_saved(err: Self) -> Self {
        Self::new("keySetupNotSaved", err.message)
    }

    /// A Backup restore whose opened file was discarded or already restored.
    pub fn backup_not_open() -> Self {
        Self::new("backupNotOpen", "the Backup is no longer open")
    }

    /// A Backup file problem; `kind` names it for the UI.
    pub fn backup(kind: &'static str, err: impl ToString) -> Self {
        Self::new(kind, err)
    }

    /// A sync problem; `kind` is the core's `SyncError::kind`.
    pub fn sync(kind: &'static str, err: impl ToString) -> Self {
        Self::new(kind, err)
    }

    /// Auto-upload asked for a File panel opened with sudo (ADR 0005):
    /// changes are never written as root without a question for each.
    pub fn auto_upload_elevated() -> Self {
        Self::new(
            "autoUploadElevated",
            "auto-upload is not available in a File panel opened with sudo",
        )
    }

    pub fn message(&self) -> &str {
        &self.message
    }

    pub fn window_closed() -> Self {
        Self::new("windowClosed", "the Window closed")
    }

    pub fn temporary_host_unavailable() -> Self {
        Self::new(
            "temporaryHostUnavailable",
            "this Temporary Host is no longer available",
        )
    }

    pub fn open_ssh_home_unavailable() -> Self {
        Self::new(
            "homeUnavailable",
            "the OpenSSH home directory is unavailable",
        )
    }

    pub fn open_ssh_approval_expired() -> Self {
        Self::new("configChanged", "the OpenSSH Include approval has expired")
    }

    /// An argument from the renderer the command cannot take.
    pub fn invalid_input(message: &str) -> Self {
        Self::new("invalid", message)
    }

    /// The import preview being committed is no longer the Window's latest.
    pub fn import_preview_expired() -> Self {
        Self::new("importPreviewExpired", "the import preview has expired")
    }

    pub fn open_ssh_read_changed() -> Self {
        Self::new("readReviewChanged", "the OpenSSH import review has changed")
    }

    /// The system or another app owns the global hotkey's keys.
    pub fn global_hotkey_taken() -> Self {
        Self::new("hotkeyTaken", "the system or another app uses these keys")
    }

    /// This session has no system-wide key grabs (Wayland, the E2E build).
    pub fn global_hotkey_unavailable() -> Self {
        Self::new("hotkeyUnavailable", "global hotkeys are unavailable here")
    }

    /// Keys a global hotkey can't use (no Ctrl, Alt or system key).
    pub fn global_hotkey_invalid() -> Self {
        Self::new("hotkeyInvalid", "these keys can't be a global hotkey")
    }

    fn with_details(mut self, details: Value) -> Self {
        self.details = Some(details);
        self
    }
}

impl From<ExportError> for CommandError {
    fn from(err: ExportError) -> Self {
        Self::new(err.kind(), err)
    }
}

impl From<TerminalError> for CommandError {
    fn from(err: TerminalError) -> Self {
        use TerminalError::*;
        let kind = match err {
            Spawn(_) => "spawn",
            Io(_) => "io",
            Log(_) | Recording(_) => "io",
            NotFound(_) => "notFound",
            OffsetAhead { .. } => "invalid",
        };
        Self::new(kind, err)
    }
}

impl From<std::io::Error> for CommandError {
    fn from(err: std::io::Error) -> Self {
        Self::new("io", err)
    }
}

impl From<KnownHostsError> for CommandError {
    fn from(err: KnownHostsError) -> Self {
        Self::new("knownHosts", err)
    }
}

impl From<VaultError> for CommandError {
    fn from(err: VaultError) -> Self {
        Self::new("credentialStore", err)
    }
}

impl From<HostStoreError> for CommandError {
    fn from(err: HostStoreError) -> Self {
        use HostStoreError::*;
        match &err {
            Io { .. } => Self::new("io", &err),
            Corrupt(_) => Self::new("hostStoreCorrupt", &err),
            UnsupportedVersion(_) => Self::new("hostStoreUnsupportedVersion", &err),
            Invalid(field) => {
                let field = *field;
                Self::new("invalid", &err).with_details(json!({ "field": field }))
            }
            NotFound(_) | GroupNotFound(_) | ForwardNotFound(_) | BookmarkNotFound => {
                Self::new("notFound", &err)
            }
            InvalidBookmarkPath => Self::new("invalid", &err),
            TagLimit { host } => {
                Self::new("hostTagLimit", &err).with_details(json!({ "host": host }))
            }
            DuplicateId(_) => Self::new("duplicateHostId", &err),
            InvalidMove => Self::new("invalidMove", &err),
            JumpHostCycle(names) => {
                let details = json!({ "hosts": names });
                Self::new("jumpHostCycle", &err).with_details(details)
            }
            InUseAsJumpHost { by } => {
                Self::new("inUseAsJumpHost", &err).with_details(json!({ "by": by }))
            }
            ChangedMeanwhile => Self::new("hostChanged", &err),
        }
    }
}

impl From<SnippetStoreError> for CommandError {
    fn from(err: SnippetStoreError) -> Self {
        use SnippetStoreError::*;
        match &err {
            Io { .. } => Self::new("io", &err),
            Corrupt(_) => Self::new("snippetStoreCorrupt", &err),
            UnsupportedVersion(_) => Self::new("snippetStoreUnsupportedVersion", &err),
            Invalid(field) => Self::new("invalid", &err).with_details(json!({ "field": field })),
            InvalidStep(step) => {
                Self::new("invalid", &err).with_details(json!({ "field": "steps", "step": step }))
            }
            NotFound(_) => Self::new("notFound", &err),
        }
    }
}

impl From<ForwardError> for CommandError {
    fn from(err: ForwardError) -> Self {
        use ForwardError::*;
        let kind = match &err {
            PortInUse(_) => "portInUse",
            PermissionDenied(_) => "permissionDenied",
            Listen { .. } => "listenFailed",
            RemoteRefused(_) => "remoteRefused",
            ConnectionLost => "connectionLost",
            OnDemandRemote => "onDemandRemote",
        };
        match err.endpoint() {
            Some(at) => {
                let details = json!(at);
                Self::new(kind, &err).with_details(details)
            }
            None => Self::new(kind, &err),
        }
    }
}

impl From<DurableUnavailable> for CommandError {
    fn from(err: DurableUnavailable) -> Self {
        Self::new("durableFailed", err)
    }
}

impl From<SettingsError> for CommandError {
    fn from(err: SettingsError) -> Self {
        use SettingsError::*;
        let kind = match &err {
            Io { .. } => "io",
            Corrupt(_) => "settingsCorrupt",
            UnsupportedVersion(_) => "settingsUnsupportedVersion",
            ReservedSection => "invalid",
        };
        Self::new(kind, err)
    }
}

impl From<FsError> for CommandError {
    fn from(err: FsError) -> Self {
        use FsError::*;
        let path = |p: &String| json!({ "path": p });
        match &err {
            NotConnected => Self::new("notConnected", &err),
            NotFound(p) => Self::new("notFound", &err).with_details(path(p)),
            PermissionDenied(p) => Self::new("permissionDenied", &err).with_details(path(p)),
            OwnershipUnavailable(p) => {
                Self::new("ownershipUnavailable", &err).with_details(path(p))
            }
            NotADirectory(p) => Self::new("notADirectory", &err).with_details(path(p)),
            AlreadyExists(p) => Self::new("alreadyExists", &err).with_details(path(p)),
            InvalidName => Self::new("invalidName", &err),
            ArchiveUnavailable => Self::new("archiveUnavailable", &err),
            ArchiveUnsupported(p) => Self::new("archiveUnsupported", &err).with_details(path(p)),
            ArchiveNotAFile => Self::new("archiveNotAFile", &err),
            ArchiveToolMissing(tool) => {
                Self::new("archiveToolMissing", &err).with_details(json!({ "tool": tool }))
            }
            ArchiveFailed(_) => Self::new("archiveFailed", &err),
            ArchiveIncomplete { path: p, .. } => {
                Self::new("archiveIncomplete", &err).with_details(path(p))
            }
            TooLarge { path, limit } => {
                let details = json!({ "path": path, "limit": limit });
                Self::new("tooLarge", &err).with_details(details)
            }
            TimedOut => Self::new("timedOut", &err),
            CommandTimedOut => Self::new("commandTimedOut", &err),
            EnvironmentUnavailable(_) => Self::new("environmentUnavailable", &err),
            Protocol(_) | AtomicReplacementUnavailable => Self::new("protocol", &err),
            SftpUnavailable => Self::new("sftpUnavailable", &err),
            ToolMissing(tool) => {
                Self::new("toolMissing", &err).with_details(json!({ "tool": tool }))
            }
            HostCommand(_) => Self::new("hostCommand", &err),
            Io(_) => Self::new("io", &err),
            SudoUnavailable => Self::new("sudoUnavailable", &err),
            SftpServerNotFound => Self::new("sftpServerNotFound", &err),
            SudoPasswordIncorrect => Self::new("sudoPasswordIncorrect", &err),
            SudoRefused(output) => {
                Self::new("sudoRefused", &err).with_details(json!({ "output": output }))
            }
            SudoTimedOut(output) => {
                Self::new("sudoTimedOut", &err).with_details(json!({ "output": output }))
            }
            CopyUnavailable => Self::new("copyUnavailable", &err),
            CopyIntoItself(p) => Self::new("copyIntoItself", &err).with_details(path(p)),
            Cancelled => Self::new("cancelled", &err),
            SudoersInvalid(output) => {
                Self::new("sudoersInvalid", &err).with_details(json!({ "output": output }))
            }
        }
    }
}

impl From<EditError> for CommandError {
    fn from(err: EditError) -> Self {
        match err {
            EditError::Fs(fs) => fs.into(),
            EditError::Io(_) => Self::new("io", err),
            EditError::Open(_) => Self::new("openFailed", err),
            EditError::NotOpen => Self::new("notOpen", err),
            EditError::ConflictExpired => Self::new("editConflictExpired", err),
            EditError::Conflicted => Self::new("editConflict", err),
            EditError::NotAFile => Self::new("notAFile", err),
            EditError::Binary => Self::new("binary", err),
        }
    }
}

impl From<ExecError> for CommandError {
    fn from(err: ExecError) -> Self {
        let kind = match &err {
            ExecError::Ssh(_) => "protocol",
            ExecError::Signalled(_) => "commandSignalled",
            ExecError::MissingExitStatus => "missingExitStatus",
            ExecError::OutputLimit => "outputLimit",
            ExecError::TimedOut => "commandTimedOut",
            ExecError::Stopped => "stopped",
        };
        Self::new(kind, err)
    }
}

impl From<SignalError> for CommandError {
    fn from(err: SignalError) -> Self {
        match err {
            SignalError::Exec(err) => err.into(),
            SignalError::PermissionDenied(_) => Self::new("permissionDenied", err),
            SignalError::NoSuchProcess(_) => Self::new("noSuchProcess", err),
            SignalError::InvalidPid(_) => Self::new("invalidProcess", err),
            SignalError::Failed(_) => Self::new("signalFailed", err),
        }
    }
}

impl From<KeyFolderError> for CommandError {
    fn from(err: KeyFolderError) -> Self {
        let kind = match &err {
            KeyFolderError::NameInvalid => "keyNameInvalid",
            KeyFolderError::Exists(_) => "keyExists",
            KeyFolderError::NotFound(_) => "keyNotFound",
            KeyFolderError::Io(_) => "io",
        };
        Self::new(kind, err)
    }
}

impl From<KeySetupError> for CommandError {
    fn from(err: KeySetupError) -> Self {
        match err {
            KeySetupError::Exec(err) => Self::new("keySetupInterrupted", err),
            KeySetupError::InvalidKey => Self::new("keyPublicUnknown", err),
            KeySetupError::Unsupported => Self::new("keySetupUnsupported", err),
            KeySetupError::OtherTarget { ref host } => {
                Self::new("keySetupOtherTarget", &err).with_details(json!({ "host": host }))
            }
            KeySetupError::Limited => Self::new("keySetupLimited", err),
            KeySetupError::Failed { ref output } => {
                Self::new("keySetupFailed", &err).with_details(json!({ "output": output }))
            }
        }
    }
}

impl From<ConnectError> for CommandError {
    fn from(err: ConnectError) -> Self {
        use ConnectError::*;
        // A failing Jump host keeps the kind (and details) of what went wrong
        // there, plus `details.jumpHost` naming the hop.
        let err = match err {
            JumpHost { name, source } => {
                let message = format!("jump host {name}: {source}");
                let mut inner = Self::from(*source);
                let mut details = inner.details.take().unwrap_or_else(|| json!({}));
                details["jumpHost"] = json!(name);
                inner.message = message;
                return inner.with_details(details);
            }
            other => other,
        };
        match &err {
            Unreachable(_) => Self::new("unreachable", &err),
            Proxy(error) => Self::new(error.kind(), error),
            ProxyCommandInvalid => Self::new("proxyCommandInvalid", &err),
            ProxyCommandTarget => Self::new("proxyCommandTarget", &err),
            ProxyCommandStart(_) => Self::new("proxyCommandStart", &err),
            ProxyCommandFailed { .. } => Self::new("proxyCommandFailed", &err),
            TimedOut => Self::new("timedOut", &err),
            HostKeyMismatch {
                host,
                port,
                fingerprint,
                known,
            } => {
                let mut details = json!({
                    "host": host,
                    "port": port,
                    "fingerprint": fingerprint,
                });
                match known {
                    HostKeyRecord::KnownHosts(known) => {
                        details["knownFingerprint"] = json!(known.fingerprint);
                        details["knownHostsPath"] = json!(known.path.display().to_string());
                        details["line"] = json!(known.line);
                    }
                    HostKeyRecord::ThisRun { fingerprint } => {
                        details["knownFingerprint"] = json!(fingerprint);
                    }
                }
                Self::new("hostKeyMismatch", &err).with_details(details)
            }
            HostKeyRevoked { fingerprint } => Self::new("hostKeyRevoked", &err)
                .with_details(json!({ "fingerprint": fingerprint })),
            HostKeyDeclined => Self::new("hostKeyDeclined", &err),
            HostCertificateUnsupported => Self::new("unsupported", &err),
            KnownHosts(_) => Self::new("knownHosts", &err),
            AuthenticationFailed => Self::new("authenticationFailed", &err),
            KeyUnreadable { path, reason } => Self::new("keyUnreadable", &err)
                .with_details(json!({ "keyPath": path.display().to_string(), "reason": reason })),
            KeyPassphraseIncorrect { path } => Self::new("keyPassphraseIncorrect", &err)
                .with_details(json!({ "keyPath": path.display().to_string() })),
            KeyRejected { path } => Self::new("keyRejected", &err)
                .with_details(json!({ "keyPath": path.display().to_string() })),
            AgentKeysRejected => Self::new("agentKeysRejected", &err),
            NoSupportedMethod { methods } => Self::new("noSupportedMethod", &err)
                .with_details(json!({ "methods": methods.join(", ") })),
            SshLinkTargetChanged => Self::new("sshLinkTargetChanged", &err),
            Cancelled => Self::new("cancelled", &err),
            NoCommonAlgorithm {
                host,
                kind,
                offered,
                legacy_fix,
            } => Self::new("noCommonAlgorithm", &err).with_details(json!({
                "hostId": host,
                "algorithm": kind,
                "offered": offered.join(", "),
                "legacyFix": legacy_fix,
            })),
            TooManyAgentKeys { host, agent_keys } => Self::new("tooManyAgentKeys", &err)
                .with_details(json!({ "hostId": host, "agentKeys": agent_keys })),
            Protocol(_) => Self::new("protocol", &err),
            PortKnockFailed { .. } => Self::new("portKnockFailed", &err),
            PortKnockClosed { .. } => Self::new("portKnockClosed", &err),
            JumpHost { .. } => unreachable!("unwrapped above"),
        }
    }
}

pub type CommandResult<T> = Result<T, CommandError>;

#[cfg(test)]
mod tests {
    use super::*;
    use sshastra_core::forward::Endpoint;
    use sshastra_core::hosts::HostId;
    use sshastra_core::ssh::AlgorithmKind;

    #[test]
    fn a_taken_port_names_the_address_and_port() {
        let err = ForwardError::PortInUse(Endpoint::new("127.0.0.1", 5432));

        let json = serde_json::to_value(CommandError::from(err)).unwrap();

        assert_eq!(json["kind"], "portInUse");
        assert_eq!(json["details"]["address"], "127.0.0.1");
        assert_eq!(json["details"]["port"], 5432);
        assert_eq!(json["message"], "port 5432 on 127.0.0.1 is already in use");
    }

    #[test]
    fn a_refused_remote_port_names_the_address_and_port() {
        let err = ForwardError::RemoteRefused(Endpoint::new("localhost", 9000));

        let json = serde_json::to_value(CommandError::from(err)).unwrap();

        assert_eq!(json["kind"], "remoteRefused");
        assert_eq!(json["details"]["address"], "localhost");
        assert_eq!(json["details"]["port"], 9000);
    }

    #[test]
    fn key_setup_failures_have_their_own_kinds_and_the_hosts_output() {
        let failed = KeySetupError::Failed {
            output: "mkdir: read-only file system".into(),
        };
        let json = serde_json::to_value(CommandError::from(failed)).unwrap();
        assert_eq!(json["kind"], "keySetupFailed");
        assert_eq!(json["details"]["output"], "mkdir: read-only file system");

        let elsewhere = KeySetupError::OtherTarget {
            host: "bastion".into(),
        };
        let json = serde_json::to_value(CommandError::from(elsewhere)).unwrap();
        assert_eq!(json["kind"], "keySetupOtherTarget");
        assert_eq!(json["details"]["host"], "bastion");

        for (err, kind) in [
            (KeySetupError::InvalidKey.into(), "keyPublicUnknown"),
            (KeySetupError::Unsupported.into(), "keySetupUnsupported"),
            (
                KeySetupError::Exec(ExecError::TimedOut).into(),
                "keySetupInterrupted",
            ),
            (KeySetupError::Limited.into(), "keySetupLimited"),
            (
                CommandError::key_setup_not_saved(HostStoreError::ChangedMeanwhile.into()),
                "keySetupNotSaved",
            ),
            (KeyFolderError::NameInvalid.into(), "keyNameInvalid"),
            (KeyFolderError::Exists("id".into()).into(), "keyExists"),
            (KeyFolderError::NotFound("id".into()).into(), "keyNotFound"),
        ] {
            let json = serde_json::to_value::<CommandError>(err).unwrap();
            assert_eq!(json["kind"], kind);
        }
    }

    #[test]
    fn port_knocking_failures_have_their_own_kinds() {
        for (err, kind) in [
            (
                ConnectError::PortKnockFailed {
                    reason: "port 7001: network is unreachable".into(),
                },
                "portKnockFailed",
            ),
            (
                ConnectError::PortKnockClosed {
                    reason: "SSH error: eof".into(),
                },
                "portKnockClosed",
            ),
        ] {
            let json = serde_json::to_value(CommandError::from(err)).unwrap();
            assert_eq!(json["kind"], kind);
        }
    }

    #[test]
    fn a_failing_jump_host_keeps_the_kind_and_names_the_hop() {
        let err = ConnectError::JumpHost {
            name: "bastion".into(),
            source: Box::new(ConnectError::HostKeyRevoked {
                fingerprint: "SHA256:x".into(),
            }),
        };

        let json = serde_json::to_value(CommandError::from(err)).unwrap();

        assert_eq!(json["kind"], "hostKeyRevoked");
        assert_eq!(json["details"]["jumpHost"], "bastion");
        assert_eq!(json["details"]["fingerprint"], "SHA256:x");
        assert!(json["message"].as_str().unwrap().contains("bastion"));
    }

    #[test]
    fn actionable_connect_errors_name_the_host_to_fix() {
        let err = ConnectError::JumpHost {
            name: "bastion".into(),
            source: Box::new(ConnectError::NoCommonAlgorithm {
                host: HostId::from("jump-id".to_owned()),
                kind: AlgorithmKind::Kex,
                offered: vec!["diffie-hellman-group14-sha1".into()],
                legacy_fix: true,
            }),
        };
        let json = serde_json::to_value(CommandError::from(err)).unwrap();
        assert_eq!(json["kind"], "noCommonAlgorithm");
        assert_eq!(
            json["details"],
            json!({
                "hostId": "jump-id",
                "algorithm": "kex",
                "offered": "diffie-hellman-group14-sha1",
                "legacyFix": true,
                "jumpHost": "bastion",
            })
        );

        let err = ConnectError::TooManyAgentKeys {
            host: HostId::from("h".to_owned()),
            agent_keys: 5,
        };
        let json = serde_json::to_value(CommandError::from(err)).unwrap();
        assert_eq!(json["kind"], "tooManyAgentKeys");
        assert_eq!(json["details"], json!({ "hostId": "h", "agentKeys": 5 }));
    }

    #[test]
    fn host_key_mismatch_for_this_run_has_no_file_location() {
        let err = ConnectError::HostKeyMismatch {
            host: "host.example".into(),
            port: 22,
            fingerprint: "SHA256:presented".into(),
            known: HostKeyRecord::ThisRun {
                fingerprint: "SHA256:expected".into(),
            },
        };

        let json = serde_json::to_value(CommandError::from(err)).unwrap();

        assert_eq!(json["kind"], "hostKeyMismatch");
        assert_eq!(
            json["details"],
            json!({
                "host": "host.example",
                "port": 22,
                "fingerprint": "SHA256:presented",
                "knownFingerprint": "SHA256:expected",
            })
        );
    }
}
