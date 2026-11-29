import type { DangerousCommand } from "@/features/terminal/dangerous-commands";
import { insertValue, quotingAfter, type Quoting, type SnippetShell } from "./snippet-escape";

/**
 * Snippet syntax, beside shell text that stays literal:
 * - `${name}`, `${name:default}`: a text variable;
 * - `${name|first|second}`: a choice, the first option chosen by default;
 * - `${=name}` (with `:default` or `|options` too): the same variable, inserted as typed instead of
 *   quoted, so the shell splits and expands it (several options, a glob);
 * - `${*name}`: a secret: masked in the app's questions and kept out of Command history (each of
 *   its commands starts with a space), but typed like any text, so the screen shows it unless the
 *   program reading it turns echo off, and logs, Recordings and saved screens can hold it;
 * - `${@address}` and the other {@link contextVariables}: filled in from the Terminal, optionally
 *   with `:default` for when it has no value, and asked for when it has neither.
 * A backslash before `$` keeps a placeholder literal. Every other value is escaped for the target shell.
 */
export const contextVariables = ["address", "user", "cwd", "selection", "clipboard", "date", "time"] as const;
export type ContextVariable = (typeof contextVariables)[number];
/** The values a run supplies; a missing or empty one counts as none. */
export type SnippetContext = Partial<Record<ContextVariable, string>>;

export type SnippetVariable =
  | { name: string; kind: "text"; defaultValue?: string }
  | { name: string; kind: "choice"; options: string[] }
  | { name: string; kind: "secret"; defaultValue?: string };

/** A value the run asks for: a variable, or a context variable with no value (`@name`). */
export type SnippetField = SnippetVariable | { name: `@${ContextVariable}`; kind: "text"; context: ContextVariable };

/** Start and end offsets of one inserted secret in the expanded text. */
export type SecretRange = [number, number];

export type Expansion =
  | { text: string; secrets: SecretRange[] }
  | { missing: string[] }
  | { unsafe: string[] };

interface ExpandOptions {
  shell: SnippetShell;
  context: SnippetContext;
}

type Part = string | { variable: string; asTyped?: true } | { context: ContextVariable };

const isContext = (name: string): name is ContextVariable => (contextVariables as readonly string[]).includes(name);
const unescape = (text: string) => text.replace(/\\([}\\])/g, "$1");
/** Options split at each `|` that no backslash escapes, then unescaped. */
function splitOptions(text: string): string[] {
  const options: string[] = [];
  let option = "";
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (char === "\\" && /[}\\|]/.test(text[index + 1] ?? "")) option += text[++index];
    else if (char === "|") {
      options.push(option);
      option = "";
    } else option += char;
  }
  return [...options, option];
}

// A backslash can escape a placeholder, or a closing brace (and `|` in options) inside it.
const placeholder = new RegExp((String.raw`(\\*)\$\{(?:\*(?<secret>NAME)|(?<sigil>[@=]?)(?<name>NAME)` +
  String.raw`(?::(?<fallback>(?:\\[}\\]|[^\\}]|\\(?![}\\]))*)|\|(?<options>(?:\\[}\\|]|[^\\}]|\\(?![}\\|]))*))?)\}`)
  .replaceAll("NAME", String.raw`[\p{L}_][\p{L}\p{M}\p{N}_]*`), "gu");

/** The local date and time a run fills in for `${@date}` and `${@time}`. */
export function snippetDate(now: Date): Pick<SnippetContext, "date" | "time"> {
  const pad = (value: number) => String(value).padStart(2, "0");
  return {
    date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    time: `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`,
  };
}

/**
 * Parse once so the prompt and expansion agree on variable order, types and defaults. `shared` gives
 * declarations made elsewhere (another step of the same Snippet), which win over this text's own.
 */
export function parseSnippet(command: string, shared: readonly SnippetVariable[] = []) {
  const parts: Part[] = [];
  const declared = new Map<string, SnippetVariable | undefined>();
  const secret = new Set<string>();
  const contextDefaults = new Map<ContextVariable, string | undefined>();
  let end = 0;
  for (const match of command.matchAll(placeholder)) {
    const [literal, slashes = ""] = match;
    const groups = match.groups!;
    parts.push(command.slice(end, match.index));
    end = match.index + literal.length;
    const isLiteral = slashes.length % 2 === 1
      || (groups.sigil === "@" && (!isContext(groups.name!) || groups.options !== undefined));
    if (isLiteral) {
      parts.push(slashes.length % 2 === 1 ? literal.slice(1) : literal);
      continue;
    }
    parts.push(slashes);
    if (groups.secret !== undefined) {
      const name = groups.secret;
      secret.add(name);
      if (!declared.has(name)) declared.set(name, undefined);
      parts.push({ variable: name });
    } else if (groups.sigil === "@") {
      const name = groups.name as ContextVariable;
      if (contextDefaults.get(name) === undefined) contextDefaults.set(name, groups.fallback && unescape(groups.fallback));
      parts.push({ context: name });
    } else {
      const name = groups.name!;
      if (declared.get(name) === undefined) {
        if (groups.options !== undefined) {
          const options = [...new Set(splitOptions(groups.options))];
          declared.set(name, { name, kind: "choice", options });
        } else if (groups.fallback !== undefined) {
          declared.set(name, { name, kind: "text", defaultValue: unescape(groups.fallback) });
        } else if (!declared.has(name)) {
          declared.set(name, undefined);
        }
      }
      parts.push(groups.sigil === "=" ? { variable: name, asTyped: true } : { variable: name });
    }
  }
  parts.push(command.slice(end));

  const sharedByName = new Map(shared.map((variable) => [variable.name, variable]));
  for (const { name, kind } of shared) if (kind === "secret" && declared.has(name)) secret.add(name);
  const variables: SnippetVariable[] = [...declared].map(([name, variable]): SnippetVariable => {
    const sharedVariable = sharedByName.get(name);
    if (sharedVariable) return sharedVariable;
    if (secret.has(name)) {
      const defaultValue = variable?.kind === "text" ? variable.defaultValue : undefined;
      return defaultValue === undefined ? { name, kind: "secret" } : { name, kind: "secret", defaultValue };
    }
    return variable ?? { name, kind: "text" };
  });
  const byName = new Map(variables.map((variable) => [variable.name, variable]));
  const context = [...contextDefaults].map(([name, defaultValue]) => defaultValue === undefined ? { name } : { name, defaultValue });

  /** A context variable's value: the run's context, then what the user typed, then its default. */
  const contextValue = (name: ContextVariable, values: ReadonlyMap<string, string>, supplied: SnippetContext) =>
    supplied[name] || values.get(`@${name}`) || contextDefaults.get(name);

  return {
    /** The variables in the order they first appear. */
    variables,
    /** The context variables used, in the order they first appear. */
    context,
    uses: (name: ContextVariable) => contextDefaults.has(name),
    /** What a run must ask for, given what the context supplies. */
    fields(supplied: SnippetContext): SnippetField[] {
      const asked = context.filter(({ name, defaultValue }) => !supplied[name] && defaultValue === undefined)
        .map(({ name }): SnippetField => ({ name: `@${name}` as const, kind: "text", context: name }));
      return [...variables, ...asked];
    },
    expand(values: ReadonlyMap<string, string>, { shell, context: supplied }: ExpandOptions): Expansion {
      const valueOf = (part: Exclude<Part, string>): string | undefined => {
        if ("context" in part) return contextValue(part.context, values, supplied);
        const variable = byName.get(part.variable)!;
        if (variable.kind === "choice") {
          const chosen = values.get(variable.name);
          return chosen !== undefined && variable.options.includes(chosen) ? chosen : variable.options[0];
        }
        const typed = values.get(variable.name);
        if (variable.defaultValue !== undefined) return typed ?? variable.defaultValue;
        return typed || undefined;
      };
      const label = (part: Exclude<Part, string>) => "context" in part ? `@${part.context}` : part.variable;

      const missing = new Set<string>();
      const unsafe = new Set<string>();
      for (const part of parts) {
        if (typeof part !== "string" && valueOf(part) === undefined) missing.add(label(part));
      }
      if (missing.size > 0) return { missing: [...missing] };

      let text = "";
      let quoting: Quoting = "bare";
      const secrets: SecretRange[] = [];
      const commandStarts = new CommandStarts(shell);
      for (const part of parts) {
        if (typeof part === "string") {
          for (const piece of part.split(/(?<=\n)/)) {
            quoting = quotingAfter(piece, shell, quoting);
            text += piece;
            if (piece.endsWith("\n")) quoting = commandStarts.lineEnd(text, quoting);
          }
          continue;
        }
        const asTyped = "variable" in part && part.asTyped === true;
        const inserted = asTyped ? typedValue(valueOf(part)!) : insertValue(valueOf(part)!, shell, quoting);
        if (asTyped && inserted !== null) quoting = quotingAfter(inserted, shell, quoting);
        if (inserted === null) {
          unsafe.add(label(part));
          continue;
        }
        if ("variable" in part && secret.has(part.variable) && inserted) secrets.push([text.length, text.length + inserted.length]);
        text += inserted;
      }
      if (unsafe.size > 0) return { unsafe: [...unsafe] };
      return secrets.length > 0 ? hideFromHistory(text, secrets, commandStarts.offsets) : { text, secrets };
    },
  };
}

/** A `${=name}` value as typed; `null` with a control character other than a line break or tab. */
function typedValue(value: string): string | null {
  const text = value.replace(/\r\n?/g, "\n");
  return /[^\P{Cc}\n\t]/u.test(text) ? null : text;
}

/** Where commands start in an expanded text: line starts outside quotes, continuations and here-documents. */
class CommandStarts {
  readonly offsets = [0];
  private lineStart = 0;
  private lineQuoting: Quoting = "bare";
  private hereDocument: string | null = null;

  constructor(private readonly shell: SnippetShell) {}

  /** Called after each line break; returns the quoting the next line starts with. */
  lineEnd(text: string, quoting: Quoting): Quoting {
    const line = text.slice(this.lineStart, -1);
    const posixLike = this.shell !== "cmd" && this.shell !== "powershell";
    this.lineStart = text.length;
    if (this.hereDocument !== null) {
      // A here-document's lines are data: quotes in them open nothing.
      if (line.replace(/^\t+/, "") === this.hereDocument) this.hereDocument = null;
      return this.lineQuoting = "bare";
    }
    const opened = posixLike && this.lineQuoting === "bare" && /<<-?\s*(['"]?)([\w.-]+)\1/.exec(line.replaceAll("<<<", ""));
    if (opened) {
      this.hereDocument = opened[2]!;
      return this.lineQuoting = "bare";
    }
    if (quoting === "bare" && !(posixLike && line.endsWith("\\"))) this.offsets.push(text.length);
    return this.lineQuoting = quoting;
  }
}

/**
 * Starts each command with a space: shells and Command history leave such a line out of their
 * history (bash `ignorespace`, zsh `HIST_IGNORE_SPACE`, fish always), so a secret is not kept.
 */
function hideFromHistory(text: string, secrets: SecretRange[], starts: number[]): Expansion {
  let result = "";
  let from = 0;
  const added: number[] = [];
  for (const start of starts) {
    if (start >= text.length || /[ \t\n]/.test(text[start]!)) continue;
    result += text.slice(from, start) + " ";
    from = start;
    added.push(start);
  }
  result += text.slice(from);
  const shift = (offset: number) => offset + added.filter((start) => start <= offset).length;
  return { text: result, secrets: secrets.map(([start, end]) => [shift(start), shift(start) + end - start]) };
}

const mask = "••••••";

/**
 * `text` with each secret replaced by a fixed mask, so its length does not show either, and the
 * dangerous commands found in `text` moved onto the masked text.
 */
export function maskSecrets(text: string, secrets: readonly SecretRange[], dangers: readonly DangerousCommand[]) {
  const ordered = [...secrets].sort(([a], [b]) => a - b);
  let masked = "";
  let from = 0;
  for (const [start, end] of ordered) {
    masked += text.slice(from, start) + mask;
    from = end;
  }
  masked += text.slice(from);

  /** An offset in `text` as an offset in `masked`; inside a secret, its mask's start or end. */
  const move = (offset: number, edge: "start" | "end") => {
    let shift = 0;
    for (const [start, end] of ordered) {
      if (offset <= start) break;
      if (offset < end) return start + shift + (edge === "end" ? mask.length : 0);
      shift += mask.length - (end - start);
    }
    return offset + shift;
  };
  const lineStarts = (value: string) => [0, ...[...value.matchAll(/\r\n|\r|\n/g)].map((match) => match.index + match[0].length)];
  const textLines = lineStarts(text);
  const maskedLines = lineStarts(masked);
  return {
    text: masked,
    dangers: dangers.map((danger) => {
      const start = textLines[danger.line - 1]! + danger.column - 1;
      const from = move(start, "start");
      const to = move(start + danger.text.length, "end");
      let line = 0;
      while (line + 1 < maskedLines.length && maskedLines[line + 1]! <= from) line++;
      return { line: line + 1, column: from - maskedLines[line]! + 1, text: masked.slice(from, to) };
    }),
  };
}
