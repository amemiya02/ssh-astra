//! A read-only snapshot stream on an already authenticated Connection.

use std::collections::{BTreeMap, HashSet};
use std::str;
use std::time::Duration;

use russh::{ChannelMsg, Sig};
use serde::{Deserialize, Serialize};
use tokio::sync::{oneshot, watch};
use tokio::time::{sleep_until, timeout, Instant};

use crate::hosts::DetectedOs;
use crate::ssh::{shell_quote, Connection, ExecChannel, ExecError, ExecLimits};

const SAMPLE_TIMEOUT: Duration = Duration::from_secs(6);
/// A sample with the containers or GPUs section may also wait on Docker
/// (bounded to 2 s on the Host) and nvidia-smi (3 s).
const SECTIONS_SAMPLE_TIMEOUT: Duration = Duration::from_secs(12);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(1);
/// Room for the process list: 2000 lines of at most about 360 bytes.
const MAX_FRAME_BYTES: usize = 1024 * 1024;
const MAX_INTERFACES: usize = 512;
const MAX_MOUNTS: usize = 5;
const MAX_PROCESSES: usize = 2000;
/// With the process list's room, a frame stays within its cap: 200 lines
/// of six fields of at most 256 bytes.
const MAX_CONTAINERS: usize = 200;
const MAX_GPUS: usize = 64;
const SIGNAL_TIMEOUT: Duration = Duration::from_secs(10);
const SAMPLER: &str = concat!(
    include_str!("processes.sh"),
    include_str!("sections.sh"),
    include_str!("sampler.sh")
);

type Session = ExecChannel;

#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(try_from = "u8")]
pub enum ResourceInterval {
    OneSecond = 1,
    #[default]
    TwoSeconds = 2,
    FiveSeconds = 5,
}

impl TryFrom<u8> for ResourceInterval {
    type Error = &'static str;

    fn try_from(seconds: u8) -> Result<Self, Self::Error> {
        match seconds {
            1 => Ok(Self::OneSecond),
            2 => Ok(Self::TwoSeconds),
            5 => Ok(Self::FiveSeconds),
            _ => Err("resource sampling interval must be 1, 2, or 5 seconds"),
        }
    }
}

impl ResourceInterval {
    fn duration(self) -> Duration {
        Duration::from_secs(self as u64)
    }
}

/// An optional part of a sample, read only while the panel shows it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ResourceSection {
    Processes,
    Containers,
    Gpus,
}

impl ResourceSection {
    /// The word naming it on the sampler's request line.
    fn word(self) -> &'static str {
        match self {
            Self::Processes => "processes",
            Self::Containers => "containers",
            Self::Gpus => "gpus",
        }
    }
}

/// The optional sections each sample adds; none by default.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(from = "Vec<ResourceSection>")]
pub struct ResourceSections(Vec<ResourceSection>);

impl From<Vec<ResourceSection>> for ResourceSections {
    fn from(mut sections: Vec<ResourceSection>) -> Self {
        sections.sort_by_key(|section| section.word());
        sections.dedup();
        Self(sections)
    }
}

impl ResourceSections {
    pub fn contains(&self, section: ResourceSection) -> bool {
        self.0.contains(&section)
    }

    /// The line that asks the sampler for one sample with these sections.
    fn request(&self) -> String {
        let mut line = self
            .0
            .iter()
            .map(|section| section.word())
            .collect::<Vec<_>>()
            .join(" ");
        line.push('\n');
        line
    }
}

/// Which set of sampling commands runs on the Host.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResourceSystem {
    Linux,
    Macos,
    Freebsd,
}

impl ResourceSystem {
    /// The system detected after connecting. `None` (nothing detected, or a
    /// system detection did not recognise) leaves the choice to the
    /// sampler's own `uname -s`, which reports any other system unsupported.
    pub fn detected(os: Option<DetectedOs>) -> Option<Self> {
        match os? {
            DetectedOs::Linux
            | DetectedOs::Debian
            | DetectedOs::Ubuntu
            | DetectedOs::ArchLinux
            | DetectedOs::AlpineLinux
            | DetectedOs::LinuxMint
            | DetectedOs::Nixos => Some(Self::Linux),
            DetectedOs::Macos => Some(Self::Macos),
            DetectedOs::Freebsd => Some(Self::Freebsd),
            DetectedOs::Unknown => None,
        }
    }

    fn argument(self) -> &'static str {
        match self {
            Self::Linux => "linux",
            Self::Macos => "macos",
            Self::Freebsd => "freebsd",
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ResourceEvent {
    Snapshot { snapshot: Box<ResourceSnapshot> },
    Unsupported,
    Unavailable,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceSnapshot {
    pub cpu_percent: Option<f64>,
    pub cores: u32,
    pub load: [f64; 3],
    pub memory: Usage,
    pub swap: Usage,
    pub disks: Vec<DiskUsage>,
    pub network: Vec<NetworkRate>,
    pub uptime_seconds: f64,
    /// Every process the Host listed, when the processes section was asked
    /// for and `ps` worked; `None` otherwise.
    pub processes: Option<Vec<ProcessUsage>>,
    /// `None` when the Host has no `docker` command.
    pub containers: Option<ContainerReport>,
    /// `None` when the Host has no `nvidia-smi` command.
    pub gpus: Option<GpuReport>,
}

/// What Docker said, on a Host that has the `docker` command.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum ContainerReport {
    /// The section was not asked for.
    NotSampled,
    Listed {
        containers: Vec<Container>,
    },
    /// The daemon refused the login user (not in the `docker` group).
    Denied,
    /// The daemon could not be asked: not running, or too slow.
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Container {
    pub id: String,
    pub name: String,
    pub image: String,
    pub state: ContainerState,
    /// Docker's own words, e.g. "Up 3 hours (healthy)".
    pub status: String,
    /// Published ports as Docker lists them; may be empty.
    pub ports: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ContainerState {
    Created,
    Running,
    Paused,
    Restarting,
    Removing,
    Exited,
    Dead,
    Unknown,
}

impl ContainerState {
    /// Docker's state word, or, from a Docker too old to report one, the
    /// start of its status.
    fn read(state: &str, status: &str) -> Self {
        match state {
            "created" => Self::Created,
            "running" => Self::Running,
            "paused" => Self::Paused,
            "restarting" => Self::Restarting,
            "removing" => Self::Removing,
            "exited" => Self::Exited,
            "dead" => Self::Dead,
            "" if status.starts_with("Up ") && status.ends_with("(Paused)") => Self::Paused,
            "" if status.starts_with("Up ") => Self::Running,
            "" if status.starts_with("Exited") => Self::Exited,
            "" if status.starts_with("Restarting") => Self::Restarting,
            "" if status.starts_with("Created") => Self::Created,
            "" if status.starts_with("Removal") => Self::Removing,
            "" if status.starts_with("Dead") => Self::Dead,
            _ => Self::Unknown,
        }
    }
}

/// What `nvidia-smi` said, on a Host that has it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum GpuReport {
    NotSampled,
    Listed {
        gpus: Vec<Gpu>,
    },
    /// It failed: no driver loaded, or no GPU.
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Gpu {
    pub index: u32,
    pub name: String,
    /// `None` where the card or the driver does not report it.
    pub utilization_percent: Option<f64>,
    pub memory: Option<Usage>,
    pub temperature_celsius: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessUsage {
    pub pid: u32,
    pub user: String,
    /// The share of one core used since the previous sample (above 100 for
    /// a process on several cores); `None` on its first sample.
    pub cpu_percent: Option<f64>,
    /// Resident memory in bytes.
    pub memory: u64,
    /// The command line, cut to 256 bytes on the Host.
    pub command: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Usage {
    pub used: u64,
    pub total: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct DiskUsage {
    pub mount: String,
    #[serde(flatten)]
    pub usage: Usage,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkRate {
    pub name: String,
    pub receive_rate: Option<f64>,
    pub send_rate: Option<f64>,
}

/// Runs the fixed sampler for `system` until stopped or the consumer stops
/// accepting events.
/// Dropping the stop sender has the same effect as sending it.
/// Interval updates adjust the next deadline without interrupting a sample.
pub async fn watch_resources(
    connection: &Connection,
    system: Option<ResourceSystem>,
    mut stopped: oneshot::Receiver<()>,
    mut interval: watch::Receiver<ResourceInterval>,
    mut sections: watch::Receiver<ResourceSections>,
    mut emit: impl FnMut(ResourceEvent) -> bool,
) {
    if stopped.try_recv() != Err(oneshot::error::TryRecvError::Empty) {
        return;
    }
    // A start cannot be recalled once asked for, so it is not raced against
    // `stopped`; the exec entry bounds how long it may take.
    let command = format!(
        "exec /bin/sh -c {} sshastra-resource-sampler {}",
        shell_quote(SAMPLER),
        system.map_or("", ResourceSystem::argument)
    );
    let mut channel = match connection.open_exec(&command, SAMPLE_TIMEOUT).await {
        Ok(channel) => channel,
        Err(_) => {
            if stopped.try_recv() == Err(oneshot::error::TryRecvError::Empty) {
                emit(ResourceEvent::Unavailable);
            }
            return;
        }
    };
    let result = tokio::select! {
        biased;
        _ = &mut stopped => None,
        result = stream_samples(&mut channel, &mut interval, &mut sections, &mut emit) => Some(result),
    };
    if result == Some(Err(())) {
        emit(ResourceEvent::Unavailable);
    }
    close_sampler(&mut channel).await;
}

async fn stream_samples(
    channel: &mut Session,
    interval: &mut watch::Receiver<ResourceInterval>,
    sections: &mut watch::Receiver<ResourceSections>,
    emit: &mut impl FnMut(ResourceEvent) -> bool,
) -> Result<(), ()> {
    let mut previous = None;
    let mut buffer = Vec::new();
    loop {
        let started = Instant::now();
        let request = sections.borrow_and_update().request();
        let limit = if request.contains("containers") || request.contains("gpus") {
            SECTIONS_SAMPLE_TIMEOUT
        } else {
            SAMPLE_TIMEOUT
        };
        let frame = timeout(limit, next_frame(channel, &request, &mut buffer))
            .await
            .map_err(|_| ())??;
        match frame {
            Frame::Unsupported if previous.is_none() => {
                emit(ResourceEvent::Unsupported);
                return Ok(());
            }
            Frame::Unsupported => return Err(()),
            Frame::Snapshot(sample) => {
                let snapshot = sample.snapshot(previous.as_ref());
                if !emit(ResourceEvent::Snapshot {
                    snapshot: Box::new(snapshot),
                }) {
                    return Ok(());
                }
                previous = Some(*sample);
            }
        }
        wait_for_sample(started, interval).await;
    }
}

async fn wait_for_sample(started: Instant, interval: &mut watch::Receiver<ResourceInterval>) {
    loop {
        // Pick up either a faster or slower cadence without ever adding a request in flight.
        let deadline = started + interval.borrow_and_update().duration();
        tokio::select! {
            biased;
            change = interval.changed() => {
                if change.is_err() {
                    sleep_until(deadline).await;
                    return;
                }
            }
            () = sleep_until(deadline) => return,
        }
    }
}

async fn next_frame(
    channel: &mut Session,
    request: &str,
    buffer: &mut Vec<u8>,
) -> Result<Frame, ()> {
    channel.data(request.as_bytes()).await.map_err(|_| ())?;
    buffer.clear();
    loop {
        match channel.wait().await {
            Some(ChannelMsg::Data { data }) => {
                if data.len() > MAX_FRAME_BYTES - buffer.len() {
                    return Err(());
                }
                buffer.extend_from_slice(&data);
                if buffer.ends_with(b"\nend\n") {
                    return parse_frame(buffer).ok_or(());
                }
            }
            Some(
                ChannelMsg::Failure
                | ChannelMsg::ExtendedData { .. }
                | ChannelMsg::ExitStatus { .. }
                | ChannelMsg::ExitSignal { .. }
                | ChannelMsg::Eof
                | ChannelMsg::Close,
            )
            | None => return Err(()),
            _ => {}
        }
    }
}

async fn close_sampler(channel: &mut Session) {
    let exited = timeout(CLOSE_TIMEOUT, async {
        channel.eof().await?;
        while let Some(message) = channel.wait().await {
            if matches!(
                message,
                ChannelMsg::ExitStatus { .. } | ChannelMsg::ExitSignal { .. } | ChannelMsg::Close
            ) {
                break;
            }
        }
        Ok::<(), russh::Error>(())
    })
    .await;
    if !matches!(exited, Ok(Ok(()))) {
        let _ = timeout(CLOSE_TIMEOUT, channel.signal(Sig::TERM)).await;
    }
    let _ = timeout(CLOSE_TIMEOUT, channel.close()).await;
}

enum Frame {
    Unsupported,
    Snapshot(Box<Sample>),
}

/// Linux and FreeBSD count CPU time in ticks, so use shows from the second
/// sample on; macOS reports the share busy over the last second.
enum Cpu {
    Ticks([u64; 8]),
    Busy(f64),
}

struct Sample {
    cpu: Cpu,
    cores: u32,
    load: [f64; 3],
    memory: Usage,
    swap: Usage,
    disks: Vec<DiskUsage>,
    network: BTreeMap<String, (u64, u64)>,
    processes: Option<BTreeMap<u32, ProcessSample>>,
    containers: Option<ContainerReport>,
    gpus: Option<GpuReport>,
    uptime_seconds: f64,
    /// Seconds on a clock that only moves forward, for rates; the uptime
    /// where the Host reports no finer clock.
    clock: f64,
}

struct ProcessSample {
    cpu_seconds: f64,
    memory_kib: u64,
    user: String,
    command: String,
}

impl Sample {
    fn snapshot(&self, previous: Option<&Self>) -> ResourceSnapshot {
        let previous = previous.filter(|sample| sample.clock < self.clock);
        let cpu_percent = match (&self.cpu, previous.map(|prev| &prev.cpu)) {
            (&Cpu::Busy(percent), _) => Some(percent),
            (&Cpu::Ticks(after), Some(&Cpu::Ticks(before))) => cpu_percent(before, after),
            (Cpu::Ticks(_), _) => None,
        };
        let network = self
            .network
            .iter()
            .map(|(name, &(rx, tx))| {
                let rates = previous.and_then(|prev| {
                    let &(previous_rx, previous_tx) = prev.network.get(name)?;
                    let elapsed = self.clock - prev.clock;
                    Some((
                        rate(previous_rx, rx, elapsed),
                        rate(previous_tx, tx, elapsed),
                    ))
                });
                let (receive_rate, send_rate) = rates.unwrap_or_default();
                NetworkRate {
                    name: name.clone(),
                    receive_rate,
                    send_rate,
                }
            })
            .collect();
        let processes = self.processes.as_ref().map(|processes| {
            let before = previous.and_then(|prev| Some((prev.processes.as_ref()?, prev.clock)));
            processes
                .iter()
                .map(|(&pid, process)| ProcessUsage {
                    pid,
                    user: process.user.clone(),
                    cpu_percent: before.and_then(|(processes, clock)| {
                        let used = process.cpu_seconds - processes.get(&pid)?.cpu_seconds;
                        // Less time than before is another process with a reused id.
                        let pct = used / (self.clock - clock) * 100.0;
                        (used >= 0.0 && pct.is_finite()).then_some(pct)
                    }),
                    memory: process.memory_kib.saturating_mul(1024),
                    command: process.command.clone(),
                })
                .collect()
        });
        ResourceSnapshot {
            cpu_percent,
            cores: self.cores,
            load: self.load,
            memory: self.memory,
            swap: self.swap,
            disks: self.disks.clone(),
            network,
            uptime_seconds: self.uptime_seconds,
            processes,
            containers: self.containers.clone(),
            gpus: self.gpus.clone(),
        }
    }
}

fn cpu_percent(before: [u64; 8], after: [u64; 8]) -> Option<f64> {
    let mut delta = [0; 8];
    for (i, elapsed) in delta.iter_mut().enumerate() {
        *elapsed = u128::from(after[i].checked_sub(before[i])?);
    }
    let total: u128 = delta.iter().sum();
    // /proc/stat counts idle and I/O wait separately, and guest time
    // already appears in user/nice, outside the eight chosen columns.
    let busy = total - delta[3] - delta[4];
    (total > 0).then(|| busy as f64 / total as f64 * 100.0)
}

fn rate(before: u64, after: u64, seconds: f64) -> Option<f64> {
    let value = after.checked_sub(before)? as f64 / seconds;
    value.is_finite().then_some(value)
}

fn parse_frame(frame: &[u8]) -> Option<Frame> {
    if frame.len() > MAX_FRAME_BYTES {
        return None;
    }
    if frame == b"unsupported\nend\n" {
        return Some(Frame::Unsupported);
    }
    let body = frame
        .strip_prefix(b"snapshot\n")?
        .strip_suffix(b"\nend\n")?;
    let (mut cpu, mut cores, mut load, mut memory, mut swap, mut uptime, mut clock) =
        (None, None, None, None, None, None, None);
    let mut network = BTreeMap::new();
    let mut disks = Vec::new();
    let mut mount_points = HashSet::new();
    let mut processes: Option<BTreeMap<u32, ProcessSample>> = None;
    let (mut container_report, mut containers) = (None, Vec::new());
    let (mut gpu_report, mut gpus) = (None, Vec::new());
    for line in body.split(|&byte| byte == b'\n') {
        // Names come from the Host's tools and may be cut inside a character.
        if let Some(fields) = line.strip_prefix(b"container ") {
            if containers.len() >= MAX_CONTAINERS {
                return None;
            }
            containers.push(container_line(&String::from_utf8_lossy(fields))?);
            continue;
        }
        if let Some(fields) = line.strip_prefix(b"gpu ") {
            if gpus.len() >= MAX_GPUS {
                return None;
            }
            gpus.push(gpu_line(&String::from_utf8_lossy(fields))?);
            continue;
        }
        // A command line may be in any encoding, or cut inside a character.
        if let Some(fields) = line.strip_prefix(b"proc ") {
            let (pid, process) = process_line(&String::from_utf8_lossy(fields))?;
            let processes = processes.get_or_insert_with(BTreeMap::new);
            if processes.len() >= MAX_PROCESSES || processes.insert(pid, process).is_some() {
                return None;
            }
            continue;
        }
        let (kind, fields) = str::from_utf8(line).ok()?.split_once(' ')?;
        match kind {
            "cpu" if cpu.is_none() => cpu = Some(Cpu::Ticks(numbers(fields)?)),
            "busy" if cpu.is_none() => {
                let [percent] = numbers(fields)?;
                if !(0.0..=100.0).contains(&percent) {
                    return None;
                }
                cpu = Some(Cpu::Busy(percent));
            }
            "cores" if cores.is_none() => {
                let [count] = numbers::<u32, 1>(fields)?;
                if count == 0 {
                    return None;
                }
                cores = Some(count);
            }
            "load" if load.is_none() => {
                let values = numbers(fields)?;
                if !values.iter().copied().all(valid_decimal) {
                    return None;
                }
                load = Some(values);
            }
            "memory" if memory.is_none() => memory = Some(memory_usage(fields)?),
            "swap" if swap.is_none() => swap = Some(memory_usage(fields)?),
            "uptime" if uptime.is_none() => {
                let [seconds] = numbers(fields)?;
                if !valid_decimal(seconds) {
                    return None;
                }
                uptime = Some(seconds);
            }
            "clock" if clock.is_none() => {
                let [seconds] = numbers(fields)?;
                if !valid_decimal(seconds) {
                    return None;
                }
                clock = Some(seconds);
            }
            "net" => {
                let (name, counters) = fields.split_once(' ')?;
                if !valid_label(name, 15) {
                    return None;
                }
                let [rx, tx] = numbers(counters)?;
                if name != "lo"
                    && (network.len() >= MAX_INTERFACES
                        || network.insert(name.to_owned(), (rx, tx)).is_some())
                {
                    return None;
                }
            }
            "containers" if container_report.is_none() => container_report = Some(fields),
            "gpus" if gpu_report.is_none() => gpu_report = Some(fields),
            "disk" if disks.len() < MAX_MOUNTS => {
                let mut fields = fields.splitn(3, ' ');
                let total = fields.next()?.parse().ok()?;
                let used = fields.next()?.parse().ok()?;
                let mount = fields.next()?;
                if !mount.starts_with('/')
                    || !valid_label(mount, 4096)
                    || !mount_points.insert(mount)
                {
                    return None;
                }
                disks.push(DiskUsage {
                    mount: mount.into(),
                    usage: use_kib(used, total)?,
                });
            }
            _ => return None,
        }
    }
    let containers = match (container_report, containers.is_empty()) {
        (None, true) => None,
        (Some("listed"), _) => Some(ContainerReport::Listed { containers }),
        (Some("unsampled"), true) => Some(ContainerReport::NotSampled),
        (Some("denied"), true) => Some(ContainerReport::Denied),
        (Some("unavailable"), true) => Some(ContainerReport::Unavailable),
        _ => return None,
    };
    let gpus = match (gpu_report, gpus.is_empty()) {
        (None, true) => None,
        (Some("listed"), _) => Some(GpuReport::Listed { gpus }),
        (Some("unsampled"), true) => Some(GpuReport::NotSampled),
        (Some("unavailable"), true) => Some(GpuReport::Unavailable),
        _ => return None,
    };
    let uptime_seconds = uptime?;
    Some(Frame::Snapshot(Box::new(Sample {
        cpu: cpu?,
        cores: cores?,
        load: load?,
        memory: memory?,
        swap: swap?,
        disks,
        network,
        processes,
        containers,
        gpus,
        uptime_seconds,
        clock: clock.unwrap_or(uptime_seconds),
    })))
}

/// `<pid> <CPU seconds> <resident KiB> <user> <command>`
fn process_line(fields: &str) -> Option<(u32, ProcessSample)> {
    let mut fields = fields.splitn(5, ' ');
    let pid: u32 = fields.next()?.parse().ok()?;
    let cpu_seconds: f64 = fields.next()?.parse().ok()?;
    let memory_kib = fields.next()?.parse().ok()?;
    let user = fields.next()?;
    if pid == 0 || !valid_decimal(cpu_seconds) || !valid_label(user, 64) {
        return None;
    }
    let command = fields
        .next()
        .unwrap_or_default()
        .chars()
        .map(|c| if c.is_control() { '?' } else { c })
        .collect();
    Some((
        pid,
        ProcessSample {
            cpu_seconds,
            memory_kib,
            user: user.into(),
            command,
        },
    ))
}

/// `<id>\t<name>\t<image>\t<state>\t<status>\t<ports>`; the state may be
/// empty and the ports too.
fn container_line(fields: &str) -> Option<Container> {
    let fields: Vec<&str> = fields.split('\t').collect();
    let &[id, name, image, state, status, ports] = fields.as_slice() else {
        return None;
    };
    let field = |value: &str| {
        (value.len() <= 1024 && !value.chars().any(char::is_control)).then(|| value.to_owned())
    };
    if id.len() > 64
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
        || id.is_empty()
    {
        return None;
    }
    if name.is_empty() || image.is_empty() {
        return None;
    }
    Some(Container {
        id: id.into(),
        name: field(name)?,
        image: field(image)?,
        state: ContainerState::read(state, status),
        status: field(status)?,
        ports: field(ports)?,
    })
}

/// `<index>\t<name>\t<use %>\t<used MiB>\t<total MiB>\t<°C>`, where a value
/// the card does not report is a word such as `[N/A]`, or empty.
fn gpu_line(fields: &str) -> Option<Gpu> {
    let fields: Vec<&str> = fields.split('\t').collect();
    let &[index, name, utilization, used, total, temperature] = fields.as_slice() else {
        return None;
    };
    let index = index.parse().ok()?;
    if !valid_label(name, 1024) {
        return None;
    }
    let reading = |value: &str| {
        value
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|&value| valid_decimal(value))
    };
    let mebibytes = |value: &str| value.trim().parse::<u64>().ok()?.checked_mul(1024 * 1024);
    let memory = match (mebibytes(used), mebibytes(total)) {
        (Some(used), Some(total)) if used > total => return None,
        (Some(used), Some(total)) => Some(Usage { used, total }),
        _ => None,
    };
    Some(Gpu {
        index,
        name: name.into(),
        utilization_percent: reading(utilization).filter(|percent| *percent <= 100.0),
        memory,
        temperature_celsius: reading(temperature),
    })
}

fn numbers<T: str::FromStr + Default + Copy, const N: usize>(fields: &str) -> Option<[T; N]> {
    let mut fields = fields.split_ascii_whitespace();
    let mut values = [T::default(); N];
    for value in &mut values {
        *value = fields.next()?.parse().ok()?;
    }
    fields.next().is_none().then_some(values)
}

fn valid_decimal(value: f64) -> bool {
    (0.0..=1e12).contains(&value)
}

fn valid_label(value: &str, max_bytes: usize) -> bool {
    !value.is_empty() && value.len() <= max_bytes && !value.chars().any(char::is_control)
}

fn memory_usage(fields: &str) -> Option<Usage> {
    let [total, free] = numbers::<u64, 2>(fields)?;
    use_kib(total.checked_sub(free)?, total)
}

fn use_kib(used: u64, total: u64) -> Option<Usage> {
    if used > total {
        return None;
    }
    Some(Usage {
        used: used.checked_mul(1024)?,
        total: total.checked_mul(1024)?,
    })
}

/// A signal the Resource panel can send to a process.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProcessSignal {
    Term,
    Int,
    Hup,
    Kill,
    Stop,
    Cont,
}

impl ProcessSignal {
    fn name(self) -> &'static str {
        match self {
            Self::Term => "TERM",
            Self::Int => "INT",
            Self::Hup => "HUP",
            Self::Kill => "KILL",
            Self::Stop => "STOP",
            Self::Cont => "CONT",
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum SignalError {
    /// The process belongs to another user (or is protected).
    #[error("not permitted to signal process {0}")]
    PermissionDenied(u32),
    /// It ended before the signal arrived.
    #[error("there is no process {0}")]
    NoSuchProcess(u32),
    #[error("{0} is not a process id that can be signalled")]
    InvalidPid(u32),
    /// `kill` failed some other way; its message.
    #[error("kill failed: {0}")]
    Failed(String),
    #[error(transparent)]
    Exec(#[from] ExecError),
}

/// The command that sends `signal` to `pid`: only a fixed signal name and a
/// number, run by `/bin/sh` in the C locale whatever the login shell is.
/// `None` for an id that would reach a process group or every process.
fn signal_command(pid: u32, signal: ProcessSignal) -> Option<String> {
    if pid == 0 || i32::try_from(pid).is_err() {
        return None;
    }
    let script = format!("LC_ALL=C; export LC_ALL; kill -s {} {pid}", signal.name());
    Some(format!("exec /bin/sh -c {}", shell_quote(&script)))
}

/// What `kill`'s exit status and message mean.
fn signal_result(pid: u32, status: u32, stderr: &[u8]) -> Result<(), SignalError> {
    if status == 0 {
        return Ok(());
    }
    let message = String::from_utf8_lossy(stderr);
    let lower = message.to_ascii_lowercase();
    if lower.contains("not permitted") || lower.contains("permission denied") {
        Err(SignalError::PermissionDenied(pid))
    } else if lower.contains("no such process") {
        Err(SignalError::NoSuchProcess(pid))
    } else {
        Err(SignalError::Failed(
            message.trim().chars().take(500).collect(),
        ))
    }
}

/// Sends `signal` to process `pid` on the Connection's Host as the login user.
pub async fn signal_process(
    connection: &Connection,
    pid: u32,
    signal: ProcessSignal,
) -> Result<(), SignalError> {
    let command = signal_command(pid, signal).ok_or(SignalError::InvalidPid(pid))?;
    let output = connection
        .exec(
            &command,
            ExecLimits::within(SIGNAL_TIMEOUT).with_output_limit(64 * 1024),
        )
        .await?;
    signal_result(pid, output.status, &output.stderr)
}

#[cfg(test)]
mod assumption_tests {
    use super::*;

    #[test]
    fn a6_4_rate_returns_none_instead_of_infinity_on_subnormal_elapsed() {
        assert_eq!(rate(0, u64::MAX, 1e-305), None);
        assert_eq!(rate(0, 100, 0.0), None);
        assert_eq!(rate(100, 200, 2.0), Some(50.0));
    }
}

#[cfg(test)]
mod tests;
