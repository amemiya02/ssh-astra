use std::path::Path;

use sshastra_core::host_import::{
    decode_text, parse_csv, parse_mobaxterm, parse_putty, recognize_file, recognize_folder,
    ImportFormat, SourceLayout,
};

/// A sample of every source, as a file or as the files of a session folder.
/// A new source adds its variant to `ImportFormat` and its sample here.
enum Sample {
    File(&'static [u8]),
    Folder(&'static [(&'static str, &'static [u8])]),
}

fn sample(format: ImportFormat) -> Sample {
    match format {
        ImportFormat::Csv => Sample::File(include_bytes!("fixtures/host-import.csv")),
        ImportFormat::Putty => Sample::File(include_bytes!("fixtures/putty-sessions.reg")),
        ImportFormat::Mobaxterm => {
            Sample::File(include_bytes!("fixtures/mobaxterm-sessions.mxtsessions"))
        }
        ImportFormat::Xshell => Sample::Folder(&[
            (
                "Work/Build.xsh",
                include_bytes!("fixtures/xshell-build.xsh"),
            ),
            ("Local.XSH", include_bytes!("fixtures/xshell-local.xsh")),
            ("notes.txt", b"not a session"),
        ]),
        ImportFormat::Securecrt => Sample::Folder(&[
            ("__FolderData__.ini", b"D:\"Is Expanded\"=00000001\n"),
            (
                "Work/Build.ini",
                include_bytes!("fixtures/securecrt-build.ini"),
            ),
            (
                "Gateways/Primary.ini",
                include_bytes!("fixtures/securecrt-gateway.ini"),
            ),
        ]),
        ImportFormat::Windterm => Sample::File(include_bytes!("fixtures/windterm-user.sessions")),
        ImportFormat::Electerm => Sample::File(include_bytes!("fixtures/electerm-bookmarks.json")),
        ImportFormat::Finalshell => Sample::Folder(&[
            (
                "Work/folder.json",
                br#"{"id":"fs00000folderwork","name":"Work","parent_id":"root"}"#,
            ),
            (
                "Work/fs0000000000build_connect_config.json",
                include_bytes!("fixtures/finalshell-build.json"),
            ),
            (
                "fs000000000direct_connect_config.json",
                include_bytes!("fixtures/finalshell-direct.json"),
            ),
        ]),
    }
}

fn recognize(sample: &Sample) -> Option<ImportFormat> {
    match sample {
        Sample::File(bytes) => recognize_file(bytes),
        Sample::Folder(files) => {
            recognize_folder(files.iter().map(|(path, bytes)| (Path::new(*path), *bytes)))
        }
    }
}

#[test]
fn recognizes_every_source_from_its_sample() {
    for &format in ImportFormat::ALL {
        let sample = sample(format);
        assert_eq!(recognize(&sample), Some(format), "{format:?}");
        let folder = matches!(format.layout(), SourceLayout::Folder { .. });
        assert_eq!(matches!(sample, Sample::Folder(_)), folder, "{format:?}");
    }
}

#[test]
fn recognizes_the_gbk_samples() {
    assert_eq!(
        recognize_file(include_bytes!("fixtures/mobaxterm-gbk.mxtsessions")),
        Some(ImportFormat::Mobaxterm)
    );
    assert_eq!(
        recognize_file(include_bytes!("fixtures/host-import-gbk.csv")),
        Some(ImportFormat::Csv)
    );
}

#[test]
fn recognizes_a_single_mobaxterm_session_export() {
    assert_eq!(
        recognize_file(b"Web=#109#0%web.example.test%22%ops%\r\n"),
        Some(ImportFormat::Mobaxterm)
    );
    assert_eq!(
        recognize_file(b"Web=;  logout#109#0%web.example.test%22%ops%\r\n"),
        Some(ImportFormat::Mobaxterm)
    );
}

#[test]
fn recognizes_an_empty_electerm_export() {
    assert_eq!(
        recognize_file(b"{\"bookmarkGroups\": [], \"bookmarks\": []}"),
        Some(ImportFormat::Electerm)
    );
}

#[test]
fn recognizes_a_utf16_csv() {
    let mut bytes = vec![0xff, 0xfe];
    for unit in "Name,Address,Username\nweb,web.example.test,ops\n".encode_utf16() {
        bytes.extend(unit.to_le_bytes());
    }
    assert_eq!(recognize_file(&bytes), Some(ImportFormat::Csv));
}

#[test]
fn does_not_recognize_other_content() {
    for bytes in [
        &b""[..],
        b"just some notes\nabout servers\n",
        b"Host web\n  HostName web.example.test\n",
        b"Windows Registry Editor Version 5.00\n\n[HKEY_CURRENT_USER\\Software\\Other]\n\"a\"=\"b\"\n",
        b"Name,Address\nweb,web.example.test\n",
        b"[Settings]\nFont=Consolas\n",
        b"[]",
        b"[{\"name\": \"web\", \"host\": \"web.example.test\"}]",
        b"{\"bookmarks\": \"none\"}",
        b"{\"bookmarks\": [{\"name\": \"web\"}]}",
        &[0x00, 0x01, 0x02, 0xff, 0x00],
    ] {
        assert_eq!(recognize_file(bytes), None, "{:?}", String::from_utf8_lossy(bytes));
    }
}

#[test]
fn session_files_are_recognized_only_inside_their_folder_source() {
    // A single Xshell session is a folder source's file, not a file source.
    assert_eq!(
        recognize_file(include_bytes!("fixtures/xshell-build.xsh")),
        None
    );
    // The content decides, not the extension.
    let renamed: &[(&Path, &[u8])] = &[(
        Path::new("Build.xsh"),
        include_bytes!("fixtures/securecrt-build.ini"),
    )];
    assert_eq!(recognize_folder(renamed.iter().copied()), None);
    let named_otherwise: &[(&Path, &[u8])] = &[(
        Path::new("build.json"),
        include_bytes!("fixtures/finalshell-build.json"),
    )];
    assert_eq!(recognize_folder(named_otherwise.iter().copied()), None);
    let empty: &[(&Path, &[u8])] = &[(Path::new("Notes/readme.txt"), b"hello")];
    assert_eq!(recognize_folder(empty.iter().copied()), None);
}

#[test]
fn a_folder_with_several_sources_is_the_one_with_most_sessions() {
    let xshell = include_bytes!("fixtures/xshell-build.xsh");
    let securecrt = include_bytes!("fixtures/securecrt-build.ini");
    let files: &[(&Path, &[u8])] = &[
        (Path::new("a.xsh"), xshell),
        (Path::new("b.ini"), securecrt),
        (Path::new("c.ini"), securecrt),
    ];
    assert_eq!(
        recognize_folder(files.iter().copied()),
        Some(ImportFormat::Securecrt)
    );
}

#[test]
fn decodes_by_byte_order_mark_then_utf8_then_gbk_then_windows_1252() {
    // A byte order mark decides, and its text must be valid.
    assert_eq!(
        decode_text(b"\xef\xbb\xbfcaf\xc3\xa9").as_deref(),
        Some("café")
    );
    assert_eq!(
        decode_text(&[0xfe, 0xff, 0x00, 0x41, 0x6d, 0x4b]).as_deref(),
        Some("A\u{6d4b}")
    );
    assert_eq!(decode_text(b"\xef\xbb\xbf\xff"), None);
    // UTF-8 without one.
    assert_eq!(decode_text("测试".as_bytes()).as_deref(), Some("测试"));
    // GBK when it is not UTF-8.
    assert_eq!(
        decode_text(b"\xb2\xe2\xca\xd4 web").as_deref(),
        Some("测试 web")
    );
    // Windows-1252 when it is neither.
    assert_eq!(decode_text(b"Caf\xe9 \x80").as_deref(), Some("Café €"));
}

#[test]
fn gbk_samples_keep_their_chinese_names() {
    let parsed = parse_mobaxterm(
        include_bytes!("fixtures/mobaxterm-gbk.mxtsessions"),
        "local",
    );
    assert_eq!(parsed.hosts.len(), 1, "{:?}", parsed.issues);
    assert_eq!(parsed.hosts[0].name, "主数据库");
    assert_eq!(parsed.hosts[0].group_path, ["生产环境", "数据库"]);

    let text = decode_text(include_bytes!("fixtures/host-import-gbk.csv")).unwrap();
    let parsed = parse_csv(&text);
    assert_eq!(parsed.hosts.len(), 1, "{:?}", parsed.issues);
    assert_eq!(parsed.hosts[0].name, "构建服务器");
    assert_eq!(parsed.hosts[0].group_path, ["工作", "生产"]);
}

#[test]
fn putty_session_names_escaped_in_gbk_keep_their_chinese_names() {
    let export = b"REGEDIT4\r\n\r\n[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\%B2%E2%CA%D4]\r\n\"HostName\"=\"test.example.test\"\r\n\"UserName\"=\"ops\"\r\n\"Protocol\"=\"ssh\"\r\n";
    assert_eq!(recognize_file(export), Some(ImportFormat::Putty));
    let parsed = parse_putty(export, "local");
    assert_eq!(parsed.hosts.len(), 1, "{:?}", parsed.issues);
    assert_eq!(parsed.hosts[0].name, "测试");
}
