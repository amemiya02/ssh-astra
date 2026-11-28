import catalog from "./completion-catalog.json";

/** A finished command, as its Command mark tells it. */
export interface FinishedCommand {
  commandLine: string;
  exitCode: number;
  /** Its output, soft-wrapped rows joined into logical lines. */
  output: string;
}

/** A suggestion for a command that just finished: a command line to fill in, or a link to open. */
export interface CommandFix {
  rule: CommandFixRule["id"];
  kind: "command" | "link";
  text: string;
}

interface CommandFixRule {
  id: "gitSetUpstream" | "openMergeRequest" | "similarCommand" | "twoDashes" | "unknownCommand" | "freePort";
  kind: CommandFix["kind"];
  /** Matched against the whole command line. */
  commandLine: RegExp;
  /** Tried in order against the end of the output; the first match counts. */
  output: readonly RegExp[];
  /** Which exit codes the rule applies to: 0, any other, or exactly one. */
  exit: "success" | "failure" | number;
  /** The suggestion; nothing when the match gives no usable one. */
  suggest(match: RegExpExecArray, command: FinishedCommand): string | undefined;
}

/** Characters a suggestion copies from output into a command line: no quoting or shell syntax. */
const plainWord = String.raw`[\w./@+#,:%=~-]+(?!\S)`;

interface Word {
  text: string;
  start: number;
}

const words = (commandLine: string): Word[] =>
  [...commandLine.matchAll(/\S+/g)].map((match) => ({ text: match[0], start: match.index }));

const replaceWord = (commandLine: string, word: Word, text: string) =>
  commandLine.slice(0, word.start) + text + commandLine.slice(word.start + word.text.length);

/** Leading `NAME=value` assignments before the program. */
const isAssignment = (word: Word) => /^[A-Za-z_]\w*=/.test(word.text);

/** Options of these programs whose value is the next word. */
const optionsWithValue: Record<string, readonly string[]> = { git: ["-C", "-c"] };

/**
 * Puts `fix` in place of `typo` when `typo` is the subcommand of `program`
 * in the command line: its first word that is no option or option value.
 * With no program, `typo` must be the program itself.
 */
function correctWord(commandLine: string, program: string | null, typo: string, fix: string): string | undefined {
  if (!new RegExp(`^${plainWord}$`).test(fix)) return;
  const all = words(commandLine);
  let index = all.findIndex((word) => !isAssignment(word));
  if (index === -1) return;
  if (program !== null) {
    if (all[index]!.text.split("/").at(-1) !== program) return;
    for (index++; index < all.length && /^[-+]/.test(all[index]!.text); index++) {
      if (optionsWithValue[program]?.includes(all[index]!.text)) index++;
    }
  }
  const word = all[index];
  return word?.text === typo ? replaceWord(commandLine, word, fix) : undefined;
}

/** The program's name, without its directory, after any leading assignments. */
const programOf = (commandLine: string): string | null =>
  words(commandLine).find((word) => !isAssignment(word))?.text.split("/").at(-1) ?? null;

/** Whether two words are one insertion, deletion, substitution or swap of neighbours apart. */
function oneEditApart(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length === b.length) {
    if (a.slice(i + 1) === b.slice(i + 1)) return true;
    return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
  }
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

/** Programs a mistyped command name is compared with. */
const knownCommands: readonly string[] = [...new Set([
  ...catalog.flatMap((entry) => entry.names),
  "sudo", "vim", "apt", "kill", "top", "tmux", "cargo", "node", "yarn", "pnpm", "clear", "which", "exit", "python3",
])];

/** The one known command a name is a typo of. */
function knownCommand(name: string): string | undefined {
  if (name.length < 2) return;
  const near = knownCommands.filter((known) => oneEditApart(name, known));
  return near.length === 1 ? near[0] : undefined;
}

/** Ports in the messages programs print when another process holds them. */
const portInUse: readonly RegExp[] = [
  /\bEADDRINUSE\b.*?:(\d{1,5})\b/,
  /:(\d{1,5}): bind: address already in use/i,
  /address already in use.*?\bport (\d{1,5})\b/i,
  /bind\(\) to \S*?:(\d{1,5}) failed \(\d+: address already in use\)/i,
  /\bport (\d{1,5}) is (?:already )?in use\b/i,
  /address already in use[^\n]*?(?:0\.0\.0\.0|127\.0\.0\.1|localhost|\[?::1?\]?):(\d{1,5})\b/i,
];

/**
 * Common failures and hints with a known next step, first match wins.
 * A suggestion is only ever filled in, never run.
 */
export const commandFixRules: readonly CommandFixRule[] = [
  {
    id: "gitSetUpstream",
    kind: "command",
    commandLine: /^\s*git\s+push\b/,
    output: [new RegExp(String.raw`git push --set-upstream (${plainWord}) (${plainWord})`)],
    exit: "failure",
    suggest: ([, remote, branch]) => `git push --set-upstream ${remote} ${branch}`,
  },
  {
    id: "openMergeRequest",
    kind: "link",
    commandLine: /^\s*git\s+push\b/,
    // The line after a hosting service's hint names the page that opens a merge (pull) request.
    output: [/^remote:\s*(?:to create a merge request|create (?:a )?(?:new )?pull request)\b.*\n(?:remote:\s*\n)?remote:\s*(\S+)/im],
    exit: "success",
    suggest: ([, url]) => (/^https?:\/\/[^\s"'<>`]+$/.test(url!) ? url : undefined),
  },
  {
    id: "similarCommand",
    kind: "command",
    commandLine: /^\s*(?:[A-Za-z_]\w*=\S*\s+)*(?:\S*\/)?(?:git|cargo|npm)\s/,
    output: [
      /^git: '(\S+)' is not a git command\.[\s\S]*?^The most similar commands? (?:is|are)\s*\n\s*(\S+)/m,
      /no such (?:sub)?command: `(\S+)`[\s\S]*?(?:Did you mean|a command with a similar name exists:) `(\S+)`/,
      /^Unknown command: "(\S+)"\s*\n[\s\S]*?Did you mean (?:this|one of these)\?\s*\n\s*npm (\S+)/m,
    ],
    exit: "failure",
    suggest: ([, typo, fix], { commandLine }) => correctWord(commandLine, programOf(commandLine), typo!, fix!),
  },
  {
    id: "twoDashes",
    kind: "command",
    commandLine: /^\s*(?:[A-Za-z_]\w*=\S*\s+)*(?:\S*\/)?git\s/,
    output: [/error: did you mean `--([\w-]+)` \(with two dashes\)\?/],
    exit: "failure",
    suggest: ([, option], { commandLine }) => {
      const word = words(commandLine).find((candidate) => candidate.text === `-${option}`);
      return word && replaceWord(commandLine, word, `--${option}`);
    },
  },
  {
    id: "unknownCommand",
    kind: "command",
    commandLine: /\S/,
    output: [
      // The shell's own hint (Debian and Ubuntu's command-not-found) names the command.
      /^Command '(\S+)' not found, did you mean:\s*\n\s*command '(\S+)' from/m,
      /(?:^|\s)(\S+): command not found$/m,
      /command not found: (\S+)$/m,
    ],
    exit: 127,
    suggest: ([, name, hint], { commandLine }) => {
      const fix = hint ?? knownCommand(name!);
      return fix && correctWord(commandLine, null, name!, fix);
    },
  },
  {
    id: "freePort",
    kind: "command",
    commandLine: /\S/,
    output: portInUse,
    exit: "failure",
    suggest: ([, port]) => {
      const number = Number(port);
      return number > 0 && number < 65536 ? `kill $(lsof -t -iTCP:${number} -sTCP:LISTEN)` : undefined;
    },
  },
];

/** The output lines rules look at, from its end. */
const outputLines = 40;

const exitMatches = (exit: CommandFixRule["exit"], code: number) =>
  exit === "success" ? code === 0 : exit === "failure" ? code !== 0 : code === exit;

/** The rule table's suggestion for a finished command, if one applies. */
export function commandFix(command: FinishedCommand): CommandFix | undefined {
  const candidates = commandFixRules.filter((rule) => exitMatches(rule.exit, command.exitCode) && rule.commandLine.test(command.commandLine));
  if (candidates.length === 0) return;
  const tail = command.output.split("\n").slice(-outputLines).join("\n");
  for (const rule of candidates) {
    for (const pattern of rule.output) {
      const match = pattern.exec(tail);
      const text = match && rule.suggest(match, command);
      if (text) return { rule: rule.id, kind: rule.kind, text };
    }
  }
}
