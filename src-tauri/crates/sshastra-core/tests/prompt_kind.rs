//! Keyboard-interactive questions are sorted into password, one-time code
//! and other, from their text in many languages and whether they echo.

use sshastra_core::ssh::{classify_prompt, PromptKind};

#[test]
fn account_passwords_are_password_questions() {
    for text in [
        "Password: ",
        "password:",
        "tester@web-01's password: ",
        "(tester@web-01) Password:",
        "Password for tester@example.com: ",
        "[sudo] Passwort für tester: ",
        "Kennwort: ",
        "Mot de passe : ",
        "Contraseña: ",
        "Senha: ",
        "Пароль: ",
        "Wachtwoord: ",
        "Hasło: ",
        "Şifre: ",
        "Lösenord: ",
        "Salasana: ",
        "Heslo: ",
        "Jelszó: ",
        "Κωδικός πρόσβασης: ",
        "Mật khẩu: ",
        "Kata sandi: ",
        "密码：",
        "请输入登录密码:",
        "口令:",
        "密碼：",
        "パスワード: ",
        "비밀번호: ",
        "암호: ",
    ] {
        assert_eq!(
            classify_prompt(text, false),
            PromptKind::Password,
            "{text:?}"
        );
    }
}

#[test]
fn verification_codes_are_one_time_codes_even_when_they_say_password() {
    for text in [
        "Verification code: ",
        "Enter your verification code:",
        "One-time password (OATH) for `tester': ",
        "OTP: ",
        "Enter PASSCODE: ",
        "Passcode or option (1-3): ",
        "Authentication code: ",
        "2FA token: ",
        "MFA code: ",
        "Code de vérification : ",
        "Código de verificación: ",
        "Código de verificação: ",
        "Codice di verifica: ",
        "Bestätigungscode: ",
        "Код подтверждения: ",
        "Κωδικός επαλήθευσης: ",
        "验证码：",
        "请输入动态密码:",
        "动态口令：",
        "驗證碼：",
        "動態密碼：",
        "認証コード: ",
        "ワンタイムパスワード: ",
        "인증 코드: ",
    ] {
        assert_eq!(
            classify_prompt(text, false),
            PromptKind::OneTimeCode,
            "{text:?}"
        );
        // A code may be shown while typed; it is still a code.
        assert_eq!(
            classify_prompt(text, true),
            PromptKind::OneTimeCode,
            "{text:?}"
        );
    }
}

#[test]
fn everything_else_is_other() {
    for (text, echo) in [
        ("Enter passphrase for key: ", false),
        ("Enter PIN for 'token': ", false),
        ("Username: ", true),
        ("Press Enter to continue", true),
        ("Your choice: ", true),
        ("compass: ", false),
        ("Passwords must match", true),
        ("", false),
        // A password question that shows the answer is not one to fill.
        ("Password: ", true),
    ] {
        assert_eq!(classify_prompt(text, echo), PromptKind::Other, "{text:?}");
    }
}
