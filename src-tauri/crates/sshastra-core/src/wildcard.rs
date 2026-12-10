/// Match a complete string with Unicode-aware `*` and `?` wildcards.
pub(crate) fn matches(pattern: &[char], name: &str) -> bool {
    let name: Vec<char> = name.chars().collect();
    let (mut p, mut n) = (0, 0);
    let mut backtrack: Option<(usize, usize)> = None;
    while n < name.len() {
        match pattern.get(p) {
            Some('*') => {
                backtrack = Some((p, n));
                p += 1;
            }
            Some(&c) if c == '?' || c == name[n] => {
                p += 1;
                n += 1;
            }
            _ => match backtrack {
                Some((star, matched)) => {
                    p = star + 1;
                    n = matched + 1;
                    backtrack = Some((star, matched + 1));
                }
                None => return false,
            },
        }
    }
    pattern[p..].iter().all(|&c| c == '*')
}

/// Zero-allocation case-insensitive `*`/`?` wildcard matcher on ASCII strings,
/// falling back to Unicode `char` matching when non-ASCII bytes are present.
pub(crate) fn matches_str_ci(pattern: &str, name: &str) -> bool {
    if pattern.is_ascii() && name.is_ascii() {
        let p = pattern.as_bytes();
        let n = name.as_bytes();
        let (mut pi, mut ni) = (0, 0);
        let mut backtrack: Option<(usize, usize)> = None;
        while ni < n.len() {
            if pi < p.len() && p[pi] == b'*' {
                backtrack = Some((pi, ni));
                pi += 1;
            } else if pi < p.len() && (p[pi] == b'?' || p[pi].eq_ignore_ascii_case(&n[ni])) {
                pi += 1;
                ni += 1;
            } else if let Some((star, matched)) = backtrack {
                pi = star + 1;
                ni = matched + 1;
                backtrack = Some((star, matched + 1));
            } else {
                return false;
            }
        }
        return p[pi..].iter().all(|&b| b == b'*');
    }
    let pattern: Vec<char> = pattern.to_lowercase().chars().collect();
    matches(&pattern, &name.to_lowercase())
}
