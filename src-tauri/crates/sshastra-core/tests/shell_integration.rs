//! ShellIntegration against real bash, zsh and fish shells in Docker: a remote
//! Terminal reports its shell's directory after `cd`, the injected hook is
//! never shown, and with ShellIntegration off nothing is typed into the shell.

mod support;

use std::sync::Arc;

use base64::Engine as _;
use std::time::{Duration, Instant};

use sshastra_core::hosts::{
    EnvironmentVariable, Host, HostAuth, HostId, HostTerminalOptions, TerminalDirectory,
};
use sshastra_core::known_hosts::KnownHosts;
use sshastra_core::ssh::{
    BoxFuture, ConnectionManager, HostKeyDecision, HostKeyPrompt, PasswordPrompt, Prompter,
    RemoteTerminal, RemoteTerminalOptions, Secret,
};
use sshastra_core::terminal::{
    ConnectionState, LoginCommand, ShellIntegrationEvent, ShellIntegrationStatus, Terminal,
    TerminalBackspace, TerminalCharset, TerminalDelete, TerminalEvent, TerminalSize, REPORT_CWD,
};
use support::{Service, Sshd};
use tokio::sync::{mpsc, Mutex};

static FLAKY: Mutex<()> = Mutex::const_new(());

const SIZE: TerminalSize = TerminalSize {
    cols: 100,
    rows: 30,
};

struct TrustingPrompter;

impl Prompter for TrustingPrompter {
    fn confirm_host_key(&self, _: HostKeyPrompt) -> BoxFuture<'_, HostKeyDecision> {
        Box::pin(async { HostKeyDecision::SaveAndTrust })
    }

    fn password(&self, _: PasswordPrompt) -> BoxFuture<'_, Option<Secret>> {
        Box::pin(async { Some(Secret::new(support::PASSWORD)) })
    }
}

/// A remote Terminal plus everything it sent, rendered on a virtual screen.
struct Shell {
    terminal: RemoteTerminal,
    rx: mpsc::UnboundedReceiver<TerminalEvent>,
    screen: vt100::Parser,
    output: Vec<u8>,
    integration: Vec<ShellIntegrationEvent>,
    connection: Option<ConnectionState>,
    refused_environment: Vec<String>,
    /// The shell ended, with this exit code.
    exited: Option<Option<u32>>,
    /// An `Exit` event is recorded instead of failing the test.
    exits_expected: bool,
    _known_hosts: tempfile::TempDir,
}

impl Shell {
    async fn open(sshd: &Sshd, user: &str, shell_integration: bool) -> Self {
        Self::open_with_command(sshd, user, shell_integration, None).await
    }

    async fn open_with_command(
        sshd: &Sshd,
        user: &str,
        shell_integration: bool,
        post_login_command: Option<&str>,
    ) -> Self {
        Self::open_with_terminal_settings(
            sshd,
            user,
            shell_integration,
            post_login_command,
            None,
            None,
            None,
        )
        .await
    }

    async fn open_with_commands(
        sshd: &Sshd,
        user: &str,
        post_login_commands: Vec<LoginCommand>,
    ) -> Self {
        Self::open_with_options(sshd, user, true, post_login_commands, None, None, None).await
    }

    async fn open_with_terminal_settings(
        sshd: &Sshd,
        user: &str,
        shell_integration: bool,
        post_login_command: Option<&str>,
        terminal_charset: Option<TerminalCharset>,
        terminal_backspace: Option<TerminalBackspace>,
        initial_cwd: Option<&str>,
    ) -> Self {
        let commands = post_login_command
            .map(|command| login_command(command, 0, None))
            .into_iter()
            .collect();
        Self::open_with_options(
            sshd,
            user,
            shell_integration,
            commands,
            terminal_charset,
            terminal_backspace,
            initial_cwd,
        )
        .await
    }

    async fn open_with_options(
        sshd: &Sshd,
        user: &str,
        shell_integration: bool,
        post_login_commands: Vec<LoginCommand>,
        terminal_charset: Option<TerminalCharset>,
        terminal_backspace: Option<TerminalBackspace>,
        initial_cwd: Option<&str>,
    ) -> Self {
        let mut host = test_host(sshd, user);
        host.post_login_commands = post_login_commands;
        host.terminal_charset = terminal_charset;
        host.terminal_backspace = terminal_backspace;
        Self::open_host(host, shell_integration, initial_cwd).await
    }

    async fn open_host(host: Host, shell_integration: bool, initial_cwd: Option<&str>) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let manager = Arc::new(ConnectionManager::new(KnownHosts::new(
            dir.path().join("known_hosts"),
        )));
        let mut options = RemoteTerminalOptions::for_host(&host, shell_integration);
        if let Some(cwd) = initial_cwd {
            options.initial_cwd = Some(cwd.to_owned());
        }
        let connect = move || {
            let (manager, host) = (manager.clone(), host.clone());
            async move { manager.connect(&host, Arc::new(TrustingPrompter)).await }
        };
        let (tx, rx) = mpsc::unbounded_channel();
        let terminal = RemoteTerminal::open_with(connect, options, SIZE, move |e| {
            let _ = tx.send(e);
        })
        .await
        .unwrap();
        Self {
            terminal,
            rx,
            screen: vt100::Parser::new(SIZE.rows, SIZE.cols, 0),
            output: Vec::new(),
            integration: Vec::new(),
            connection: None,
            refused_environment: Vec::new(),
            exited: None,
            exits_expected: false,
            _known_hosts: dir,
        }
    }

    /// Takes in events for `within`, or until `done` says so; returns the
    /// directories reported meanwhile.
    async fn run(
        &mut self,
        within: Duration,
        mut done: impl FnMut(&Self, &[String]) -> bool,
    ) -> Vec<String> {
        let deadline = Instant::now() + within;
        let mut cwds = Vec::new();
        while !done(self, &cwds) {
            let left = deadline.saturating_duration_since(Instant::now());
            match tokio::time::timeout(left, self.rx.recv()).await {
                Err(_) => break,
                Ok(Some(TerminalEvent::Output(bytes))) => {
                    self.screen.process(&bytes);
                    self.output.extend_from_slice(&bytes);
                }
                Ok(Some(TerminalEvent::Cwd(path))) => cwds.push(path),
                Ok(Some(TerminalEvent::ShellIntegration(event))) => self.integration.push(event),
                Ok(Some(TerminalEvent::Connection(state))) => self.connection = Some(state),
                Ok(Some(TerminalEvent::EnvironmentRefused { names })) => {
                    self.refused_environment.extend(names)
                }
                Ok(Some(TerminalEvent::Exit { code })) if self.exits_expected => {
                    self.exited = Some(code);
                    break;
                }
                Ok(other) => panic!("unexpected {other:?}; output so far: {}", self.text()),
            }
        }
        cwds
    }

    /// Waits for the next directory report.
    async fn next_cwd(&mut self) -> String {
        let cwds = self
            .run(Duration::from_secs(10), |_, cwds| !cwds.is_empty())
            .await;
        cwds.into_iter()
            .next()
            .unwrap_or_else(|| panic!("no directory reported; output: {}", self.text()))
    }

    /// Lets the shell finish drawing (some output, then none for a moment).
    async fn settle(&mut self) -> Vec<String> {
        let mut cwds = Vec::new();
        loop {
            let before = self.output.len();
            cwds.extend(self.run(Duration::from_millis(500), |_, _| false).await);
            if self.output.len() == before && before > 0 {
                return cwds;
            }
        }
    }

    fn type_line(&mut self, line: &str) {
        self.terminal.write(format!("{line}\r").as_bytes()).unwrap();
    }

    fn last_prompt_id(&self) -> u64 {
        match self.integration.last() {
            Some(ShellIntegrationEvent::PromptStart { prompt_id }) => *prompt_id,
            found => panic!("expected a prompt marker, got {found:?}"),
        }
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.output).into_owned()
    }

    /// The non-blank rows of the screen.
    fn rows(&self) -> Vec<String> {
        self.screen
            .screen()
            .contents()
            .lines()
            .map(|l| l.trim_end().to_owned())
            .filter(|l| !l.is_empty())
            .collect()
    }
}

/// A Host for the Docker server's `user`, signing in with its password.
fn test_host(sshd: &Sshd, user: &str) -> Host {
    Host {
        id: HostId::from(format!("{user}-shell")),
        name: "shell".into(),
        tags: Vec::new(),
        icon: None,
        detected_os: None,
        color: None,
        address: sshd.host.clone(),
        port: sshd.port,
        user: user.into(),
        auth: HostAuth::Password,
        jump_host: None,
        group_id: None,
        terminal_scheme: None,
        identities_only: false,
        forward_agent: false,
        forward_x11: false,
        allow_legacy_algorithms: false,
        open_on_startup: false,
        agent_access: Default::default(),
        proxy: Default::default(),
        keepalive_seconds: None,
        post_login_commands: Vec::new(),
        terminal_charset: None,
        terminal_backspace: None,
        default_directory: None,
        forwards: Vec::new(),
        bookmarks: Vec::new(),
        open_ssh_source: None,
        durable_terminal: false,
        in_terminal_downloads: Default::default(),
        notes: String::new(),
        elevated_files: false,
        port_knock: None,
        terminal: Default::default(),
    }
}

/// Opens a shell with ShellIntegration, checks the first prompt, then `cd`s
/// into a directory with spaces and non-ASCII characters.
async fn follows_cd(user: &str, home: &str, prompt: &str) {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut shell = Shell::open(&sshd, user, true).await;

    assert_eq!(shell.next_cwd().await, home);
    shell.settle().await;
    let rows = shell.rows();
    let prompts: Vec<_> = rows.iter().filter(|r| r.contains("@ssh:")).collect();
    assert_eq!(
        prompts,
        [prompt],
        "one prompt and no echoed line on screen: {rows:#?}"
    );
    assert_eq!(rows.last().map(String::as_str), Some(prompt));

    // Typed as octal escapes: the test server's locale is C, where line
    // editors mangle typed UTF-8.
    let path = format!(r"/tmp/{user} integration/\346\227\245\346\234\254 dir");
    shell.type_line(&if user == support::FISH_USER {
        format!(r#"set d (printf '{path}'); mkdir -p "$d"; and cd "$d""#)
    } else {
        format!(r#"d=$(printf '{path}'); mkdir -p "$d" && cd "$d""#)
    });
    assert_eq!(
        shell.next_cwd().await,
        format!("/tmp/{user} integration/日本 dir")
    );
    shell.type_line("cd /srv/files/docs");
    assert_eq!(shell.next_cwd().await, "/srv/files/docs");
    shell.type_line("cd ..");
    assert_eq!(shell.next_cwd().await, "/srv/files");

    shell.settle().await;
    let screen = shell.rows().join("\n");
    assert!(
        !screen.contains("sshastra") && !screen.contains("VERSION"),
        "the injected line never shows:\n{screen}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn bash_reports_its_directory_after_cd() {
    follows_cd(support::USER, "/home/tester", "tester@ssh:~$").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn zsh_reports_its_directory_after_cd() {
    follows_cd(support::ZSH_USER, "/home/zester", "zester@ssh:~%").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn fish_reports_its_directory_after_cd() {
    follows_cd(support::FISH_USER, "/home/fester", "fester@ssh:~>").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_injected_line_stays_out_of_bash_history() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut shell = Shell::open(&sshd, support::USER, true).await;
    shell.next_cwd().await;
    shell.type_line("history | grep -c '[_]_sshastra'");
    shell.settle().await;
    let rows = shell.rows();
    assert_eq!(rows[rows.len() - 2], "0", "{rows:#?}");
}

/// fish keeps its history and its own variables in files: the hook adds to
/// neither, and writes no config file.
#[tokio::test(flavor = "multi_thread")]
async fn the_fish_hook_stays_out_of_history_and_config_files() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut shell = Shell::open(&sshd, support::FISH_USER, true).await;
    shell.next_cwd().await;
    shell.settle().await;
    shell.type_line("echo fish-history-kept; history save");
    shell.settle().await;
    // Not naming the hook, so this line cannot match itself.
    shell.type_line("history search --contains (string join '' __ssh astra) | count");
    shell.settle().await;
    let rows = shell.rows();
    assert_eq!(rows[rows.len() - 2], "0", "{rows:#?}");

    let files = sshd.run_as_root(
        "cd /home/fester && grep -rlF fish-history-kept .local/share/fish; \
         echo --; grep -rlF sshastra .config .local; true",
    );
    assert_eq!(
        files.trim(),
        ".local/share/fish/fish_history\n--",
        "history is saved, without the hook; no file names it"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn with_shell_integration_off_nothing_is_injected_but_a_manual_report_works() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut shell = Shell::open(&sshd, support::USER, false).await;
    let cwds = shell.settle().await;
    assert!(cwds.is_empty(), "no hook, no reports: {cwds:?}");
    assert_eq!(
        shell.integration,
        [ShellIntegrationEvent::Availability {
            status: ShellIntegrationStatus::Disabled
        }]
    );
    assert_eq!(
        shell.rows().last().map(String::as_str),
        Some("tester@ssh:~$")
    );

    shell.type_line("cd /srv/files");
    assert!(shell.settle().await.is_empty());

    shell.terminal.write(REPORT_CWD.as_bytes()).unwrap();
    assert_eq!(shell.next_cwd().await, "/srv/files");
}

async fn reports_command_markers(user: &str) {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut shell = Shell::open(&sshd, user, true).await;
    shell.next_cwd().await;
    shell.settle().await;
    let initial_prompt = shell.last_prompt_id();
    assert_eq!(
        shell.integration.first(),
        Some(&ShellIntegrationEvent::Availability {
            status: ShellIntegrationStatus::Available
        })
    );
    assert_input_marker_after_prompt(&shell);
    shell.integration.clear();

    let command = r#"printf '%s\n' 'hello; 100%' && true"#;
    shell.type_line(command);
    shell.settle().await;
    assert_eq!(
        shell.integration,
        [
            ShellIntegrationEvent::CommandStart {
                command_line: Some(command.into()),
                trusted: true,
            },
            ShellIntegrationEvent::CommandEnd { exit_code: 0 },
            ShellIntegrationEvent::PromptStart {
                prompt_id: initial_prompt + 1
            },
        ]
    );
    assert!(shell.rows().iter().any(|line| line == "hello; 100%"));
    assert_input_marker_after_prompt(&shell);
    assert!(
        shell
            .rows()
            .iter()
            .all(|line| !line.contains("6973") && !line.contains("sshastra")),
        "{:?}",
        shell.rows()
    );

    shell.integration.clear();
    shell.type_line("false");
    shell.settle().await;
    assert_eq!(
        shell.integration,
        [
            ShellIntegrationEvent::CommandStart {
                command_line: Some("false".into()),
                trusted: true,
            },
            ShellIntegrationEvent::CommandEnd { exit_code: 1 },
            ShellIntegrationEvent::PromptStart {
                prompt_id: initial_prompt + 2
            },
        ]
    );

    shell.integration.clear();
    shell.type_line("");
    shell.settle().await;
    assert_eq!(
        shell.integration,
        [ShellIntegrationEvent::PromptStart {
            prompt_id: initial_prompt + 3
        }]
    );

    let previous_output = shell.output.len();
    shell.integration.clear();
    shell.terminal.write(b"echo ").unwrap();
    shell
        .terminal
        .write(b"\x1b[200~sshastra-suggested\x1b[201~")
        .unwrap();
    shell
        .run(Duration::from_secs(5), |shell, _| {
            shell
                .rows()
                .iter()
                .any(|line| line.ends_with("echo sshastra-suggested"))
        })
        .await;
    assert!(shell
        .rows()
        .iter()
        .any(|line| line.ends_with("echo sshastra-suggested")));
    assert!(shell.integration.is_empty());
    assert!(!String::from_utf8_lossy(&shell.output[previous_output..]).contains("\x1b]6973;start;"));
}

fn assert_input_marker_after_prompt(shell: &Shell) {
    let output = shell.text();
    let (_, primary_prompt) = output.rsplit_once("\x1b]6973;prompt\x07").unwrap();
    let (visible_prompt, _) = primary_prompt.split_once("\x1b]6973;input\x07").unwrap();
    assert!(visible_prompt.contains("@ssh:"), "{visible_prompt:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn bash_reports_command_markers_without_changing_the_screen() {
    reports_command_markers(support::USER).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn zsh_reports_command_markers_without_changing_the_screen() {
    reports_command_markers(support::ZSH_USER).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn fish_reports_command_markers_without_changing_the_screen() {
    reports_command_markers(support::FISH_USER).await;
}

/// Output that imitates the hook's markers: a prompt, a command start
/// without a check value, one with a wrong one, and a command end.
const FORGED_MARKERS: &str = r"printf '\033]6973;prompt\007\033]6973;start;1;forged\007\033]6973;start;1;ffff;forged\007\033]6973;end;0\007'";

/// The hook's markers carry this Terminal's check value, which the screen
/// never sees; a command line in markers the shell's output imitates is
/// untrusted, and imitated prompt and end markers count for nothing.
async fn checks_its_markers(user: &str) {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut shell = Shell::open(&sshd, user, true).await;
    shell.next_cwd().await;
    shell.settle().await;
    let prompt = shell.last_prompt_id();
    shell.integration.clear();

    shell.type_line(FORGED_MARKERS);
    shell.settle().await;
    let forged = ShellIntegrationEvent::CommandStart {
        command_line: Some("forged".into()),
        trusted: false,
    };
    assert_eq!(
        shell.integration,
        [
            ShellIntegrationEvent::CommandStart {
                command_line: Some(FORGED_MARKERS.into()),
                trusted: true,
            },
            forged.clone(),
            forged,
            ShellIntegrationEvent::CommandEnd { exit_code: 0 },
            ShellIntegrationEvent::PromptStart {
                prompt_id: prompt + 1
            },
        ]
    );

    // Every marker the screen got is in its plain form, without a check value.
    let text = shell.text();
    for marker in text.split("\x1b]6973;").skip(1) {
        let payload = marker.split('\x07').next().unwrap();
        let plain = matches!(payload, "prompt" | "input")
            || payload
                .strip_prefix("start;1;")
                .is_some_and(|command| !command.contains(';'))
            || payload
                .strip_prefix("end;")
                .is_some_and(|code| code.parse::<u8>().is_ok());
        assert!(plain, "{payload:?}");
    }
    let hex = regex::Regex::new("[0-9a-f]{32}").unwrap();
    assert!(
        !hex.is_match(&text),
        "no check value in the output: {text:?}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn bash_markers_carry_the_terminals_check_value() {
    checks_its_markers(support::USER).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn zsh_markers_carry_the_terminals_check_value() {
    checks_its_markers(support::ZSH_USER).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn fish_markers_carry_the_terminals_check_value() {
    checks_its_markers(support::FISH_USER).await;
}

/// Makes a directory for `user` whose name holds shell syntax, non-ASCII
/// and a trailing newline; returns its path.
fn awkward_directory(sshd: &Sshd, user: &str, name: &str) -> String {
    let script = format!(
        r#"d=$(printf '/tmp/{name} \047\042\134\073 $(id) ! \346\227\245\346\234\254\n/.'); d=${{d%/.}}; mkdir -p -- "$d"; chown {user} -- "$d""#
    );
    sshd.run_as_root(&script);
    format!("/tmp/{name} '\"\\; $(id) ! 日本\n")
}

#[tokio::test(flavor = "multi_thread")]
async fn the_file_panel_changes_a_fish_shells_directory_in_fish_syntax() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let directory = awkward_directory(&sshd, support::FISH_USER, "fish-follow");
    let mut shell = Shell::open(&sshd, support::FISH_USER, true).await;
    shell.next_cwd().await;
    shell.settle().await;

    let prompt_id = shell.last_prompt_id();
    shell
        .terminal
        .follow_file_directory(prompt_id, &directory)
        .unwrap();
    assert_eq!(shell.next_cwd().await, directory);
    shell.settle().await;
    let rows = shell.rows();
    assert!(
        rows.iter()
            .any(|row| row.contains(r">  builtin cd -- /tmp/fish-follow\X20\X27\X22\X5C\X3B")),
        "typed in fish syntax: {rows:#?}"
    );
    assert!(!shell.text().contains("fish:"), "no error: {rows:#?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn file_panel_changes_directory_only_at_the_observed_idle_prompt() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    for user in [support::USER, support::ZSH_USER] {
        let mut shell = Shell::open(&sshd, user, true).await;
        let home = shell.next_cwd().await;
        shell.settle().await;
        let directory = format!("/tmp/{user}-follow '日本$(echo test);!\n");
        shell.type_line(&format!(
            r#"d=$(printf '/tmp/{user}-follow \047\346\227\245\346\234\254$(echo test);!\n.'); mkdir -p -- "${{d%.}}"; unset d"#
        ));
        assert_eq!(shell.next_cwd().await, home);
        shell.settle().await;

        let prompt_id = shell.last_prompt_id();
        shell.terminal.write(b"printf '%s' 'draft").unwrap();
        shell
            .terminal
            .follow_file_directory(prompt_id, &directory)
            .unwrap();
        shell.type_line(" text'");
        assert_eq!(shell.next_cwd().await, home);
        shell.settle().await;
        assert!(!shell.text().contains(r"\builtin cd"));

        let prompt_id = shell.last_prompt_id();
        shell.type_line("sleep 1");
        shell
            .run(Duration::from_secs(2), |s, _| {
                matches!(
                    s.integration.last(),
                    Some(ShellIntegrationEvent::CommandStart { .. })
                )
            })
            .await;
        assert!(matches!(
            shell.integration.last(),
            Some(ShellIntegrationEvent::CommandStart { .. })
        ));
        shell
            .terminal
            .follow_file_directory(prompt_id, &directory)
            .unwrap();
        assert_eq!(shell.next_cwd().await, home);
        shell.settle().await;
        assert!(!shell.text().contains(r"\builtin cd"));

        let prompt_id = shell.last_prompt_id();
        shell
            .terminal
            .follow_file_directory(prompt_id, "relative")
            .unwrap();
        shell
            .terminal
            .follow_file_directory(prompt_id, &directory)
            .unwrap();
        assert_eq!(shell.next_cwd().await, directory);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unsupported_shell_reports_why_integration_is_unavailable() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut shell = Shell::open(&sshd, "dashuser", true).await;
    assert!(shell.settle().await.is_empty());
    assert_eq!(
        shell.integration,
        [ShellIntegrationEvent::Availability {
            status: ShellIntegrationStatus::Unsupported
        }]
    );
    assert!(shell.rows().last().is_some_and(|line| line == "$"));
}

impl Shell {
    /// Waits for Shell integration to say whether it is available.
    async fn availability(&mut self) -> ShellIntegrationStatus {
        self.run(Duration::from_secs(15), |shell, _| {
            !shell.integration.is_empty()
        })
        .await;
        match self.integration.first() {
            Some(ShellIntegrationEvent::Availability { status }) => *status,
            found => panic!("expected availability, got {found:?}: {}", self.text()),
        }
    }

    /// Types a line that shows whether the hook was ever typed into this
    /// shell: `[none]` when it was not.
    async fn assert_no_hook(&mut self) {
        self.type_line(r#"echo "[${__sshastra_ready-none}]""#);
        self.settle().await;
        let rows = self.rows();
        assert!(rows.iter().any(|row| row == "[none]"), "{rows:#?}");
    }

    fn assert_nothing_injected(&self) {
        let screen = self.rows().join("\n");
        assert!(
            !screen.contains("sshastra") && !screen.contains("VERSION"),
            "nothing typed by the app shows:\n{screen}"
        );
        let output = self.text();
        assert!(!output.contains("6973;"), "no markers: {output:?}");
    }
}

/// A login shell that is not a shell, like a network device's command line:
/// it answers every line with an error, and tells the probe nothing.
#[tokio::test(flavor = "multi_thread")]
async fn a_login_shell_that_is_no_shell_gets_nothing_typed() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut shell = Shell::open(&sshd, "deviceuser", true).await;
    assert_eq!(
        shell.availability().await,
        ShellIntegrationStatus::Unsupported
    );
    // Anything typed would be echoed and answered within this.
    shell.run(Duration::from_secs(4), |_, _| false).await;
    shell.settle().await;
    let rows = shell.rows();
    assert_eq!(
        rows.last().map(String::as_str),
        Some("router>"),
        "{rows:#?}"
    );
    assert!(!rows.iter().any(|row| row.contains("Invalid")), "{rows:#?}");
    shell.assert_nothing_injected();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restricted_shell_gets_nothing_typed() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut shell = Shell::open(&sshd, "rbashuser", true).await;
    assert_eq!(
        shell.availability().await,
        ShellIntegrationStatus::Restricted
    );
    shell.settle().await;
    shell.assert_nothing_injected();
    shell.assert_no_hook().await;
}

/// The login starts tmux: the shell inside it gets nothing typed, and so
/// sends no markers or directory reports.
#[tokio::test(flavor = "multi_thread")]
async fn a_shell_started_inside_tmux_gets_nothing_typed() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut shell = Shell::open(&sshd, "muxuser", true).await;
    assert_eq!(
        shell.availability().await,
        ShellIntegrationStatus::Multiplexer
    );
    let mut cwds = shell.settle().await;
    shell.assert_nothing_injected();
    shell.assert_no_hook().await;
    shell.type_line("cd /srv/files");
    cwds.extend(shell.settle().await);
    assert!(cwds.is_empty(), "no reports: {cwds:?}");
    assert_eq!(shell.integration.len(), 1, "{:?}", shell.integration);
    assert!(!shell.text().contains("6973;"), "no markers");
    // Ends this tmux session.
    shell.type_line("exit");
    let ended = tokio::time::timeout(Duration::from_secs(10), async {
        while let Some(event) = shell.rx.recv().await {
            if matches!(event, TerminalEvent::Exit { .. }) {
                return;
            }
        }
    })
    .await;
    assert!(ended.is_ok(), "tmux ends with its shell");
}

/// No prompt within the wait: the hook is not typed in after all.
#[tokio::test(flavor = "multi_thread")]
async fn a_shell_that_shows_no_prompt_in_time_gets_nothing_typed() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut shell = Shell::open(&sshd, "lateuser", true).await;
    assert_eq!(shell.availability().await, ShellIntegrationStatus::NoPrompt);
    // The prompt comes at 6 s.
    shell
        .run(Duration::from_secs(10), |shell, _| {
            shell.rows().last().is_some_and(|row| row.ends_with('$'))
        })
        .await;
    shell.settle().await;
    shell.assert_nothing_injected();
    shell.assert_no_hook().await;
}

/// The hook sets nothing up in a shell inside tmux or screen, and says why.
#[tokio::test(flavor = "multi_thread")]
async fn the_hook_sets_nothing_up_inside_a_multiplexer() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let line = sshastra_core::terminal::injection(&sshastra_core::terminal::MarkerCheck::random());
    let line = line.trim_end_matches('\r');
    let encoded = base64::engine::general_purpose::STANDARD.encode(line);
    for (shell, defined) in [
        ("bash --norc --noprofile", "declare -F __sshastra_prompt"),
        ("zsh -f", "whence -w __sshastra_prompt"),
        ("fish --no-config", "functions -q __sshastra_prompt"),
    ] {
        for (env, expected, hooked) in [
            ("TMUX=/tmp/tmux-1/default,1,0", "6973;multiplexer", false),
            ("STY=1.pts-0.host", "6973;multiplexer", false),
            ("SSHASTRA_TEST=1", "6973;ready", true),
        ] {
            let script = format!(
                "printf %s {encoded} | base64 -d > /tmp/hook.$$; \
                 printf '; {defined} >/dev/null && echo hooked' >> /tmp/hook.$$; \
                 env -u TMUX -u STY {env} {shell} -c \"$(cat /tmp/hook.$$)\"; rm -f /tmp/hook.$$"
            );
            let out = sshd.run_as_tester(&script);
            assert!(out.contains(expected), "{shell} {env}: {out:?}");
            assert_eq!(out.contains("hooked"), hooked, "{shell} {env}: {out:?}");
        }
    }
}

fn login_command(command: &str, delay_ms: u32, wait_for: Option<&str>) -> LoginCommand {
    LoginCommand {
        command: command.into(),
        delay_ms,
        wait_for: wait_for.map(str::to_owned),
    }
}

/// Two post-login commands, the second 1.5 s after the first; each prints
/// the Host's clock in milliseconds.
fn timed_login_commands() -> Vec<LoginCommand> {
    vec![
        login_command(r#"printf 'one:%s\n' "$(date +%s%3N)""#, 0, None),
        login_command(r#"printf 'two:%s\n' "$(date +%s%3N)""#, 1500, None),
    ]
}

/// The times the timed commands printed, in screen order, as (label, ms).
fn timed_rows(shell: &Shell) -> Vec<(String, u64)> {
    shell
        .rows()
        .iter()
        .filter_map(|row| {
            let (label, ms) = row.split_once(':')?;
            let label = ["one", "two"].into_iter().find(|l| *l == label)?;
            Some((label.to_owned(), ms.parse().ok()?))
        })
        .collect()
}

fn assert_timed_commands_ran(shell: &Shell, times: usize) {
    let rows = timed_rows(shell);
    let labels: Vec<_> = rows.iter().map(|(label, _)| label.as_str()).collect();
    let expected: Vec<_> = ["one", "two"].repeat(times);
    assert_eq!(labels, expected, "terminal rows: {:#?}", shell.rows());
    for pair in rows.chunks(2) {
        let waited = pair[1].1 - pair[0].1;
        assert!(waited >= 1400, "the second ran {waited} ms after the first");
    }
}

async fn runs_post_login_commands_in_order_after_their_delays(user: &str) {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut shell = Shell::open_with_commands(&sshd, user, timed_login_commands()).await;
    shell
        .run(Duration::from_secs(15), |shell, _| {
            timed_rows(shell).len() == 2
        })
        .await;
    shell.settle().await;
    assert_timed_commands_ran(&shell, 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn bash_runs_post_login_commands_in_order_after_their_delays() {
    runs_post_login_commands_in_order_after_their_delays(support::USER).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn zsh_runs_post_login_commands_in_order_after_their_delays() {
    runs_post_login_commands_in_order_after_their_delays(support::ZSH_USER).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_post_login_command_waits_for_its_output() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut shell = Shell::open_with_commands(
        &sshd,
        support::USER,
        vec![
            login_command(r#"sleep 2; printf 'go:%s\n' now"#, 0, None),
            login_command(r#"printf 'after:%s\n' done"#, 500, Some("go:now")),
        ],
    )
    .await;
    shell
        .run(Duration::from_secs(15), |shell, _| {
            shell.rows().iter().any(|row| row == "after:done")
        })
        .await;
    let rows = shell.rows();
    let output = rows.iter().position(|row| row == "go:now");
    // Typed any earlier, the shell would have echoed it during the sleep.
    let typed = rows.iter().position(|row| row.contains("after:%s"));
    assert!(
        output.is_some() && typed.is_some() && output < typed,
        "terminal rows: {rows:#?}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn runs_post_login_commands_again_after_reconnecting() {
    let Some(sshd) = support::sshd(Service::Flaky) else {
        return;
    };
    let _turn = FLAKY.lock().await;
    let mut shell = Shell::open_with_commands(&sshd, support::USER, timed_login_commands()).await;
    shell
        .run(Duration::from_secs(15), |shell, _| {
            timed_rows(shell).len() == 2
        })
        .await;
    assert_timed_commands_ran(&shell, 1);

    sshd.drop_connections();
    shell
        .run(Duration::from_secs(30), |shell, _| {
            shell.connection == Some(ConnectionState::Connected)
        })
        .await;
    assert_eq!(shell.connection, Some(ConnectionState::Connected));
    shell
        .run(Duration::from_secs(15), |shell, _| {
            timed_rows(shell).len() == 4
        })
        .await;
    shell.settle().await;
    assert_timed_commands_ran(&shell, 2);
}

const POST_LOGIN_COMMAND: &str = r#"printf 'startup:%s\n' 'finished'"#;
const POST_LOGIN_OUTPUT: &str = "startup:finished";

/// Counts exact output rows; the echoed command cannot match its formatted output.
fn assert_post_login_runs(shell: &Shell, expected: usize) {
    let rows = shell.rows();
    let count = rows.iter().filter(|row| *row == POST_LOGIN_OUTPUT).count();
    assert_eq!(count, expected, "terminal rows: {rows:#?}");
}

async fn runs_post_login_command_with_shell_integration(user: &str) {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut shell = Shell::open_with_command(&sshd, user, true, Some(POST_LOGIN_COMMAND)).await;
    shell.settle().await;

    assert_post_login_runs(&shell, 1);
    assert!(
        shell
            .integration
            .contains(&ShellIntegrationEvent::CommandStart {
                command_line: Some(POST_LOGIN_COMMAND.into()),
                trusted: true,
            }),
        "the installed hook should report the post-login command: {:?}",
        shell.integration,
    );

    shell.type_line("true");
    shell.settle().await;
    assert_post_login_runs(&shell, 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn bash_runs_post_login_command_once_after_integration_setup() {
    runs_post_login_command_with_shell_integration(support::USER).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn zsh_runs_post_login_command_once_after_integration_setup() {
    runs_post_login_command_with_shell_integration(support::ZSH_USER).await;
}

async fn restores_reported_directory_after_reconnect(user: &str, remove_directory: bool) {
    let Some(sshd) = support::sshd(Service::Flaky) else {
        return;
    };
    let _turn = FLAKY.lock().await;
    // The post-login command runs before the restored directory takes effect.
    let mut shell = Shell::open_with_command(&sshd, user, true, Some("cd /srv/files")).await;
    shell.settle().await;
    let fish = user == support::FISH_USER;
    shell.type_line(if fish {
        r#"set scratch (mktemp -d "$HOME/reconnect.XXXXXXXX"); cd "$scratch""#
    } else {
        r#"scratch=$(mktemp -d "$HOME/reconnect.XXXXXXXX"); cd "$scratch""#
    });
    let cwd = shell.next_cwd().await;
    let leaf = cwd.rsplit('/').next().unwrap();
    assert!(leaf.starts_with("reconnect."), "{cwd:?}");
    shell.settle().await;
    if remove_directory {
        shell.type_line(r#"rmdir -- "$scratch""#);
        shell.settle().await;
    }

    let before_reconnect = shell.output.len();
    sshd.drop_connections_for(user);
    shell
        .run(Duration::from_secs(10), |shell, _| {
            shell.connection == Some(ConnectionState::Connected)
        })
        .await;
    assert_eq!(shell.connection, Some(ConnectionState::Connected));
    let directories = shell.settle().await;

    let home = format!("/home/{user}");
    let (expected_cwd, prompt_dir) = if remove_directory {
        (home.as_str(), "~".to_owned())
    } else {
        (cwd.as_str(), format!("~/{leaf}"))
    };
    assert_eq!(directories.last().map(String::as_str), Some(expected_cwd));
    let prompt_end = match user {
        support::ZSH_USER => '%',
        support::FISH_USER => '>',
        _ => '$',
    };
    let prompt = format!("{user}@flaky:{prompt_dir}{prompt_end}");
    assert_eq!(shell.rows().last(), Some(&prompt), "{:?}", shell.rows());
    let reconnect_output = String::from_utf8_lossy(&shell.output[before_reconnect..]);
    assert!(
        !reconnect_output.contains("No such file or directory")
            && !reconnect_output.contains("fish:"),
        "{reconnect_output:?}"
    );
    if !remove_directory {
        shell.type_line(&format!("cd; rmdir -- ~/{leaf}"));
        shell.settle().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn bash_restores_its_reported_directory_after_reconnect() {
    restores_reported_directory_after_reconnect(support::USER, false).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn zsh_restores_its_reported_directory_after_reconnect() {
    restores_reported_directory_after_reconnect(support::ZSH_USER, false).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn fish_restores_its_reported_directory_after_reconnect() {
    restores_reported_directory_after_reconnect(support::FISH_USER, false).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn reconnect_falls_back_to_home_when_the_reported_directory_is_gone() {
    restores_reported_directory_after_reconnect(support::USER, true).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn fish_reconnect_falls_back_to_home_when_the_reported_directory_is_gone() {
    restores_reported_directory_after_reconnect(support::FISH_USER, true).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn runs_post_login_command_with_shell_integration_disabled() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut shell =
        Shell::open_with_command(&sshd, support::USER, false, Some(POST_LOGIN_COMMAND)).await;
    assert!(shell.settle().await.is_empty());
    assert_eq!(
        shell.integration,
        [ShellIntegrationEvent::Availability {
            status: ShellIntegrationStatus::Disabled,
        }]
    );
    assert_post_login_runs(&shell, 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn split_shell_inherits_directory_after_an_interactive_login_command() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let login = r#"printf 'login:%s\n' 'waiting'
read -r reply # use input from the user
printf 'login:%s\n' "$reply"
cd /srv/files
(exit 7)"#;
    let mut shell = Shell::open_with_terminal_settings(
        &sshd,
        support::USER,
        true,
        Some(login),
        None,
        None,
        Some("/srv/files/docs"),
    )
    .await;
    shell
        .run(Duration::from_secs(10), |shell, _| {
            shell.rows().iter().any(|row| row == "login:waiting")
        })
        .await;
    assert!(
        shell.rows().iter().any(|row| row == "login:waiting"),
        "{:?}",
        shell.rows()
    );
    shell.type_line("answer");
    let directories = shell.settle().await;

    assert!(
        directories.iter().any(|path| path == "/srv/files/docs"),
        "directories: {directories:?}; shell output: {:?}",
        shell.text()
    );
    shell.type_line(r#"printf 'split:%s:%s\n' "$PWD" "$?""#);
    shell.settle().await;
    let rows = shell.rows();
    assert!(rows.iter().any(|row| row == "login:answer"), "{rows:?}");
    assert!(
        rows.iter().any(|row| row == "split:/srv/files/docs:7"),
        "{rows:?}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn zsh_split_accepts_literal_shell_metacharacters_and_trailing_newlines_in_a_directory() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let cwd = "/tmp/sshastra split '\"\\; $(id) ! 日本\n";
    let mut original = Shell::open(&sshd, support::ZSH_USER, true).await;
    original.settle().await;
    original.type_line(
        r#"d=$(printf '/tmp/sshastra split \047\042\134\073 $(id) ! \346\227\245\346\234\254\n/.'); mkdir -p "$d" && cd "$d""#,
    );
    assert_eq!(original.next_cwd().await, cwd, "{:?}", original.text());

    let mut split = Shell::open_with_terminal_settings(
        &sshd,
        support::ZSH_USER,
        true,
        None,
        None,
        None,
        Some(cwd),
    )
    .await;
    let directories = split.settle().await;
    assert_eq!(
        directories.last().map(String::as_str),
        Some(cwd),
        "{:?}",
        split.text()
    );
}

/// A split fish shell changes to its directory in fish syntax after the
/// post-login command, which reads input, and keeps that command's status.
#[tokio::test(flavor = "multi_thread")]
async fn fish_split_inherits_an_awkward_directory_after_an_interactive_login_command() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let cwd = awkward_directory(&sshd, support::FISH_USER, "fish-split");
    let login = r#"printf 'login:%s\n' waiting; read -P '' reply; printf 'login:%s\n' "$reply"; cd /srv/files; sh -c 'exit 7'"#;
    let mut shell = Shell::open_with_terminal_settings(
        &sshd,
        support::FISH_USER,
        true,
        Some(login),
        None,
        None,
        Some(&cwd),
    )
    .await;
    shell
        .run(Duration::from_secs(10), |shell, _| {
            shell.rows().iter().any(|row| row == "login:waiting")
        })
        .await;
    assert!(
        shell.rows().iter().any(|row| row == "login:waiting"),
        "{:?}",
        shell.rows()
    );
    shell.type_line("answer");
    let directories = shell.settle().await;
    assert_eq!(
        directories.last(),
        Some(&cwd),
        "shell output: {:?}",
        shell.text()
    );
    shell.type_line("echo split:$status");
    shell.settle().await;
    let rows = shell.rows();
    assert!(rows.iter().any(|row| row == "login:answer"), "{rows:?}");
    assert!(rows.iter().any(|row| row == "split:7"), "{rows:?}");
    assert!(!shell.text().contains("fish:"), "{:?}", shell.text());
}

#[tokio::test(flavor = "multi_thread")]
async fn split_shell_changes_to_the_reported_directory_with_integration_disabled() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut shell = Shell::open_with_terminal_settings(
        &sshd,
        support::USER,
        false,
        None,
        None,
        None,
        Some("/srv/files/docs"),
    )
    .await;
    shell.type_line(r#"printf 'split:%s\n' "$PWD""#);
    assert!(shell.settle().await.is_empty());
    let rows = shell.rows();
    assert!(
        rows.iter().any(|row| row == "split:/srv/files/docs"),
        "{rows:?}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn runs_post_login_command_again_in_the_reconnected_shell() {
    let Some(sshd) = support::sshd(Service::Flaky) else {
        return;
    };
    let _turn = FLAKY.lock().await;
    let mut shell = Shell::open_with_terminal_settings(
        &sshd,
        support::USER,
        true,
        Some(POST_LOGIN_COMMAND),
        Some(TerminalCharset::Gbk),
        None,
        Some("/srv/files/docs"),
    )
    .await;
    let directories = shell.settle().await;
    assert_eq!(
        directories.last().map(String::as_str),
        Some("/srv/files/docs")
    );
    assert_post_login_runs(&shell, 1);

    // Leave the old shell's GBK decoder waiting for a trail byte.
    shell.type_line(r#"printf 'before-disconnect:\326'; read -r line"#);
    shell
        .run(Duration::from_secs(10), |shell, _| {
            shell.rows().iter().any(|row| row == "before-disconnect:")
        })
        .await;
    assert!(shell.rows().iter().any(|row| row == "before-disconnect:"));

    sshd.drop_connections();
    shell
        .run(Duration::from_secs(30), |shell, _| {
            shell.connection == Some(ConnectionState::Connected)
        })
        .await;
    assert_eq!(shell.connection, Some(ConnectionState::Connected));
    let directories = shell.settle().await;
    assert_eq!(
        directories.last().map(String::as_str),
        Some("/srv/files/docs")
    );

    assert!(shell.text().contains("before-disconnect:\u{fffd}"));
    assert_post_login_runs(&shell, 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn gbk_terminal_shows_split_output_and_sends_gbk_input_and_ctrl_h() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut shell = Shell::open_with_terminal_settings(
        &sshd,
        support::USER,
        true,
        Some("printf '%s\\n' 登录 | od -An -tx1"),
        Some(TerminalCharset::Gbk),
        Some(TerminalBackspace::CtrlH),
        None,
    )
    .await;
    shell.settle().await;
    assert!(shell.rows().iter().any(|row| row == " b5 c7 c2 bc 0a"));

    // The server sends the first GBK lead byte and waits for one client byte
    // before sending its trail byte. The two must cross SSH separately.
    shell.type_line(
        r#"stty raw -echo; printf 'split:begin\326'; key=$(dd bs=1 count=1 2>/dev/null | od -An -tx1); printf '\320\316\304 key:%s\r\ninput:' "$key"; dd bs=1 count=4 2>/dev/null | od -An -tx1; stty sane"#,
    );
    shell
        .run(Duration::from_secs(10), |shell, _| {
            shell.rows().iter().any(|row| row == "split:begin")
        })
        .await;
    assert!(shell.rows().iter().any(|row| row == "split:begin"));
    shell.terminal.write(b"\x7f").unwrap();
    shell
        .run(Duration::from_secs(10), |shell, _| {
            shell
                .rows()
                .iter()
                .any(|row| row == "split:begin中文 key: 08")
        })
        .await;
    assert!(shell
        .rows()
        .iter()
        .any(|row| row == "split:begin中文 key: 08"));
    shell.terminal.write("中文".as_bytes()).unwrap();
    shell.settle().await;

    assert!(shell.rows().iter().any(|row| row == "input: d6 d0 ce c4"));
    assert!(shell.integration.iter().any(|event| matches!(
        event,
        ShellIntegrationEvent::CommandStart { command_line: Some(line), trusted: true }
        if line == "printf '%s\\n' 登录 | od -An -tx1"
    )));
}

#[tokio::test(flavor = "multi_thread")]
async fn big5_and_latin1_terminals_round_trip_their_bytes() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    for (charset, command, shown, input, expected) in [
        (
            TerminalCharset::Big5,
            r#"stty raw -echo; printf 'legacy:\244\244\244\345\r\nhex:'; dd bs=1 count=5 2>/dev/null | od -An -tx1; stty sane"#,
            "legacy:中文",
            "中文",
            "hex: 7f a4 a4 a4 e5",
        ),
        (
            TerminalCharset::Latin1,
            r#"stty raw -echo; printf 'legacy:\200\351\r\nhex:'; dd bs=1 count=4 2>/dev/null | od -An -tx1; stty sane"#,
            "legacy:\u{80}é",
            "\u{80}é€",
            "hex: 7f 80 e9 3f",
        ),
    ] {
        let mut shell = Shell::open_with_terminal_settings(
            &sshd,
            support::USER,
            false,
            None,
            Some(charset),
            None,
            None,
        )
        .await;
        shell.settle().await;
        shell.type_line(command);
        shell
            .run(Duration::from_secs(10), |shell, _| {
                shell.text().contains(shown)
            })
            .await;
        assert!(shell.text().contains(shown), "{}", shell.text());
        shell.terminal.write(b"\x7f").unwrap();
        shell.terminal.write(input.as_bytes()).unwrap();
        shell.settle().await;
        assert!(
            shell.rows().iter().any(|row| row == expected),
            "{}",
            shell.text(),
        );
    }
}

fn variable(name: &str, value: &str) -> EnvironmentVariable {
    EnvironmentVariable {
        name: name.into(),
        value: value.into(),
    }
}

/// A Host's `TERM` and the environment variables the server accepts reach
/// the shell; the refused one is reported by name; the shell starts in the
/// start directory, where the post-login command then runs; Delete sends DEL.
#[tokio::test(flavor = "multi_thread")]
async fn a_hosts_terminal_options_reach_the_shell() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut host = test_host(&sshd, support::USER);
    host.post_login_commands = vec![login_command("echo \"login in $PWD\"", 0, None)];
    host.terminal = HostTerminalOptions {
        terminal_directory: Some(TerminalDirectory::Path {
            path: "/srv/files/docs".into(),
        }),
        terminal_type: Some("vt100".into()),
        environment: vec![
            variable("SSHASTRA_ACCEPTED_GREETING", "hello there"),
            variable("NOT_ACCEPTED", "x"),
        ],
        terminal_delete: Some(TerminalDelete::Del),
        alt_key: None,
        idle_keepalive_seconds: None,
    };
    let mut shell = Shell::open_host(host, true, None).await;
    shell
        .run(Duration::from_secs(10), |_, cwds| {
            cwds.iter().any(|cwd| cwd == "/srv/files/docs")
        })
        .await;
    shell.settle().await;
    assert_eq!(shell.refused_environment, ["NOT_ACCEPTED"]);
    assert!(
        shell
            .rows()
            .iter()
            .any(|row| row == "login in /srv/files/docs"),
        "{:#?}",
        shell.rows()
    );

    shell.type_line(r#"echo "[$TERM|$SSHASTRA_ACCEPTED_GREETING|${NOT_ACCEPTED-unset}]""#);
    shell.settle().await;
    assert!(
        shell
            .rows()
            .iter()
            .any(|row| row == "[vt100|hello there|unset]"),
        "{:#?}",
        shell.rows()
    );

    shell.type_line("stty -icanon -echo; head -c1 | od -An -tx1; stty sane");
    shell.settle().await;
    shell.terminal.write(b"\x1b[3~").unwrap();
    shell.settle().await;
    assert!(
        shell.rows().iter().any(|row| row.trim() == "7f"),
        "{:#?}",
        shell.rows()
    );
}

/// Without Shell integration, and in fish, a `~` start directory still
/// takes effect.
#[tokio::test(flavor = "multi_thread")]
async fn a_home_start_directory_takes_effect_in_every_shell() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    for (user, integration) in [(support::USER, false), (support::FISH_USER, true)] {
        let mut host = test_host(&sshd, user);
        host.terminal.terminal_directory = Some(TerminalDirectory::Path {
            path: "~/..".into(),
        });
        let mut shell = Shell::open_host(host, integration, None).await;
        shell.settle().await;
        shell.type_line("pwd");
        shell.settle().await;
        assert!(
            shell.rows().iter().any(|row| row == "/home"),
            "{user}: {:#?}",
            shell.rows()
        );
    }
}

/// A Host whose Terminals get an idle keepalive every second (shorter than
/// the Host editor allows, to keep the test short).
async fn keepalive_shell(sshd: &Sshd, user: &str) -> Shell {
    let mut host = test_host(sshd, user);
    host.terminal.idle_keepalive_seconds = Some(1);
    let mut shell = Shell::open_host(host, true, None).await;
    shell.exits_expected = true;
    shell.next_cwd().await;
    shell.settle().await;
    shell
}

/// Sets a 3 s shell idle timeout with `setup`, then waits longer than it.
async fn idle_past_the_timeout(shell: &mut Shell, setup: &str) {
    shell.type_line(&format!("{setup}TMOUT=3"));
    shell.settle().await;
    shell.integration.clear();
    shell.run(Duration::from_secs(7), |_, _| false).await;
}

async fn keeps_an_idle_shell(user: &str, prompt: &str) {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut shell = keepalive_shell(&sshd, user).await;
    shell.type_line("history -c 2>/dev/null; echo before");
    shell.settle().await;
    idle_past_the_timeout(&mut shell, "").await;
    let screen = shell.screen.screen().contents();
    let output = shell.output.len();

    assert_eq!(shell.exited, None, "{}", shell.text());
    assert!(shell.integration.is_empty(), "{:?}", shell.integration);
    assert_eq!(
        shell.output.len(),
        output,
        "nothing reached the screen while idle"
    );
    assert_eq!(
        shell.rows().last().map(String::as_str),
        Some(prompt),
        "{screen}"
    );

    // The screen shows no extra prompt; the shell still reads what is
    // typed, and its history has no empty lines.
    let bash = user == support::USER;
    shell.type_line(if bash { "history 2" } else { "fc -ln -1" });
    shell.settle().await;
    let rows = shell.rows();
    let from = rows
        .iter()
        .position(|row| row.ends_with("echo before"))
        .unwrap();
    let history: Vec<_> = rows[from + 4..rows.len() - 1]
        .iter()
        .map(|row| {
            row.split_whitespace()
                .skip(usize::from(bash))
                .collect::<Vec<_>>()
                .join(" ")
        })
        .collect();
    assert_eq!(rows[from + 1], "before", "{rows:#?}");
    assert_eq!(rows[from + 2], format!("{prompt} TMOUT=3"), "{rows:#?}");
    let expected: &[&str] = if bash {
        &["TMOUT=3", "history 2"]
    } else {
        &["TMOUT=3"]
    };
    assert_eq!(history, expected, "{rows:#?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn idle_keepalive_keeps_a_bash_shell_with_an_idle_timeout_open() {
    keeps_an_idle_shell(support::USER, "tester@ssh:~$").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn idle_keepalive_keeps_a_zsh_shell_with_an_idle_timeout_open() {
    keeps_an_idle_shell(support::ZSH_USER, "zester@ssh:~%").await;
}

/// Each of these leaves the shell where no keepalive may be typed, so its
/// idle timeout ends it.
async fn no_keepalive(setup: &str, typed: &str) {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut shell = keepalive_shell(&sshd, support::USER).await;
    shell.type_line(&format!("{setup}TMOUT=3"));
    shell.settle().await;
    shell.terminal.write(typed.as_bytes()).unwrap();
    shell.run(Duration::from_secs(8), |_, _| false).await;
    assert!(
        shell.exited.is_some(),
        "the shell timed out: {}",
        shell.text()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn idle_keepalive_waits_while_a_line_is_typed_but_not_run() {
    no_keepalive("", "echo half-typed").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn idle_keepalive_waits_on_the_alternate_screen() {
    no_keepalive(r"printf '\033[?1049h'; ", "").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn idle_keepalive_waits_at_a_line_that_asks_for_a_password() {
    no_keepalive("PS1='Password: '; ", "").await;
}
