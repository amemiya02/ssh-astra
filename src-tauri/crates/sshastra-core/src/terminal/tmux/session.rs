//! Which tmux session a tmux view shows, as tmux reported it, and the shell
//! line that attaches to that very session again after the Connection
//! dropped or the app restarted.

use serde::{Deserialize, Serialize};

use super::SessionId;

/// A tmux session as tmux reported it: enough to reach its server again and
/// to tell it from another session with the same id (a restarted tmux server
/// numbers its sessions from `$0` again).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TmuxSession {
    /// The tmux server's socket (`#{socket_path}`).
    pub socket: String,
    /// The tmux server's process id (`#{pid}`).
    pub server: u32,
    pub session: SessionId,
    /// When the session was created (`#{session_created}`, Unix seconds).
    pub created: u64,
}

/// Longest socket path typed into a shell.
const MAX_SOCKET: usize = 1024;

impl TmuxSession {
    /// The command that asks tmux, in control mode, which session it shows.
    pub const QUERY: &'static str =
        "display-message -p '#{pid} #{session_id} #{session_created} #{socket_path}'";

    /// Reads the reply to [`Self::QUERY`].
    pub fn parse(line: &str) -> Option<Self> {
        let mut words = line.splitn(4, ' ');
        let server = words.next()?.parse().ok()?;
        let session = SessionId(words.next()?.strip_prefix('$')?.parse().ok()?);
        let created = words.next()?.parse().ok()?;
        let socket = words.next()?.to_owned();
        (!socket.is_empty()).then_some(Self {
            socket,
            server,
            session,
            created,
        })
    }

    /// The shell command line (without its newline) that attaches to this
    /// session in control mode only if it is still the same session: tmux
    /// checks the server's process id, the session id and its creation time
    /// before attaching, and otherwise starts control mode and leaves it at
    /// once. `None` when the socket path cannot be typed safely.
    ///
    /// Every word is single-quoted, which bash, zsh, sh and fish read alike
    /// as long as no `'` or `\` is inside; the attach command is quoted again
    /// for tmux, with its `$` escaped, since tmux parses it once more.
    pub fn attach_line(&self) -> Option<String> {
        let socket = &self.socket;
        if socket.len() > MAX_SOCKET
            || socket
                .chars()
                .any(|c| c == '\'' || c == '\\' || c.is_control())
        {
            return None;
        }
        let Self {
            server,
            session: SessionId(session),
            created,
            ..
        } = self;
        Some(format!(
            "tmux -S '{socket}' -CC if-shell -F -t '${session}' \
             '#{{&&:#{{==:#{{pid}},{server}}},#{{&&:#{{==:#{{session_id}},${session}}},#{{==:#{{session_created}},{created}}}}}}}' \
             'attach-session -t \"\\${session}\"'"
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session() -> TmuxSession {
        TmuxSession {
            socket: "/tmp/tmux-1000/my work".into(),
            server: 4242,
            session: SessionId(3),
            created: 1_795_904_516,
        }
    }

    #[test]
    fn reads_what_tmux_says_about_its_session() {
        assert_eq!(
            TmuxSession::parse("4242 $3 1795904516 /tmp/tmux-1000/my work"),
            Some(session())
        );
        assert_eq!(TmuxSession::parse("4242 3 1795904516 /tmp/s"), None);
        assert_eq!(TmuxSession::parse("4242 $3 1795904516 "), None);
        assert_eq!(TmuxSession::parse("no"), None);
    }

    #[test]
    fn attaches_only_to_the_same_session_of_the_same_server() {
        assert_eq!(
            session().attach_line().unwrap(),
            "tmux -S '/tmp/tmux-1000/my work' -CC if-shell -F -t '$3' \
             '#{&&:#{==:#{pid},4242},#{&&:#{==:#{session_id},$3},#{==:#{session_created},1795904516}}}' \
             'attach-session -t \"\\$3\"'"
        );
    }

    #[test]
    fn a_socket_path_that_cannot_be_typed_safely_gives_no_line() {
        for socket in ["/tmp/it's", "/tmp/a\\b", "/tmp/a\nb", "/tmp/\x1b[0m"] {
            let session = TmuxSession {
                socket: socket.into(),
                ..session()
            };
            assert_eq!(session.attach_line(), None, "{socket:?}");
        }
    }
}
