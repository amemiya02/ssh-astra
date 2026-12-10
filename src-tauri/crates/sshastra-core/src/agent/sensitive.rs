//! Sensitive paths: the fixed table of remote paths no agent may list, read or
//! write, whatever a Host's Agent access level. Nothing in a request or in a
//! Host's settings can change it. Every file tool asks `readable_path` or
//! `writable_path` before touching the Host, so later file tools reuse them.

use super::{AgentBackend, ReadError, ReadTarget};

/// Consecutive path components; `*` in a component matches any run of
/// characters. Matching ignores ASCII case, so a case-insensitive file
/// system cannot spell its way around a rule. A match protects the path and
/// everything below it.
struct Rule {
    /// Only from the root, instead of at any depth.
    anchored: bool,
    parts: &'static [&'static str],
}

const fn anywhere(parts: &'static [&'static str]) -> Rule {
    Rule {
        anchored: false,
        parts,
    }
}

const fn root(parts: &'static [&'static str]) -> Rule {
    Rule {
        anchored: true,
        parts,
    }
}

const RULES: &[Rule] = &[
    // Private keys.
    anywhere(&[".ssh"]),
    anywhere(&[".gnupg"]),
    anywhere(&["id_rsa"]),
    anywhere(&["id_dsa"]),
    anywhere(&["id_ecdsa"]),
    anywhere(&["id_ed25519"]),
    anywhere(&["id_ecdsa_sk"]),
    anywhere(&["id_ed25519_sk"]),
    anywhere(&["ssh_host_*_key"]),
    anywhere(&["*.key"]),
    anywhere(&["*.ppk"]),
    anywhere(&["*.p12"]),
    anywhere(&["*.pfx"]),
    anywhere(&["privkey*.pem"]),
    root(&["etc", "ssl", "private"]),
    root(&["etc", "pki", "tls", "private"]),
    root(&["etc", "letsencrypt"]),
    // Cloud and service credentials.
    anywhere(&[".aws"]),
    anywhere(&[".azure"]),
    anywhere(&[".config", "gcloud"]),
    anywhere(&[".oci"]),
    anywhere(&[".kube"]),
    anywhere(&[".docker", "config.json"]),
    anywhere(&[".config", "doctl"]),
    anywhere(&[".config", "gh"]),
    anywhere(&[".terraform.d", "credentials.tfrc.json"]),
    anywhere(&[".s3cfg"]),
    anywhere(&[".boto"]),
    anywhere(&[".vault-token"]),
    anywhere(&[".netrc"]),
    anywhere(&[".pgpass"]),
    anywhere(&[".my.cnf"]),
    anywhere(&[".git-credentials"]),
    anywhere(&[".npmrc"]),
    anywhere(&[".pypirc"]),
    // Password stores.
    anywhere(&[".password-store"]),
    anywhere(&[".local", "share", "keyrings"]),
    anywhere(&[".config", "op"]),
    anywhere(&["*.kdbx"]),
    anywhere(&["*.keychain-db"]),
    root(&["etc", "shadow"]),
    root(&["etc", "shadow-"]),
    root(&["etc", "gshadow"]),
    root(&["etc", "gshadow-"]),
    root(&["etc", "master.passwd"]),
    root(&["etc", "spwd.db"]),
    root(&["etc", "security", "opasswd"]),
    // Shell and tool history.
    anywhere(&[".bash_history"]),
    anywhere(&[".zsh_history"]),
    anywhere(&[".zhistory"]),
    anywhere(&[".histfile"]),
    anywhere(&[".sh_history"]),
    anywhere(&[".history"]),
    anywhere(&["fish", "fish_history"]),
    anywhere(&[".python_history"]),
    anywhere(&[".node_repl_history"]),
    anywhere(&[".mysql_history"]),
    anywhere(&[".psql_history"]),
    anywhere(&[".sqlite_history"]),
    anywhere(&[".rediscli_history"]),
    anywhere(&[".lesshst"]),
    // The app's own data on the Host: the Durable Terminal helper and its
    // sessions, sudoers candidates, staging files.
    anywhere(&[".sshastra"]),
    anywhere(&[".sshastra-*"]),
];

/// Whether an absolute path falls under a rule. Normalizes `.` and `..`
/// lexically and treats macOS's `/private/etc/...` canonical prefix as `/etc/...`.
pub fn is_sensitive(path: &str) -> bool {
    let normalized = lexical(path);
    let source = normalized.as_deref().unwrap_or(path);
    let parts: Vec<String> = source
        .split('/')
        .filter(|part| !part.is_empty())
        .map(str::to_ascii_lowercase)
        .collect();
    let macos_etc = parts.len() >= 2 && parts[0] == "private" && parts[1] == "etc";
    let matches_slice = |slice: &[String]| {
        RULES.iter().any(|rule| {
            let starts = if rule.anchored {
                0..=0
            } else {
                0..=slice.len()
            };
            starts.into_iter().any(|start| {
                slice.len() >= start + rule.parts.len()
                    && rule
                        .parts
                        .iter()
                        .zip(&slice[start..])
                        .all(|(pattern, part)| component_matches(pattern, part))
            })
        })
    };
    matches_slice(&parts) || (macos_etc && matches_slice(&parts[1..]))
}

fn component_matches(pattern: &str, part: &str) -> bool {
    match pattern.split_once('*') {
        None => pattern == part,
        Some((prefix, suffix)) => {
            part.len() >= prefix.len() + suffix.len()
                && part.starts_with(prefix)
                && part.ends_with(suffix)
        }
    }
}

/// The absolute path with `.`, `..` and empty segments taken out as text.
fn lexical(path: &str) -> Option<String> {
    let mut parts = Vec::new();
    for part in path.strip_prefix('/')?.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            part => parts.push(part),
        }
    }
    Some(format!("/{}", parts.join("/")))
}

fn refuse(path: &str) -> Result<(), ReadError> {
    if is_sensitive(path) {
        Err(ReadError::Protected)
    } else {
        Ok(())
    }
}

/// The Host's real path for a read, checked as written and as resolved
/// (symbolic links, `..`). Read that path, not the requested one, so what is
/// read is what was checked.
pub(super) async fn readable_path(
    backend: &dyn AgentBackend,
    target: &ReadTarget,
    path: &str,
) -> Result<String, ReadError> {
    refuse(&lexical(path).ok_or(ReadError::PathUnavailable)?)?;
    let real = backend
        .resolve_path(target, path)
        .await?
        .ok_or(ReadError::PathUnavailable)?;
    let real = lexical(&real).ok_or(ReadError::PathUnavailable)?;
    refuse(&real)?;
    Ok(real)
}

/// Checks a write's destination as written and as resolved; a file that does
/// not exist yet is checked as its resolved folder plus its name. Returns the
/// resolved path of an existing destination, the one to read its contents
/// from, or `None` when the write creates the file.
pub(super) async fn writable_path(
    backend: &dyn AgentBackend,
    target: &ReadTarget,
    path: &str,
) -> Result<Option<String>, ReadError> {
    refuse(&lexical(path).ok_or(ReadError::PathUnavailable)?)?;
    match backend.resolve_path(target, path).await? {
        Some(real) => {
            let real = lexical(&real).ok_or(ReadError::PathUnavailable)?;
            refuse(&real)?;
            Ok(Some(real))
        }
        None => {
            let (folder, name) = path.rsplit_once('/').ok_or(ReadError::PathUnavailable)?;
            let folder = if folder.is_empty() { "/" } else { folder };
            let folder = backend
                .resolve_path(target, folder)
                .await?
                .ok_or(ReadError::PathUnavailable)?;
            refuse(&lexical(&format!("{folder}/{name}")).ok_or(ReadError::PathUnavailable)?)?;
            Ok(None)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::is_sensitive;

    #[test]
    fn protects_secrets_and_their_contents_but_not_their_neighbours() {
        for path in [
            "/home/u/.ssh",
            "/home/u/.ssh/authorized_keys",
            "/home/u/.SSH/config",
            "/srv/id_ed25519",
            "/etc/ssh/ssh_host_rsa_key",
            "/opt/tls/server.key",
            "/etc/letsencrypt/live/example/privkey.pem",
            "/home/u/.config/gcloud/credentials.db",
            "/home/u/.docker/config.json",
            "/home/u/vault.kdbx",
            "/etc/shadow",
            "/home/u/.local/share/fish/fish_history",
            "/home/u/.sshastra/terminal-helper",
            "/home/u/.sshastra-sudoers",
        ] {
            assert!(is_sensitive(path), "{path}");
        }
        for path in [
            "/",
            "/home/u",
            "/home/u/id_ed25519.pub",
            "/etc/ssh/ssh_host_rsa_key.pub",
            "/etc/ssh/sshd_config",
            "/home/u/.docker/daemon.json",
            "/srv/shadow",
            "/home/u/history.md",
            "/home/u/sshastra/notes",
            "/etc/ssl/certs/ca.pem",
        ] {
            assert!(!is_sensitive(path), "{path}");
        }
    }
}
