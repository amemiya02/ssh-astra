use std::time::Duration;

use serde::Serialize;

use super::{join, FsError, FsResult};
use crate::ssh::{shell_quote, Connection, ExecError, ExecLimits};

/// Long enough for a large folder, short enough that a frozen server
/// cannot leave the operation running forever.
const ARCHIVE_LIMITS: ExecLimits = ExecLimits::within(Duration::from_secs(30 * 60));
const PROBE_LIMITS: ExecLimits = ExecLimits::within(Duration::from_secs(15));

// Custom exit statuses belong to the script. Utility failures are normalized
// to 1 so a tool's exit code cannot masquerade as one of these outcomes.
const CONFLICT: u32 = 80;
const MISSING_TOOL: u32 = 81;
const MISSING_MKTEMP: u32 = 82;
const MISSING_LINK: u32 = 83;
const NOT_A_FILE: u32 = 84;
const INCOMPLETE: u32 = 85;

const STAGING: &str = r#"
command -v mktemp >/dev/null 2>&1 || exit 82
stage=$(command mktemp -d ./.sshastra-archive-XXXXXXXX) || exit 1
trap 'command rm -rf "$stage"' 0
trap 'exit 1' HUP INT TERM
"#;

/// Publishes the finished regular file `$stage/<file>` at `$destination`.
/// `link` creates the exact name atomically and never replaces: a directory
/// or symlink put there meanwhile cannot redirect it.
fn publish(file: &str) -> String {
    format!(
        r#"
if command link "$stage/{file}" "$destination"; then
    exit 0
fi
occupied "$destination" && exit 80
exit 1
"#
    )
}

/// The archive tools a Host has (`command -v`), probed once per Connection
/// ([`Connection::archive_tools`]). The File panel disables the operations
/// whose tool is missing.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct ArchiveTools {
    pub tar: bool,
    pub gzip: bool,
    pub zip: bool,
    pub unzip: bool,
    pub bzip2: bool,
    pub xz: bool,
    pub zstd: bool,
    pub mktemp: bool,
    pub link: bool,
}

const PROBED: [&str; 9] = [
    "tar", "gzip", "zip", "unzip", "bzip2", "xz", "zstd", "mktemp", "link",
];

impl ArchiveTools {
    /// Reads the probe's output: one found tool name per line.
    fn parse(output: &str) -> Self {
        let mut tools = Self::default();
        for line in output.lines() {
            let found = match line.trim() {
                "tar" => &mut tools.tar,
                "gzip" => &mut tools.gzip,
                "zip" => &mut tools.zip,
                "unzip" => &mut tools.unzip,
                "bzip2" => &mut tools.bzip2,
                "xz" => &mut tools.xz,
                "zstd" => &mut tools.zstd,
                "mktemp" => &mut tools.mktemp,
                "link" => &mut tools.link,
                _ => continue,
            };
            *found = true;
        }
        tools
    }
}

/// Runs the probe. Use [`Connection::archive_tools`], which keeps the answer.
pub(crate) async fn probe_archive_tools(
    connection: &Connection,
) -> Result<ArchiveTools, ExecError> {
    let script = format!(
        "for tool in {}; do command -v \"$tool\" >/dev/null 2>&1 && printf '%s\\n' \"$tool\"; done; exit 0",
        PROBED.join(" ")
    );
    let output = connection
        .exec(
            &format!("LC_ALL=C sh -c {}", shell_quote(&script)),
            PROBE_LIMITS,
        )
        .await?;
    Ok(ArchiveTools::parse(&String::from_utf8_lossy(
        &output.stdout,
    )))
}

/// What a new archive is made with, chosen by its name's extension.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Pack {
    TarGz,
    Zip,
}

impl Pack {
    fn of(name: &str) -> Option<Self> {
        let lowercase = name.to_ascii_lowercase();
        [(".tar.gz", Self::TarGz), (".zip", Self::Zip)]
            .into_iter()
            .find(|(suffix, _)| lowercase.len() > suffix.len() && lowercase.ends_with(suffix))
            .map(|(_, pack)| pack)
    }
}

pub(super) async fn compress(
    connection: &Connection,
    directory: &str,
    names: &[String],
    archive: &str,
) -> FsResult<()> {
    if !valid_name(archive) || names.is_empty() || names.iter().any(|name| !valid_name(name)) {
        return Err(FsError::InvalidName);
    }
    let Some(pack) = Pack::of(archive) else {
        return Err(FsError::ArchiveUnsupported(archive.to_owned()));
    };
    let (tools, make, file): (&[&'static str], _, _) = match pack {
        Pack::TarGz => (
            &["tar", "gzip"],
            r#"command tar -czf "$stage/archive" -- "$@" || exit 1"#,
            "archive",
        ),
        // -nw: names are literal (zip matches wildcards itself otherwise);
        // -y: links are stored as links, like tar.
        Pack::Zip => (
            &["zip"],
            r#"command zip -q -r -y -nw "$stage/archive.zip" "$@" </dev/null >/dev/null || exit 1"#,
            "archive.zip",
        ),
    };
    let publish = publish(file);
    let script = format!(
        r#"
destination=$1
shift
occupied "$destination" && exit 80
command -v link >/dev/null 2>&1 || exit 83
{STAGING}
{make}
{publish}
"#,
    );
    run(
        connection,
        directory,
        archive,
        tools,
        &script,
        names.iter().map(String::as_str),
    )
    .await
}

/// How an archive is expanded, chosen by its name's extension.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Unpack {
    /// A tar archive, compressed with the named tool or not at all.
    Tar(Option<&'static str>),
    Zip,
    /// One compressed file, decompressed beside it under its name without
    /// the extension.
    Single(&'static str),
}

/// Longer extensions first, so `.tar.gz` wins over `.gz`.
const UNPACK: [(&str, Unpack); 15] = [
    (".tar.gz", Unpack::Tar(Some("gzip"))),
    (".tgz", Unpack::Tar(Some("gzip"))),
    (".tar.bz2", Unpack::Tar(Some("bzip2"))),
    (".tbz2", Unpack::Tar(Some("bzip2"))),
    (".tbz", Unpack::Tar(Some("bzip2"))),
    (".tar.xz", Unpack::Tar(Some("xz"))),
    (".txz", Unpack::Tar(Some("xz"))),
    (".tar.zst", Unpack::Tar(Some("zstd"))),
    (".tzst", Unpack::Tar(Some("zstd"))),
    (".tar", Unpack::Tar(None)),
    (".zip", Unpack::Zip),
    (".gz", Unpack::Single("gzip")),
    (".bz2", Unpack::Single("bzip2")),
    (".xz", Unpack::Single("xz")),
    (".zst", Unpack::Single("zstd")),
];

pub(super) async fn extract(
    connection: &Connection,
    directory: &str,
    archive: &str,
) -> FsResult<()> {
    if !valid_name(archive) {
        return Err(FsError::InvalidName);
    }
    let lowercase = archive.to_ascii_lowercase();
    let Some((suffix, unpack)) = UNPACK
        .into_iter()
        .find(|(suffix, _)| lowercase.ends_with(suffix))
    else {
        return Err(FsError::ArchiveUnsupported(archive.to_owned()));
    };
    let destination = &archive[..archive.len() - suffix.len()];
    if !valid_name(destination) {
        return Err(FsError::InvalidName);
    }

    let (tools, script): (&[&'static str], String) = match unpack {
        Unpack::Single(tool) => (decompressor(tool), single(tool)),
        Unpack::Zip => (
            &["unzip"],
            // Info-ZIP expands wildcards in archive operands even if the
            // shell doesn't. Give it a fixed name in a private directory.
            into_folder(
                &format!(
                    r#"{STAGING}
command ln -s "../$archive" "$stage/input.zip" || exit 1
"#
                ),
                r#"command unzip -n -qq "../$stage/input.zip" </dev/null"#,
            ),
        ),
        Unpack::Tar(None) => (
            &["tar"],
            into_folder(
                "",
                "command tar --no-same-owner --no-same-permissions -xkf - <&3",
            ),
        ),
        // A pipeline reports only tar's status, so the decompressor's goes
        // through a file in the staging folder: a damaged stream that tar
        // happened to accept still fails.
        Unpack::Tar(Some(tool)) => (
            with_tar(tool),
            into_folder(
                STAGING,
                &format!(
                    r#"{{ command {tool} -dc <&3 3<&-; echo $? > "$parent/$stage/status"; }} | command tar --no-same-owner --no-same-permissions -xkf - 3<&- || exit 1
    read -r status < "$parent/$stage/status" || exit 1
    [ "$status" = 0 ]"#
                ),
            ),
        ),
    };
    run(
        connection,
        directory,
        destination,
        tools,
        &script,
        [archive],
    )
    .await
}

fn decompressor(tool: &'static str) -> &'static [&'static str] {
    match tool {
        "gzip" => &["gzip"],
        "bzip2" => &["bzip2"],
        "xz" => &["xz"],
        _ => &["zstd"],
    }
}

fn with_tar(tool: &'static str) -> &'static [&'static str] {
    match tool {
        "gzip" => &["tar", "gzip"],
        "bzip2" => &["tar", "bzip2"],
        "xz" => &["tar", "xz"],
        _ => &["tar", "zstd"],
    }
}

/// One compressed file: decompressed into the private staging folder, then
/// published without replacing whatever has the name by then.
fn single(tool: &str) -> String {
    let publish = publish("output");
    format!(
        r#"
destination=$1
archive=$2
occupied "$destination" && exit 80
if [ ! -f "$archive" ]; then
    exit 84
fi
command -v link >/dev/null 2>&1 || exit 83
{STAGING}
command {tool} -dc < "$archive" > "$stage/output" || exit 1
{publish}
"#
    )
}

/// Expands into a new private folder named `$destination`, with the archive
/// open on fd 3. The extractors' normal path checks remain enabled inside
/// it, and nothing is ever extracted through an existing path. A failed
/// extraction leaves its output for inspection instead of deleting a public
/// path that could have been changed concurrently.
fn into_folder(setup: &str, expand: &str) -> String {
    format!(
        r#"
destination=$1
archive=$2
occupied "$destination" && exit 80
if [ ! -f "$archive" ]; then
    exit 84
fi
{setup}
if ! command mkdir -m 700 "$destination"; then
    occupied "$destination" && exit 80
    exit 1
fi
parent=$PWD
if (
    umask 077
    cd -P "$destination" || exit 1
    [ "$PWD" = "${{parent%/}}/${{destination#./}}" ] || exit 1
    {expand}
) 3< "$archive"; then
    exit 0
fi
exit 85
"#
    )
}

fn valid_name(name: &str) -> bool {
    !matches!(name, "" | "." | "..") && !name.contains(['/', '\0'])
}

async fn run<'a>(
    connection: &Connection,
    directory: &str,
    destination: &'a str,
    tools: &[&'static str],
    body: &str,
    names: impl IntoIterator<Item = &'a str>,
) -> FsResult<()> {
    if !directory.starts_with('/') || directory.contains('\0') {
        return Err(FsError::InvalidName);
    }
    let checks: String = tools
        .iter()
        .map(|tool| {
            format!("command -v {tool} >/dev/null 2>&1 || {{ printf '%s' {tool} >&2; exit 81; }}\n")
        })
        .collect();
    let script = format!(
        r#"
unset CDPATH TAR_OPTIONS GZIP BZIP BZIP2 XZ_OPT XZ_DEFAULTS ZSTD_CLEVEL ZSTD_NBTHREADS ZIP ZIPOPT UNZIP UNZIPOPT
{checks}cd -P "$1" || exit 1
shift
occupied() {{ [ -e "$1" ] || [ -L "$1" ]; }}
{body}
"#
    );
    let mut command = format!(
        "LC_ALL=C sh -c {} sshastra-archive {}",
        shell_quote(&script),
        shell_quote(directory)
    );
    for name in std::iter::once(destination).chain(names) {
        // A literal leading ./ protects option-like leaf names at the tool level.
        command.push(' ');
        command.push_str(&shell_quote(&format!("./{name}")));
    }
    let output = connection
        .exec(&command, ARCHIVE_LIMITS)
        .await
        .map_err(|error| match error {
            ExecError::TimedOut => FsError::CommandTimedOut,
            error => FsError::ArchiveFailed(error.to_string()),
        })?;
    let stderr = String::from_utf8_lossy(&output.stderr);
    let stderr = stderr.trim();
    match output.status {
        0 => Ok(()),
        CONFLICT => Err(FsError::AlreadyExists(join(directory, destination))),
        MISSING_TOOL => Err(FsError::ArchiveToolMissing(
            tools
                .iter()
                .copied()
                .find(|tool| *tool == stderr)
                .unwrap_or(tools[0]),
        )),
        MISSING_MKTEMP => Err(FsError::ArchiveToolMissing("mktemp")),
        MISSING_LINK => Err(FsError::ArchiveToolMissing("link")),
        NOT_A_FILE => Err(FsError::ArchiveNotAFile),
        INCOMPLETE => Err(FsError::ArchiveIncomplete {
            path: join(directory, destination),
            message: stderr.to_owned(),
        }),
        status => {
            let message = if stderr.is_empty() {
                format!("{} (exit status {status})", tools[0])
            } else {
                stderr.to_owned()
            };
            Err(FsError::ArchiveFailed(message))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_probe_output_names_the_tools_found() {
        assert_eq!(
            ArchiveTools::parse("tar\nzip\nzstd\nlink\nsomething-else\n"),
            ArchiveTools {
                tar: true,
                zip: true,
                zstd: true,
                link: true,
                ..ArchiveTools::default()
            }
        );
        assert_eq!(ArchiveTools::parse(""), ArchiveTools::default());
    }

    #[test]
    fn archives_are_made_as_tar_gz_or_zip_only() {
        assert_eq!(Pack::of("a.tar.gz"), Some(Pack::TarGz));
        assert_eq!(Pack::of("A.ZIP"), Some(Pack::Zip));
        assert_eq!(Pack::of(".zip"), None);
        assert_eq!(Pack::of("a.tgz"), None);
        assert_eq!(Pack::of("a.7z"), None);
    }
}
