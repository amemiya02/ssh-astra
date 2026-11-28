//! The helper process on Linux.
//!
//! ```text
//! sshastra-terminal start <id> <cols> <rows>
//! sshastra-terminal attach <id>
//! sshastra-terminal status <id>
//! ```
//!
//! `start` prints `ready <socket path> <shell pid>` once the socket listens,
//! or exits non-zero with the reason on stderr. `attach` relays its stdin and
//! stdout to that socket until either side closes (the exec fallback for
//! Hosts that refuse `direct-streamlocal`). `status` prints `running`,
//! `exit <code>` or `ended` for an app that could not attach. Hidden options
//! for tests only:
//! `--dir <path>` instead of `~/.sshastra`, `--ring <bytes>` instead of
//! [`RING_BYTES`], `--watch-ms <ms>` instead of a minute between socket
//! checks.

mod attach;
mod daemon;
mod dirs;
mod start;
mod status;
mod sys;

use std::path::PathBuf;
use std::time::Duration;

use sshastra_terminal_helper::protocol::Size;

/// The output the helper keeps for a later attach.
pub const RING_BYTES: usize = 4 * 1024 * 1024;

/// How often the helper checks that its socket is still there.
const WATCH_INTERVAL: Duration = Duration::from_secs(60);

/// Linux's `sun_path` holds 108 bytes including the terminating NUL.
const MAX_SOCKET_PATH: usize = 107;

pub struct Options {
    pub id: String,
    pub size: Size,
    pub dir: Option<PathBuf>,
    pub ring: usize,
    pub watch: Duration,
}

pub fn main() -> i32 {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.first().map(String::as_str) {
        Some("start") => parse_start(&args[1..]).and_then(start::run),
        Some("attach") => parse_id(&args[1..]).and_then(|(id, dir)| attach::run(&id, dir)),
        Some("status") => parse_id(&args[1..]).and_then(|(id, dir)| status::run(&id, dir)),
        _ => Err(USAGE.to_owned()),
    };
    match result {
        Ok(()) => 0,
        Err(reason) => {
            eprintln!("{reason}");
            1
        }
    }
}

const USAGE: &str = "usage: sshastra-terminal start <id> <cols> <rows> | attach <id> | status <id>";

fn check_id(id: &str) -> Result<(), String> {
    if id.len() != 16 || !id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err(format!(
            "invalid id {id:?}: expected 16 lowercase hex digits"
        ));
    }
    Ok(())
}

fn parse_id(args: &[String]) -> Result<(String, Option<PathBuf>), String> {
    match args {
        [id] => check_id(id).map(|()| (id.clone(), None)),
        [id, flag, dir] if flag == "--dir" => {
            check_id(id)?;
            let dir = std::path::absolute(dir).map_err(|e| format!("{dir}: {e}"))?;
            Ok((id.clone(), Some(dir)))
        }
        _ => Err(USAGE.to_owned()),
    }
}

fn parse_start(args: &[String]) -> Result<Options, String> {
    let [id, cols, rows, rest @ ..] = args else {
        return Err(USAGE.to_owned());
    };
    check_id(id)?;
    let cells = |text: &str| match text.parse::<u16>() {
        Ok(n) if n > 0 => Ok(n),
        _ => Err(format!("invalid size {text:?}")),
    };
    let mut options = Options {
        id: id.clone(),
        size: Size {
            cols: cells(cols)?,
            rows: cells(rows)?,
        },
        dir: None,
        ring: RING_BYTES,
        watch: WATCH_INTERVAL,
    };
    let mut rest = rest.iter();
    while let Some(flag) = rest.next() {
        let value = rest.next().ok_or_else(|| format!("{flag} needs a value"))?;
        let number = || {
            value
                .parse::<u64>()
                .map_err(|_| format!("invalid {flag} {value:?}"))
        };
        match flag.as_str() {
            "--dir" => options.dir = Some(PathBuf::from(value)),
            "--ring" => options.ring = number()? as usize,
            "--watch-ms" => options.watch = Duration::from_millis(number()?),
            _ => return Err(format!("unknown option {flag}")),
        }
    }
    Ok(options)
}
