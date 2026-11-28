//! The app's side of tmux control mode in one Terminal: who waits for the
//! reply to each command this client sent (tmux answers them in order), the
//! session tmux view shows, pane history fetches, and attaching to that
//! session again in a new shell after the Connection dropped or the app
//! restarted. Pure: the Terminal writes the lines it is given and passes on
//! the events.

use std::collections::{HashMap, VecDeque};

use tokio::sync::oneshot;

use super::history::{self, PaneState, Step};
use super::{ControlEvent, Notification, PaneId, TmuxEvent, TmuxLeft, TmuxReply, TmuxSession};

/// Who waits for the next reply.
enum Waiter {
    /// A command from the app.
    App(oneshot::Sender<TmuxReply>),
    /// [`TmuxSession::QUERY`].
    Session,
    History(PaneId, Step),
}

/// A pane history fetch under way.
struct Fetch {
    state: Option<PaneState>,
    capture: Option<Vec<String>>,
    saved: Vec<String>,
    reply: oneshot::Sender<TmuxReply>,
}

enum Resume {
    Idle,
    /// The attach line was typed; control mode has not started.
    /// `watch_commands`: Shell integration tells when the typed command
    /// ends (nothing else was typed with it); `started` once it began.
    Typed {
        session: TmuxSession,
        watch_commands: bool,
        started: bool,
    },
    /// Control mode started; it is the session asked for once tmux says
    /// which session it attached. Until then nothing is passed on: when the
    /// check fails, tmux leaves control mode at once.
    Attaching {
        session: TmuxSession,
        held: Vec<TmuxEvent>,
    },
}

/// What to do after one event: events to pass on, then whether to ask
/// which session tmux view shows ([`TmuxClient::asked_session`]).
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Handled {
    pub events: Vec<TmuxEvent>,
    pub ask_session: bool,
}

/// Starting a new shell where tmux view should come back.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ResumeStart {
    /// Type this line (without its newline).
    Type(String),
    /// It cannot come back; pass this on.
    Failed(TmuxEvent),
}

pub(crate) struct TmuxClient {
    waiting: VecDeque<Waiter>,
    fetches: HashMap<PaneId, Fetch>,
    /// The session tmux view shows, once tmux said which.
    session: Option<TmuxSession>,
    /// The session to attach to again in the next new shell.
    wanted: Option<TmuxSession>,
    resume: Resume,
}

impl TmuxClient {
    /// `resume`: the session a restarted app's tmux view showed.
    pub(crate) fn new(resume: Option<TmuxSession>) -> Self {
        Self {
            waiting: VecDeque::new(),
            fetches: HashMap::new(),
            session: None,
            wanted: resume,
            resume: Resume::Idle,
        }
    }

    /// [`TmuxSession::QUERY`] was written (after [`Handled::ask_session`]).
    pub(crate) fn asked_session(&mut self) {
        self.waiting.push_back(Waiter::Session);
    }

    /// A command from the app was written; `reply` gets its answer.
    pub(crate) fn sent(&mut self, reply: oneshot::Sender<TmuxReply>) {
        self.waiting.push_back(Waiter::App(reply));
    }

    /// The lines that fetch `pane`'s history (see [`history`]), to write at
    /// once; `reply` gets an `ok` reply once [`TmuxEvent::History`] for it
    /// was passed on, or an error one. `None` while it is fetched already.
    pub(crate) fn fetch_history(
        &mut self,
        pane: PaneId,
        reply: oneshot::Sender<TmuxReply>,
    ) -> Option<Vec<String>> {
        if self.fetches.contains_key(&pane) {
            let _ = reply.send(TmuxReply {
                ok: false,
                lines: vec!["already fetching".into()],
            });
            return None;
        }
        self.fetches.insert(
            pane,
            Fetch {
                state: None,
                capture: None,
                saved: Vec::new(),
                reply,
            },
        );
        Some(
            history::commands(pane)
                .into_iter()
                .map(|(step, line)| {
                    self.waiting.push_back(Waiter::History(pane, step));
                    line
                })
                .collect(),
        )
    }

    /// Whether a new shell should attach to tmux again.
    pub(crate) fn wants_resume(&self) -> bool {
        self.wanted.is_some()
    }

    /// A new shell is ready for input: what to type to attach again, if
    /// tmux view should come back.
    pub(crate) fn start_resume(&mut self, watch_commands: bool) -> Option<ResumeStart> {
        let session = self.wanted.take()?;
        Some(match session.attach_line() {
            Some(line) => {
                self.resume = Resume::Typed {
                    session,
                    watch_commands,
                    started: false,
                };
                ResumeStart::Type(line)
            }
            None => {
                self.session = None;
                ResumeStart::Failed(TmuxEvent::NotResumed)
            }
        })
    }

    /// Between typing the attach line and tmux view coming back: input to
    /// the Terminal could reach tmux as commands, so none is sent.
    pub(crate) fn is_resuming(&self) -> bool {
        !matches!(self.resume, Resume::Idle)
    }

    /// Shell integration: a command started.
    pub(crate) fn command_started(&mut self) {
        if let Resume::Typed {
            watch_commands: true,
            started,
            ..
        } = &mut self.resume
        {
            *started = true;
        }
    }

    /// Shell integration: a command ended. The attach line ended without
    /// control mode (no tmux server, no tmux).
    pub(crate) fn command_ended(&mut self) -> Option<TmuxEvent> {
        match self.resume {
            Resume::Typed { started: true, .. } => self.not_resumed(),
            _ => None,
        }
    }

    /// Control mode did not start in time after the attach line.
    pub(crate) fn resume_timed_out(&mut self) -> Option<TmuxEvent> {
        match self.resume {
            Resume::Typed { .. } => self.not_resumed(),
            _ => None,
        }
    }

    fn not_resumed(&mut self) -> Option<TmuxEvent> {
        self.resume = Resume::Idle;
        self.session = None;
        self.wanted = None;
        Some(TmuxEvent::NotResumed)
    }

    /// Handles one event of the tmux view stage. `can_ask`: whether this
    /// client may send commands of its own now (not while output from
    /// before a restart is replayed, whose replies are not to them).
    pub(crate) fn event(&mut self, event: TmuxEvent, can_ask: bool) -> Handled {
        let mut handled = Handled::default();
        match event {
            TmuxEvent::Entered => {
                if let Resume::Typed { session, .. } =
                    std::mem::replace(&mut self.resume, Resume::Idle)
                {
                    self.resume = Resume::Attaching {
                        session,
                        held: vec![TmuxEvent::Entered],
                    };
                } else {
                    handled.events.push(TmuxEvent::Entered);
                }
            }
            TmuxEvent::Left(left) => {
                self.waiting.clear();
                self.fetches.clear();
                if let Resume::Attaching { .. } = self.resume {
                    // tmux found no such session, or another one.
                    handled.events.extend(self.not_resumed());
                    return handled;
                }
                if matches!(left, TmuxLeft::Exited { .. }) {
                    self.session = None;
                    self.wanted = None;
                }
                handled.events.push(TmuxEvent::Left(left));
            }
            TmuxEvent::Control(ControlEvent::Reply {
                number,
                ok,
                from_this_client: true,
                lines,
            }) => match self.waiting.pop_front() {
                Some(Waiter::App(reply)) => {
                    let _ = reply.send(TmuxReply {
                        ok,
                        lines: lines.clone(),
                    });
                    handled.events.push(TmuxEvent::Control(ControlEvent::Reply {
                        number,
                        ok,
                        from_this_client: true,
                        lines,
                    }));
                }
                Some(Waiter::Session) => {
                    let session = lines.first().and_then(|line| TmuxSession::parse(line));
                    if let Some(session) = session.filter(|_| ok) {
                        if self.session.as_ref() != Some(&session) {
                            self.session = Some(session.clone());
                            handled.events.push(TmuxEvent::Session(session));
                        }
                    }
                }
                Some(Waiter::History(pane, step)) => {
                    handled
                        .events
                        .extend(self.history_reply(pane, step, ok, lines));
                }
                None => handled.events.push(TmuxEvent::Control(ControlEvent::Reply {
                    number,
                    ok,
                    from_this_client: true,
                    lines,
                })),
            },
            // In the history being fetched.
            TmuxEvent::Control(ControlEvent::Output { pane, .. })
                if self.fetches.contains_key(&pane) => {}
            TmuxEvent::Control(ControlEvent::Notification(Notification::SessionChanged {
                ..
            })) => {
                if let Resume::Attaching { session, held } =
                    std::mem::replace(&mut self.resume, Resume::Idle)
                {
                    self.session = Some(session);
                    handled.events = held;
                }
                handled.events.push(event);
                handled.ask_session = can_ask;
            }
            event => handled.events.push(event),
        }
        if let Resume::Attaching { held, .. } = &mut self.resume {
            held.append(&mut handled.events);
        }
        handled
    }

    fn history_reply(
        &mut self,
        pane: PaneId,
        step: Step,
        ok: bool,
        lines: Vec<String>,
    ) -> Option<TmuxEvent> {
        let fetch = self.fetches.get_mut(&pane)?;
        match step {
            Step::Pause => {}
            Step::State => {
                fetch.state = lines
                    .first()
                    .filter(|_| ok)
                    .and_then(|line| PaneState::parse(line));
            }
            Step::Capture => fetch.capture = ok.then_some(lines),
            Step::Saved => fetch.saved = if ok { lines } else { Vec::new() },
            Step::Continue => {
                let fetch = self.fetches.remove(&pane)?;
                let (Some(state), Some(capture)) = (fetch.state, fetch.capture) else {
                    let _ = fetch.reply.send(TmuxReply {
                        ok: false,
                        lines: vec!["tmux did not give the pane's history".into()],
                    });
                    return None;
                };
                let data = history::draw(&state, &capture, &fetch.saved);
                let _ = fetch.reply.send(TmuxReply {
                    ok: true,
                    lines: Vec::new(),
                });
                return Some(TmuxEvent::History { pane, data });
            }
        }
        None
    }

    /// The Connection dropped; `left` is the tmux view stage's (leaving tmux
    /// view, unless the same shell goes on). Returns what to pass on. A new
    /// shell attaches to the session again.
    pub(crate) fn connection_lost(&mut self, left: Option<TmuxEvent>) -> Vec<TmuxEvent> {
        match std::mem::replace(&mut self.resume, Resume::Idle) {
            // Never shown as tmux view: try again in the next shell.
            Resume::Typed { session, .. } | Resume::Attaching { session, .. } => {
                self.waiting.clear();
                self.fetches.clear();
                self.wanted = Some(session);
                Vec::new()
            }
            Resume::Idle => {
                let Some(left) = left else {
                    return Vec::new();
                };
                self.waiting.clear();
                self.fetches.clear();
                if self.session.is_some() {
                    self.wanted = self.session.clone();
                }
                vec![left]
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::terminal::tmux::SessionId;

    fn session() -> TmuxSession {
        TmuxSession {
            socket: "/tmp/tmux-1000/default".into(),
            server: 42,
            session: SessionId(3),
            created: 1_700_000_000,
        }
    }

    fn reply(ok: bool, lines: &[&str]) -> TmuxEvent {
        TmuxEvent::Control(ControlEvent::Reply {
            number: 1,
            ok,
            from_this_client: true,
            lines: lines.iter().map(|&line| line.to_owned()).collect(),
        })
    }

    fn output(pane: u32, data: &[u8]) -> TmuxEvent {
        TmuxEvent::Control(ControlEvent::Output {
            pane: PaneId(pane),
            data: data.to_vec(),
        })
    }

    fn session_changed() -> TmuxEvent {
        TmuxEvent::Control(ControlEvent::Notification(Notification::SessionChanged {
            session: SessionId(3),
            name: "work".into(),
        }))
    }

    /// Feeds events, writing the session query when asked, and collects
    /// what is passed on.
    fn feed(client: &mut TmuxClient, events: Vec<TmuxEvent>) -> Vec<TmuxEvent> {
        let mut passed = Vec::new();
        for event in events {
            let handled = client.event(event, true);
            passed.extend(handled.events);
            if handled.ask_session {
                client.asked_session();
            }
        }
        passed
    }

    #[test]
    fn the_app_gets_the_reply_to_its_command_and_the_session_is_asked_for() {
        let mut client = TmuxClient::new(None);
        assert_eq!(
            client.event(TmuxEvent::Entered, true).events,
            [TmuxEvent::Entered]
        );
        let asked = client.event(session_changed(), true);
        assert!(asked.ask_session);
        client.asked_session();

        let (tx, mut rx) = oneshot::channel();
        client.sent(tx);
        let passed = feed(
            &mut client,
            vec![
                reply(true, &["42 $3 1700000000 /tmp/tmux-1000/default"]),
                reply(true, &["@1"]),
            ],
        );

        assert_eq!(
            passed,
            [TmuxEvent::Session(session()), reply(true, &["@1"])]
        );
        assert_eq!(rx.try_recv().unwrap().lines, ["@1"]);
    }

    #[test]
    fn a_fetched_pane_shows_its_history_and_nothing_of_the_output_it_holds() {
        let mut client = TmuxClient::new(None);
        let (tx, mut rx) = oneshot::channel();
        let lines = client.fetch_history(PaneId(1), tx).unwrap();
        assert_eq!(lines.len(), 5);
        assert!(lines[0].contains("%1:pause") && lines[4].contains("%1:continue"));

        let passed = feed(
            &mut client,
            vec![
                // Sent before tmux ran the fetch: in the capture already.
                output(1, b"in history"),
                output(2, b"other pane"),
                reply(true, &[]),
                reply(true, &["0 2 1 2 1 0"]),
                reply(true, &["old", "$ ls", "$ "]),
                reply(true, &[""]),
                reply(true, &[]),
                output(1, b"new"),
            ],
        );

        assert_eq!(
            passed,
            [
                output(2, b"other pane"),
                TmuxEvent::History {
                    pane: PaneId(1),
                    data: b"\x1bcold\r\n$ ls\r\n$ \x1b[0m\x1b[2;3H".to_vec()
                },
                output(1, b"new"),
            ]
        );
        assert!(rx.try_recv().unwrap().ok);
    }

    #[test]
    fn a_pane_tmux_cannot_capture_gets_no_history() {
        let mut client = TmuxClient::new(None);
        let (tx, mut rx) = oneshot::channel();
        client.fetch_history(PaneId(9), tx).unwrap();
        let passed = feed(
            &mut client,
            vec![
                reply(false, &["can't find pane: %9"]),
                reply(false, &[]),
                reply(false, &[]),
                reply(false, &[]),
                reply(false, &[]),
                output(9, b"x"),
            ],
        );
        assert_eq!(passed, [output(9, b"x")]);
        assert!(!rx.try_recv().unwrap().ok);
    }

    #[test]
    fn after_a_drop_the_new_shell_attaches_to_the_same_session_again() {
        let mut client = TmuxClient::new(None);
        feed(&mut client, vec![TmuxEvent::Entered, session_changed()]);
        feed(
            &mut client,
            vec![reply(true, &["42 $3 1700000000 /tmp/tmux-1000/default"])],
        );

        let left = TmuxEvent::Left(TmuxLeft::ConnectionLost);
        assert_eq!(client.connection_lost(Some(left.clone())), [left]);
        assert!(client.wants_resume());
        let Some(ResumeStart::Type(line)) = client.start_resume(true) else {
            panic!("no attach line");
        };
        assert_eq!(Some(line), session().attach_line());
        assert!(client.is_resuming());

        // Shown once tmux attached to the session.
        let held = feed(
            &mut client,
            vec![
                TmuxEvent::Entered,
                TmuxEvent::Control(ControlEvent::Reply {
                    number: 1,
                    ok: true,
                    from_this_client: false,
                    lines: Vec::new(),
                }),
            ],
        );
        assert_eq!(held, []);
        let shown = feed(&mut client, vec![session_changed()]);
        assert_eq!(shown[0], TmuxEvent::Entered);
        assert_eq!(shown.last(), Some(&session_changed()));
        assert!(!client.is_resuming());
    }

    #[test]
    fn another_or_no_session_leaves_the_shell_as_it_is_and_says_so() {
        let mut client = TmuxClient::new(Some(session()));
        assert!(matches!(
            client.start_resume(true),
            Some(ResumeStart::Type(_))
        ));
        // tmux checked the session, found another, and left control mode.
        let passed = feed(
            &mut client,
            vec![
                TmuxEvent::Entered,
                TmuxEvent::Left(TmuxLeft::Exited { message: None }),
            ],
        );
        assert_eq!(passed, [TmuxEvent::NotResumed]);
        assert!(!client.wants_resume() && !client.is_resuming());
    }

    #[test]
    fn an_attach_line_that_ends_without_control_mode_did_not_resume() {
        let mut client = TmuxClient::new(Some(session()));
        client.start_resume(true);
        assert_eq!(client.command_ended(), None);
        client.command_started();
        assert_eq!(client.command_ended(), Some(TmuxEvent::NotResumed));

        // Without Shell integration only time tells.
        let mut client = TmuxClient::new(Some(session()));
        client.start_resume(false);
        client.command_started();
        assert_eq!(client.command_ended(), None);
        assert_eq!(client.resume_timed_out(), Some(TmuxEvent::NotResumed));
        assert_eq!(client.resume_timed_out(), None);
    }

    #[test]
    fn leaving_tmux_on_purpose_forgets_the_session() {
        let mut client = TmuxClient::new(None);
        feed(&mut client, vec![TmuxEvent::Entered, session_changed()]);
        feed(
            &mut client,
            vec![
                reply(true, &["42 $3 1700000000 /tmp/tmux-1000/default"]),
                TmuxEvent::Left(TmuxLeft::Exited { message: None }),
            ],
        );
        let left = TmuxEvent::Left(TmuxLeft::ConnectionLost);
        client.connection_lost(Some(left));
        assert!(!client.wants_resume());
    }

    #[test]
    fn a_drop_while_attaching_again_tries_again_in_the_next_shell() {
        let mut client = TmuxClient::new(Some(session()));
        client.start_resume(true);
        feed(&mut client, vec![TmuxEvent::Entered]);
        let left = TmuxEvent::Left(TmuxLeft::ConnectionLost);
        assert_eq!(client.connection_lost(Some(left)), []);
        assert!(client.wants_resume());
    }
}
