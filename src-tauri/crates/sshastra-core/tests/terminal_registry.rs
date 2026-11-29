//! TerminalRegistry: open Terminals addressed by id, as the IPC layer uses them.

use std::sync::{Arc, Mutex};

use sshastra_core::terminal::{
    Result, Terminal, TerminalError, TerminalId, TerminalRegistry, TerminalSize,
};

#[derive(Default)]
struct Log(Mutex<Vec<String>>);

impl Log {
    fn push(&self, entry: String) {
        self.0.lock().unwrap().push(entry);
    }

    fn entries(&self) -> Vec<String> {
        self.0.lock().unwrap().clone()
    }
}

struct FakeTerminal(Arc<Log>);

impl Terminal for FakeTerminal {
    fn write(&mut self, data: &[u8]) -> Result<()> {
        self.0
            .push(format!("write {}", String::from_utf8_lossy(data)));
        Ok(())
    }
    fn resize(&mut self, size: TerminalSize) -> Result<()> {
        self.0.push(format!("resize {}x{}", size.cols, size.rows));
        Ok(())
    }
    fn close(&mut self) -> Result<()> {
        self.0.push("close".into());
        Ok(())
    }
}

#[test]
fn routes_input_and_resize_to_the_right_terminal() {
    let registry = TerminalRegistry::default();
    let (a_log, b_log) = (Arc::new(Log::default()), Arc::new(Log::default()));
    let a = registry.insert(Box::new(FakeTerminal(a_log.clone())));
    let b = registry.insert(Box::new(FakeTerminal(b_log.clone())));
    assert_ne!(a, b);

    registry.write(a, b"ls\r").unwrap();
    registry
        .resize(
            b,
            TerminalSize {
                cols: 100,
                rows: 30,
            },
        )
        .unwrap();

    assert_eq!(a_log.entries(), ["write ls\r"]);
    assert_eq!(b_log.entries(), ["resize 100x30"]);
}

#[test]
fn close_closes_the_terminal_and_forgets_it() {
    let registry = TerminalRegistry::default();
    let log = Arc::new(Log::default());
    let id = registry.insert(Box::new(FakeTerminal(log.clone())));

    registry.close(id).unwrap();

    assert_eq!(log.entries(), ["close"]);
    assert!(
        matches!(registry.write(id, b"x"), Err(TerminalError::NotFound(missing)) if missing == id)
    );
}

#[test]
fn counts_the_terminals_still_open() {
    let registry = TerminalRegistry::default();
    assert_eq!(registry.open_count(), 0);
    let first = registry.insert(Box::new(FakeTerminal(Arc::default())));
    registry.insert(Box::new(FakeTerminal(Arc::default())));
    assert_eq!(registry.open_count(), 2);
    registry.close(first).unwrap();
    assert_eq!(registry.open_count(), 1);
}

#[test]
fn ids_are_not_reused_after_close() {
    let registry = TerminalRegistry::default();
    let first = registry.insert(Box::new(FakeTerminal(Arc::default())));
    registry.close(first).unwrap();
    let second = registry.insert(Box::new(FakeTerminal(Arc::default())));
    assert_ne!(first, second);
}

#[test]
fn unknown_ids_are_reported() {
    let registry = TerminalRegistry::default();
    let id = TerminalId::from(42);
    assert!(matches!(
        registry.resize(id, TerminalSize { cols: 1, rows: 1 }),
        Err(TerminalError::NotFound(_))
    ));
    assert!(matches!(
        registry.close(id),
        Err(TerminalError::NotFound(_))
    ));
}

mod backpressure {
    use std::sync::mpsc::{self, Receiver};
    use std::sync::Arc;
    use std::thread;
    use std::time::Duration;

    use sshastra_core::terminal::{
        OutputFlow, Result, Terminal, TerminalEvent, TerminalOutput, TerminalRegistry, TerminalSize,
    };

    const SIZE: TerminalSize = TerminalSize { cols: 80, rows: 24 };
    const CHUNK: usize = 16 * 1024;
    const QUIET: Duration = Duration::from_millis(200);

    struct Shell;

    impl Terminal for Shell {
        fn write(&mut self, _data: &[u8]) -> Result<()> {
            Ok(())
        }
        fn resize(&mut self, _size: TerminalSize) -> Result<()> {
            Ok(())
        }
        fn close(&mut self) -> Result<()> {
            Ok(())
        }
    }

    /// Numbered lines, so loss or reordering shows in the comparison.
    fn numbered(lines: usize) -> Vec<u8> {
        (0..lines)
            .flat_map(|line| format!("{line:08}\n").into_bytes())
            .collect()
    }

    /// A Terminal reader: hands each chunk to the screen, then waits while
    /// the screen is too far behind.
    fn produce(
        output: &Arc<TerminalOutput>,
        data: Vec<u8>,
    ) -> (thread::JoinHandle<()>, Receiver<Vec<u8>>) {
        let (screen, received) = mpsc::channel();
        let mut sink = output.wrap(move |event| {
            if let TerminalEvent::Output(bytes) = event {
                let _ = screen.send(bytes);
            }
        });
        let flow = output.flow();
        let reader = thread::spawn(move || {
            for chunk in data.chunks(CHUNK) {
                sink(TerminalEvent::Output(chunk.to_vec()));
                flow.wait();
            }
        });
        (reader, received)
    }

    /// Everything that reaches the screen until the reader stops for `QUIET`.
    fn drain(received: &Receiver<Vec<u8>>) -> Vec<u8> {
        let mut screen = Vec::new();
        while let Ok(bytes) = received.recv_timeout(QUIET) {
            screen.extend(bytes);
        }
        screen
    }

    #[test]
    fn stops_reading_until_the_screen_acknowledges_and_loses_nothing() {
        let registry = TerminalRegistry::default();
        let output = Arc::new(TerminalOutput::new("Local", SIZE, None, |_, _| {}));
        let data = numbered(400_000);
        let (reader, received) = produce(&output, data.clone());
        let id = registry.insert_with_output(Box::new(Shell), output);

        let mut screen = drain(&received);
        assert!(screen.len() > OutputFlow::HIGH_WATER, "{}", screen.len());
        assert!(
            screen.len() <= OutputFlow::HIGH_WATER + CHUNK,
            "{}",
            screen.len()
        );
        assert!(!reader.is_finished());

        // Acknowledging only down to the low water mark resumes reading.
        let first_stop = screen.len();
        registry
            .acknowledge_output(id, first_stop - OutputFlow::LOW_WATER)
            .unwrap();
        screen.extend(drain(&received));
        assert!(screen.len() > first_stop);
        assert!(!reader.is_finished());

        // A screen that keeps up receives everything, in order.
        let mut acknowledged = first_stop - OutputFlow::LOW_WATER;
        while !reader.is_finished() || acknowledged < screen.len() {
            registry
                .acknowledge_output(id, screen.len() - acknowledged)
                .unwrap();
            acknowledged = screen.len();
            while let Ok(bytes) = received.recv_timeout(Duration::from_millis(50)) {
                screen.extend(bytes);
            }
        }
        reader.join().unwrap();
        assert!(screen == data, "output was lost or reordered");
    }

    #[test]
    fn closing_a_terminal_releases_a_waiting_reader() {
        let registry = TerminalRegistry::default();
        let output = Arc::new(TerminalOutput::new("Local", SIZE, None, |_, _| {}));
        let (reader, received) = produce(&output, numbered(400_000));
        let id = registry.insert_with_output(Box::new(Shell), output);
        drain(&received);
        assert!(!reader.is_finished());

        registry.close(id).unwrap();
        reader.join().unwrap();
    }

    #[test]
    fn a_moved_terminal_counts_only_what_its_new_screen_still_has_to_show() {
        let registry = TerminalRegistry::default();
        let output = Arc::new(TerminalOutput::new("Local", SIZE, None, |_, _| {}));
        let (reader, received) = produce(&output, numbered(400_000));
        let id = registry.insert_with_output(Box::new(Shell), output);
        assert!(drain(&received).len() > OutputFlow::HIGH_WATER);

        // The old Window never acknowledges what it was sent.
        registry.restart_output_flow(id, 0).unwrap();
        assert!(!drain(&received).is_empty());
        registry.close(id).unwrap();
        reader.join().unwrap();
    }
}

mod output_offsets {
    use std::sync::Arc;

    use sshastra_core::terminal::{
        ConnectionState, OutputBuffer, Result, Terminal, TerminalError, TerminalEvent, TerminalId,
        TerminalOutput, TerminalRegistry, TerminalSize,
    };

    const SIZE: TerminalSize = TerminalSize { cols: 80, rows: 24 };

    struct Shell;

    impl Terminal for Shell {
        fn write(&mut self, _data: &[u8]) -> Result<()> {
            Ok(())
        }
        fn resize(&mut self, _size: TerminalSize) -> Result<()> {
            Ok(())
        }
        fn close(&mut self) -> Result<()> {
            Ok(())
        }
    }

    fn open(
        output: TerminalOutput,
    ) -> (
        TerminalRegistry,
        TerminalId,
        impl FnMut(TerminalEvent) + Send,
    ) {
        let registry = TerminalRegistry::default();
        let output = Arc::new(output);
        let sink = output.wrap(|_| {});
        let id = registry.insert_with_output(Box::new(Shell), output);
        (registry, id, sink)
    }

    fn plain() -> TerminalOutput {
        TerminalOutput::new("Local", SIZE, None, |_, _| {})
    }

    #[test]
    fn offsets_start_at_zero_and_only_grow_with_output() {
        let (registry, id, mut sink) = open(plain());
        let start = registry.output_since(id, 0).unwrap();
        assert_eq!(
            (start.missing, start.bytes.as_slice(), start.end),
            (0, &b""[..], 0)
        );

        sink(TerminalEvent::Output(b"abc".to_vec()));
        sink(TerminalEvent::Cwd("/tmp".into()));
        sink(TerminalEvent::Output(b"defg".to_vec()));
        let all = registry.output_since(id, 0).unwrap();
        assert_eq!(
            (all.missing, all.bytes.as_slice(), all.end),
            (0, &b"abcdefg"[..], 7)
        );
        let tail = registry.output_since(id, 3).unwrap();
        assert_eq!(
            (tail.missing, tail.bytes.as_slice(), tail.end),
            (0, &b"defg"[..], 7)
        );

        // A reconnect keeps counting: the Terminal's offsets never restart.
        sink(TerminalEvent::Connection(ConnectionState::Connected));
        sink(TerminalEvent::Output(b"hi".to_vec()));
        let after = registry.output_since(id, 7).unwrap();
        assert_eq!(
            (after.missing, after.bytes.as_slice(), after.end),
            (0, &b"hi"[..], 9)
        );
    }

    #[test]
    fn a_range_already_dropped_is_reported_missing() {
        let (registry, id, mut sink) = open(plain().with_buffer(OutputBuffer::with_capacity(8)));
        sink(TerminalEvent::Output(b"01234".to_vec()));
        sink(TerminalEvent::Output(b"56789".to_vec()));

        let all = registry.output_since(id, 0).unwrap();
        assert_eq!(
            (all.missing, all.bytes.as_slice(), all.end),
            (2, &b"23456789"[..], 10)
        );
        let kept = registry.output_since(id, 4).unwrap();
        assert_eq!((kept.missing, kept.bytes.as_slice()), (0, &b"456789"[..]));

        // One chunk larger than the whole buffer keeps only its end.
        sink(TerminalEvent::Output(b"abcdefghij".to_vec()));
        let since = registry.output_since(id, 9).unwrap();
        assert_eq!(
            (since.missing, since.bytes.as_slice(), since.end),
            (3, &b"cdefghij"[..], 20)
        );
    }

    #[test]
    fn an_offset_the_terminal_has_not_reached_is_refused() {
        let (registry, id, mut sink) = open(plain());
        sink(TerminalEvent::Output(b"abc".to_vec()));
        assert!(matches!(
            registry.output_since(id, 4),
            Err(TerminalError::OffsetAhead { offset: 4, end: 3 })
        ));
        assert!(matches!(
            registry.output_since(TerminalId::from(99), 0),
            Err(TerminalError::NotFound(_))
        ));
    }
}
