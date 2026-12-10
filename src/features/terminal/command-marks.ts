import type { IMarker, Terminal } from "@xterm/xterm";
import type { ShellIntegrationEvent } from "@/lib/ipc/terminal";
import { hideRows, showRows, type HiddenRow } from "./buffer-fold";
import { screenText } from "./screen-text";
import { findLast, registerRowMarker } from "./xterm-helpers";

/** One executed command's place in a Terminal's screen history. */
export interface CommandMark {
  /** The buffer line of its prompt. */
  readonly line: number;
  readonly commandLine: string | null;
  /**
   * The command line came from this Terminal's Shell integration hook, its marker carrying the
   * shell's check value. Output can imitate any other (OSC 133 / 633, or markers without the
   * value), so Run again asks before typing it.
   */
  readonly trusted: boolean;
  /** The directory reported at its prompt. */
  readonly cwd?: string;
  /** Epoch milliseconds. */
  readonly startedAt: number;
  readonly endedAt?: number;
  /** Missing while running, or when the shell never reported it (its Connection dropped). */
  readonly exitCode?: number;
}

interface Cell {
  line: number;
  column: number;
}

/** A Terminal's Command marks by normal-buffer line, carried with its screen to another Window. */
export interface CommandMarkSnapshot {
  prompt: Cell;
  cwd?: string;
  command?: Cell & { commandLine: string | null; startedAt: number; trusted?: true };
  end?: Cell & { exitCode?: number; endedAt: number };
  /** Its output was folded; the screen it travels with shows it unfolded. */
  folded?: true;
  /** Guessed from Enter without markers: only `prompt` is known. */
  guess?: true;
}

export interface CommandMarkOptions {
  /** Shell integration reports this Terminal's commands; Enter and other shells' markers then add none. */
  integrated?: () => boolean;
}

type MarkerKind = "prompt" | "start" | "end";

/** A place in the normal buffer; the marker follows its line through scrolling and reflow. */
interface Position {
  marker: IMarker;
  column: number;
}

interface Mark {
  prompt: Position;
  cwd?: string;
  command?: Position & { commandLine: string | null; startedAt: number; trusted: boolean };
  end?: Position & { exitCode?: number; endedAt: number };
  /** Its output rows taken out of the screen, and the blank row left in their place. */
  fold?: { marker: IMarker; rows: HiddenRow[] };
  view: CommandMark;
}

/** Where a folded command's output was. */
export interface Folded {
  /** The normal-buffer line of the row left in place of its output, and its marker. */
  line: number;
  marker: IMarker;
  /** How many rows of output it hides. */
  rows: number;
}

const markerKinds: Partial<Record<ShellIntegrationEvent["type"], MarkerKind>> = {
  promptStart: "prompt",
  commandStart: "start",
  commandEnd: "end",
};

/** Positions the parser saw that the core has not reported yet. */
const maxPendingPositions = 16;

function markerKind(data: string): MarkerKind | undefined {
  if (data === "prompt") return "prompt";
  if (data.startsWith("start;")) return "start";
  if (data.startsWith("end;")) return "end";
}

/** A marker on a normal-buffer line, also while a full-screen program has the alternate buffer. */
function normalMarker(xterm: Terminal, line: number): IMarker | undefined {
  const buffer = xterm.buffer.normal;
  if (line < 0 || line >= buffer.length) return;
  if (xterm.buffer.active.type === "normal") return registerRowMarker(xterm, line, buffer);
  // xterm 6 registers public markers only in the active buffer.
  const { _core } = xterm as unknown as { _core: { buffers: { normal: { addMarker(line: number): IMarker } } } };
  return _core.buffers.normal.addMarker(line);
}

const cell = ({ marker, column }: Position): Cell => ({ line: marker.line, column });

/** A command line in OSC 633 `E`, where `\\` and `\xAB` escape bytes. */
function unescapeCommandLine(text: string): string {
  return text.replace(/\\(\\|x([0-9a-fA-F]{2}))/g, (_, escaped: string, hex?: string) =>
    hex ? String.fromCharCode(parseInt(hex, 16)) : escaped);
}

function percentDecode(text: string): string | undefined {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}

/** The directory in an OSC 7 `file://host/path` report. */
function cwdFromUrl(url: string): string | undefined {
  const rest = url.startsWith("file://") ? url.slice("file://".length) : undefined;
  const slash = rest?.indexOf("/") ?? -1;
  return slash === -1 ? undefined : percentDecode(rest!.slice(slash));
}

/**
 * The Command marks of one Terminal. The parser records where each Shell
 * integration marker was drawn; the core's event for it, which arrives after
 * its whole chunk of output, supplies the command line and exit code.
 * Without Shell integration, the OSC 133 / 633 markers a shell sends by
 * itself make whole marks, and failing those `enter()` guesses them.
 */
export function attachCommandMarks(xterm: Terminal, options: CommandMarkOptions = {}) {
  const integrated = options.integrated ?? (() => false);
  const marks: Mark[] = [];
  const byView = new Map<CommandMark, Mark>();
  const foldedMarks = new Set<Mark>();
  /** Low-confidence marks where Enter was pressed, kept apart: they only serve jumping. */
  const guesses: Mark[] = [];
  const pending: { kind: MarkerKind; position?: Position }[] = [];
  let lastJump: { mark: Mark; viewportY: number } | undefined;
  let selection: { anchor: number; start: number; end: number } | undefined;
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((listener) => listener());

  const cursor = (): Cell => {
    const buffer = xterm.buffer.normal;
    return { line: buffer.baseY + buffer.cursorY, column: buffer.cursorX };
  };

  const at = ({ line, column }: Cell): Position | undefined => {
    const marker = normalMarker(xterm, line);
    return marker && { marker, column };
  };

  const disposePosition = (position: Position | undefined) => position?.marker.dispose();

  const drop = (mark: Mark) => {
    if (!byView.delete(mark.view)) return;
    const index = marks.indexOf(mark);
    if (index !== -1) marks.splice(index, 1);
    forgetFold(mark);
    disposePosition(mark.prompt);
    disposePosition(mark.command);
    disposePosition(mark.end);
    if (mark.command) changed();
  };

  const forgetFold = (mark: Mark) => {
    const fold = mark.fold;
    mark.fold = undefined;
    foldedMarks.delete(mark);
    fold?.marker.dispose();
  };

  const dropGuess = (mark: Mark) => {
    const index = guesses.indexOf(mark);
    if (index === -1) return;
    guesses.splice(index, 1);
    disposePosition(mark.prompt);
  };

  const viewOf = (mark: Mark): CommandMark => ({
    get line() { return mark.prompt.marker.line; },
    get commandLine() { return mark.command?.commandLine ?? null; },
    get trusted() { return mark.command?.trusted ?? false; },
    get cwd() { return mark.cwd; },
    get startedAt() { return mark.command?.startedAt ?? 0; },
    get endedAt() { return mark.end?.endedAt; },
    get exitCode() { return mark.end?.exitCode; },
  });

  const guess = (prompt: Position) => {
    const mark: Mark = { prompt, view: undefined! };
    mark.view = viewOf(mark);
    guesses.push(mark);
    prompt.marker.onDispose(() => dropGuess(mark));
  };

  const watch = (mark: Mark, position: Position) => {
    // Trimmed screen history disposes the marker; the whole mark goes with it.
    position.marker.onDispose(() => drop(mark));
  };

  const add = (prompt: Position, cwd: string | undefined): Mark => {
    const mark: Mark = { prompt, cwd, view: undefined! };
    mark.view = viewOf(mark);
    marks.push(mark);
    byView.set(mark.view, mark);
    watch(mark, prompt);
    return mark;
  };

  const osc = xterm.parser.registerOscHandler(6973, (data) => {
    const kind = markerKind(data);
    if (kind) {
      const position = xterm.buffer.active.type === "normal" ? at(cursor()) : undefined;
      pending.push({ kind, position });
      while (pending.length > maxPendingPositions) disposePosition(pending.shift()?.position);
    }
    return false;
  });

  /** Where the parser saw this marker, or the cursor if it saw none. */
  const take = (kind: MarkerKind): Position | undefined => {
    while (pending.length > 0) {
      const next = pending.shift()!;
      if (next.kind === kind) return next.position;
      disposePosition(next.position);
    }
    return xterm.buffer.active.type === "normal" ? at(cursor()) : undefined;
  };

  const current = (): Mark | undefined => marks.at(-1);

  // Prompt markers the shell sends for other terminals (OSC 133; OSC 633 also names the command line).
  const shell: { seen: boolean; cwd?: string; input?: Position; commandLine?: string } = { seen: false };
  const forgetInput = () => {
    disposePosition(shell.input);
    shell.input = undefined;
    shell.commandLine = undefined;
  };

  const promptMarker = (data: string): boolean => {
    if (integrated() || xterm.buffer.active.type !== "normal") return false;
    const [kind, ...fields] = data.split(";");
    const last = current();
    if (kind === "A") {
      shell.seen = true;
      forgetInput();
      if (last && !last.command) drop(last);
      else if (last?.command && !last.end) finish(last, undefined);
      const position = at(cursor());
      if (position) add(position, shell.cwd);
    } else if (kind === "B") {
      forgetInput();
      shell.input = at(cursor());
    } else if (kind === "E" && fields[0] !== undefined) {
      shell.commandLine = unescapeCommandLine(fields[0]);
    } else if (kind === "C" && last && !last.command) {
      const position = at(cursor());
      if (position) {
        const url = fields.find((field) => field.startsWith("cmdline_url="));
        const typed = shell.input && textBetween(cell(shell.input), cursor()).trim();
        const commandLine = shell.commandLine ?? (url && percentDecode(url.slice("cmdline_url=".length))) ?? typed;
        last.command = { ...position, commandLine: commandLine || null, startedAt: Date.now(), trusted: false };
        watch(last, position);
        changed();
      }
      forgetInput();
    } else if (kind === "D" && last?.command && !last.end) {
      const code = fields[0] !== undefined && /^-?\d+$/.test(fields[0]) ? Number(fields[0]) : undefined;
      finish(last, code);
    } else if (kind === "P" && fields[0]?.startsWith("Cwd=")) {
      shell.cwd = fields[0].slice("Cwd=".length);
    }
    return false;
  };

  /** Ends a running command where the cursor stands. */
  const finish = (mark: Mark, exitCode: number | undefined) => {
    const position = at(cursor());
    if (!position) return;
    mark.end = { ...position, exitCode, endedAt: Date.now() };
    watch(mark, position);
    changed();
  };

  const finalTerm = xterm.parser.registerOscHandler(133, promptMarker);
  const vscode = xterm.parser.registerOscHandler(633, promptMarker);
  const directory = xterm.parser.registerOscHandler(7, (data) => {
    const cwd = cwdFromUrl(data);
    if (cwd !== undefined) shell.cwd = cwd;
    return false;
  });

  const apply = (event: ShellIntegrationEvent, cwd: string | undefined) => {
    const kind = markerKinds[event.type];
    if (!kind) return;
    const position = take(kind);
    const last = current();
    if (event.type === "promptStart") {
      // A prompt left without a command was not an executed command.
      if (last && !last.command) drop(last);
      if (position) add(position, cwd);
      return;
    }
    if (event.type === "commandStart" && last && !last.command && position) {
      last.command = { ...position, commandLine: event.commandLine, startedAt: Date.now(), trusted: event.trusted };
      watch(last, position);
      changed();
      return;
    }
    if (event.type === "commandEnd" && last?.command && !last.end && position) {
      last.end = { ...position, exitCode: event.exitCode, endedAt: Date.now() };
      watch(last, position);
      changed();
      return;
    }
    disposePosition(position);
  };

  /** Ends a running command where the screen stands; its shell is gone. */
  const interrupt = () => {
    shell.seen = false;
    forgetInput();
    const last = current();
    if (!last) return;
    if (!last.command) drop(last);
    else if (!last.end) finish(last, undefined);
  };

  /** The rows from `from` to `to`, with every folded command's rows where its blank row stands. */
  function* rowsBetween(from: Cell, to: Cell): Generator<{ row: HiddenRow; start: number; end: number; last: boolean }> {
    const buffer = xterm.buffer.normal;
    const folds = new Map(marks.flatMap(({ fold }) => fold ? [[fold.marker.line, fold.rows] as const] : []));
    for (let line = from.line; line <= to.line; line++) {
      const start = line === from.line ? from.column : 0;
      const hidden = folds.get(line);
      if (hidden) {
        for (const [i, row] of hidden.entries()) yield { row, start: i === 0 ? start : 0, end: xterm.cols, last: false };
        continue;
      }
      const row = buffer.getLine(line);
      if (!row) return;
      const last = line === to.line;
      yield { row, start, end: last ? to.column : xterm.cols, last };
    }
  }

  /** The text between two cells, with soft-wrapped rows joined into logical lines; at most `maxLines` of them. */
  const textBetween = (from: Cell, to: Cell, maxLines = Infinity): string => {
    const lines: string[] = [];
    let text = "";
    const rows = rowsBetween(from, to);
    let next = rows.next();
    while (!next.done && lines.length < maxLines) {
      const { row, start, end, last } = next.value;
      if (last && end <= start && text === "") break;
      next = rows.next();
      const wraps = !last && !next.done && next.value.row.isWrapped;
      text += row.translateToString(!wraps, start, end);
      if (!wraps) {
        lines.push(text.replace(/ +$/, ""));
        text = "";
      }
    }
    return lines.join("\n");
  };

  /** The rows a finished command's output takes: whole logical lines from its first to before its end. */
  const foldable = (mark: Mark): { first: number; last: number } | undefined => {
    if (!mark.command || !mark.end || mark.fold) return;
    const buffer = xterm.buffer.normal;
    let first = mark.command.marker.line + (mark.command.column > 0 ? 1 : 0);
    while (buffer.getLine(first)?.isWrapped) first++;
    let last = mark.end.marker.line - 1;
    // A last line the next prompt continues stays, whole.
    while (last >= first && buffer.getLine(last + 1)?.isWrapped) last--;
    return last > first ? { first, last } : undefined;
  };

  const fold = (mark: Mark): boolean => {
    const rows = foldable(mark);
    if (!rows) return false;
    xterm.clearSelection();
    const hidden = hideRows(xterm, rows.first, rows.last);
    if (!hidden) return false;
    const record = { marker: hidden.marker, rows: hidden.rows };
    mark.fold = record;
    foldedMarks.add(mark);
    hidden.marker.onDispose(() => {
      // Trimmed or cleared history takes the hidden rows along.
      if (mark.fold !== record) return;
      mark.fold = undefined;
      foldedMarks.delete(mark);
      changed();
    });
    return true;
  };

  const unfold = (mark: Mark, followBottom: boolean): boolean => {
    const record = mark.fold;
    if (!record) return false;
    xterm.clearSelection();
    mark.fold = undefined;
    foldedMarks.delete(mark);
    showRows(xterm, record.marker.line, record.rows, followBottom);
    record.marker.dispose();
    return true;
  };

  const folded = () => [...foldedMarks];

  // Rows taken out of the screen would miss its reflow: put them back for it and fold again after.
  const resize = xterm.resize;
  const resizeOpen = (cols: number, rows: number) => {
    const open = cols === xterm.cols ? [] : folded();
    open.forEach((mark) => unfold(mark, true));
    resize.call(xterm, cols, rows);
    open.forEach(fold);
    if (open.length > 0) changed();
  };
  xterm.resize = resizeOpen;

  const outputText = (mark: Mark | undefined, maxLines?: number): string | undefined => {
    if (!mark?.command) return;
    return textBetween(cell(mark.command), mark.end ? cell(mark.end) : cursor(), maxLines);
  };

  const executed = () => marks.filter((mark) => mark.command);
  /** Every place to jump to, by line: executed commands and the guessed ones. */
  const stops = () => guesses.length === 0 ? executed()
    : [...executed(), ...guesses].sort((a, b) => a.prompt.marker.line - b.prompt.marker.line);
  const finished = () => findLast(marks, (mark) => mark.end !== undefined);

  /** The line just past the newest command: the current prompt, or below the cursor while a command runs. */
  const bottomLine = () => {
    const last = current();
    return last && !last.command ? last.prompt.marker.line : cursor().line + 1;
  };

  /** The command jumped to last while the view stays there, or else the top of the view. */
  const origin = (commands: Mark[]): { index: number } | { line: number } => {
    const buffer = xterm.buffer.active;
    const index = lastJump && buffer.viewportY === lastJump.viewportY ? commands.indexOf(lastJump.mark) : -1;
    if (index !== -1) return { index };
    return { line: buffer.viewportY === buffer.baseY ? Infinity : buffer.viewportY };
  };

  const target = (commands: Mark[], direction: "previous" | "next"): Mark | undefined => {
    const from = origin(commands);
    if ("index" in from) return commands[from.index + (direction === "previous" ? -1 : 1)];
    return direction === "previous"
      ? findLast(commands, (mark) => mark.prompt.marker.line < from.line)
      : commands.find((mark) => mark.prompt.marker.line > from.line);
  };

  /** Selects whole lines from where the selection began up to `line`, which is left out. */
  const selectTo = (line: number, commands: Mark[]) => {
    const position = xterm.getSelectionPosition();
    let anchor = selection?.anchor;
    if (!selection || position?.start.y !== selection.start || position.end.y !== selection.end) {
      const from = origin(commands);
      anchor = "index" in from ? commands[from.index]!.prompt.marker.line
        : from.line === Infinity ? bottomLine() : from.line;
    }
    const start = Math.min(line, anchor!);
    const end = Math.max(line, anchor!) - 1;
    selection = undefined;
    if (end < start) {
      xterm.clearSelection();
      return;
    }
    xterm.selectLines(start, end);
    const selected = xterm.getSelectionPosition();
    if (selected) selection = { anchor: anchor!, start: selected.start.y, end: selected.end.y };
  };

  return {
    /** Every executed command still in the screen history, oldest first. */
    commands(): CommandMark[] {
      return executed().map((mark) => mark.view);
    },
    /**
     * Reports a Shell integration event once the output before it is on the
     * screen. `cwd` is the directory reported at the current prompt.
     */
    event(event: ShellIntegrationEvent, cwd?: string) {
      xterm.write("", () => apply(event, cwd));
    },
    /**
     * The user pressed Enter. Without Shell integration or prompt markers from
     * the shell, a cursor off the start of a line is taken as a command
     * entered there: a low-confidence mark that only `jump` uses.
     */
    enter() {
      if (integrated() || shell.seen || xterm.buffer.active.type !== "normal") return;
      const here = cursor();
      if (here.column === 0 || guesses.some((mark) => mark.prompt.marker.line === here.line)) return;
      const position = at(here);
      if (position) guess(position);
    },
    /** The shell went away (its Connection dropped or a new shell started) once the output before now is shown. */
    interrupt() {
      xterm.write("", interrupt);
    },
    /** Calls `listener` whenever a command starts, ends or leaves the screen history. */
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /**
     * The executed command a normal-buffer line belongs to: from its prompt
     * line to the line where it ended, or on down while it runs.
     */
    commandAt(line: number): CommandMark | undefined {
      // Binary search for the last mark with `prompt.marker.line <= line`, then step back to executed one.
      let lo = 0;
      let hi = marks.length - 1;
      let pos = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (marks[mid]!.prompt.marker.line <= line) {
          pos = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      while (pos >= 0 && marks[pos]!.command === undefined) pos--;
      const mark = pos >= 0 ? marks[pos] : undefined;
      if (mark && (!mark.end || line <= mark.end.marker.line)) return mark.view;
    },
    /** The marker on a command's prompt line, for decorating it. */
    marker(view: CommandMark): IMarker | undefined {
      return byView.get(view)?.prompt.marker;
    },
    /**
     * Where a command sits in the normal buffer: its prompt line, where its
     * output begins, and where it ended (none while it runs).
     */
    span(view: CommandMark): { prompt: number; output: Cell; end?: Cell } | undefined {
      const mark = byView.get(view);
      if (!mark?.command) return;
      return { prompt: mark.prompt.marker.line, output: cell(mark.command), end: mark.end && cell(mark.end) };
    },
    /** A finished command's output; a running one's output so far. `maxLines` keeps only its start. */
    outputText(view: CommandMark, maxLines?: number): string | undefined {
      return outputText(byView.get(view), maxLines);
    },
    /** The whole Terminal as text (`screenText`), every folded command's output in full; folds stay. */
    screenText(): string {
      return screenText(xterm, new Map(folded().map(({ fold }) => [fold!.marker.line, fold!.rows])));
    },
    /** The output of the newest finished command. */
    lastOutput(): string | undefined {
      return outputText(finished());
    },
    /**
     * Scrolls to the previous or next command's prompt; with `select`, extends
     * the selection there. False when there is nothing to jump to or a
     * full-screen program has the screen, so the key can go to the program.
     */
    jump(direction: "previous" | "next", select = false): boolean {
      const commands = stops();
      if (xterm.buffer.active.type !== "normal" || commands.length === 0) return false;
      const mark = target(commands, direction);
      if (select) selectTo(mark ? mark.prompt.marker.line : bottomLine(), commands);
      if (mark) {
        xterm.scrollToLine(mark.prompt.marker.line);
        lastJump = { mark, viewportY: xterm.buffer.active.viewportY };
      } else if (direction === "next") {
        xterm.scrollToBottom();
        lastJump = undefined;
      }
      return true;
    },
    /**
     * Scrolls to a command's prompt, so `jump` goes on from there. Gives the
     * prompt's marker and how many rows the prompt and command line take, or
     * nothing while a full-screen program has the screen or once the command
     * left the history.
     */
    reveal(view: CommandMark): { marker: IMarker; rows: number } | undefined {
      const mark = byView.get(view);
      if (xterm.buffer.active.type !== "normal" || !mark?.command) return;
      const { marker } = mark.prompt;
      xterm.scrollToLine(marker.line);
      lastJump = { mark, viewportY: xterm.buffer.active.viewportY };
      const rows = mark.command.marker.line - marker.line + (mark.command.column > 0 ? 1 : 0);
      return { marker, rows: Math.min(Math.max(rows, 1), xterm.rows) };
    },
    /** Selects the output of the newest finished command, unfolding it first. */
    selectOutput(): boolean {
      const mark = finished();
      if (xterm.buffer.active.type !== "normal" || !mark?.command || !mark.end) return false;
      if (unfold(mark, false)) changed();
      const { command, end } = mark;
      const length = (end.marker.line - command.marker.line) * xterm.cols + end.column - command.column;
      if (length > 0) xterm.select(command.column, command.marker.line, length);
      else xterm.clearSelection();
      return true;
    },
    /**
     * Whether a command's output can be folded now: it has finished, takes at
     * least two rows and the normal buffer is shown.
     */
    canFold(view: CommandMark): boolean {
      const mark = byView.get(view);
      return xterm.buffer.active.type === "normal" && mark !== undefined && foldable(mark) !== undefined;
    },
    /**
     * Hides a finished command's output, leaving its prompt and command line
     * and one blank row where the output was. The selection is cleared; search
     * and selection see only the blank row until it is unfolded. False if it
     * cannot be folded.
     */
    fold(view: CommandMark): boolean {
      const mark = byView.get(view);
      if (xterm.buffer.active.type !== "normal" || !mark || !fold(mark)) return false;
      changed();
      return true;
    },
    /** Shows a folded command's output again, keeping the view's top row. False if it was not folded. */
    unfold(view: CommandMark): boolean {
      const mark = byView.get(view);
      if (xterm.buffer.active.type !== "normal" || !mark || !unfold(mark, false)) return false;
      changed();
      return true;
    },
    /** Where a folded command's blank row stands and how many rows it hides; nothing if it is not folded. */
    folded(view: CommandMark): Folded | undefined {
      const fold = byView.get(view)?.fold;
      return fold && { line: fold.marker.line, marker: fold.marker, rows: fold.rows.length };
    },
    /** All currently folded commands in O(|folded|), avoiding O(M^2) full-history scans. */
    foldedEntries(): [CommandMark, Folded][] {
      const out: [CommandMark, Folded][] = [];
      for (const mark of foldedMarks) {
        if (mark.fold) out.push([mark.view, { line: mark.fold.marker.line, marker: mark.fold.marker, rows: mark.fold.rows.length }]);
      }
      return out;
    },
    /** Folds every finished command that can be; false if none could. */
    foldAll(): boolean {
      if (xterm.buffer.active.type !== "normal") return false;
      // Newest first, so a fold never moves the rows of one still to come.
      const done = [...marks].reverse().filter(fold).length > 0;
      if (done) changed();
      return done;
    },
    /** Unfolds every folded command, staying at the bottom if the view was there; false if none was folded. */
    unfoldAll(): boolean {
      if (xterm.buffer.active.type !== "normal") return false;
      const done = folded().reverse().filter((mark) => unfold(mark, true)).length > 0;
      if (done) changed();
      return done;
    },
    /** Unfolds every command first: the screen is read after this, for the Tab move. */
    snapshot(): CommandMarkSnapshot[] {
      const open = new Set(folded());
      open.forEach((mark) => unfold(mark, true));
      if (open.size > 0) changed();
      return [
        ...marks.map((mark) => ({
          prompt: cell(mark.prompt),
          cwd: mark.cwd,
          command: mark.command && {
            ...cell(mark.command), commandLine: mark.command.commandLine, startedAt: mark.command.startedAt,
            ...(mark.command.trusted && { trusted: true as const }),
          },
          end: mark.end && { ...cell(mark.end), exitCode: mark.end.exitCode, endedAt: mark.end.endedAt },
          ...(open.has(mark) && { folded: true as const }),
        })),
        ...guesses.map((mark) => ({ prompt: cell(mark.prompt), guess: true as const })),
      ];
    },
    /**
     * Call once the moved screen is written, before it is resized to its new home. Command lines
     * stay trusted only with `keepTrust`: a Tab move, whose marks this app made a moment ago,
     * not a screen saved to disk.
     */
    restore(snapshot: readonly CommandMarkSnapshot[] | undefined, { keepTrust = false }: { keepTrust?: boolean } = {}) {
      const toFold: Mark[] = [];
      for (const saved of snapshot ?? []) {
        const prompt = at(saved.prompt);
        if (saved.guess) {
          if (prompt) guess(prompt);
          continue;
        }
        const command = saved.command && at(saved.command);
        const end = saved.end && at(saved.end);
        if (!prompt || (saved.command && !command) || (saved.end && !end)) {
          [prompt, command, end].forEach(disposePosition);
          continue;
        }
        const mark = add(prompt, saved.cwd);
        if (saved.command && command) {
          mark.command = {
            ...command, commandLine: saved.command.commandLine, startedAt: saved.command.startedAt,
            trusted: keepTrust && saved.command.trusted === true,
          };
          watch(mark, command);
        }
        if (saved.end && end) {
          mark.end = { ...end, exitCode: saved.end.exitCode, endedAt: saved.end.endedAt };
          watch(mark, end);
        }
        if (saved.folded) toFold.push(mark);
      }
      // Newest first, so a fold never moves the rows of one still to come.
      toFold.reverse().forEach(fold);
      changed();
    },
    dispose() {
      if (xterm.resize === resizeOpen) Reflect.deleteProperty(xterm, "resize");
      osc.dispose();
      finalTerm.dispose();
      vscode.dispose();
      directory.dispose();
      forgetInput();
      pending.splice(0).forEach(({ position }) => disposePosition(position));
      listeners.clear();
      [...marks].forEach(drop);
      [...guesses].forEach(dropGuess);
    },
  };
}

export type CommandMarks = ReturnType<typeof attachCommandMarks>;
