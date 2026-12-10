import { escapeRegExp } from "@/lib/utils";

/**
 * The one table of words that ask for a password, passphrase or one-time code, by language. The core
 * sorts keyboard-interactive questions by the same words, split by class, in
 * `src-tauri/crates/sshastra-core/src/ssh/secret-prompt-words.json`; add a word to both. A send
 * Trigger never answers a line that mentions one (`mentionsSecret`), and Broadcast pauses when a
 * recipient's cursor line is a prompt for one (`looksLikePasswordPrompt`). Extend it here.
 */
export const secretPromptWords: Readonly<Record<string, readonly string[]>> = {
  en: [
    "password", "passphrase", "passcode", "pin", "otp", "one-time code", "one time code", "one-time password",
    "one time password", "verification code", "authentication code", "security code", "token code", "2fa", "mfa",
  ],
  de: ["passwort", "kennwort", "bestätigungscode"],
  fr: ["mot de passe", "phrase secrète", "code de vérification"],
  es: ["contraseña", "código de verificación"],
  pt: ["senha", "código de verificação"],
  ru: ["пароль", "код подтверждения"],
  nl: ["wachtwoord"],
  pl: ["hasło"],
  it: ["codice di verifica"],
  tr: ["şifre", "parola"],
  sv: ["lösenord"],
  da: ["adgangskode"],
  nb: ["passord"],
  fi: ["salasana"],
  cs: ["heslo"],
  hu: ["jelszó"],
  el: ["κωδικός", "κωδικός επαλήθευσης"],
  vi: ["mật khẩu"],
  id: ["kata sandi", "kata laluan"],
  ar: ["كلمة المرور"],
  he: ["סיסמה"],
  hi: ["पासवर्ड"],
  th: ["รหัสผ่าน"],
  zh: ["密码", "验证码", "口令", "动态密码", "动态口令", "一次性密码"],
  "zh-Hant": ["密碼", "驗證碼", "動態密碼", "一次性密碼"],
  ja: ["パスワード", "暗証", "認証コード", "確認コード", "ワンタイムパスワード"],
  ko: ["비밀번호", "암호", "인증 코드", "인증번호"],
};

/** Scripts written without spaces between words: their words match inside a longer run of letters. */
const unspaced = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;
const escape = (word: string) => escapeRegExp(word).replace(/[ -]/g, "[ -]");
const words = Object.values(secretPromptWords).flat();
const secretWord = new RegExp(
  [
    `(?<![\\p{L}\\p{N}_])(?:${words.filter((word) => !unspaced.test(word)).map(escape).join("|")})(?![\\p{L}\\p{N}_])`,
    ...words.filter((word) => unspaced.test(word)).map(escape),
  ].join("|"),
  "iu",
);

/** A prompt is short: a line longer than this is output, not a question. */
const maxPromptLength = 200;

/** `line` mentions a password, passphrase or one-time code anywhere. */
export function mentionsSecret(line: string): boolean {
  return secretWord.test(line);
}

/**
 * `line` (the text before the cursor) asks for a secret: it mentions one and ends with a colon,
 * as `Password:`, `[sudo] password for tester:` or `密码：` do, and is short.
 */
export function looksLikePasswordPrompt(line: string): boolean {
  const prompt = line.trimEnd();
  return prompt.length <= maxPromptLength && /[:：]$/u.test(prompt) && mentionsSecret(prompt);
}
