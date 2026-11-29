import { describe, expect, it } from "vitest";
import coreWords from "../../../src-tauri/crates/sshastra-core/src/ssh/secret-prompt-words.json";
import { looksLikePasswordPrompt, mentionsSecret, secretPromptWords } from "./secret-prompts";

describe("looksLikePasswordPrompt", () => {
  it.each([
    "Password: ",
    "password:",
    "[sudo] password for tester: ",
    "tester@web-01's password: ",
    "Enter passphrase for key '/home/tester/.ssh/id_ed25519': ",
    "(current) UNIX password:",
    "Retype new password:",
    "Password for 'https://tester@example.com': ",
    "Verification code: ",
    "Enter PIN for 'token': ",
    "One-time password (OATH) for `tester': ",
    "[sudo] 密码： ",
    "tester 的密碼：",
    "パスワード: ",
    "[sudo] Passwort für tester: ",
    "Mot de passe : ",
    "Contraseña: ",
    "Senha: ",
    "Пароль: ",
    "[sudo] пароль для tester: ",
    "암호: ",
    "비밀번호: ",
    "Wachtwoord: ",
    "Hasło: ",
    "Parola: ",
    "Lösenord: ",
    "Adgangskode: ",
    "Salasana: ",
    "Heslo: ",
    "Şifre: ",
    "Jelszó: ",
    "Κωδικός πρόσβασης: ",
    "Mật khẩu: ",
    "Kata sandi: ",
  ])("knows %j as a password prompt", (line) => {
    expect(looksLikePasswordPrompt(line)).toBe(true);
  });

  it.each([
    "",
    "tester@web-01:~$ ",
    "tester@web-01:~$ grep password config.yml",
    "Password changed.",
    "passwd: password updated successfully",
    "Sorry, try again.",
    "Last login: Mon Nov 23 10:00:00 2026",
    "compass: ",
    "Spinning: ",
    `${"x".repeat(300)} password: `,
  ])("does not take %j for one", (line) => {
    expect(looksLikePasswordPrompt(line)).toBe(false);
  });

  it("has words for every language it lists", () => {
    for (const [language, words] of Object.entries(secretPromptWords)) {
      expect(words.length, language).toBeGreaterThan(0);
    }
  });
});

describe("mentionsSecret", () => {
  it("finds a secret word anywhere in a line, in any listed language", () => {
    expect(mentionsSecret("Enter the verification code we sent")).toBe(true);
    expect(mentionsSecret("Ihr Passwort ist abgelaufen")).toBe(true);
    expect(mentionsSecret("请输入验证码")).toBe(true);
    expect(mentionsSecret("build finished")).toBe(false);
    expect(mentionsSecret("compass heading")).toBe(false);
  });
});

describe("secretPromptWords", () => {
  it("lists exactly the words the core sorts keyboard-interactive questions by", () => {
    const sorted = (words: readonly string[]) => [...new Set(words.map((word) => word.toLowerCase()))].sort();
    const core = [...coreWords.oneTimeCode, ...coreWords.otherSecret, ...coreWords.password];
    expect(sorted(Object.values(secretPromptWords).flat())).toEqual(sorted(core));
  });
});
