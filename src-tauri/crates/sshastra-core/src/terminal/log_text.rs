use encoding_rs::{CoderResult, Decoder, UTF_8};

/// One terminal display column in the non-ASCII fallback buffer.
#[derive(Clone)]
enum Cell {
    /// A 1- or 2-column base character plus any attached zero-width marks.
    Glyph {
        ch: char,
        combining: String,
        wide: bool,
    },
    /// Trailing spacer occupying the second column of a 2-column wide character.
    WideTrail,
}

/// A bounded transformation of Terminal output into plain text. Keep a pending
/// line so a carriage return can move to its beginning and overwrite it.
/// Very long lines emit their prefix to bound the amount of editable text.
pub struct TerminalLogText {
    decoder: Decoder,
    /// True once a non-ASCII byte may have left partial UTF-8 bytes in `decoder`.
    decoder_dirty: bool,
    escape: Escape,
    /// Fast-path pending ASCII buffer used while the current line contains only ASCII
    /// and no cursor overwrite (`\r`/`\x08`) has moved back into a non-ASCII line.
    ascii_line: Vec<u8>,
    /// Fallback display-column buffer when the current line contains non-ASCII characters.
    cells: Vec<Cell>,
    column: usize,
}

const MAX_PENDING_CHARS: usize = 16 * 1024;

#[derive(Default, PartialEq, Eq)]
enum Escape {
    #[default]
    Ground,
    Start,
    Intermediate,
    Csi(Option<u8>),
    Osc,
    String,
    OscEnd,
    StringEnd,
}

impl Default for TerminalLogText {
    fn default() -> Self {
        Self {
            decoder: UTF_8.new_decoder_without_bom_handling(),
            decoder_dirty: false,
            escape: Escape::Ground,
            ascii_line: Vec::new(),
            cells: Vec::new(),
            column: 0,
        }
    }
}

impl TerminalLogText {
    /// Appends completed text to `output`. Chunks may end anywhere, including
    /// within UTF-8 characters, control sequences or CRLF.
    pub fn feed(&mut self, bytes: &[u8], output: &mut String) {
        self.decode(bytes, output, false);
    }

    /// Whether a line has text that is not complete yet.
    pub fn has_pending(&self) -> bool {
        !self.ascii_line.is_empty() || !self.cells.is_empty()
    }

    /// Appends the pending line and resets the parser for a fresh shell.
    pub fn finish(&mut self, output: &mut String) {
        self.decode(&[], output, true);
        self.emit_line(output);
        self.decoder = UTF_8.new_decoder_without_bom_handling();
        self.decoder_dirty = false;
        self.escape = Escape::Ground;
    }

    fn decode(&mut self, mut bytes: &[u8], output: &mut String, last: bool) {
        if !last && !self.decoder_dirty && bytes.is_ascii() {
            self.consume_ascii_fast(bytes, output);
            return;
        }
        self.decoder_dirty = true;
        let mut decoded = [0; 4096];
        loop {
            let (result, read, written, _) = self.decoder.decode_to_utf8(bytes, &mut decoded, last);
            let text = std::str::from_utf8(&decoded[..written]).expect("UTF-8 decoder output");
            if text.is_ascii() {
                self.consume_ascii_fast(text.as_bytes(), output);
            } else {
                self.promote_ascii_to_cells();
                for character in text.chars() {
                    self.consume(character, output);
                }
            }
            if result == CoderResult::InputEmpty {
                break;
            }
            bytes = &bytes[read..];
        }
    }

    /// Promotes the ASCII pending buffer into `self.cells` only when a non-ASCII char arrives.
    fn promote_ascii_to_cells(&mut self) {
        if !self.ascii_line.is_empty() {
            self.cells.reserve(self.ascii_line.len());
            self.cells
                .extend(self.ascii_line.iter().map(|&b| Cell::Glyph {
                    ch: b as char,
                    combining: String::new(),
                    wide: false,
                }));
            self.ascii_line.clear();
        }
    }

    /// High-throughput ASCII path operating directly on `&[u8]` slices + `Vec<u8>`
    /// (zero cell expansion, bulk CSI parameter skipping, bulk line emit).
    fn consume_ascii_fast(&mut self, bytes: &[u8], output: &mut String) {
        if !self.cells.is_empty() {
            for &b in bytes {
                self.consume(b as char, output);
            }
            return;
        }
        let mut i = 0;
        let n = bytes.len();
        while i < n {
            match self.escape {
                Escape::Ground => {
                    let b = bytes[i];
                    if (0x20..0x7f).contains(&b) || b == b'\t' {
                        let start = i;
                        i += 1;
                        while i < n && ((0x20..0x7f).contains(&bytes[i]) || bytes[i] == b'\t') {
                            i += 1;
                        }
                        let run = &bytes[start..i];
                        // Fast append at end of pending ASCII line
                        if self.column == self.ascii_line.len() {
                            if self.column == 0
                                && run.len() <= MAX_PENDING_CHARS
                                && i < n
                                && (bytes[i] == b'\n'
                                    || (bytes[i] == b'\r' && i + 1 < n && bytes[i + 1] == b'\n'))
                            {
                                // SAFETY: run is verified ASCII.
                                output.push_str(unsafe { std::str::from_utf8_unchecked(run) });
                                output.push('\n');
                                i += if bytes[i] == b'\r' { 2 } else { 1 };
                                continue;
                            }
                            let mut pos = 0;
                            while pos < run.len() {
                                let space = MAX_PENDING_CHARS - self.column;
                                let take = (run.len() - pos).min(space);
                                self.ascii_line.extend_from_slice(&run[pos..pos + take]);
                                self.column += take;
                                pos += take;
                                if self.column == MAX_PENDING_CHARS && pos < run.len() {
                                    self.emit_line(output);
                                }
                            }
                        } else {
                            for &ch in run {
                                if self.column == MAX_PENDING_CHARS {
                                    self.emit_line(output);
                                }
                                if self.column == self.ascii_line.len() {
                                    self.ascii_line.push(ch);
                                } else {
                                    self.ascii_line[self.column] = ch;
                                }
                                self.column += 1;
                            }
                        }
                        continue;
                    }
                    match b {
                        b'\x1b' => self.escape = Escape::Start,
                        b'\r' => self.column = 0,
                        b'\x08' => self.column = self.column.saturating_sub(1),
                        b'\n' => {
                            self.emit_line(output);
                            output.push('\n');
                        }
                        _ => {}
                    }
                    i += 1;
                }
                Escape::Start => {
                    let b = bytes[i];
                    self.escape = match b {
                        b'[' => Escape::Csi(None),
                        b']' => Escape::Osc,
                        b'P' | b'X' | b'^' | b'_' => Escape::String,
                        b' '..=b'/' => Escape::Intermediate,
                        b'\x1b' => Escape::Start,
                        _ => Escape::Ground,
                    };
                    i += 1;
                }
                Escape::Csi(mut parameter) => {
                    while i < n {
                        let b = bytes[i];
                        i += 1;
                        if (0x40..=0x7e).contains(&b) {
                            if b == b'K' {
                                match parameter {
                                    None | Some(b'0') => self.ascii_line.truncate(self.column),
                                    Some(b'2') => {
                                        self.ascii_line.clear();
                                        self.column = 0;
                                    }
                                    _ => {}
                                }
                            }
                            self.escape = Escape::Ground;
                            break;
                        } else if b == b'\x1b' {
                            self.escape = Escape::Start;
                            break;
                        } else if matches!(b, 0x18 | 0x1a) {
                            self.escape = Escape::Ground;
                            break;
                        } else if parameter.is_none() && b.is_ascii_digit() {
                            parameter = Some(b);
                            self.escape = Escape::Csi(parameter);
                        } else if (0x20..=0x3f).contains(&b) {
                            parameter = Some(b'?');
                            self.escape = Escape::Csi(parameter);
                        } else {
                            self.escape = Escape::Ground;
                            break;
                        }
                    }
                }
                _ => {
                    self.consume(bytes[i] as char, output);
                    i += 1;
                }
            }
        }
    }

    fn consume(&mut self, ch: char, output: &mut String) {
        use Escape::*;
        self.escape = match self.escape {
            Osc if ch == '\x1b' => OscEnd,
            String if ch == '\x1b' => StringEnd,
            Osc | OscEnd if matches!(ch, '\x07' | '\u{9c}') => Ground,
            String | StringEnd if ch == '\u{9c}' => Ground,
            OscEnd | StringEnd if ch == '\\' => Ground,
            Osc | OscEnd if !matches!(ch, '\x18' | '\x1a') => {
                if ch == '\x1b' {
                    OscEnd
                } else {
                    Osc
                }
            }
            String | StringEnd if !matches!(ch, '\x18' | '\x1a') => {
                if ch == '\x1b' {
                    StringEnd
                } else {
                    String
                }
            }
            _ if matches!(ch, '\x18' | '\x1a') => Ground,
            _ if ch == '\x1b' => Start,
            Ground => match ch {
                '\u{9b}' => Csi(None),
                '\u{9d}' => Osc,
                '\u{90}' | '\u{98}' | '\u{9e}' | '\u{9f}' => String,
                _ => {
                    self.print(ch, output);
                    Ground
                }
            },
            Start => match ch {
                '[' => Csi(None),
                ']' => Osc,
                'P' | 'X' | '^' | '_' => String,
                ' '..='/' => Intermediate,
                _ => Ground,
            },
            Intermediate if matches!(ch, ' '..='/') => Intermediate,
            Csi(parameter) if matches!(ch, '@'..='~') => {
                if ch == 'K' {
                    match parameter {
                        None | Some(b'0') => {
                            self.ascii_line.truncate(self.column);
                            if self.column < self.cells.len() {
                                self.cells.truncate(self.column);
                                // If truncation cut off the trailing half of a wide glyph,
                                // drop the orphaned left half too.
                                if matches!(self.cells.last(), Some(Cell::Glyph { wide: true, .. }))
                                {
                                    self.cells.pop();
                                }
                            }
                        }
                        Some(b'2') => {
                            self.ascii_line.clear();
                            self.cells.clear();
                            self.column = 0;
                        }
                        _ => {}
                    }
                }
                Ground
            }
            Csi(None) if ch.is_ascii_digit() => Csi(Some(ch as u8)),
            Csi(_) if matches!(ch, ' '..='?') => Csi(Some(b'?')),
            _ => Ground,
        };
    }

    fn clear_cell_overlap(&mut self, col: usize) {
        if col >= self.cells.len() {
            return;
        }
        match self.cells[col] {
            Cell::WideTrail => {
                if col > 0 {
                    self.cells[col - 1] = Cell::Glyph {
                        ch: ' ',
                        combining: String::new(),
                        wide: false,
                    };
                }
            }
            Cell::Glyph { wide: true, .. } => {
                if col + 1 < self.cells.len() && matches!(self.cells[col + 1], Cell::WideTrail) {
                    self.cells[col + 1] = Cell::Glyph {
                        ch: ' ',
                        combining: String::new(),
                        wide: false,
                    };
                }
            }
            Cell::Glyph { wide: false, .. } => {}
        }
    }

    fn print(&mut self, ch: char, output: &mut String) {
        match ch {
            '\r' => self.column = 0,
            '\x08' => self.column = self.column.saturating_sub(1),
            '\n' => {
                self.emit_line(output);
                output.push('\n');
            }
            _ if !ch.is_control() || ch == '\t' => {
                self.promote_ascii_to_cells();
                let width = char_display_width(ch);
                if width == 0 {
                    // Attach zero-width combining/format marks to the preceding glyph
                    // without advancing the terminal column.
                    if let Some(prev) = self.column.checked_sub(1) {
                        let target = if matches!(self.cells.get(prev), Some(Cell::WideTrail)) {
                            prev.checked_sub(1)
                        } else {
                            Some(prev)
                        };
                        if let Some(idx) = target {
                            if let Some(Cell::Glyph { combining, .. }) = self.cells.get_mut(idx) {
                                combining.push(ch);
                            }
                        }
                    }
                    return;
                }
                if self.column + width > MAX_PENDING_CHARS {
                    self.emit_line(output);
                }
                if width == 2 {
                    self.clear_cell_overlap(self.column);
                    self.clear_cell_overlap(self.column + 1);
                    while self.cells.len() < self.column + 2 {
                        self.cells.push(Cell::Glyph {
                            ch: ' ',
                            combining: String::new(),
                            wide: false,
                        });
                    }
                    self.cells[self.column] = Cell::Glyph {
                        ch,
                        combining: String::new(),
                        wide: true,
                    };
                    self.cells[self.column + 1] = Cell::WideTrail;
                    self.column += 2;
                } else {
                    self.clear_cell_overlap(self.column);
                    let cell = Cell::Glyph {
                        ch,
                        combining: String::new(),
                        wide: false,
                    };
                    if self.column == self.cells.len() {
                        self.cells.push(cell);
                    } else if self.column > self.cells.len() {
                        while self.cells.len() < self.column {
                            self.cells.push(Cell::Glyph {
                                ch: ' ',
                                combining: String::new(),
                                wide: false,
                            });
                        }
                        self.cells.push(cell);
                    } else {
                        self.cells[self.column] = cell;
                    }
                    self.column += 1;
                }
            }
            _ => {}
        }
    }

    fn emit_line(&mut self, output: &mut String) {
        if !self.ascii_line.is_empty() {
            // SAFETY: ascii_line only ever stores ASCII bytes (0x00..=0x7f).
            output.push_str(unsafe { std::str::from_utf8_unchecked(&self.ascii_line) });
            self.ascii_line.clear();
        }
        if !self.cells.is_empty() {
            for cell in self.cells.drain(..) {
                if let Cell::Glyph { ch, combining, .. } = cell {
                    output.push(ch);
                    if !combining.is_empty() {
                        output.push_str(&combining);
                    }
                }
            }
        }
        self.column = 0;
    }
}

/// Terminal column width (0, 1, or 2) for a non-control scalar value.
/// Covers Unicode combining marks / zero-width joiners (0) and East Asian
/// Wide / Fullwidth / Emoji presentation blocks (2).
fn char_display_width(ch: char) -> usize {
    let cp = ch as u32;
    if cp < 0x0300 {
        return 1;
    }
    // Zero-width combining marks, variation selectors, ZWJ/ZWNJ, soft hyphen, BOM.
    if matches!(
        cp,
        0x0300..=0x036F
            | 0x0483..=0x0489
            | 0x0591..=0x05BD
            | 0x05BF
            | 0x05C1..=0x05C2
            | 0x05C4..=0x05C5
            | 0x05C7
            | 0x0610..=0x061A
            | 0x064B..=0x065F
            | 0x0670
            | 0x06D6..=0x06DC
            | 0x06DF..=0x06E4
            | 0x06E7..=0x06E8
            | 0x06EA..=0x06ED
            | 0x0730..=0x074A
            | 0x1AB0..=0x1AFF
            | 0x1DC0..=0x1DFF
            | 0x200B..=0x200F
            | 0x202A..=0x202E
            | 0x2060..=0x206F
            | 0x20D0..=0x20FF
            | 0xFE00..=0xFE0F
            | 0xFE20..=0xFE2F
            | 0xFEFF
            | 0xE0100..=0xE01EF
    ) {
        return 0;
    }
    // East Asian Wide / Fullwidth + common terminal-wide Emoji ranges.
    if matches!(
        cp,
        0x1100..=0x115F
            | 0x231A..=0x231B
            | 0x2329..=0x232A
            | 0x23E9..=0x23EC
            | 0x23F0
            | 0x23F3
            | 0x25FD..=0x25FE
            | 0x2614..=0x2615
            | 0x2648..=0x2653
            | 0x267F
            | 0x2693
            | 0x26A1
            | 0x26AA..=0x26AB
            | 0x26BD..=0x26BE
            | 0x26C4..=0x26C5
            | 0x26CE
            | 0x26D4
            | 0x26EA
            | 0x26F2..=0x26F3
            | 0x26F5
            | 0x26FA
            | 0x26FD
            | 0x2705
            | 0x270A..=0x270B
            | 0x2728
            | 0x274C
            | 0x274E
            | 0x2753..=0x2755
            | 0x2757
            | 0x2795..=0x2797
            | 0x27B0
            | 0x27BF
            | 0x2B1B..=0x2B1C
            | 0x2B50
            | 0x2B55
            | 0x2E80..=0x303E
            | 0x3041..=0x33FF
            | 0x3400..=0x4DBF
            | 0x4E00..=0xA4CF
            | 0xA960..=0xA97C
            | 0xAC00..=0xD7A3
            | 0xF900..=0xFAFF
            | 0xFE10..=0xFE19
            | 0xFE30..=0xFE6F
            | 0xFF00..=0xFF60
            | 0xFFE0..=0xFFE6
            | 0x1F004
            | 0x1F0CF
            | 0x1F18E
            | 0x1F191..=0x1F19A
            | 0x1F1E6..=0x1F251
            | 0x1F300..=0x1F64F
            | 0x1F680..=0x1F6FF
            | 0x1F900..=0x1FAFF
            | 0x20000..=0x2FFFD
            | 0x30000..=0x3FFFD
    ) {
        return 2;
    }
    1
}
