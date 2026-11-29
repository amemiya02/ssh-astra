//! Exclude patterns for folder uploads: entries of a picked or dropped
//! folder that match are neither walked nor copied.
//!
//! The rules, checked against each entry's path relative to the uploaded
//! folder (`/`-separated, the folder itself is never matched):
//! - Matching is case-sensitive.
//! - `*` matches any run of characters within one name, `?` one character;
//!   a whole segment `**` matches any number of folders, none included
//!   (`**/build`, `logs/**`, `a/**/b`). Anything else matches itself.
//! - A pattern without a `/` (other than a trailing one) matches a name at
//!   any depth: `node_modules`, `*.log`.
//! - A pattern with a `/` inside, or starting with one, is anchored to the
//!   uploaded folder: `/dist`, `docs/*.tmp`.
//! - A trailing `/` matches folders only: `build/`.
//! - Blank patterns and ones starting with `#` are ignored.
//!
//! An excluded folder is skipped with everything inside it.

/// The patterns uploads skip unless the user changes them: version control
/// metadata and dependency folders.
pub const DEFAULT_UPLOAD_EXCLUDE: &[&str] = &[
    ".git",
    ".hg",
    ".svn",
    "node_modules",
    "__pycache__",
    ".venv",
];

/// A compiled list of exclude patterns.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExcludeRules {
    patterns: Vec<Pattern>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Pattern {
    /// Matched against the whole relative path, not only the name.
    anchored: bool,
    dir_only: bool,
    segments: Vec<String>,
}

impl ExcludeRules {
    pub fn new<S: AsRef<str>>(patterns: &[S]) -> Self {
        let patterns = patterns
            .iter()
            .filter_map(|pattern| Pattern::parse(pattern.as_ref()))
            .collect();
        Self { patterns }
    }

    /// Whether the entry at `rel` (relative to the uploaded folder, `/`
    /// separated) is excluded; `dir` says whether it is a folder.
    pub fn excludes(&self, rel: &str, dir: bool) -> bool {
        if rel.is_empty() {
            return false;
        }
        let path: Vec<&str> = rel.split('/').collect();
        let name = path[path.len() - 1];
        self.patterns.iter().any(|pattern| {
            (dir || !pattern.dir_only)
                && if pattern.anchored {
                    segments_match(&pattern.segments, &path)
                } else {
                    segment_match(&pattern.segments[0], name)
                }
        })
    }

    pub fn is_empty(&self) -> bool {
        self.patterns.is_empty()
    }
}

impl Pattern {
    fn parse(text: &str) -> Option<Self> {
        let text = text.trim();
        if text.is_empty() || text.starts_with('#') {
            return None;
        }
        let (text, dir_only) = match text.strip_suffix('/') {
            Some(rest) => (rest, true),
            None => (text, false),
        };
        let (text, rooted) = match text.strip_prefix('/') {
            Some(rest) => (rest, true),
            None => (text, false),
        };
        let segments: Vec<String> = text
            .split('/')
            .filter(|segment| !segment.is_empty())
            .map(str::to_owned)
            .collect();
        if segments.is_empty() {
            return None;
        }
        Some(Self {
            anchored: rooted || segments.len() > 1,
            dir_only,
            segments,
        })
    }
}

/// Whether the pattern's segments match all of `path`'s.
fn segments_match(pattern: &[String], path: &[&str]) -> bool {
    match pattern.split_first() {
        None => path.is_empty(),
        Some((first, rest)) if first == "**" => {
            (0..=path.len()).any(|skip| segments_match(rest, &path[skip..]))
        }
        Some((first, rest)) => match path.split_first() {
            Some((name, path)) => segment_match(first, name) && segments_match(rest, path),
            None => false,
        },
    }
}

/// Whether one name matches one pattern segment (`*`, `?`, literals).
fn segment_match(pattern: &str, name: &str) -> bool {
    let pattern: Vec<char> = pattern.chars().collect();
    let name: Vec<char> = name.chars().collect();
    // Classic wildcard matching with backtracking to the last `*`.
    let (mut p, mut n) = (0, 0);
    let mut star: Option<(usize, usize)> = None;
    while n < name.len() {
        match pattern.get(p) {
            Some('*') => {
                star = Some((p, n));
                p += 1;
            }
            Some('?') => {
                p += 1;
                n += 1;
            }
            Some(&c) if c == name[n] => {
                p += 1;
                n += 1;
            }
            _ => match star {
                Some((sp, sn)) => {
                    p = sp + 1;
                    n = sn + 1;
                    star = Some((sp, sn + 1));
                }
                None => return false,
            },
        }
    }
    pattern[p..].iter().all(|&c| c == '*')
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules(patterns: &[&str]) -> ExcludeRules {
        ExcludeRules::new(patterns)
    }

    #[test]
    fn a_name_matches_at_any_depth() {
        let r = rules(&["node_modules"]);
        assert!(r.excludes("node_modules", true));
        assert!(r.excludes("web/app/node_modules", true));
        assert!(r.excludes("node_modules", false));
        assert!(!r.excludes("node_modules_old", true));
        assert!(!r.excludes("web/my-node_modules", true));
    }

    #[test]
    fn matching_is_case_sensitive() {
        let r = rules(&[".git", "*.LOG"]);
        assert!(!r.excludes(".GIT", true));
        assert!(r.excludes("a/b.LOG", false));
        assert!(!r.excludes("a/b.log", false));
    }

    #[test]
    fn star_and_question_mark_stay_within_one_name() {
        let r = rules(&["*.log", "file?.txt"]);
        assert!(r.excludes("app.log", false));
        assert!(r.excludes("deep/er/.log", false));
        assert!(!r.excludes("app.log.gz", false));
        assert!(r.excludes("file1.txt", false));
        assert!(!r.excludes("file10.txt", false));
        assert!(!r.excludes("file.txt", false));
        let anchored = rules(&["docs/*.tmp"]);
        assert!(anchored.excludes("docs/a.tmp", false));
        assert!(!anchored.excludes("docs/sub/a.tmp", false));
        assert!(!anchored.excludes("other/docs/a.tmp", false));
    }

    #[test]
    fn a_slash_anchors_a_pattern_to_the_uploaded_folder() {
        let r = rules(&["/dist"]);
        assert!(r.excludes("dist", true));
        assert!(!r.excludes("web/dist", true));
        let inner = rules(&["web/build"]);
        assert!(inner.excludes("web/build", true));
        assert!(!inner.excludes("x/web/build", true));
    }

    #[test]
    fn double_star_matches_any_number_of_folders() {
        let r = rules(&["**/cache/*.bin"]);
        assert!(r.excludes("cache/a.bin", false));
        assert!(r.excludes("x/y/cache/a.bin", false));
        assert!(!r.excludes("x/cache/sub/a.bin", false));
        let middle = rules(&["a/**/b"]);
        assert!(middle.excludes("a/b", true));
        assert!(middle.excludes("a/x/y/b", true));
        assert!(!middle.excludes("c/a/b", true));
        let tail = rules(&["logs/**"]);
        assert!(tail.excludes("logs/today/x.txt", false));
        assert!(tail.excludes("logs/x.txt", false));
    }

    #[test]
    fn a_trailing_slash_matches_folders_only() {
        let r = rules(&["build/"]);
        assert!(r.excludes("build", true));
        assert!(r.excludes("x/build", true));
        assert!(!r.excludes("build", false));
    }

    #[test]
    fn blank_and_comment_patterns_are_ignored_and_the_folder_itself_never_matches() {
        let r = rules(&["", "   ", "# node_modules", "/"]);
        assert!(r.is_empty());
        assert!(!rules(&["*"]).excludes("", true));
    }

    #[test]
    fn the_defaults_skip_version_control_and_dependency_folders() {
        let r = ExcludeRules::new(DEFAULT_UPLOAD_EXCLUDE);
        for dir in [
            ".git",
            "sub/.svn",
            ".hg",
            "web/node_modules",
            "__pycache__",
            ".venv",
        ] {
            assert!(r.excludes(dir, true), "{dir}");
        }
        assert!(!r.excludes("src", true));
        assert!(!r.excludes(".gitignore", false));
    }
}
