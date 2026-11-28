//! `files::probe_paths`: which paths named in Terminal output exist.

use std::sync::Arc;

use sshastra_core::files::{
    probe_paths, DiskBrowser, FileKind, ProbedPath, RemoteFs, MAX_PROBED_PATHS,
};

fn disk(home: &std::path::Path) -> Arc<dyn RemoteFs> {
    Arc::new(DiskBrowser::new(home.to_path_buf()))
}

fn text(path: &std::path::Path) -> String {
    path.to_str().unwrap().replace('\\', "/")
}

#[tokio::test]
async fn reports_existing_files_and_folders_in_order_and_none_for_the_rest() {
    let home = tempfile::tempdir().unwrap();
    std::fs::create_dir(home.path().join("src")).unwrap();
    std::fs::write(home.path().join("src/main.c"), b"int main;").unwrap();
    let src = text(&home.path().join("src"));
    let main = text(&home.path().join("src/main.c"));

    let probed = probe_paths(
        disk(home.path()),
        vec![main.clone(), text(&home.path().join("gone.c")), src.clone()],
    )
    .await;

    assert_eq!(
        probed,
        vec![
            Some(ProbedPath {
                path: main,
                kind: FileKind::File,
                size: 9
            }),
            None,
            Some(ProbedPath {
                path: src,
                kind: FileKind::Dir,
                size: 0
            }),
        ]
    );
}

#[tokio::test]
async fn expands_the_home_directory() {
    let home = tempfile::tempdir().unwrap();
    std::fs::write(home.path().join("notes.md"), b"x").unwrap();

    let probed = probe_paths(disk(home.path()), vec!["~/notes.md".into(), "~".into()]).await;

    let home_text = text(home.path());
    assert_eq!(
        probed[0].as_ref().map(|p| p.path.clone()),
        Some(format!("{home_text}/notes.md"))
    );
    assert_eq!(probed[1].as_ref().map(|p| p.kind), Some(FileKind::Dir));
}

#[cfg(unix)]
#[tokio::test]
async fn follows_symlinks_and_skips_what_is_neither_file_nor_folder() {
    let home = tempfile::tempdir().unwrap();
    std::fs::write(home.path().join("real.txt"), b"abc").unwrap();
    std::os::unix::fs::symlink(home.path().join("real.txt"), home.path().join("link.txt")).unwrap();
    std::os::unix::fs::symlink(home.path().join("nowhere"), home.path().join("dangling")).unwrap();

    let probed = probe_paths(
        disk(home.path()),
        vec![
            text(&home.path().join("link.txt")),
            text(&home.path().join("dangling")),
            "/dev/null".into(),
        ],
    )
    .await;

    assert_eq!(
        probed[0].as_ref().map(|p| (p.kind, p.size)),
        Some((FileKind::File, 3))
    );
    assert_eq!(probed[1], None);
    assert_eq!(probed[2], None);
}

#[tokio::test]
async fn checks_at_most_the_limit() {
    let home = tempfile::tempdir().unwrap();
    let paths: Vec<String> = (0..MAX_PROBED_PATHS + 2)
        .map(|i| {
            let path = home.path().join(format!("f{i}"));
            std::fs::write(&path, b"").unwrap();
            text(&path)
        })
        .collect();

    let probed = probe_paths(disk(home.path()), paths).await;

    assert_eq!(probed.len(), MAX_PROBED_PATHS + 2);
    assert!(probed[..MAX_PROBED_PATHS].iter().all(Option::is_some));
    assert_eq!(probed[MAX_PROBED_PATHS..], [None, None]);
}
