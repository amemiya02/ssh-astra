import { describe, expect, it } from "vitest";
import { maskSecrets, parseSnippet, snippetDate, type SnippetContext } from "./snippet-template";

const posix = (values: [string, string][] = [], context: SnippetContext = {}) =>
  ({ values: new Map(values), shell: "posix" as const, context });

function expand(command: string, values: [string, string][] = [], context: SnippetContext = {}) {
  const { values: map, ...options } = posix(values, context);
  return parseSnippet(command).expand(map, options);
}

it("uses one value per variable, taking the first declared default", () => {
  const template = parseSnippet("echo ${路径} ${路径:/srv:a} ${路径:/ignored} ${file}");
  expect(template.variables).toEqual([{ name: "路径", kind: "text", defaultValue: "/srv:a" }, { name: "file", kind: "text" }]);
  expect(expand("echo ${路径} ${路径:/srv:a} ${路径:/ignored} ${file}", [["file", "${路径}"]]))
    .toEqual({ text: "echo /srv:a /srv:a /srv:a '${路径}'", secrets: [] });
  expect(expand("echo ${路径} ${路径:/srv:a} ${file}", [["路径", "/work"], ["file", "report"]]))
    .toEqual({ text: "echo /work /work report", secrets: [] });
});

it("leaves escaped placeholders and shell syntax literal and keeps default punctuation", () => {
  const command = "printf '%s\\n' \\${HOME} ${#HOME} ${HOME%/} ${!ref} ${@:2} ${suffix:a\\}b\\\\c\\d}";
  const template = parseSnippet(command);
  expect(template.variables).toEqual([{ name: "suffix", kind: "text", defaultValue: String.raw`a}b\c\d` }]);
  expect(template.context).toEqual([]);
  expect(template.expand(new Map(), { shell: "posix", context: {} }))
    .toEqual({ text: "printf '%s\\n' ${HOME} ${#HOME} ${HOME%/} ${!ref} ${@:2} 'a}b\\c\\d'", secrets: [] });
});

it("reports unfilled required variables in order while accepting an empty default", () => {
  expect(expand("${first} ${empty:} ${second} ${first}", [["second", ""]])).toEqual({ missing: ["first", "second"] });
  expect(expand("${first} ${empty:} ${second} ${first}", [["first", "x"], ["second", " y "]]))
    .toEqual({ text: "x  ' y ' x", secrets: [] });
});

it("inserts a ${=name} value as typed, unquoted, sharing the variable with its quoted uses", () => {
  const template = parseSnippet("ls ${=flags:-la} ${dir} && echo ${=dir} ${=pick|a b|c}");
  expect(template.variables).toEqual([
    { name: "flags", kind: "text", defaultValue: "-la" },
    { name: "dir", kind: "text" },
    { name: "pick", kind: "choice", options: ["a b", "c"] },
  ]);
  expect(template.expand(new Map([["flags", "-l -a"], ["dir", "my dir"]]), posix()))
    .toEqual({ text: "ls -l -a 'my dir' && echo my dir a b", secrets: [] });
  // A control character is refused as for a quoted value; `\${=x}` stays literal.
  expect(expand("echo ${=x}", [["x", "a\x1bb"]])).toEqual({ unsafe: ["x"] });
  expect(expand("echo \\${=x}")).toEqual({ text: "echo ${=x}", secrets: [] });
});

describe("variable types", () => {
  it("offers a choice of options, the first chosen by default", () => {
    const template = parseSnippet("deploy ${env|staging|prod|it\\|s} --to ${env}");
    expect(template.variables).toEqual([{ name: "env", kind: "choice", options: ["staging", "prod", "it|s"] }]);
    expect(template.expand(new Map(), posix())).toEqual({ text: "deploy staging --to staging", secrets: [] });
    expect(template.expand(new Map([["env", "it|s"]]), posix())).toEqual({ text: "deploy 'it|s' --to 'it|s'", secrets: [] });
  });

  it("keeps a secret required and marks where each copy of it went", () => {
    const template = parseSnippet("mysql -p${*password} && echo ${*password}");
    expect(template.variables).toEqual([{ name: "password", kind: "secret" }]);
    expect(template.expand(new Map(), posix())).toEqual({ missing: ["password"] });
    expect(template.expand(new Map([["password", "pa ss"]]), posix())).toEqual({
      text: " mysql -p'pa ss' && echo 'pa ss'",
      secrets: [[9, 16], [25, 32]],
    });
  });

  it("starts every command holding a secret with a space, which keeps it out of Command history", () => {
    const command = "export A=${*token}\nfoo \\\n  bar\necho 'x\ny' ${*token}\ncat <<EOF\n${*token}\nEOF\n  ls";
    expect(expand(command, [["token", "t"]])).toEqual({
      text: " export A=t\n foo \\\n  bar\n echo 'x\ny' t\n cat <<EOF\nt\nEOF\n  ls",
      secrets: [[10, 11], [37, 38], [50, 51]],
    });
  });

  it("is still one variable when a secret is used again without its mark", () => {
    expect(parseSnippet("${token} ${*token}").variables).toEqual([{ name: "token", kind: "secret" }]);
  });
});

describe("context variables", () => {
  const context: SnippetContext = {
    address: "10.0.0.5", user: "deploy", cwd: "/srv/my app", selection: "it's", clipboard: "a\nb", date: "2026-11-29", time: "14:03:05",
  };

  it("fills in the Host, directory, selection, clipboard and date, escaped like any value", () => {
    const command = "scp ${@user}@${@address}:${@cwd}/x . # ${@selection} ${@clipboard} ${@date}T${@time}";
    expect(parseSnippet(command).context).toEqual([
      { name: "user" }, { name: "address" }, { name: "cwd" }, { name: "selection" }, { name: "clipboard" }, { name: "date" }, { name: "time" },
    ]);
    expect(expand(command, [], context)).toEqual({
      text: "scp deploy@10.0.0.5:'/srv/my app'/x . # 'it'\\''s' 'a\nb' 2026-11-29T14:03:05",
      secrets: [],
    });
  });

  it("uses a default, then asks, when the context has no value", () => {
    const template = parseSnippet("grep ${@selection:error} ${@cwd} ${@user}");
    expect(template.fields({ user: "root" })).toEqual([{ name: "@cwd", kind: "text", context: "cwd" }]);
    expect(template.expand(new Map(), posix([], { user: "root" }))).toEqual({ missing: ["@cwd"] });
    expect(template.expand(new Map([["@cwd", "/tmp"]]), posix([], { user: "root" })))
      .toEqual({ text: "grep error /tmp root", secrets: [] });
  });

  it("leaves unknown context names literal and keeps them apart from a variable of the same name", () => {
    const template = parseSnippet("${@nope} ${cwd} ${@cwd}");
    expect(template.variables).toEqual([{ name: "cwd", kind: "text" }]);
    expect(template.expand(new Map([["cwd", "mine"]]), posix([], { cwd: "/srv" })))
      .toEqual({ text: "${@nope} mine /srv", secrets: [] });
  });

  it("only asks for the clipboard when a Snippet uses it", () => {
    expect(parseSnippet("echo ${@clipboard:x}").uses("clipboard")).toBe(true);
    expect(parseSnippet("echo ${clipboard}").uses("clipboard")).toBe(false);
  });

  it("writes the local date and time", () => {
    expect(snippetDate(new Date(2026, 0, 2, 3, 4, 5))).toEqual({ date: "2026-01-02", time: "03:04:05" });
  });
});

describe("escaping for the target shell", () => {
  it("quotes a value for where it sits in the command", () => {
    const command = "echo ${v} '${v}' \"${v}\"";
    const values = new Map([["v", "it's $x"]]);
    expect(parseSnippet(command).expand(values, { shell: "posix", context: {} }))
      .toEqual({ text: String.raw`echo 'it'\''s $x' 'it'\''s $x' ""'it'\''s $x'""`, secrets: [] });
    expect(parseSnippet(command).expand(values, { shell: "fish", context: {} }))
      .toEqual({ text: String.raw`echo 'it\'s $x' 'it\'s $x' "it's \$x"`, secrets: [] });
  });

  it("names a variable whose value cannot be typed safely", () => {
    expect(expand("echo ${v} ${w}", [["v", "a\u0007"], ["w", "ok"]])).toEqual({ unsafe: ["v"] });
  });
});

describe("hiding secrets", () => {
  it("masks each secret in the text and in the matches shown for it", () => {
    const text = " rm -rf 'top secret' && echo ok\n dd of=/dev/sda s3cr3t";
    const secrets: [number, number][] = [[8, 20], [48, 54]];
    expect(maskSecrets(text, secrets, [{ line: 1, column: 2, text: "rm -rf" }, { line: 2, column: 5, text: "of=/dev/sda" }]))
      .toEqual({
        text: " rm -rf •••••• && echo ok\n dd of=/dev/sda ••••••",
        dangers: [{ line: 1, column: 2, text: "rm -rf" }, { line: 2, column: 5, text: "of=/dev/sda" }],
      });
    expect(maskSecrets("x=abc", [[2, 5]], [{ line: 1, column: 1, text: "x=abc" }]))
      .toEqual({ text: "x=••••••", dangers: [{ line: 1, column: 1, text: "x=••••••" }] });
  });
});
