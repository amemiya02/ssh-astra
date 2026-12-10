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

/// A compiled list of exclude patterns backed by linear-time `RegexSet` DFAs.
#[derive(Debug, Clone)]
pub struct ExcludeRules {
    patterns: Vec<Pattern>,
    any_set: regex::RegexSet,
    dir_set: regex::RegexSet,
}

impl Default for ExcludeRules {
    fn default() -> Self {
        Self {
            patterns: Vec::new(),
            any_set: regex::RegexSet::empty(),
            dir_set: regex::RegexSet::empty(),
        }
    }
}

impl PartialEq for ExcludeRules {
    fn eq(&self, other: &Self) -> bool {
        self.patterns == other.patterns
    }
}

impl Eq for ExcludeRules {}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Pattern {
    /// Matched against the whole relative path, not only the name.
    anchored: bool,
    dir_only: bool,
    segments: Vec<String>,
}

impl ExcludeRules {
    pub fn new<S: AsRef<str>>(patterns: &[S]) -> Self {
        let patterns: Vec<Pattern> = patterns
            .iter()
            .filter_map(|pattern| Pattern::parse(pattern.as_ref()))
            .collect();
        let mut any_re = Vec::new();
        let mut dir_re = Vec::new();
        for pattern in &patterns {
            let re = pattern.to_regex();
            if pattern.dir_only {
                dir_re.push(re);
            } else {
                any_re.push(re);
            }
        }
        let any_set = regex::RegexSet::new(&any_re).unwrap_or_else(|_| regex::RegexSet::empty());
        let dir_set = regex::RegexSet::new(&dir_re).unwrap_or_else(|_| regex::RegexSet::empty());
        Self {
            patterns,
            any_set,
            dir_set,
        }
    }

    /// Whether the entry at `rel` (relative to the uploaded folder, `/`
    /// separated) is excluded; `dir` says whether it is a folder.
    pub fn excludes(&self, rel: &str, dir: bool) -> bool {
        if rel.is_empty() || self.patterns.is_empty() {
            return false;
        }
        self.any_set.is_match(rel) || (dir && self.dir_set.is_match(rel))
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

    fn to_regex(&self) -> String {
        fn push_segment(seg: &str, out: &mut String) {
            for ch in seg.chars() {
                match ch {
                    '*' => out.push_str("[^/]*"),
                    '?' => out.push_str("[^/]"),
                    c => {
                        let mut buf = [0u8; 4];
                        out.push_str(&regex::escape(c.encode_utf8(&mut buf)));
                    }
                }
            }
        }
        let mut out = String::new();
        if !self.anchored {
            out.push_str("(?:^|/)");
            push_segment(&self.segments[0], &mut out);
            out.push('$');
            return out;
        }
        out.push('^');
        // Collapse adjacent `**` segments so the generated regex stays minimal.
        let mut collapsed: Vec<&str> = Vec::with_capacity(self.segments.len());
        for seg in &self.segments {
            if seg == "**" && collapsed.last() == Some(&"**") {
                continue;
            }
            collapsed.push(seg.as_str());
        }
        for (i, &seg) in collapsed.iter().enumerate() {
            if seg == "**" {
                if collapsed.len() == 1 {
                    out.push_str(".*");
                } else if i == 0 {
                    out.push_str("(?:.*/)?");
                } else if i + 1 == collapsed.len() {
                    out.push_str("(?:/.*)?");
                } else {
                    out.push_str("(?:/.*)?/");
                }
            } else {
                if i > 0 && collapsed[i - 1] != "**" {
                    out.push('/');
                }
                push_segment(seg, &mut out);
            }
        }
        out.push('$');
        out
    }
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
