//! Line comparison of two texts, the core twin of the File panel's
//! `features/files/text-diff.ts`: the same line splitting, the same
//! linear-space Myers with the same step budget, and the same folding of
//! unchanged runs, so both show a change the same way. Texts come from Hosts
//! and agents: untrusted data, only ever shown as text.

use serde::Serialize;

/// Steps of work a comparison may take before it settles for whole blocks
/// (`diffBudget` in the front end).
pub const DIFF_BUDGET: usize = 20_000_000;

/// How much of a file is checked for NUL bytes (`looksBinary`, Remote edit).
pub const BINARY_SNIFF: usize = 8 * 1024;

/// Unchanged lines kept beside each change in a unified view.
pub const CONTEXT_LINES: usize = 3;

/// A NUL byte near the start: not shown as text.
pub fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(BINARY_SNIFF).any(|&b| b == 0)
}

/// One line of a comparison; numbers count from 1 in each text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DiffLine {
    Same {
        left: usize,
        right: usize,
        text: String,
    },
    Removed {
        left: usize,
        text: String,
    },
    Added {
        right: usize,
        text: String,
    },
}

/// A row of a unified view: a line, or `count` unchanged lines folded away
/// from `lines[from]`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum DiffRow {
    Line(DiffLine),
    Gap(Gap),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Gap {
    kind: GapKind,
    pub from: usize,
    pub count: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum GapKind {
    Gap,
}

/// How a text breaks its lines: `None` when it has no line break at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LineEndings {
    Lf,
    Crlf,
    Mixed,
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Sides<T> {
    pub left: T,
    pub right: T,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextComparison {
    /// Every line of both texts in order; empty when they are identical.
    pub lines: Vec<DiffLine>,
    pub added: usize,
    pub removed: usize,
    pub identical: bool,
    /// The budget ran out: some changes are a whole block removed and added.
    pub approximate: bool,
    pub line_endings: Sides<LineEndings>,
    pub final_newline: Sides<bool>,
}

struct SplitText<'a> {
    lines: Vec<&'a str>,
    line_endings: LineEndings,
    final_newline: bool,
}

/// The text's lines without their breaks (a `\r` before `\n` is part of the break).
fn split_lines(text: &str) -> SplitText<'_> {
    if text.is_empty() {
        return SplitText {
            lines: Vec::new(),
            line_endings: LineEndings::None,
            final_newline: false,
        };
    }
    let mut lines: Vec<&str> = text.split('\n').collect();
    let final_newline = lines.last() == Some(&"");
    if final_newline {
        lines.pop();
    }
    let breaks = if final_newline {
        lines.len()
    } else {
        lines.len() - 1
    };
    let mut crlf = 0;
    for line in &mut lines[..breaks] {
        if let Some(stripped) = line.strip_suffix('\r') {
            crlf += 1;
            *line = stripped;
        }
    }
    let line_endings = match (breaks, crlf) {
        (0, _) => LineEndings::None,
        (_, 0) => LineEndings::Lf,
        (breaks, crlf) if breaks == crlf => LineEndings::Crlf,
        _ => LineEndings::Mixed,
    };
    SplitText {
        lines,
        line_endings,
        final_newline,
    }
}

/// Compares `left` with `right` line by line.
pub fn compare_texts(left: &str, right: &str, budget: usize) -> TextComparison {
    let a = split_lines(left);
    let b = split_lines(right);
    let line_endings = Sides {
        left: a.line_endings,
        right: b.line_endings,
    };
    let final_newline = Sides {
        left: a.final_newline,
        right: b.final_newline,
    };
    if left == right {
        return TextComparison {
            lines: Vec::new(),
            added: 0,
            removed: 0,
            identical: true,
            approximate: false,
            line_endings,
            final_newline,
        };
    }
    let mut ids: std::collections::HashMap<&str, u32> =
        std::collections::HashMap::with_capacity(a.lines.len().max(b.lines.len()));
    let x: Vec<u32> = a
        .lines
        .iter()
        .map(|&line| {
            let next = ids.len() as u32;
            *ids.entry(line).or_insert(next)
        })
        .collect();
    let y: Vec<u32> = b
        .lines
        .iter()
        .map(|&line| {
            let next = ids.len() as u32;
            *ids.entry(line).or_insert(next)
        })
        .collect();
    let mut differ = Differ::new(&x, &y, budget);
    differ.run(0, x.len(), 0, y.len());
    let (mut i, mut j, mut added, mut removed) = (0, 0, 0, 0);
    let mut lines = Vec::with_capacity(differ.ops.len());
    for op in differ.ops {
        match op {
            Op::Same => {
                lines.push(DiffLine::Same {
                    left: i + 1,
                    right: j + 1,
                    text: b.lines[j].to_owned(),
                });
                i += 1;
                j += 1;
            }
            Op::Removed => {
                lines.push(DiffLine::Removed {
                    left: i + 1,
                    text: a.lines[i].to_owned(),
                });
                i += 1;
                removed += 1;
            }
            Op::Added => {
                lines.push(DiffLine::Added {
                    right: j + 1,
                    text: b.lines[j].to_owned(),
                });
                j += 1;
                added += 1;
            }
        }
    }
    TextComparison {
        lines,
        added,
        removed,
        identical: false,
        approximate: differ.approximate,
        line_endings,
        final_newline,
    }
}

/// The rows of a unified view: `context` unchanged lines stay beside each
/// change and longer runs fold into a gap; a fold of one line shows the line.
pub fn unified_rows(lines: Vec<DiffLine>, context: usize) -> Vec<DiffRow> {
    let total = lines.len();
    let is_same = |line: &DiffLine| matches!(line, DiffLine::Same { .. });
    let same: Vec<bool> = lines.iter().map(is_same).collect();
    let mut rows = Vec::new();
    let mut lines = lines.into_iter().enumerate().peekable();
    while let Some((i, line)) = lines.next() {
        if !same[i] {
            rows.push(DiffRow::Line(line));
            continue;
        }
        let mut end = i + 1;
        while end < total && same[end] {
            end += 1;
        }
        let before = if i == 0 { 0 } else { context };
        let after = if end == total { 0 } else { context };
        let from = i + before;
        let count = (end - i).saturating_sub(before + after);
        let folded = count > 1;
        let run = std::iter::once((i, line)).chain(lines.by_ref().take(end - i - 1));
        for (index, line) in run {
            if folded && index == from {
                rows.push(DiffRow::Gap(Gap {
                    kind: GapKind::Gap,
                    from,
                    count,
                }));
            } else if !folded || index < from || index >= from + count {
                rows.push(DiffRow::Line(line));
            }
        }
    }
    rows
}

#[derive(Clone, Copy)]
enum Op {
    Same,
    Removed,
    Added,
}

/// Myers' O(ND) difference algorithm in linear space (the middle snake, then
/// each half), common prefixes and suffixes first. Once the budget is spent,
/// each part left is a whole removal plus a whole insertion.
struct Differ<'a> {
    a: &'a [u32],
    b: &'a [u32],
    budget: usize,
    work: usize,
    approximate: bool,
    ops: Vec<Op>,
    max: isize,
    forward: Vec<isize>,
    reverse: Vec<isize>,
}

struct Snake {
    x: usize,
    y: usize,
    u: usize,
    v: usize,
}

impl<'a> Differ<'a> {
    fn new(a: &'a [u32], b: &'a [u32], budget: usize) -> Self {
        let max = (a.len() + b.len() + 2) as isize;
        Self {
            a,
            b,
            budget,
            work: 0,
            approximate: false,
            ops: Vec::new(),
            max,
            forward: vec![0; (2 * max + 1) as usize],
            reverse: vec![0; (2 * max + 1) as usize],
        }
    }

    fn push(&mut self, op: Op, count: usize) {
        self.ops.extend(std::iter::repeat_n(op, count));
    }

    fn at(&self, k: isize) -> usize {
        (self.max + k) as usize
    }

    fn middle_snake(
        &mut self,
        a_lo: usize,
        a_hi: usize,
        b_lo: usize,
        b_hi: usize,
    ) -> Option<Snake> {
        let n = (a_hi - a_lo) as isize;
        let m = (b_hi - b_lo) as isize;
        let delta = n - m;
        let odd = delta & 1 != 0;
        let half = (n + m + 1) / 2;
        let one = self.at(1);
        self.forward[one] = 0;
        self.reverse[one] = 0;
        for d in 0..=half {
            let mut k = -d;
            while k <= d {
                let mut x = if k == -d
                    || (k != d && self.forward[self.at(k - 1)] < self.forward[self.at(k + 1)])
                {
                    self.forward[self.at(k + 1)]
                } else {
                    self.forward[self.at(k - 1)] + 1
                };
                let mut y = x - k;
                let (x0, y0) = (x, y);
                while x < n && y < m && self.a[a_lo + x as usize] == self.b[b_lo + y as usize] {
                    x += 1;
                    y += 1;
                }
                self.work += (x - x0 + 1) as usize;
                let at = self.at(k);
                self.forward[at] = x;
                let kr = delta - k;
                if odd && kr > -d && kr < d && x + self.reverse[self.at(kr)] >= n {
                    return Some(Snake {
                        x: a_lo + x0 as usize,
                        y: b_lo + y0 as usize,
                        u: a_lo + x as usize,
                        v: b_lo + y as usize,
                    });
                }
                k += 2;
            }
            let mut kr = -d;
            while kr <= d {
                let mut xr = if kr == -d
                    || (kr != d && self.reverse[self.at(kr - 1)] < self.reverse[self.at(kr + 1)])
                {
                    self.reverse[self.at(kr + 1)]
                } else {
                    self.reverse[self.at(kr - 1)] + 1
                };
                let mut yr = xr - kr;
                let (xr0, yr0) = (xr, yr);
                while xr < n
                    && yr < m
                    && self.a[a_hi - 1 - xr as usize] == self.b[b_hi - 1 - yr as usize]
                {
                    xr += 1;
                    yr += 1;
                }
                self.work += (xr - xr0 + 1) as usize;
                let at = self.at(kr);
                self.reverse[at] = xr;
                let k = delta - kr;
                if !odd && k >= -d && k <= d && xr + self.forward[self.at(k)] >= n {
                    return Some(Snake {
                        x: a_hi - xr as usize,
                        y: b_hi - yr as usize,
                        u: a_hi - xr0 as usize,
                        v: b_hi - yr0 as usize,
                    });
                }
                kr += 2;
            }
            if self.work > self.budget {
                return None;
            }
        }
        None
    }

    fn run(&mut self, mut a_lo: usize, mut a_hi: usize, mut b_lo: usize, mut b_hi: usize) {
        let mut prefix = 0;
        while a_lo + prefix < a_hi
            && b_lo + prefix < b_hi
            && self.a[a_lo + prefix] == self.b[b_lo + prefix]
        {
            prefix += 1;
        }
        self.push(Op::Same, prefix);
        a_lo += prefix;
        b_lo += prefix;
        let mut suffix = 0;
        while a_hi - suffix > a_lo
            && b_hi - suffix > b_lo
            && self.a[a_hi - suffix - 1] == self.b[b_hi - suffix - 1]
        {
            suffix += 1;
        }
        a_hi -= suffix;
        b_hi -= suffix;
        if a_lo == a_hi {
            self.push(Op::Added, b_hi - b_lo);
        } else if b_lo == b_hi {
            self.push(Op::Removed, a_hi - a_lo);
        } else {
            let snake = if self.work > self.budget {
                None
            } else {
                self.middle_snake(a_lo, a_hi, b_lo, b_hi)
            };
            // Both halves must be smaller, or the recursion would not end.
            match snake.filter(|s| (s.x > a_lo || s.y > b_lo) && (s.u < a_hi || s.v < b_hi)) {
                None => {
                    self.approximate = true;
                    self.push(Op::Removed, a_hi - a_lo);
                    self.push(Op::Added, b_hi - b_lo);
                }
                Some(snake) => {
                    self.run(a_lo, snake.x, b_lo, snake.y);
                    self.push(Op::Same, snake.u - snake.x);
                    self.run(snake.u, a_hi, snake.v, b_hi);
                }
            }
        }
        self.push(Op::Same, suffix);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn signs(comparison: &TextComparison) -> String {
        comparison
            .lines
            .iter()
            .map(|line| match line {
                DiffLine::Same { text, .. } => format!(" {text}"),
                DiffLine::Removed { text, .. } => format!("-{text}"),
                DiffLine::Added { text, .. } => format!("+{text}"),
            })
            .collect::<Vec<_>>()
            .join("|")
    }

    #[test]
    fn finds_the_shortest_line_changes() {
        let comparison = compare_texts("a\nb\nc\nd\n", "a\nc\nd\ne\n", DIFF_BUDGET);
        assert_eq!(signs(&comparison), " a|-b| c| d|+e");
        assert_eq!((comparison.added, comparison.removed), (1, 1));
        assert!(!comparison.identical && !comparison.approximate);
        assert_eq!(
            comparison.lines[4],
            DiffLine::Added {
                right: 4,
                text: "e".into()
            }
        );
    }

    #[test]
    fn a_new_file_is_every_line_added_and_identical_texts_have_no_lines() {
        let created = compare_texts("", "one\ntwo", DIFF_BUDGET);
        assert_eq!(signs(&created), "+one|+two");
        assert_eq!(created.line_endings.right, LineEndings::Lf);
        assert!(!created.final_newline.right);
        let same = compare_texts("x\r\ny\r\n", "x\r\ny\r\n", DIFF_BUDGET);
        assert!(same.identical && same.lines.is_empty());
        assert_eq!(same.line_endings.left, LineEndings::Crlf);
    }

    #[test]
    fn line_endings_are_reported_not_compared() {
        let comparison = compare_texts("a\r\nb\n", "a\nb\n", DIFF_BUDGET);
        assert_eq!(comparison.line_endings.left, LineEndings::Mixed);
        assert_eq!(signs(&comparison), " a| b");
        assert!(!comparison.identical);
    }

    #[test]
    fn an_exhausted_budget_falls_back_to_whole_blocks() {
        let left = (0..200).map(|i| format!("l{i}\n")).collect::<String>();
        let right = (0..200).map(|i| format!("r{i}\n")).collect::<String>();
        let comparison = compare_texts(&format!("{left}end\n"), &format!("{right}end\n"), 10);
        assert!(comparison.approximate);
        assert_eq!((comparison.added, comparison.removed), (200, 200));
        let shortest = compare_texts("a\nx\nb\n", "a\ny\nb\n", DIFF_BUDGET);
        assert_eq!(signs(&shortest), " a|-x|+y| b");
    }

    #[test]
    fn unified_rows_keep_context_and_fold_long_unchanged_runs() {
        let left = (1..=20).map(|i| format!("{i}\n")).collect::<String>();
        let right = left.replace("10\n", "ten\n");
        let rows = unified_rows(compare_texts(&left, &right, DIFF_BUDGET).lines, 3);
        let shown: Vec<_> = rows
            .iter()
            .map(|row| match row {
                DiffRow::Gap(gap) => format!("gap {}+{}", gap.from, gap.count),
                DiffRow::Line(line) => signs(&TextComparison {
                    lines: vec![line.clone()],
                    added: 0,
                    removed: 0,
                    identical: false,
                    approximate: false,
                    line_endings: Sides {
                        left: LineEndings::Lf,
                        right: LineEndings::Lf,
                    },
                    final_newline: Sides {
                        left: true,
                        right: true,
                    },
                }),
            })
            .collect();
        assert_eq!(
            shown.join("|"),
            "gap 0+6| 7| 8| 9|-10|+ten| 11| 12| 13|gap 14+7"
        );
        assert_eq!(
            serde_json::to_value(&rows[0]).unwrap(),
            json!({"kind":"gap","from":0,"count":6})
        );
        assert_eq!(
            serde_json::to_value(&rows[1]).unwrap(),
            json!({"kind":"same","left":7,"right":7,"text":"7"})
        );
        // A fold of one line shows the line.
        let rows = unified_rows(
            compare_texts("a\nb\nc\nd\n", "x\nb\nc\nd\n", 9_999).lines,
            2,
        );
        assert!(rows.iter().all(|row| matches!(row, DiffRow::Line(_))));
    }

    #[test]
    fn binary_means_a_nul_byte_in_the_first_eight_kib() {
        assert!(looks_binary(b"ab\0c"));
        assert!(!looks_binary("中文\n".as_bytes()));
        let mut late = vec![b'a'; BINARY_SNIFF];
        late.push(0);
        assert!(!looks_binary(&late));
    }
}
