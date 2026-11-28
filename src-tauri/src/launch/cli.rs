//! The `sshastra` command line: a pure parser, run before any window opens.
//!
//! Arguments come from other programs, so they may only name saved Hosts and Snippets or give
//! an address, user and port. Nothing typed into a Terminal, no proxy command and no secret
//! is ever taken from them.

use serde::Serialize;
use std::ffi::OsString;

use super::ssh_link::{self, SshLinkTarget};

/// What a launch asks the window brought forward to do.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum LaunchRequest {
    /// Connect to this destination (a saved Host with exactly it, else Quick connect) once the
    /// user confirms it.
    Link { target: SshLinkTarget },
    /// Open a Terminal on the saved Host with this id or name.
    OpenHost { host: String },
    /// Type the saved Snippet with this id or name into an open Terminal of `host` (or the
    /// focused remote Terminal) once the user confirms it.
    RunSnippet {
        snippet: String,
        host: Option<String>,
    },
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Invocation {
    /// Start the app, or bring the running one forward, then act on the request if any.
    Start(Option<LaunchRequest>),
    Help,
    Version,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum CliError {
    Unknown(String),
    MissingValue(&'static str),
    Secret,
    CommandText(String),
    InvalidDestination(String),
    InvalidReference(String),
}

const MAX_REFERENCE_BYTES: usize = 256;

/// Options that would carry a password or key passphrase. Arguments are visible to other users
/// on the same computer (the process list), so these are refused rather than ignored.
const SECRET_OPTIONS: [&str; 8] = [
    "--password",
    "--passphrase",
    "--key-passphrase",
    "--pass",
    "--passwd",
    "--pw",
    "-pw",
    "--secret",
];

pub(crate) fn help() -> String {
    format!(
        "SSH Astra {version}, a desktop SSH and SFTP client.

Usage:
  sshastra                          Start SSH Astra, or bring the running app forward
  sshastra open <host>              Open a Terminal on a saved Host (name or id)
  sshastra connect [user@]address[:port]
                                    Connect to an address after you confirm it in the window
  sshastra ssh://[user@]address[:port]
                                    The same, as an ssh:// link opens it
  sshastra snippet <snippet> [--host <host>]
                                    Run a saved Snippet (name or id) in an open Terminal of
                                    that Host, or in the focused one, after you confirm it
  sshastra --help | --version

When SSH Astra is already running, the request goes to its frontmost window.
SSH Astra asks for passwords and key passphrases itself; it never takes them as arguments.
",
        version = env!("CARGO_PKG_VERSION")
    )
}

pub(crate) fn version() -> String {
    format!("sshastra {}", env!("CARGO_PKG_VERSION"))
}

impl std::fmt::Display for CliError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unknown(argument) => write!(f, "unknown argument {argument:?}"),
            Self::MissingValue("open") => f.write_str("`open` needs a Host name or id"),
            Self::MissingValue("connect") => f.write_str("`connect` needs an address"),
            Self::MissingValue("snippet") => f.write_str("`snippet` needs a Snippet name or id"),
            Self::MissingValue(option) => write!(f, "`{option}` needs a value"),
            Self::Secret => f.write_str(
                "SSH Astra does not take passwords or key passphrases as arguments: other users \
                 on this computer can read a program's arguments. Leave it out and type it when \
                 SSH Astra asks; that prompt can save it in the system keychain.",
            ),
            Self::CommandText(text) => write!(
                f,
                "unexpected {text:?}: SSH Astra runs no command, proxy command or login script \
                 given on its command line. Save the command as a Snippet and run it with \
                 `sshastra snippet`."
            ),
            Self::InvalidDestination(destination) => write!(
                f,
                "{destination:?} is not an address SSH Astra can connect to: give \
                 [user@]address[:port] or ssh://[user@]address[:port]"
            ),
            Self::InvalidReference(reference) => write!(
                f,
                "{reference:?} is not a valid name or id: it must be 1 to {MAX_REFERENCE_BYTES} \
                 bytes, without control characters or surrounding spaces"
            ),
        }
    }
}

pub(crate) fn parse(
    args: impl IntoIterator<Item = OsString>,
    local_user: Option<&str>,
) -> Result<Invocation, CliError> {
    let args = args
        .into_iter()
        .skip(1)
        .map(|arg| {
            arg.into_string()
                .map_err(|arg| CliError::Unknown(arg.to_string_lossy().into_owned()))
        })
        .collect::<Result<Vec<_>, _>>()?;
    // Older macOS Finder launches add a process serial number.
    let args: Vec<&str> = args
        .iter()
        .map(String::as_str)
        .filter(|arg| !arg.starts_with("-psn_"))
        .collect();

    if args.iter().any(|arg| is_secret_option(arg)) {
        return Err(CliError::Secret);
    }
    if args.iter().any(|arg| matches!(*arg, "-h" | "--help")) || args.first() == Some(&"help") {
        return Ok(Invocation::Help);
    }
    if args.iter().any(|arg| matches!(*arg, "-V" | "--version")) {
        return Ok(Invocation::Version);
    }

    let Some((&first, rest)) = args.split_first() else {
        return Ok(Invocation::Start(None));
    };
    let request = match first {
        "--from-login" => {
            no_more(rest, CliError::Unknown)?;
            return Ok(Invocation::Start(None));
        }
        "open" => {
            let (host, rest) = value(rest, "open")?;
            no_more(rest, CliError::CommandText)?;
            LaunchRequest::OpenHost {
                host: reference(host)?,
            }
        }
        "connect" => {
            let (destination, rest) = value(rest, "connect")?;
            no_more(rest, CliError::CommandText)?;
            connect(destination, local_user)?
        }
        "snippet" => snippet(rest)?,
        link if has_ssh_scheme(link) => {
            no_more(rest, CliError::CommandText)?;
            // A desktop link: its password, if any, is dropped like any clicked link's.
            LaunchRequest::Link {
                target: link_target(link, local_user)
                    .ok_or_else(|| CliError::InvalidDestination(link.into()))?,
            }
        }
        other => return Err(CliError::Unknown(other.into())),
    };
    Ok(Invocation::Start(Some(request)))
}

fn is_secret_option(arg: &str) -> bool {
    let name = arg.split_once('=').map_or(arg, |(name, _)| name);
    SECRET_OPTIONS.contains(&name)
}

fn has_ssh_scheme(arg: &str) -> bool {
    arg.get(..6)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("ssh://"))
}

/// The next argument as a value; an option in its place is not one.
fn value<'a>(
    args: &'a [&'a str],
    name: &'static str,
) -> Result<(&'a str, &'a [&'a str]), CliError> {
    match args.split_first() {
        None => Err(CliError::MissingValue(name)),
        Some((value, _)) if value.starts_with('-') => Err(CliError::Unknown((*value).into())),
        Some((value, rest)) => Ok((value, rest)),
    }
}

/// Anything left over is refused: an option as unknown, a word as `extra`.
fn no_more(args: &[&str], extra: fn(String) -> CliError) -> Result<(), CliError> {
    match args.first() {
        None => Ok(()),
        Some(arg) if arg.starts_with('-') => Err(CliError::Unknown((*arg).into())),
        Some(arg) => Err(extra((*arg).into())),
    }
}

fn reference(input: &str) -> Result<String, CliError> {
    if input.is_empty()
        || input.len() > MAX_REFERENCE_BYTES
        || input.trim() != input
        || input.chars().any(char::is_control)
    {
        return Err(CliError::InvalidReference(input.into()));
    }
    Ok(input.into())
}

fn connect(destination: &str, local_user: Option<&str>) -> Result<LaunchRequest, CliError> {
    let authority = if has_ssh_scheme(destination) {
        &destination[6..]
    } else {
        destination
    };
    if authority
        .split_once('@')
        .is_some_and(|(userinfo, _)| userinfo.contains(':'))
    {
        return Err(CliError::Secret);
    }
    let target = link_target(&format!("ssh://{authority}"), local_user)
        .ok_or_else(|| CliError::InvalidDestination(destination.into()))?;
    Ok(LaunchRequest::Link { target })
}

fn link_target(link: &str, local_user: Option<&str>) -> Option<SshLinkTarget> {
    ssh_link::parse(link, local_user)
}

fn snippet(args: &[&str]) -> Result<LaunchRequest, CliError> {
    let mut snippet = None;
    let mut host = None;
    let mut args = args.iter();
    while let Some(&arg) = args.next() {
        if let Some(value) = arg.strip_prefix("--host=") {
            host = Some(reference(value)?);
        } else if arg == "--host" {
            let value = args.next().ok_or(CliError::MissingValue("--host"))?;
            host = Some(reference(value)?);
        } else if arg.starts_with('-') {
            return Err(CliError::Unknown(arg.into()));
        } else if snippet.is_none() {
            snippet = Some(reference(arg)?);
        } else {
            return Err(CliError::CommandText(arg.into()));
        }
    }
    let snippet = snippet.ok_or(CliError::MissingValue("snippet"))?;
    Ok(LaunchRequest::RunSnippet { snippet, host })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(args: &[&str]) -> Result<Invocation, CliError> {
        parse(
            std::iter::once("sshastra")
                .chain(args.iter().copied())
                .map(OsString::from),
            Some("local"),
        )
    }

    fn start(args: &[&str]) -> LaunchRequest {
        match run(args) {
            Ok(Invocation::Start(Some(request))) => request,
            other => panic!("{args:?}: {other:?}"),
        }
    }

    fn link(args: &[&str]) -> serde_json::Value {
        let LaunchRequest::Link { target } = start(args) else {
            panic!("{args:?} is not a link");
        };
        serde_json::to_value(target).unwrap()
    }

    #[test]
    fn a_bare_launch_or_a_login_launch_only_brings_the_app_forward() {
        assert_eq!(run(&[]), Ok(Invocation::Start(None)));
        assert_eq!(run(&["--from-login"]), Ok(Invocation::Start(None)));
        // Older macOS Finder launches add a process serial number.
        assert_eq!(run(&["-psn_0_12345"]), Ok(Invocation::Start(None)));
    }

    #[test]
    fn help_and_version() {
        for args in [&["--help"][..], &["-h"], &["help"], &["open", "--help"]] {
            assert_eq!(run(args), Ok(Invocation::Help), "{args:?}");
        }
        assert_eq!(run(&["--version"]), Ok(Invocation::Version));
        assert_eq!(run(&["-V"]), Ok(Invocation::Version));
    }

    #[test]
    fn opens_a_saved_host_by_name_or_id() {
        assert_eq!(
            start(&["open", "Web server"]),
            LaunchRequest::OpenHost {
                host: "Web server".into()
            }
        );
        assert_eq!(
            serde_json::to_value(start(&["open", "h-1"])).unwrap(),
            serde_json::json!({ "kind": "openHost", "host": "h-1" })
        );
    }

    #[test]
    fn connect_shares_the_ssh_link_parser() {
        let deploy =
            serde_json::json!({ "address": "example.test", "port": 2222, "user": "deploy" });
        assert_eq!(link(&["connect", "deploy@example.test:2222"]), deploy);
        assert_eq!(link(&["connect", "ssh://deploy@example.test:2222"]), deploy);
        assert_eq!(link(&["ssh://deploy@example.test:2222"]), deploy);
        assert_eq!(
            link(&["connect", "[2001:db8::1]"]),
            serde_json::json!({ "address": "2001:db8::1", "port": 22, "user": "local" })
        );
        assert_eq!(
            serde_json::to_value(start(&["connect", "example.test"])).unwrap(),
            serde_json::json!({
                "kind": "link",
                "target": { "address": "example.test", "port": 22, "user": "local" },
            })
        );
    }

    #[test]
    fn an_ssh_link_from_the_desktop_keeps_only_its_destination() {
        // The desktop passes a clicked link as the only argument; its password is dropped here.
        assert_eq!(
            link(&["ssh://deploy:dummy@example.test"]),
            serde_json::json!({ "address": "example.test", "port": 22, "user": "deploy" })
        );
    }

    #[test]
    fn runs_a_snippet_on_a_named_or_the_focused_host() {
        assert_eq!(
            serde_json::to_value(start(&["snippet", "Restart nginx"])).unwrap(),
            serde_json::json!({ "kind": "runSnippet", "snippet": "Restart nginx", "host": null })
        );
        for args in [
            &["snippet", "Restart nginx", "--host", "web"][..],
            &["snippet", "Restart nginx", "--host=web"],
            &["snippet", "--host", "web", "Restart nginx"],
        ] {
            assert_eq!(
                start(args),
                LaunchRequest::RunSnippet {
                    snippet: "Restart nginx".into(),
                    host: Some("web".into())
                },
                "{args:?}"
            );
        }
    }

    #[test]
    fn rejects_passwords_and_passphrases() {
        for args in [
            &["connect", "deploy:hunter2@example.test"][..],
            &["connect", "ssh://deploy:hunter2@example.test"],
            &["open", "web", "--password", "hunter2"],
            &["open", "web", "--password=hunter2"],
            &["connect", "example.test", "--passphrase", "x"],
            &["--key-passphrase=x"],
            &["--pw", "x"],
        ] {
            assert_eq!(run(args), Err(CliError::Secret), "{args:?}");
        }
    }

    #[test]
    fn rejects_command_text_proxy_commands_and_login_scripts() {
        for (args, error) in [
            (
                &["connect", "example.test", "uptime"][..],
                CliError::CommandText("uptime".into()),
            ),
            (
                &["ssh://example.test", "rm -rf /"],
                CliError::CommandText("rm -rf /".into()),
            ),
            (
                &["open", "web", "uptime"],
                CliError::CommandText("uptime".into()),
            ),
            (
                &["snippet", "deploy", "--host", "web", "extra"],
                CliError::CommandText("extra".into()),
            ),
            (
                &["connect", "example.test", "-o", "ProxyCommand=nc %h %p"],
                CliError::Unknown("-o".into()),
            ),
            (
                &["connect", "-J", "jump", "example.test"],
                CliError::Unknown("-J".into()),
            ),
            (
                &["open", "web", "--command=uptime"],
                CliError::Unknown("--command=uptime".into()),
            ),
            (
                &["open", "web", "--login-script", "x"],
                CliError::Unknown("--login-script".into()),
            ),
            (
                &["ssh://example.test?command=uptime"],
                CliError::InvalidDestination("ssh://example.test?command=uptime".into()),
            ),
            (
                &["connect", "example.test/uptime"],
                CliError::InvalidDestination("example.test/uptime".into()),
            ),
        ] {
            assert_eq!(run(args), Err(error), "{args:?}");
        }
    }

    #[test]
    fn rejects_unknown_missing_and_malformed_arguments() {
        for (args, error) in [
            (
                &["--single-instance-check"][..],
                CliError::Unknown("--single-instance-check".into()),
            ),
            (&["web"], CliError::Unknown("web".into())),
            (
                &["--from-login", "extra"],
                CliError::Unknown("extra".into()),
            ),
            (&["open"], CliError::MissingValue("open")),
            (&["connect"], CliError::MissingValue("connect")),
            (&["snippet"], CliError::MissingValue("snippet")),
            (
                &["snippet", "deploy", "--host"],
                CliError::MissingValue("--host"),
            ),
            (&["open", "--host"], CliError::Unknown("--host".into())),
            (&["open", ""], CliError::InvalidReference("".into())),
            (&["open", " web"], CliError::InvalidReference(" web".into())),
            (
                &["open", "a\u{1b}[2J"],
                CliError::InvalidReference("a\u{1b}[2J".into()),
            ),
            (
                &["snippet", "x", "--host="],
                CliError::InvalidReference("".into()),
            ),
            (
                &["connect", "-option.example"],
                CliError::Unknown("-option.example".into()),
            ),
            (
                &["connect", "example.test:0"],
                CliError::InvalidDestination("example.test:0".into()),
            ),
            (
                &["ssh://example.test/"],
                CliError::InvalidDestination("ssh://example.test/".into()),
            ),
        ] {
            assert_eq!(run(args), Err(error), "{args:?}");
        }
        let long = "x".repeat(257);
        assert_eq!(
            run(&["open", &long]),
            Err(CliError::InvalidReference(long.clone()))
        );
    }

    #[cfg(unix)]
    #[test]
    fn rejects_arguments_that_are_not_text() {
        use std::os::unix::ffi::OsStringExt;
        let args = ["sshastra".into(), OsString::from_vec(vec![b'o', 0xff])];
        assert!(matches!(parse(args, None), Err(CliError::Unknown(_))));
    }

    #[test]
    fn errors_explain_themselves_with_the_executable_and_product_names() {
        assert!(CliError::Secret.to_string().contains("SSH Astra"));
        assert!(CliError::CommandText("uptime".into())
            .to_string()
            .contains("sshastra snippet"));
        assert!(help().starts_with("SSH Astra"));
        assert!(help().contains("sshastra open <host>"));
    }
}
