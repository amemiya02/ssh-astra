//! What a keyboard-interactive question asks for, read from its text. Only a
//! `Password` question may be answered with the Host's saved password; a
//! `OneTimeCode` answer is never saved and never sent twice.
//!
//! The words are `secret-prompt-words.json`, the same words the front end's
//! `secretPromptWords` lists (a front-end test holds the two together).

use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PromptKind {
    /// The account's password, typed without echo.
    Password,
    /// A verification code, one-time password or token code.
    OneTimeCode,
    /// Anything else (a passphrase, a PIN, a menu choice, a user name).
    Other,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Words {
    one_time_code: Vec<String>,
    other_secret: Vec<String>,
    password: Vec<String>,
}

fn words() -> &'static Words {
    static WORDS: OnceLock<Words> = OnceLock::new();
    WORDS.get_or_init(|| {
        let mut words: Words = serde_json::from_str(include_str!("secret-prompt-words.json"))
            .expect("secret-prompt-words.json is valid");
        for list in [
            &mut words.one_time_code,
            &mut words.other_secret,
            &mut words.password,
        ] {
            for word in list.iter_mut() {
                *word = normalize(word);
            }
        }
        words
    })
}

/// Sorts one question. Codes win over passwords ("One-time password:",
/// "动态密码："); a password question that echoes its answer is `Other`.
pub fn classify_prompt(text: &str, echo: bool) -> PromptKind {
    let text = normalize(text);
    let words = words();
    let mentions = |list: &[String]| list.iter().any(|word| contains_word(&text, word));
    if mentions(&words.one_time_code) {
        PromptKind::OneTimeCode
    } else if mentions(&words.other_secret) {
        PromptKind::Other
    } else if !echo && mentions(&words.password) {
        PromptKind::Password
    } else {
        PromptKind::Other
    }
}

/// A prompt is short: a longer line is output, not a question.
const MAX_PROMPT_LENGTH: usize = 200;

/// `line` (the text before the cursor) asks for a secret: it mentions a
/// password, passphrase or code and ends with a colon, as `Password:`,
/// `[sudo] password for tester:` or `密码：` do. The front end's
/// `looksLikePasswordPrompt` reads lines the same way.
pub fn looks_like_secret_prompt(line: &str) -> bool {
    let prompt = line.trim_end();
    if prompt.chars().count() > MAX_PROMPT_LENGTH || !prompt.ends_with([':', '：']) {
        return false;
    }
    let text = normalize(prompt);
    let words = words();
    [&words.one_time_code, &words.other_secret, &words.password]
        .iter()
        .any(|list| list.iter().any(|word| contains_word(&text, word)))
}

/// Lower case, with a hyphen read as a space ("one-time" = "one time").
fn normalize(text: &str) -> String {
    text.to_lowercase().replace('-', " ")
}

/// Scripts written without spaces: their words match inside a longer run.
fn unspaced(c: char) -> bool {
    matches!(c,
        '\u{0E00}'..='\u{0E7F}'   // Thai
        | '\u{1100}'..='\u{11FF}' // Hangul Jamo
        | '\u{3040}'..='\u{30FF}' // Hiragana, Katakana
        | '\u{3400}'..='\u{4DBF}' // CJK Extension A
        | '\u{4E00}'..='\u{9FFF}' // CJK
        | '\u{AC00}'..='\u{D7AF}' // Hangul syllables
    )
}

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// `word` appears in `text`: anywhere for an unspaced script, else as a
/// whole word.
fn contains_word(text: &str, word: &str) -> bool {
    if word.chars().any(unspaced) {
        return text.contains(word);
    }
    text.match_indices(word).any(|(start, _)| {
        let before = text[..start].chars().next_back();
        let after = text[start + word.len()..].chars().next();
        !before.is_some_and(is_word_char) && !after.is_some_and(is_word_char)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_asking_for_a_secret_looks_like_a_secret_prompt() {
        for line in [
            "Password: ",
            "[sudo] password for tester:",
            "Enter passphrase for key '/home/t/.ssh/id':",
            "Verification code:",
            "密码：",
        ] {
            assert!(looks_like_secret_prompt(line), "{line:?}");
        }
        for line in [
            "tester@ssh:~$ ",
            "password",
            "Your password expires in 5 days.",
            "passwords:",
            &format!("password {}:", "x".repeat(200)),
        ] {
            assert!(!looks_like_secret_prompt(line), "{line:?}");
        }
    }

    #[test]
    fn the_word_table_loads_and_every_class_has_words() {
        let words = words();
        assert!(!words.one_time_code.is_empty());
        assert!(!words.other_secret.is_empty());
        assert!(!words.password.is_empty());
    }
}
