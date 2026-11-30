use chrono::{DateTime, FixedOffset, TimeZone};

use sshastra_core::terminal::{log_file_name, LogNameContext, DEFAULT_LOG_NAME_TEMPLATE};

fn at(text: &str) -> DateTime<FixedOffset> {
    DateTime::parse_from_rfc3339(text).unwrap()
}

fn context<'a>(host: &'a str, address: Option<&'a str>, seq: u32) -> LogNameContext<'a> {
    LogNameContext {
        host,
        address,
        time: at("2026-11-29T09:05:07+08:00"),
        seq,
    }
}

#[test]
fn fills_in_the_host_address_date_time_and_sequence_number() {
    assert_eq!(
        log_file_name(
            "{host}_{address}_{date}_{time}_{seq}",
            &context("web-01", Some("203.0.113.7"), 3)
        ),
        "web-01_203.0.113.7_2026-11-29_090507_3"
    );
    assert_eq!(
        log_file_name(DEFAULT_LOG_NAME_TEMPLATE, &context("web-01", None, 1)),
        "web-01-2026-11-29-090507"
    );
    // The time is the clock's own local time, not UTC.
    let utc = LogNameContext {
        time: FixedOffset::east_opt(0)
            .unwrap()
            .with_ymd_and_hms(2026, 1, 2, 23, 59, 58)
            .unwrap(),
        ..context("h", None, 1)
    };
    assert_eq!(log_file_name("{date} {time}", &utc), "2026-01-02 235958");
}

#[test]
fn a_taken_name_without_a_sequence_variable_gets_the_number_appended() {
    assert_eq!(log_file_name("{host}", &context("db", None, 1)), "db");
    assert_eq!(log_file_name("{host}", &context("db", None, 2)), "db-2");
    assert_eq!(
        log_file_name("{host}-{seq}", &context("db", None, 2)),
        "db-2"
    );
}

#[test]
fn leaves_out_the_separator_of_a_missing_value_and_keeps_unknown_names() {
    // A Local terminal has no address, as the title template drops it.
    assert_eq!(
        log_file_name("{host}-{address}-{date}", &context("Local", None, 1)),
        "Local-2026-11-29"
    );
    assert_eq!(
        log_file_name("{user} {host}", &context("db", None, 1)),
        "{user} db"
    );
}

#[test]
fn replaces_characters_a_file_name_cannot_hold() {
    assert_eq!(
        log_file_name(
            DEFAULT_LOG_NAME_TEMPLATE,
            &context("../../prod:数据库", None, 1)
        ),
        "prod-数据库-2026-11-29-090507"
    );
    assert_eq!(
        log_file_name("{host}", &context("a<b>c\"d|e?f*g\\h\u{7}i\nj", None, 1)),
        "a-b-c-d-e-f-g-h-i-j"
    );
    // IPv6 addresses keep their digits.
    assert_eq!(
        log_file_name("{address}", &context("h", Some("2001:db8::1"), 1)),
        "2001-db8--1"
    );
    // No hidden files, no names Windows refuses, nothing empty.
    assert_eq!(log_file_name(".{host}. ", &context("x", None, 1)), "x");
    assert_eq!(log_file_name("{host}", &context("NUL", None, 1)), "_NUL");
    assert_eq!(
        log_file_name("{host}", &context("com1.txt", None, 1)),
        "_com1.txt"
    );
    assert_eq!(
        log_file_name("{host}", &context("///", None, 1)),
        "Terminal"
    );
    assert_eq!(log_file_name("", &context("x", None, 1)), "Terminal");
}

#[test]
fn a_long_name_is_cut_on_a_character_boundary() {
    let host = "界".repeat(200);
    let name = log_file_name("{host}", &context(&host, None, 12));
    assert!(name.len() <= 180, "{} bytes", name.len());
    assert!(name.ends_with("界-12"));
}

mod writing {
    use std::sync::{Arc, Mutex};

    use chrono::{DateTime, Duration, FixedOffset};
    #[cfg(unix)]
    use sshastra_core::terminal::{OutputKind, OutputStatus};
    use sshastra_core::terminal::{
        LogOptions, Result, Terminal, TerminalEvent, TerminalOutput, TerminalRegistry,
        TerminalSize,
    };

    use super::at;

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

    /// A clock the test moves by hand.
    #[derive(Clone)]
    struct Clock(Arc<Mutex<DateTime<FixedOffset>>>);

    impl Clock {
        fn new() -> Self {
            Self(Arc::new(Mutex::new(at("2026-11-29T09:05:07.250+08:00"))))
        }

        fn advance(&self, millis: i64) {
            *self.0.lock().unwrap() += Duration::milliseconds(millis);
        }

        fn output(&self, host: &str) -> TerminalOutput {
            let clock = self.0.clone();
            TerminalOutput::new(host, SIZE, None, |_, _| {})
                .with_address("203.0.113.7")
                .with_clock(move || *clock.lock().unwrap())
        }
    }

    #[test]
    fn names_each_log_by_the_template_counting_up_while_a_name_is_taken() {
        let folder = tempfile::tempdir().unwrap();
        let registry = TerminalRegistry::default();
        let clock = Clock::new();
        let options = LogOptions {
            name_template: "{host} {address} {date}".into(),
            ..LogOptions::new(folder.path())
        };
        let names: Vec<_> = (0..3)
            .map(|_| {
                let output = Arc::new(clock.output("web/01"));
                let id = registry.insert_with_output(Box::new(Shell), output);
                let path = registry.start_log(id, options.clone()).unwrap();
                assert_eq!(path.parent(), Some(folder.path()));
                path.file_name().unwrap().to_str().unwrap().to_owned()
            })
            .collect();
        assert_eq!(
            names,
            [
                "web-01 203.0.113.7 2026-11-29.log",
                "web-01 203.0.113.7 2026-11-29-2.log",
                "web-01 203.0.113.7 2026-11-29-3.log",
            ]
        );
    }

    #[test]
    fn stamps_each_line_with_the_time_its_first_output_arrived() {
        let folder = tempfile::tempdir().unwrap();
        let registry = TerminalRegistry::default();
        let clock = Clock::new();
        let output = Arc::new(clock.output("db"));
        let mut sink = output.wrap(|_| {});
        let id = registry.insert_with_output(Box::new(Shell), output);
        let path = registry
            .start_log(
                id,
                LogOptions {
                    timestamps: true,
                    ..LogOptions::new(folder.path())
                },
            )
            .unwrap();

        sink(TerminalEvent::Output(b"$ make\r\nbuild".to_vec()));
        clock.advance(1_500);
        // A line finished in a later chunk keeps the time it started.
        sink(TerminalEvent::Output(b"ing...\r\n\r\n".to_vec()));
        clock.advance(60_000);
        // A line starting after a quiet spell gets its own time, not the
        // time the previous line ended.
        sink(TerminalEvent::Output(b"\x1b[32mdone\x1b[0m\r\n$ ".to_vec()));
        clock.advance(250);
        registry.stop_log(id).unwrap();

        assert_eq!(
            std::fs::read_to_string(path).unwrap(),
            concat!(
                "[2026-11-29 09:05:07.250] $ make\n",
                "[2026-11-29 09:05:07.250] building...\n",
                "[2026-11-29 09:05:08.750]\n",
                "[2026-11-29 09:06:08.750] done\n",
                "[2026-11-29 09:06:08.750] $ ",
            )
        );
    }

    #[test]
    fn without_timestamps_the_log_is_the_plain_text() {
        let folder = tempfile::tempdir().unwrap();
        let registry = TerminalRegistry::default();
        let output = Arc::new(Clock::new().output("db"));
        let mut sink = output.wrap(|_| {});
        let id = registry.insert_with_output(Box::new(Shell), output);
        let path = registry.start_log(id, folder.path()).unwrap();
        sink(TerminalEvent::Output(b"one\r\ntwo".to_vec()));
        registry.stop_log(id).unwrap();
        assert_eq!(std::fs::read_to_string(path).unwrap(), "one\ntwo");
    }

    #[cfg(unix)]
    #[test]
    fn a_log_directory_that_cannot_be_written_stops_only_the_log() {
        use std::os::unix::fs::PermissionsExt;

        let folder = tempfile::tempdir().unwrap();
        let locked = folder.path().join("locked");
        std::fs::create_dir(&locked).unwrap();
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o500)).unwrap();
        if std::fs::File::create(locked.join("probe")).is_ok() {
            return; // running as root: nothing is unwritable
        }

        let statuses = Arc::new(Mutex::new(Vec::new()));
        let screen = Arc::new(Mutex::new(Vec::new()));
        let output = Arc::new(TerminalOutput::new(
            "db",
            SIZE,
            Some(LogOptions::new(locked.join("logs"))),
            {
                let statuses = statuses.clone();
                move |kind, status| statuses.lock().unwrap().push((kind, status))
            },
        ));
        let mut sink = output.wrap({
            let screen = screen.clone();
            move |event| {
                if let TerminalEvent::Output(bytes) = event {
                    screen.lock().unwrap().extend(bytes);
                }
            }
        });
        let registry = TerminalRegistry::default();
        let id = registry.insert_with_output(Box::new(Shell), output);
        sink(TerminalEvent::Output(b"still shown\r\n".to_vec()));

        assert_eq!(*screen.lock().unwrap(), b"still shown\r\n");
        let statuses = statuses.lock().unwrap().clone();
        assert!(
            matches!(
                statuses.as_slice(),
                [(OutputKind::Log, OutputStatus::Failed { .. })]
            ),
            "{statuses:?}"
        );
        // Starting it by hand reports the error; the Terminal still works.
        assert!(registry.start_log(id, locked.as_path()).is_err());
        registry.write(id, b"input").unwrap();
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
}

mod retention {
    use std::fs::{self, File};
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::time::{Duration, SystemTime};

    use sshastra_core::terminal::{
        LogOptions, LogRetention, Result, Terminal, TerminalEvent, TerminalLogs, TerminalOutput,
        TerminalRegistry, TerminalSize,
    };

    const SIZE: TerminalSize = TerminalSize { cols: 80, rows: 24 };
    const DAY: Duration = Duration::from_secs(24 * 60 * 60);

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

    struct Logs {
        folder: tempfile::TempDir,
        index: Arc<TerminalLogs>,
        registry: TerminalRegistry,
    }

    impl Logs {
        fn new() -> Self {
            let folder = tempfile::tempdir().unwrap();
            let index = Arc::new(TerminalLogs::new(folder.path().join("index/logs.json")));
            Self {
                folder,
                index,
                registry: TerminalRegistry::default(),
            }
        }

        fn directory(&self) -> PathBuf {
            self.folder.path().join("logs")
        }

        fn options(&self, retention: LogRetention) -> LogOptions {
            LogOptions {
                logs: Some(self.index.clone()),
                retention,
                ..LogOptions::new(self.directory())
            }
        }

        /// Opens a log holding `text`; `stop` closes it.
        fn open(&self, text: &str, retention: LogRetention) -> (PathBuf, impl FnOnce()) {
            let output = Arc::new(TerminalOutput::new("web", SIZE, None, |_, _| {}));
            let mut sink = output.wrap(|_| {});
            let id = self.registry.insert_with_output(Box::new(Shell), output);
            let path = self
                .registry
                .start_log(id, self.options(retention))
                .unwrap();
            sink(TerminalEvent::Output(text.as_bytes().to_vec()));
            let registry = self.registry.clone();
            (path, move || registry.stop_log(id).unwrap())
        }

        /// A closed log holding `bytes` bytes, last written `age` ago.
        fn closed(&self, bytes: usize, age: Duration) -> PathBuf {
            let (path, stop) = self.open(&"x".repeat(bytes), LogRetention::default());
            stop();
            age_file(&path, age);
            path
        }
    }

    fn age_file(path: &Path, age: Duration) {
        File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(SystemTime::now() - age)
            .unwrap();
    }

    fn exists(path: &Path) -> bool {
        path.exists()
    }

    #[test]
    fn removes_logs_past_the_kept_days_then_the_oldest_over_the_total_size() {
        let logs = Logs::new();
        let expired = logs.closed(100, 40 * DAY);
        let oldest = logs.closed(100, 3 * DAY);
        let older = logs.closed(100, 2 * DAY);
        let newest = logs.closed(100, DAY);
        // A file the app did not write is never touched, even in the same folder.
        let own = logs.directory().join("notes.log");
        fs::write(&own, "y".repeat(1000)).unwrap();
        age_file(&own, 100 * DAY);
        // An open log is never removed; it counts toward the total.
        let (open, stop) = logs.open(&"z".repeat(50), LogRetention::default());
        age_file(&open, 50 * DAY);

        let removed = logs
            .index
            .prune(
                LogRetention {
                    days: 30,
                    max_total_bytes: 260,
                },
                SystemTime::now(),
            )
            .unwrap();

        assert_eq!(removed, [expired.clone(), oldest.clone()]);
        assert!(!exists(&expired) && !exists(&oldest));
        assert!(exists(&older) && exists(&newest) && exists(&own) && exists(&open));
        stop();
    }

    #[test]
    fn closing_a_log_cleans_up_by_its_retention() {
        let logs = Logs::new();
        let expired = logs.closed(10, 8 * DAY);
        let kept = logs.closed(10, 6 * DAY);
        let week = LogRetention {
            days: 7,
            max_total_bytes: 0,
        };

        let (path, stop) = logs.open("new\n", week);
        assert!(exists(&expired), "nothing is removed while the log runs");
        stop();

        assert!(!exists(&expired));
        assert!(exists(&kept) && exists(&path));
    }

    #[test]
    fn keeping_everything_removes_nothing_and_forgets_logs_already_gone() {
        let logs = Logs::new();
        let old = logs.closed(10, 400 * DAY);
        let deleted = logs.closed(10, DAY);
        fs::remove_file(&deleted).unwrap();

        assert!(logs
            .index
            .prune(LogRetention::default(), SystemTime::now())
            .unwrap()
            .is_empty());
        assert!(exists(&old));
        // Recreated by someone else, a file at a forgotten path stays.
        fs::write(&deleted, "theirs").unwrap();
        age_file(&deleted, 400 * DAY);
        logs.index
            .prune(
                LogRetention {
                    days: 1,
                    max_total_bytes: 0,
                },
                SystemTime::now(),
            )
            .unwrap();
        assert!(!exists(&old));
        assert!(exists(&deleted));
    }

    #[test]
    fn a_log_index_that_cannot_be_written_still_logs() {
        let folder = tempfile::tempdir().unwrap();
        // The index's folder is a file, so it can never be saved.
        fs::write(folder.path().join("blocked"), "").unwrap();
        let index = Arc::new(TerminalLogs::new(folder.path().join("blocked/logs.json")));
        let output = Arc::new(TerminalOutput::new("web", SIZE, None, |_, _| {}));
        let mut sink = output.wrap(|_| {});
        let registry = TerminalRegistry::default();
        let id = registry.insert_with_output(Box::new(Shell), output);
        let path = registry
            .start_log(
                id,
                LogOptions {
                    logs: Some(index),
                    ..LogOptions::new(folder.path().join("logs"))
                },
            )
            .unwrap();
        sink(TerminalEvent::Output(b"kept\r\n".to_vec()));
        registry.stop_log(id).unwrap();
        assert_eq!(fs::read_to_string(path).unwrap(), "kept\n");
    }
}

#[test]
fn reads_log_naming_and_retention_from_the_terminal_settings() {
    use sshastra_core::terminal::{LogRetention, TerminalSettings};

    let settings: TerminalSettings = serde_json::from_value(serde_json::json!({
        "logNameTemplate": "{host}-{seq}",
        "logTimestamps": true,
        "logRetentionDays": 30,
        "logRetentionMiB": 512,
    }))
    .unwrap();
    assert_eq!(settings.log_name_template(), "{host}-{seq}");
    assert!(settings.log_timestamps);
    assert_eq!(
        settings.log_retention(),
        LogRetention {
            days: 30,
            max_total_bytes: 512 * 1024 * 1024,
        }
    );

    let defaults: TerminalSettings =
        serde_json::from_value(serde_json::json!({ "logNameTemplate": "  " })).unwrap();
    assert_eq!(defaults.log_name_template(), DEFAULT_LOG_NAME_TEMPLATE);
    assert!(!defaults.log_timestamps);
    assert_eq!(defaults.log_retention(), LogRetention::default());
}
