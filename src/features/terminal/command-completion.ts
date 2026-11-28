import type { FileEntry } from "@/lib/ipc/files";
import { quoteDroppedPaths } from "./dropped-paths";
import { isPlainCommandText } from "./history-suggestion";

interface Argument {
  path?: string;
  optional?: boolean;
  variadic?: boolean;
}

interface Option {
  names: readonly string[];
  args?: readonly Argument[];
  persistent?: boolean;
  equals?: boolean;
}

interface Command {
  names: readonly string[];
  args?: readonly Argument[];
  options?: readonly Option[];
  subcommands?: readonly Command[];
}

export interface CompletionCandidate {
  label: string;
  /** The whole word that replaces the plan's `fragment`. */
  insert: string;
}

interface PathQuery {
  directory: string;
  directoriesOnly: boolean;
  prefix: string;
  typedDirectory: string;
  /** The word starts with an unquoted `~/`, which must stay unquoted. */
  tilde: boolean;
}

export interface CompletionPlan {
  /** What the user typed of the word being completed, as typed (quotes and escapes included). */
  fragment: string;
  candidates: CompletionCandidate[];
  paths?: PathQuery;
  missingDirectory?: boolean;
}

type Quote = "" | "'" | '"';
type Word = { value: string; quote: Quote; tilde: boolean; start: number };

export const completionLimit = 40;
const filename = /^[^/\p{C}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]+$/u;
const ordinaryPath = /^[A-Za-z0-9_./-]+$/;

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** A simple Bourne shell command. Decline substitutions, operators, globs and incomplete escapes. */
function readWords(line: string): { previous: Word[]; current: Word } | undefined {
  if (!isPlainCommandText(line)) return;
  const previous: Word[] = [];
  const empty = (start: number): Word => ({ value: "", quote: "", tilde: false, start });
  let current = empty(0);
  let started = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (char === current.quote) {
      current.quote = "";
    } else if (char === "\\" && current.quote !== "'") {
      const next = line[++i];
      if (next === undefined) return;
      if (current.quote === '"' && !['$', '`', '"', "\\"].includes(next)) current.value += "\\";
      current.value += next;
    } else if (current.quote === "'") {
      current.value += char;
    } else if (current.quote === '"') {
      if (/[$`!]/.test(char)) return;
      current.value += char;
    } else if (char === "'" || char === '"') {
      current.quote = char;
    } else if (char === " ") {
      if (started) previous.push(current);
      current = empty(i + 1);
      started = false;
      continue;
    } else {
      if (/[;&|<>(){}$`!*?[\]#]/.test(char) || (char === "=" && !started)) return;
      if (char === "~" && !started) {
        if (line[i + 1] !== "/") return;
        current.tilde = true;
      }
      current.value += char;
    }
    started = true;
  }
  return { previous, current };
}

type Match = CompletionCandidate & { exact: boolean };

/** Matches whatever the case; the names typed in the same case come first. */
function byPrefix(found: Map<string, Match>): CompletionCandidate[] {
  return [...found.values()]
    .sort((a, b) => Number(b.exact) - Number(a.exact) || compare(a.label, b.label))
    .slice(0, completionLimit)
    .map(({ label, insert }) => ({ label, insert }));
}

const startsWithAnyCase = (text: string, prefix: string) => text.toLowerCase().startsWith(prefix.toLowerCase());

/** Catalog names are plain words, so each replaces the fragment unquoted. */
function names(entries: readonly (Command | Option)[], current: Word): CompletionCandidate[] {
  const candidates = new Map<string, Match>();
  for (const entry of entries) {
    for (const name of entry.names) {
      if (!startsWithAnyCase(name, current.value)) continue;
      const separator = "equals" in entry && entry.equals ? "=" : " ";
      candidates.set(name, { label: name, insert: name + separator, exact: name.startsWith(current.value) });
    }
  }
  return byPrefix(candidates);
}

function planPath(
  current: Word, fragment: string, argument: Argument | undefined, cwd: string | undefined, candidates: CompletionCandidate[] = [],
): CompletionPlan {
  if (!argument?.path) return { fragment, candidates };
  // Tilde expansion only applies to an unquoted leading tilde. Named-user homes
  // and bare tilde expand according to the shell, so they are left to the shell.
  if (current.tilde && !current.value.startsWith("~/")) return { fragment, candidates };
  if (!cwd?.startsWith("/") || /[\p{Cc}\p{Cs}]/u.test(cwd)) return { fragment, candidates, missingDirectory: true };
  const boundary = current.value.lastIndexOf("/") + 1;
  const typedDirectory = current.value.slice(0, boundary);
  const directory = current.value.startsWith("/") || current.tilde
    ? typedDirectory
    : cwd.endsWith("/") ? cwd + typedDirectory : cwd + "/" + typedDirectory;
  return {
    fragment,
    candidates,
    paths: {
      directory,
      directoriesOnly: argument.path === "directory",
      prefix: current.value.slice(boundary),
      typedDirectory,
      tilde: current.tilde,
    },
  };
}

/**
 * Computes static candidates and the one directory needed for a path argument.
 * Accepting a candidate deletes `fragment` and types the candidate's `insert`.
 */
export function planCompletion(catalog: readonly Command[], line: string, cwd?: string): CompletionPlan {
  const words = readWords(line);
  if (!words) return { fragment: "", candidates: [] };
  const { previous, current } = words;
  const fragment = line.slice(current.start);
  const command = previous.shift();
  if (!command) return { fragment, candidates: names(catalog, current) };
  const root = catalog.find((entry) => entry.names.includes(command.value));
  if (!root) return { fragment, candidates: [] };
  let node: Command = root;
  let options = node.options ?? [];
  let endOptions = false;
  let optionArgs: readonly Argument[] = [];
  let positional = 0;

  for (const { value } of previous) {
    const argument = optionArgs[0];
    if (argument && !(!endOptions && value.startsWith("-") && (argument.optional || argument.variadic))) {
      if (!argument.variadic) optionArgs = optionArgs.slice(1);
      continue;
    }
    optionArgs = [];
    if (!endOptions && value === "--") {
      endOptions = true;
      continue;
    }
    if (!endOptions && value.startsWith("-") && value !== "-") {
      const flag = value.split("=", 1)[0];
      const option = options.find(({ names }) => names.some((name) => name === flag));
      // An unknown flag can take a value and shift every subsequent argument.
      if (!option) return { fragment, candidates: [] };
      optionArgs = option.args ?? [];
      if (value.includes("=") && !optionArgs[0]?.variadic) optionArgs = optionArgs.slice(1);
      continue;
    }
    const child: Command | undefined = !endOptions && positional === 0
      ? node.subcommands?.find((entry) => entry.names.includes(value))
      : undefined;
    if (child) {
      options = [...child.options ?? [], ...options.filter((option) => option.persistent)];
      node = child;
    } else if (!node.args?.[positional]?.variadic) {
      positional++;
    }
  }

  const argument = optionArgs[0];
  const mayStartOption = !endOptions && (!argument || argument.optional || argument.variadic);
  if (mayStartOption && current.value.startsWith("-")) {
    const separator = current.value.indexOf("=");
    if (separator < 0) return { fragment, candidates: names(options, current) };
    const key = current.value.slice(0, separator);
    // Only the value after a plainly typed `--option=` is replaced.
    if (!fragment.startsWith(key + "=")) return { fragment, candidates: [] };
    const option = options.find(({ names }) => names.includes(key));
    const value = { ...current, value: current.value.slice(separator + 1), tilde: false };
    return planPath(value, fragment.slice(separator + 1), option?.args?.[0], cwd);
  }
  if (argument) return planPath(current, fragment, argument, cwd);
  const candidates = positional === 0 && !endOptions ? names(node.subcommands ?? [], current) : [];
  const plan = planPath(current, fragment, node.args?.[positional], cwd, candidates);
  return !endOptions && !current.value && candidates.length === 0 && !plan.paths && !plan.missingDirectory
    ? { fragment, candidates: names(options, current) }
    : plan;
}

/**
 * Directory results are untrusted. Only a literal, visible basename can reach the terminal, and
 * it replaces the whole typed word, so a name in another case than the typed prefix is spelt right.
 */
export function completePaths(query: PathQuery, entries: readonly Pick<FileEntry, "name" | "kind" | "linkTarget">[]): CompletionCandidate[] {
  const candidates = new Map<string, Match>();
  for (const { name, kind, linkTarget } of entries) {
    if (!filename.test(name) || name === "." || name === ".." || !startsWithAnyCase(name, query.prefix) ||
      (name.startsWith(".") && !query.prefix.startsWith("."))) continue;
    const directory = kind === "dir" || linkTarget === "dir";
    if (query.directoriesOnly && !directory) continue;
    // At the start of a word, a leading dash could be read as an option.
    if (!query.typedDirectory && query.prefix.startsWith("-")) continue;
    const dotSlash = !query.typedDirectory && name.startsWith("-") ? "./" : "";
    const path = query.typedDirectory + dotSlash + name;
    const word = query.tilde ? literalWord(path.slice(2), "~/") : literalWord(path);
    if (word === null) continue;
    const label = path + (directory ? "/" : "");
    candidates.set(label, { label, insert: word + (directory ? "/" : " "), exact: name.startsWith(query.prefix) });
  }
  return byPrefix(candidates);
}

function literalWord(path: string, unquoted = ""): string | null {
  if (!path || ordinaryPath.test(path)) return unquoted + path;
  const quoted = quoteDroppedPaths("sh", [path]);
  return quoted === null ? null : unquoted + quoted;
}
