//! Shell integration: lets a remote Terminal tell the app its shell's current
//! directory, so the File panel can follow `cd`.
//!
//! - [`injection`] is typed into a new bash, zsh or fish shell once it shows
//!   its first prompt (never written to the remote rc or config files). It
//!   adds a prompt hook that reports `$PWD` with OSC 7
//!   (`ESC ] 7 ; file://host/percent-encoded-path BEL`) before every prompt,
//!   and emits private OSC command and prompt markers. Other shells report
//!   that these markers are unsupported, and inside tmux or screen no shell
//!   sets the hook up. Nothing is typed at all into a login shell the
//!   [`LoginShell`] probe does not find usable, or one whose output left a
//!   full-screen program on ([`ShellScreen`]). fish's ready and prompt markers say
//!   it is fish ([`ShellSyntax`]), so lines the app types later use its
//!   syntax.
//!   The nonprinting `input` marker follows the primary prompt itself and is
//!   read by the terminal renderer to locate the editable command line.
//! - Each hook carries a [`MarkerCheck`], a random value new for every shell
//!   it is typed into, in a shell variable that is not exported. Its prompt,
//!   command start and command end markers print it; output that imitates
//!   them cannot. [`ShellOutput`] reports a command line as `trusted` only
//!   with the right value, ignores prompt and end markers without it, and
//!   takes the value out of every marker before the screen (and so logs,
//!   Recordings and saved screens) sees it.
//! - [`ShellOutput`] hides the shell's output from the injection to that
//!   marker (the echoed line, the repeated prompt) and finds the directory
//!   reports ([`CwdParser`]) and private markers. Terminal emulators ignore
//!   these OSC sequences.
//! - [`REPORT_CWD`] asks any POSIX-ish shell for one report, for shells the
//!   injection does not cover (the File panel's "sync" button).

use std::borrow::Cow;

use serde::{Deserialize, Serialize};

/// The random value a Terminal's hook prints in its markers (see the module
/// docs): 32 lowercase hex digits. Its `Debug` form never shows it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct MarkerCheck(String);

impl MarkerCheck {
    pub fn random() -> Self {
        Self(format!("{:032x}", uuid::Uuid::new_v4().as_u128()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for MarkerCheck {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("MarkerCheck(..)")
    }
}

impl TryFrom<String> for MarkerCheck {
    type Error = String;

    fn try_from(text: String) -> Result<Self, String> {
        if text.len() == 32 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            Ok(Self(text))
        } else {
            Err("invalid Shell integration check value".into())
        }
    }
}

impl From<MarkerCheck> for String {
    fn from(check: MarkerCheck) -> Self {
        check.0
    }
}

/// The shell variable holding the check value.
const CHECK_VARIABLE: &str = "__sshastra_check";

/// The line typed into a new remote shell when ShellIntegration is on, with
/// `check` for its markers. The leading space keeps it out of history where
/// the shell ignores such lines (bash's `ignorespace`, zsh's
/// `HIST_IGNORE_SPACE`, always in fish). One line, short enough for any
/// canonical-mode line buffer. Each supported shell has its own part, run
/// only by that shell; the last part prints whether one of them set the hook
/// up.
///
/// The whole line must parse in POSIX shells and in fish, which reads all of
/// it before running any: outside the quoted parts it uses only what both
/// read the same, and no part single-quoted for `eval` holds `\\` or `\'`
/// (fish's two escapes inside single quotes).
pub fn injection(check: &MarkerCheck) -> String {
    let check = check.as_str();
    [
        " [ -n \"$FISH_VERSION\" ] || eval '__sshastra_ready=unsupported ",
        CHECK_VARIABLE,
        "=",
        check,
        "; ",
        POSIX_MULTIPLEXER,
        "';",
        BASH_HOOK,
        ZSH_HOOK,
        " [ -n \"$FISH_VERSION\" ] && eval 'set -g __sshastra_ready unsupported; set -g ",
        CHECK_VARIABLE,
        " ",
        check,
        "; if [ -n \"$TMUX$STY\" ]; set -g __sshastra_ready multiplexer; else;",
        FISH_HOOK,
        " end';",
        " printf '\\033]6973;%s\\007' \"$__sshastra_ready\"\r",
    ]
    .concat()
}

/// Inside tmux or screen (whose shells keep running after the app leaves,
/// and whose screens the app cannot hide output on) no hook is set up; the
/// ready marker says why. Each shell's hook checks the same variables.
const POSIX_MULTIPLEXER: &str = "[ -z \"$TMUX$STY\" ] || __sshastra_ready=multiplexer";

// Bash PS0 expands after reading a command and immediately before executing it.
// Its assignment marks the pending exit status without replacing a DEBUG trap.
// The history entry supplies the full command, including compound commands. If
// Bash skipped the entry, never reuse the preceding command from history.
const BASH_HOOK: &str = concat!(
    " [ -n \"$BASH_VERSION\" ] && [ -z \"$TMUX$STY\" ] && eval '",
    "__sshastra_encode(){ local LC_ALL=C s=$1 o= c i;",
    " for ((i=0;i<${#s};i++)); do c=${s:i:1};",
    " case $c in [-/._~A-Za-z0-9]) o+=$c;; *) printf -v c %%%02X \"'\\''$c\"; o+=$c;; esac;",
    " done; printf %s \"$o\"; };",
    " __sshastra_command(){ local LC_ALL=C line;",
    " [[ -o history ]] && ((HISTCMD > __sshastra_history)) || return 0;",
    " line=$(HISTTIMEFORMAT= builtin history 1); line=${line#*[0-9][*\\ ] };",
    " if ((${#line}<=2700)); then __sshastra_encode \"$line\"; fi; };",
    " __sshastra_prompt(){ local rc=$?;",
    " if [[ -n ${__sshastra_running-} ]]; then printf \"\\e]6973;end;%s;%d\\a\" \"$__sshastra_check\" \"$rc\"; fi;",
    " unset __sshastra_running; __sshastra_history=$HISTCMD;",
    " printf \"\\e]7;file://%s%s\\a\" \"$HOSTNAME\" \"$(__sshastra_encode \"$PWD\")\";",
    " if [[ $__sshastra_ready == ready ]]; then printf \"\\e]6973;prompt;%s\\a\" \"$__sshastra_check\"; fi;",
    " return \"$rc\"; };",
    " __sshastra_input_prompt(){ local rc=$? marker='\\''\\[\\e]6973;input\\a\\]'\\'';",
    " if [[ $__sshastra_ready == ready && $PS1 != *\"$marker\" ]]; then PS1+=$marker; fi;",
    " return \"$rc\"; };",
    " if [[ $(declare -p PROMPT_COMMAND 2>/dev/null) == \"declare -a \"* ]]; then",
    " PROMPT_COMMAND=(__sshastra_prompt \"${PROMPT_COMMAND[@]}\" __sshastra_input_prompt);",
    " else PROMPT_COMMAND=\"__sshastra_prompt${PROMPT_COMMAND:+;$PROMPT_COMMAND}\"$'\\''\\n'\\''__sshastra_input_prompt; fi;",
    " if ((BASH_VERSINFO[0]>4 || (BASH_VERSINFO[0]==4 && BASH_VERSINFO[1]>=4))) && shopt -q promptvars; then",
    " PS0=\"${PS0-}\"'\\''\\e]6973;start;${__sshastra_running:=1};${__sshastra_check};$(__sshastra_command)\\a'\\'';",
    " __sshastra_ready=ready; fi';",
);

const ZSH_HOOK: &str = concat!(
    " [ -n \"$ZSH_VERSION\" ] && [ -z \"$TMUX$STY\" ] && eval '",
    "__sshastra_encode(){ emulate -L zsh; setopt extendedglob; local LC_ALL=C s=$1;",
    " printf %s \"${s//(#m)[^-\\/._~A-Za-z0-9]/%${(l:2::0:)$(([##16]#MATCH))}}\"; };",
    " __sshastra_preexec(){ local LC_ALL=C line=$1; __sshastra_running=1;",
    " printf \"\\e]6973;start;1;%s;\" \"$__sshastra_check\";",
    " if ((${#line}<=2700)); then __sshastra_encode \"$line\"; fi; printf \"\\a\"; };",
    " __sshastra_prompt(){ local rc=$?;",
    " if [[ -n ${__sshastra_running-} ]]; then printf \"\\e]6973;end;%s;%d\\a\" \"$__sshastra_check\" \"$rc\"; fi;",
    " unset __sshastra_running;",
    " printf \"\\e]7;file://%s%s\\a\" \"$HOST\" \"$(__sshastra_encode \"$PWD\")\";",
    " printf \"\\e]6973;prompt;%s\\a\" \"$__sshastra_check\";",
    " local marker=$'\\''%{\\e]6973;input\\a%}'\\'';",
    " if [[ ! -o promptpercent ]]; then PROMPT=${PROMPT%\"$marker\"};",
    " elif [[ $PROMPT != *\"$marker\" ]]; then PROMPT+=$marker; fi; };",
    " autoload -Uz add-zsh-hook;",
    " add-zsh-hook precmd __sshastra_prompt && add-zsh-hook preexec __sshastra_preexec",
    " && __sshastra_ready=ready';",
);

// fish runs its event handlers once per prompt and command, and passes the
// command line to `fish_preexec`. The prompt function is wrapped to append the
// `input` marker; a wrapper already there (a hook typed in again) is kept.
// `__sshastra_status` sets `$status` for the lines typed later
// ([`ShellSyntax::Fish`]). Runs inside the `eval` string and the `else`
// branch the injection opens.
const FISH_HOOK: &str = concat!(
    " function __sshastra_preexec --on-event fish_preexec; set -g __sshastra_running 1;",
    " set -l enc (string escape --style=url -- \"$argv[1]\"); test (string length -- \"$enc\") -le 8100; or set enc \"\";",
    " printf \"\\e]6973;start;1;%s;%s\\a\" $__sshastra_check \"$enc\"; end;",
    " function __sshastra_postexec --on-event fish_postexec; set -l rc $status;",
    " set -q __sshastra_running; and printf \"\\e]6973;end;%s;%d\\a\" $__sshastra_check $rc;",
    " set -e __sshastra_running; end;",
    " function __sshastra_prompt --on-event fish_prompt;",
    " printf \"\\e]7;file://%s%s\\a\" $hostname (string escape --style=url -- $PWD);",
    " printf \"\\e]6973;prompt;%s;fish\\a\" $__sshastra_check; end;",
    " functions -q __sshastra_fish_prompt; or functions -c fish_prompt __sshastra_fish_prompt;",
    " function fish_prompt; __sshastra_fish_prompt; printf \"\\e]6973;input\\a\"; end;",
    " function __sshastra_status; return $argv[1]; end;",
    " set -g __sshastra_ready \"ready;fish\";",
);

/// The OSC payloads printed when the injection finishes.
const READY: &[u8] = b"6973;ready";
const READY_FISH: &[u8] = b"6973;ready;fish";
const UNSUPPORTED: &[u8] = b"6973;unsupported";
const MULTIPLEXER: &[u8] = b"6973;multiplexer";

/// The syntax of the shell a hook runs in, for the lines the app types into
/// it later (a directory to change to, the post-login command).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum ShellSyntax {
    /// bash, zsh, and any shell not known to be fish.
    #[default]
    Posix,
    Fish,
}

/// Typed into the Terminal (visibly) to make the shell report its directory
/// once, when ShellIntegration is off or the shell is not bash, zsh or fish.
pub const REPORT_CWD: &str = " printf '\\033]7;file://%s%s\\007' \"$(hostname)\" \"$PWD\"\r";

/// What the login shell probe found out about a Host's login shell, before
/// anything is typed into a new shell.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoginShell {
    /// A shell that reads the hook line: bash, zsh, fish 3.0+, or another
    /// POSIX shell (which the hook tells it does not support).
    Usable,
    /// A restricted shell, which cannot change directory.
    Restricted,
    /// Not a shell the app can identify (a network device's command line,
    /// csh, fish before 3.0), or the Host ran no command.
    Unsupported,
}

impl LoginShell {
    /// Run with `Connection::exec`, so by the login shell itself. Every
    /// shell the hook supports reads it; fish before 3.0 cannot parse `&&`,
    /// csh stops at the unset variable, a restricted shell refuses `cd`.
    pub const PROBE: &'static str =
        "printf 'sshastra-shell;%s\\n' \"$FISH_VERSION\"; cd / && printf 'sshastra-free\\n'";

    /// Reads the probe's output (whatever else the login printed around it).
    pub fn from_probe(output: &[u8]) -> Self {
        let text = String::from_utf8_lossy(output);
        let mut lines = text.lines().map(|line| line.trim_end_matches('\r'));
        let Some(fish) = lines.find_map(|line| line.strip_prefix("sshastra-shell;")) else {
            return Self::Unsupported;
        };
        let major = fish
            .split('.')
            .next()
            .and_then(|major| major.parse::<u32>().ok());
        if !fish.is_empty() && major.is_none_or(|major| major < 3) {
            return Self::Unsupported;
        }
        if lines.any(|line| line == "sshastra-free") {
            Self::Usable
        } else {
            Self::Restricted
        }
    }
}

/// Follows a new shell's output for a full-screen program left on: a login
/// that starts tmux or screen (or a menu) switches to the alternate screen.
#[derive(Debug, Default)]
pub struct ShellScreen {
    alternate: bool,
    state: ScreenState,
}

#[derive(Debug, Default)]
enum ScreenState {
    #[default]
    Ground,
    Esc,
    /// Inside `CSI`: whether it is a private (`?`) one, its parameters so
    /// far, and whether anything else showed up in it.
    Csi {
        private: bool,
        params: Vec<u32>,
        other: bool,
    },
}

/// The private modes that switch to the alternate screen.
const ALTERNATE_SCREEN_MODES: [u32; 3] = [47, 1047, 1049];

impl ShellScreen {
    pub fn feed(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.state = match (std::mem::take(&mut self.state), b) {
                (_, ESC) => ScreenState::Esc,
                (ScreenState::Ground, _) => ScreenState::Ground,
                (ScreenState::Esc, b'[') => ScreenState::Csi {
                    private: false,
                    params: vec![0],
                    other: false,
                },
                (ScreenState::Esc, _) => ScreenState::Ground,
                (
                    ScreenState::Csi {
                        private,
                        mut params,
                        other,
                    },
                    b,
                ) => match b {
                    b'?' if params == [0] && !private => ScreenState::Csi {
                        private: true,
                        params,
                        other,
                    },
                    b'0'..=b'9' => {
                        if let Some(last) = params.last_mut() {
                            *last = last.saturating_mul(10).saturating_add(u32::from(b - b'0'));
                        }
                        ScreenState::Csi {
                            private,
                            params,
                            other,
                        }
                    }
                    b';' if params.len() < 16 => {
                        params.push(0);
                        ScreenState::Csi {
                            private,
                            params,
                            other,
                        }
                    }
                    0x40..=0x7e => {
                        if private && !other && matches!(b, b'h' | b'l') {
                            let alternate = params
                                .iter()
                                .any(|mode| ALTERNATE_SCREEN_MODES.contains(mode));
                            if alternate {
                                self.alternate = b == b'h';
                            }
                        }
                        ScreenState::Ground
                    }
                    _ => ScreenState::Csi {
                        private,
                        params,
                        other: true,
                    },
                },
            };
        }
    }

    /// Whether the output so far left the alternate screen on.
    pub fn full_screen(&self) -> bool {
        self.alternate
    }
}

use super::{ShellIntegrationEvent, ShellIntegrationStatus, TerminalCharset, TerminalEvent};

/// One remote shell's output on its way to the screen.
#[derive(Debug, Default)]
pub struct ShellOutput {
    parser: CwdParser,
    charset: TerminalCharset,
    integrated: bool,
    prompt_id: u64,
    /// Output held back since [`Self::hide_until_ready`]; `None` when shown.
    held: Option<Vec<u8>>,
    /// Waiting for the ready marker without hiding ([`Self::expect_ready`]).
    expecting: bool,
    /// The check value of the hook running in this shell; `None` when it is
    /// not known (a Durable Terminal whose hook an earlier run typed in),
    /// when markers are read but no command line is trusted.
    check: Option<MarkerCheck>,
    /// The start of a sequence that may be a marker, held back until it
    /// ends so its check value can be taken out.
    carry: Vec<u8>,
    /// The syntax of the shell the hook runs in, from its last ready or
    /// prompt marker.
    syntax: ShellSyntax,
    /// Hiding the reply to an idle keepalive's empty line
    /// ([`Self::hide_keepalive`]).
    keepalive: Option<KeepaliveReply>,
}

/// The output an idle keepalive's empty line brought so far.
#[derive(Debug, Default)]
struct KeepaliveReply {
    held: Vec<u8>,
    /// The hook's prompt marker came: its `input` marker ends the reply.
    prompt: bool,
}

/// What to show of a chunk of output, and the shell events it reported.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Shown {
    pub output: Vec<u8>,
    pub events: Vec<TerminalEvent>,
    /// Where in the chunk fed the ready (or unsupported) marker that ended
    /// the wait began: negative when it began in an earlier chunk.
    pub ready_at: Option<isize>,
}

impl ShellOutput {
    pub(crate) fn new(charset: TerminalCharset, prompt_id: u64) -> Self {
        Self {
            charset,
            prompt_id,
            ..Self::default()
        }
    }

    /// Starts reading a new hook: returns the [`injection`] line to type,
    /// with a new check value, and hides the output until its ready marker
    /// ([`Self::hide_until_ready`]).
    pub fn install_hook(&mut self) -> String {
        let check = MarkerCheck::random();
        let line = injection(&check);
        self.check = Some(check);
        self.hide_until_ready();
        line
    }

    /// The check value of a hook typed in before: a Durable Terminal's
    /// shell the app attaches to again.
    pub fn set_check(&mut self, check: Option<MarkerCheck>) {
        self.check = check;
    }

    pub fn check(&self) -> Option<&MarkerCheck> {
        self.check.as_ref()
    }

    /// Holds back all output until the hook's ready marker: the
    /// screen keeps the prompt the line was typed at, and the cursor goes
    /// back to its start so the next prompt replaces it.
    pub fn hide_until_ready(&mut self) {
        self.held = Some(Vec::new());
    }

    pub fn is_hiding(&self) -> bool {
        self.held.is_some()
    }

    /// Hides the shell's reply to an empty line typed at its idle prompt
    /// (idle keepalive): the newline and the repeated prompt, up to and
    /// including its `input` marker, with no events. The screen keeps the
    /// prompt it shows, where the cursor already is. A command starting
    /// instead shows everything; so does [`Self::end_keepalive`].
    pub fn hide_keepalive(&mut self) {
        self.keepalive = Some(KeepaliveReply::default());
    }

    pub fn is_keepalive_hiding(&self) -> bool {
        self.keepalive.is_some()
    }

    /// Stops hiding a keepalive's reply that never ended (the shell printed
    /// no prompt) and returns what was held back, check values masked.
    pub fn end_keepalive(&mut self) -> Vec<u8> {
        let mut held = self.keepalive.take().unwrap_or_default().held;
        mask_check(&mut held, self.check.as_ref());
        held
    }

    /// Whether the start of a possible marker waits for its end.
    pub fn is_holding_back(&self) -> bool {
        !self.carry.is_empty()
    }

    /// Takes the next ready (or unsupported) marker as the hook's, showing
    /// everything: for output replayed from the marker on, in a shell whose
    /// hook was typed in before (a Durable Terminal the app attaches to
    /// again after restarting).
    pub fn expect_ready(&mut self) {
        self.expecting = true;
    }

    /// Reads Shell integration markers from the next byte on: for output
    /// replayed right after a saved screen, in a shell whose hook is running.
    pub fn assume_integrated(&mut self) {
        self.integrated = true;
        self.expecting = false;
    }

    /// Whether Shell integration markers are being read.
    pub fn is_integrated(&self) -> bool {
        self.integrated
    }

    /// The syntax of the shell the hook runs in, as its markers last said.
    pub fn syntax(&self) -> ShellSyntax {
        self.syntax
    }

    /// Stops hiding without the marker (the shell never printed it) and
    /// returns what was held back, with any check value in it masked (the
    /// echoed hook names it).
    pub fn reveal(&mut self) -> Vec<u8> {
        let mut held = self.held.take().unwrap_or_default();
        held.append(&mut self.carry);
        mask_check(&mut held, self.check.as_ref());
        held
    }

    pub fn feed(&mut self, bytes: &[u8]) -> Shown {
        // Fast path: when idle in Ground state with no escape/C1 bytes, avoid per-byte scanning.
        if self.carry.is_empty()
            && self.held.is_none()
            && !self.expecting
            && self.keepalive.is_none()
            && self.parser.is_ground()
            && !bytes.iter().any(|&b| b == 0x1b || b == 0xc2)
        {
            return Shown {
                output: bytes.to_vec(),
                events: Vec::new(),
                ready_at: None,
            };
        }
        let carried = std::mem::take(&mut self.carry);
        // Indices into `input`: the held back start of a sequence, then `bytes`.
        let offset = carried.len();
        let input: Cow<[u8]> = if carried.is_empty() {
            Cow::Borrowed(bytes)
        } else {
            Cow::Owned([carried.as_slice(), bytes].concat())
        };
        let mut out = Vec::with_capacity(input.len());
        let mut copied = 0;
        let mut shown_from = None;
        let mut events = Vec::new();
        let mut ready_at = None;
        let mut ready_start = None;
        let awaiting_ready = self.held.is_some() || self.expecting;
        // Where the keepalive reply ended in `out`, or that a command started.
        let mut keepalive_end = None;
        let mut keepalive_broken: Option<Vec<u8>> = None;
        let Self {
            parser,
            charset,
            integrated,
            prompt_id,
            expecting,
            check,
            syntax,
            keepalive,
            ..
        } = self;
        parser.scan(bytes, |end, len, payload| {
            let at = offset + end;
            if let Some(reply) = keepalive.as_mut() {
                match keepalive_marker(payload, check.as_ref()) {
                    KeepaliveMarker::Prompt => {
                        reply.prompt = true;
                        return;
                    }
                    KeepaliveMarker::Input if reply.prompt => {
                        out.extend_from_slice(&input[copied..at]);
                        copied = at;
                        keepalive_end = Some(out.len());
                        *keepalive = None;
                        return;
                    }
                    // Something ran after all: everything is shown.
                    KeepaliveMarker::Start => {
                        keepalive_broken = keepalive.take().map(|reply| reply.held);
                    }
                    // Hidden with the rest of the reply.
                    KeepaliveMarker::Input | KeepaliveMarker::Other => return,
                }
            }
            if awaiting_ready && ready_at.is_none() {
                let status = match payload {
                    READY | READY_FISH => ShellIntegrationStatus::Available,
                    UNSUPPORTED => ShellIntegrationStatus::Unsupported,
                    MULTIPLEXER => ShellIntegrationStatus::Multiplexer,
                    _ => return,
                };
                if status == ShellIntegrationStatus::Available {
                    *syntax = syntax_of(payload == READY_FISH);
                }
                ready_at = Some(end);
                ready_start = Some(end as isize - len as isize);
                out.extend_from_slice(&input[copied..at]);
                copied = at;
                shown_from = Some(out.len());
                *expecting = false;
                *integrated = status == ShellIntegrationStatus::Available;
                events.push(TerminalEvent::ShellIntegration(
                    ShellIntegrationEvent::Availability { status },
                ));
                return;
            }
            if let Some(cwd) = cwd_from_osc(payload) {
                events.push(TerminalEvent::Cwd(cwd));
                return;
            }
            if !*integrated {
                return;
            }
            let Some((event, shown)) =
                read_marker(payload, *charset, prompt_id, check.as_ref(), syntax)
            else {
                return;
            };
            // Markers are held back whole, so all of one is in `input`.
            if let Some(start) = at.checked_sub(len).filter(|&start| start >= copied) {
                out.extend_from_slice(&input[copied..start]);
                if let Some(shown) = shown {
                    out.extend_from_slice(b"\x1b]");
                    out.extend_from_slice(&shown);
                    out.push(BEL);
                }
                copied = at;
            }
            events.extend(event.map(TerminalEvent::ShellIntegration));
        });
        let hold = self
            .parser
            .open_marker_len()
            .and_then(|len| input.len().checked_sub(len))
            .filter(|&from| from >= copied)
            .unwrap_or(input.len());
        out.extend_from_slice(&input[copied..hold]);
        self.carry = input[hold..].to_vec();
        // Never allow an overflowed or CAN/SUB-aborted `6973;` marker to leak the secret MarkerCheck.
        if self.check.is_some() && out.windows(5).any(|w| w == b"6973;") {
            mask_check(&mut out, self.check.as_ref());
        }
        if let Some(reply) = &mut self.keepalive {
            reply.held.append(&mut out);
        } else if let Some(end) = keepalive_end {
            out.drain(..end);
        } else if let Some(mut held) = keepalive_broken {
            held.append(&mut out);
            mask_check(&mut held, self.check.as_ref());
            out = held;
        }
        let output = match (&mut self.held, shown_from) {
            (None, _) => out,
            (Some(_), Some(from)) => {
                self.held = None;
                [b"\r\x1b[K", &out[from..]].concat()
            }
            (Some(held), None) => {
                held.extend_from_slice(&out);
                Vec::new()
            }
        };
        Shown {
            output,
            events,
            ready_at: ready_start,
        }
    }
}

/// A marker that matters while a keepalive's reply is hidden.
enum KeepaliveMarker {
    /// The hook's prompt marker (with the check value, when it is known).
    Prompt,
    /// The `input` marker after the prompt.
    Input,
    /// A command start: the line was not empty after all.
    Start,
    Other,
}

fn keepalive_marker(payload: &[u8], check: Option<&MarkerCheck>) -> KeepaliveMarker {
    let Some(marker) = payload.strip_prefix(b"6973;") else {
        return KeepaliveMarker::Other;
    };
    if marker == b"input" {
        return KeepaliveMarker::Input;
    }
    if marker.starts_with(b"start;") {
        return KeepaliveMarker::Start;
    }
    let Some(fields) = marker.strip_prefix(b"prompt;") else {
        return KeepaliveMarker::Other;
    };
    let given = fields.strip_suffix(b";fish").unwrap_or(fields);
    if check.is_none_or(|check| given == check.as_str().as_bytes()) {
        KeepaliveMarker::Prompt
    } else {
        KeepaliveMarker::Other
    }
}

/// Masks every check value in `bytes`: `check`, and whatever follows the
/// check variable's assignment (POSIX `name=value`, fish `name value`).
fn mask_check(bytes: &mut [u8], check: Option<&MarkerCheck>) {
    let mut masks = vec![];
    for assignment in [format!("{CHECK_VARIABLE}="), format!("{CHECK_VARIABLE} ")] {
        let mut from = 0;
        while let Some(found) = find(&bytes[from..], assignment.as_bytes()) {
            let value = from + found + assignment.len();
            let len = bytes[value..]
                .iter()
                .take(32)
                .take_while(|b| b.is_ascii_hexdigit())
                .count();
            masks.push(value..value + len);
            from = value + len;
        }
    }
    if let Some(check) = check {
        let check = check.as_str().as_bytes();
        let mut from = 0;
        while let Some(found) = find(&bytes[from..], check) {
            masks.push(from + found..from + found + check.len());
            from += found + check.len();
        }
    }
    for range in masks {
        bytes[range].fill(b'*');
    }
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

/// The longest OSC payload kept; longer ones are dropped.
const MAX_PAYLOAD: usize = 8192;

const ESC: u8 = 0x1b;
const BEL: u8 = 0x07;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
enum State {
    #[default]
    Ground,
    Esc,
    /// Inside `ESC ]`, collecting the payload.
    Osc,
    /// Saw ESC inside an OSC: `\` ends it, anything else aborts it.
    OscEsc,
}

/// Finds OSC 7 directory reports in a Terminal's output, which may arrive cut
/// at any byte. Keeps only the unfinished sequence between calls.
#[derive(Debug, Default)]
pub struct CwdParser {
    state: State,
    payload: Vec<u8>,
    overflow: bool,
    /// The length of the sequence being read, from its ESC.
    len: usize,
}

impl CwdParser {
    fn is_ground(&self) -> bool {
        self.state == State::Ground
    }

    /// Scans the next chunk of output; returns the directories reported in
    /// it, in order.
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<String> {
        let mut found = Vec::new();
        self.scan(bytes, |_, _, payload| found.extend(cwd_from_osc(payload)));
        found
    }

    /// The length of the unfinished sequence the output so far ends in, if
    /// it may still be a Shell integration marker.
    fn open_marker_len(&self) -> Option<usize> {
        const MARKER: &[u8] = b"6973;";
        let may_be_marker = |payload: &[u8]| {
            !self.overflow && (payload.starts_with(MARKER) || MARKER.starts_with(payload))
        };
        match self.state {
            State::Ground => None,
            State::Esc => Some(self.len),
            State::Osc | State::OscEsc => may_be_marker(&self.payload).then_some(self.len),
        }
    }

    /// Calls `on_osc(end, len, payload)` for every OSC sequence that ends in
    /// `bytes`, `end` being the index just past it and `len` its length
    /// (which may reach back into earlier chunks).
    fn scan(&mut self, bytes: &[u8], mut on_osc: impl FnMut(usize, usize, &[u8])) {
        for (i, &b) in bytes.iter().enumerate() {
            self.len = match (self.state, b) {
                (State::Ground | State::Esc | State::OscEsc, ESC) => 1,
                (State::Esc | State::OscEsc, b']') => 2,
                _ => self.len.saturating_add(1),
            };
            self.state = match (self.state, b) {
                (State::Ground, ESC) => State::Esc,
                (State::Ground, _) => State::Ground,
                // After an unterminated OSC, `ESC ]` starts a new one.
                (State::Esc | State::OscEsc, b']') => {
                    self.payload.clear();
                    self.overflow = false;
                    State::Osc
                }
                (State::Esc | State::OscEsc, ESC) => State::Esc,
                (State::Osc, BEL) | (State::OscEsc, b'\\') => {
                    if !self.overflow {
                        on_osc(i + 1, self.len, &self.payload);
                    }
                    self.payload.clear();
                    State::Ground
                }
                (State::Esc | State::OscEsc, _) => State::Ground,
                (State::Osc, ESC) => State::OscEsc,
                // CAN and SUB cancel the sequence.
                (State::Osc, 0x18 | 0x1a) => State::Ground,
                (State::Osc, _) => {
                    if self.payload.len() < MAX_PAYLOAD {
                        self.payload.push(b);
                    } else {
                        self.overflow = true;
                    }
                    State::Osc
                }
            };
        }
    }
}

/// A Shell integration marker the hook prints: its event, if it counts, and
/// the payload the screen gets instead (`None`: none at all). `None` for a
/// payload that is not one of these markers, which stays as it is.
///
/// With `check` known, a command line is trusted only with that check
/// value, and prompt and end markers without it are dropped; without it,
/// markers are read but no command line is trusted. A prompt marker that
/// counts sets `syntax`: fish's ends in `;fish`.
fn read_marker(
    payload: &[u8],
    charset: TerminalCharset,
    prompt_id: &mut u64,
    check: Option<&MarkerCheck>,
    syntax: &mut ShellSyntax,
) -> Option<(Option<ShellIntegrationEvent>, Option<Vec<u8>>)> {
    let marker = payload.strip_prefix(b"6973;")?;
    let verified =
        |given: Option<&[u8]>| check.is_some_and(|c| given == Some(c.as_str().as_bytes()));
    let counts = |given: Option<&[u8]>| check.is_none() || verified(given);
    if marker == b"prompt" || marker.starts_with(b"prompt;") {
        let fields = marker.strip_prefix(b"prompt;");
        let fish = fields.and_then(|fields| fields.strip_suffix(b";fish"));
        if !counts(fish.or(fields)) {
            return Some((None, None));
        }
        *syntax = syntax_of(fish.is_some());
        *prompt_id += 1;
        let event = ShellIntegrationEvent::PromptStart {
            prompt_id: *prompt_id,
        };
        return Some((Some(event), Some(b"6973;prompt".to_vec())));
    }
    if let Some(rest) = marker.strip_prefix(b"start;1;") {
        let (given, command) = split_check(rest);
        let command_line =
            (!command.is_empty()).then(|| charset.decode_command(&percent_decode(command)));
        let event = ShellIntegrationEvent::CommandStart {
            command_line,
            trusted: verified(given),
        };
        return Some((Some(event), Some([b"6973;start;1;", command].concat())));
    }
    let (given, code) = split_check(marker.strip_prefix(b"end;")?);
    if !counts(given) {
        return Some((None, None));
    }
    let exit_code = std::str::from_utf8(code)
        .ok()
        .and_then(|code| code.parse().ok());
    let event = exit_code.map(|exit_code| ShellIntegrationEvent::CommandEnd { exit_code });
    Some((event, Some([b"6973;end;", code].concat())))
}

fn syntax_of(fish: bool) -> ShellSyntax {
    if fish {
        ShellSyntax::Fish
    } else {
        ShellSyntax::Posix
    }
}

/// A marker's `<check>;<rest>`; the check value is missing when there is no
/// `;` (the encoded command line and the exit code never hold one).
fn split_check(fields: &[u8]) -> (Option<&[u8]>, &[u8]) {
    match fields.iter().position(|&b| b == b';') {
        Some(at) => (Some(&fields[..at]), &fields[at + 1..]),
        None => (None, fields),
    }
}

/// The directory in an OSC payload `7;file://host/path`, if it is one.
fn cwd_from_osc(payload: &[u8]) -> Option<String> {
    let url = payload.strip_prefix(b"7;")?.strip_prefix(b"file://")?;
    let path = &url[url.iter().position(|&b| b == b'/')?..];
    Some(String::from_utf8_lossy(&percent_decode(path)).into_owned())
}

fn percent_decode(input: &[u8]) -> Vec<u8> {
    let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    let mut out = Vec::with_capacity(input.len());
    let mut i = 0;
    while i < input.len() {
        if input[i] == b'%' && i + 2 < input.len() {
            if let (Some(hi), Some(lo)) = (hex(input[i + 1]), hex(input[i + 2])) {
                out.push(hi << 4 | lo);
                i += 3;
                continue;
            }
        }
        out.push(input[i]);
        i += 1;
    }
    out
}
