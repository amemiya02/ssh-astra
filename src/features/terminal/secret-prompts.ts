/**
 * The one table of words that ask for a password, passphrase or one-time code, by language. A send
 * Trigger never answers a line that mentions one (`mentionsSecret`), and Broadcast pauses when a
 * recipient's cursor line is a prompt for one (`looksLikePasswordPrompt`). Extend it here.
 */
export const secretPromptWords: Readonly<Record<string, readonly string[]>> = {
  en: [
    "password", "passphrase", "passcode", "pin", "otp", "one-time code", "one time code", "verification code",
    "authentication code", "security code", "2fa", "mfa",
  ],
  de: ["passwort", "kennwort"],
  fr: ["mot de passe", "phrase secrète", "code de vérification"],
  es: ["contraseña", "código de verificación"],
  pt: ["senha", "código de verificação"],
  ru: ["пароль"],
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
  el: ["κωδικός"],
  vi: ["mật khẩu"],
  id: ["kata sandi", "kata laluan"],
  ar: ["كلمة المرور"],
  he: ["סיסמה"],
  hi: ["पासवर्ड"],
  th: ["รหัสผ่าน"],
  zh: ["密码", "验证码", "口令"],
  "zh-Hant": ["密碼", "驗證碼"],
  ja: ["パスワード", "暗証"],
  ko: ["비밀번호", "암호"],
};

/** Scripts written without spaces between words: their words match inside a longer run of letters. */
const unspaced = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;
const escape = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[ -]/g, "[ -]");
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
