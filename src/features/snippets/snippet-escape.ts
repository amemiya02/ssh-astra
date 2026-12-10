/**
 * How a Snippet value is written into a command so the shell reads it back as exactly that text.
 * Pure: the Snippet runner, a run on several Hosts and multi-step Snippets all pass the shell in.
 */

/**
 * The quoting rules a value is written with. `unknown` is a remote shell, which the app cannot
 * name: its forms read the same in bash, zsh and fish.
 */
export type SnippetShell = "posix" | "fish" | "powershell" | "cmd" | "unknown";

/** Where a placeholder sits in the command: outside quotes, or inside `'…'`, `"…"` or `$'…'`. */
export type Quoting = "bare" | "single" | "double" | "ansi";

const posixShells = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh", "ksh93", "mksh", "yash", "posh", "bash.exe"]);

/** The rules for a shell program (a name or a path, as a Local terminal reports it). */
export function snippetShell(program: string | undefined): SnippetShell {
  const name = program?.split(/[/\\]/).at(-1)?.replace(/^-/, "").toLowerCase();
  if (!name) return "unknown";
  if (posixShells.has(name)) return "posix";
  if (name === "fish") return "fish";
  if (["pwsh", "pwsh.exe", "powershell", "powershell.exe"].includes(name)) return "powershell";
  if (name === "cmd" || name === "cmd.exe") return "cmd";
  return "unknown";
}

/** Characters each shell reads literally outside quotes, so a value made only of them needs none. */
const plain: Record<SnippetShell, RegExp> = {
  posix: /^[\w@%+:,./-][\w@%+=:,./-]*$/,
  fish: /^[\w@+=:,./-]+$/,
  unknown: /^[\w@+:,./-][\w@+=:,./-]*$/,
  powershell: /^[\w./:\\][\w./:\\-]*$/,
  cmd: /^[\w./:\\+@-]+$/,
};

const posixQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
const fishQuote = (value: string) => `'${value.replace(/[\\']/g, "\\$&")}'`;
/** Quoted runs with every quote and backslash escaped outside them: the same text in bash, zsh and fish. */
const portableQuote = (value: string) => value.split(/([\\'])/).filter(Boolean)
  .map((part) => part === "'" || part === "\\" ? `\\${part}` : `'${part}'`).join("");
const powershellQuote = (value: string) => `'${value.replace(/['‘’‚‛]/gu, "$&$&")}'`;

/**
 * `value` written so the shell reads it literally at a placeholder with `quoting`; `null` when it
 * cannot be (a control character other than a line break or tab, or what cmd.exe always expands).
 * An empty value writes nothing, so an empty default leaves an argument out.
 */
export function insertValue(value: string, shell: SnippetShell, quoting: Quoting): string | null {
  const text = value.replace(/\r\n?/g, "\n");
  if (/[^\P{Cc}\n\t]/u.test(text)) return null;
  if (text === "") return "";
  switch (shell) {
    case "posix":
    case "unknown": {
      const quote = shell === "posix" ? posixQuote : portableQuote;
      const fishToo = shell === "unknown";
      if (quoting === "bare") return plain[shell].test(text) ? text : quote(text);
      if (quoting === "single") {
        if (fishToo) return text.replace(/[\\']/g, (char) => char === "'" ? `'\\''` : `'\\\\'`);
        return text.replaceAll("'", `'\\''`);
      }
      if (quoting === "ansi") return text.replace(/[\\']/g, "\\$&");
      // Inside double quotes `$`, `` ` `` and history's `!` cannot all be escaped in place.
      return /["\\$`!]/.test(text) ? `"${quote(text)}"` : text;
    }
    case "fish":
      if (quoting === "bare") return plain.fish.test(text) ? text : fishQuote(text);
      if (quoting === "double") return text.replace(/["\\$]/g, "\\$&");
      return text.replace(/[\\']/g, "\\$&");
    case "powershell":
      if (quoting === "bare") return plain.powershell.test(text) ? text : powershellQuote(text);
      if (quoting === "double") return text.replace(/[`$"“”„]/gu, "`$&");
      return text.replace(/['‘’‚‛]/gu, "$&$&");
    case "cmd":
      // cmd.exe expands `%` and delayed `!` even inside quotes, and a line break ends the command.
      if (/["%!\n]/.test(text)) return null;
      return quoting === "bare" && !plain.cmd.test(text) ? `"${text}"` : text;
  }
}

/** The quoting in force at the end of `text`, read with `shell`'s rules from outside quotes. */
export function quotingAt(text: string, shell: SnippetShell): Quoting {
  return quotingAfter(text, shell, "bare");
}

const psSingleQuote = /['‘’‚‛]/;
const psDoubleQuote = /["“”„]/;
const commentStartBefore = /[\s;&|({`]/;

/** Continues {@link quotingAt} from `quoting` over more literal text. */
export function quotingAfter(text: string, shell: SnippetShell, quoting: Quoting): Quoting {
  // A remote shell is most likely bash or zsh, so its command reads with their rules.
  const escape = shell === "powershell" ? "`" : shell === "cmd" ? "^" : "\\";
  const isSingle = (c: string) => c === "'" || (shell === "powershell" && psSingleQuote.test(c));
  const isDouble = (c: string) => c === '"' || (shell === "powershell" && psDoubleQuote.test(c));
  let state = quoting;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    switch (state) {
      case "bare":
        if (char === "#" && shell !== "cmd" && (index === 0 || commentStartBefore.test(text[index - 1]!))) {
          const nl = text.indexOf("\n", index + 1);
          if (nl === -1) return state;
          index = nl;
        } else if (char === escape) index++;
        else if (isDouble(char)) state = "double";
        else if (isSingle(char) && shell !== "cmd") state = "single";
        else if (char === "$" && text[index + 1] === "'" && (shell === "posix" || shell === "unknown")) {
          state = "ansi";
          index++;
        }
        break;
      case "single":
        if (shell === "fish" && char === "\\" && (text[index + 1] === "\\" || text[index + 1] === "'")) index++;
        else if (shell === "powershell" && isSingle(char) && text[index + 1] !== undefined && isSingle(text[index + 1]!)) index++;
        else if (isSingle(char)) state = "bare";
        break;
      case "ansi":
        if (char === "\\") index++;
        else if (char === "'") state = "bare";
        break;
      case "double":
        if (char === escape && shell !== "cmd") index++;
        else if (shell === "powershell" && isDouble(char) && text[index + 1] !== undefined && isDouble(text[index + 1]!)) index++;
        else if (isDouble(char)) state = "bare";
        break;
    }
  }
  return state;
}
