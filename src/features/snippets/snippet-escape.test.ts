import { describe, expect, it } from "vitest";
import { insertValue, quotingAt, snippetShell } from "./snippet-escape";

describe("the shell a Terminal runs", () => {
  it.each([
    ["bash", "posix"], ["/bin/zsh", "posix"], ["-zsh", "posix"], ["dash", "posix"], ["fish", "fish"],
    ["/opt/homebrew/bin/fish", "fish"], ["pwsh.exe", "powershell"], ["powershell.exe", "powershell"],
    ["cmd.exe", "cmd"], ["tcsh", "unknown"], [undefined, "unknown"],
  ] as const)("treats %s as %s", (program, shell) => {
    expect(snippetShell(program)).toBe(shell);
  });
});

describe("a value outside quotes", () => {
  it.each([
    // bash
    ["bash", "/var/log", "/var/log"],
    ["bash", "my file", "'my file'"],
    ["bash", "it's $HOME; rm -rf / `x` \\n", "'it'\\''s $HOME; rm -rf / `x` \\n'"],
    // zsh: a leading `=` or `~` would expand, so it is quoted
    ["zsh", "=ls", "'=ls'"],
    ["zsh", "~/x", "'~/x'"],
    ["zsh", "a*b", "'a*b'"],
    // fish: a backslash and a quote are escaped inside single quotes
    ["fish", "it's", String.raw`'it\'s'`],
    ["fish", String.raw`C:\dir\\`, String.raw`'C:\\dir\\\\'`],
    ["fish", "(date) $USER", "'(date) $USER'"],
    // unknown remote shell: one form that bash, zsh and fish read the same way
    [undefined, "it's", String.raw`'it'\''s'`],
    [undefined, String.raw`a\'b`, String.raw`'a'\\\''b'`],
    ["pwsh", "it’s $env:HOME", "'it’’s $env:HOME'"],
    ["pwsh", "-Force", "'-Force'"],
    ["cmd.exe", "a & b", '"a & b"'],
  ] as const)("in %s, %s becomes %s", (program, value, expected) => {
    expect(insertValue(value, snippetShell(program), "bare")).toBe(expected);
  });

  it("inserts nothing for an empty value, so an empty default leaves the argument out", () => {
    expect(insertValue("", "posix", "bare")).toBe("");
    expect(insertValue("", "fish", "double")).toBe("");
  });
});

describe("a value inside quotes", () => {
  it.each([
    ["bash", "double", "fix the bug", "fix the bug"],
    ["bash", "double", 'say "hi" $USER !', `"'say "hi" $USER !'"`],
    ["zsh", "single", "it's", String.raw`it'\''s`],
    ["zsh", "single", "plain words", "plain words"],
    ["bash", "ansi", String.raw`a'\b`, String.raw`a\'\\b`],
    [undefined, "single", String.raw`it's \ `, String.raw`it'\''s '\\' `],
    ["fish", "double", 'say "hi" $USER \\', String.raw`say \"hi\" \$USER \\`],
    ["fish", "single", "it's \\", String.raw`it\'s \\`],
    [undefined, "double", "$HOME", `"'$HOME'"`],
    ["pwsh", "double", 'a "b" $c `d', 'a `"b`" `$c ``d'],
    ["pwsh", "single", "it's", "it''s"],
    ["cmd.exe", "double", "a & b", "a & b"],
  ] as const)("in %s, inside %s quotes, %s becomes %s", (program, quoting, value, expected) => {
    expect(insertValue(value, snippetShell(program), quoting)).toBe(expected);
  });
});

describe("values that cannot be typed safely", () => {
  it("keeps line breaks and tabs inside quotes but refuses other control characters", () => {
    expect(insertValue("a\nb", "posix", "bare")).toBe("'a\nb'");
    expect(insertValue("a\r\nb\tc", "fish", "bare")).toBe("'a\nb\tc'");
    expect(insertValue("a\u0003b", "posix", "bare")).toBeNull();
    expect(insertValue("\u001b[31m", "unknown", "double")).toBeNull();
  });

  it("refuses what cmd.exe would expand even inside quotes", () => {
    expect(insertValue("100%", "cmd", "bare")).toBeNull();
    expect(insertValue('say "x"', "cmd", "double")).toBeNull();
    expect(insertValue("a\nb", "cmd", "bare")).toBeNull();
  });
});

describe("where a placeholder sits", () => {
  it.each([
    ["posix", "echo ", "bare"],
    ["posix", "echo 'a ", "single"],
    ["posix", "echo 'a' \"b ", "double"],
    ["posix", "echo \"it's ", "double"],
    ["posix", "echo \\' ", "bare"],
    ["posix", "printf $'a\\' ", "ansi"],
    ["posix", "echo 'a\\' ", "bare"],
    ["fish", "echo 'a\\' ", "single"],
    ["powershell", "echo 'it''s ", "single"],
    ["powershell", "echo \"a`\" ", "double"],
    ["cmd", "echo \"a ", "double"],
    ["cmd", "echo 'a ", "bare"],
  ] as const)("in %s, after %s the quoting is %s", (shell, before, quoting) => {
    expect(quotingAt(before, shell)).toBe(quoting);
  });
});
