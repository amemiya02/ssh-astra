import type { IDecoration, IMarker, Terminal } from "@xterm/xterm";
import { createLocalEcho, echoCells, type EchoCells, type EchoScreen, type LocalEchoMode } from "./local-echo";
import type { trackShellPromptInput } from "./shell-prompt-input";
import { looksLikeSecretPrompt } from "./trigger-send";

interface Options {
  mode(): LocalEchoMode;
  /** The user's keystrokes may be predicted now: the Terminal is connected, at a shell prompt, not browsing. */
  eligible(): boolean;
  /** Smoothed echo latency measured before, in ms. */
  latency?: number;
  onSample(smoothed: number): void;
  onMiss(): void;
}

/**
 * Local echo on a remote Terminal (docs/adr/0006-local-echo-over-the-screen.md): draws predicted
 * characters as decorations over the cells after the cursor, never into xterm's buffer, and reads the
 * line after each write to confirm or drop them. `TerminalSurface` feeds it the user's keystrokes and
 * the end of each write.
 */
export function attachLocalEcho(xterm: Terminal, promptInput: ReturnType<typeof trackShellPromptInput>, options: Options) {
  const echo = createLocalEcho({ mode: options.mode, latency: options.latency, onSample: options.onSample, onMiss: options.onMiss });
  const textarea = xterm.textarea;
  let composing = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let drawn: { key: string; marker: IMarker; decorations: IDecoration[] } | undefined;

  const screen = (): EchoScreen | undefined => {
    const input = promptInput.rendered();
    if (!input) return;
    const row = xterm.buffer.active.getLine(input.cursorLine)?.translateToString(true) ?? "";
    if (looksLikeSecretPrompt(row)) return;
    return {
      prompt: input.marker,
      text: input.text,
      column: input.cursorColumn,
      rowStart: input.rowStart,
      cols: xterm.cols,
      settled: !promptInput.writing(),
    };
  };

  const erase = () => {
    drawn?.marker.dispose();
    drawn = undefined;
  };

  const font = (element: HTMLElement) => {
    element.setAttribute("aria-hidden", "true");
    element.style.fontFamily = xterm.options.fontFamily ?? "monospace";
    element.style.fontSize = `${xterm.options.fontSize}px`;
    element.style.fontWeight = String(xterm.options.fontWeight);
    element.style.lineHeight = element.style.height;
    // Opaque, so it covers the real cursor and any text the shell shows after it.
    element.style.backgroundColor = xterm.options.theme?.background ?? "#000";
  };

  const draw = () => {
    const expected = echo.shown();
    const current = expected === undefined ? undefined : screen();
    const cells: EchoCells | undefined = current && echoCells(current, expected!);
    if (!cells) {
      erase();
      return;
    }
    const row = xterm.buffer.active.baseY + xterm.buffer.active.cursorY;
    const key = `${row}:${cells.cursor}:${cells.cells.map((cell) => `${cell.column}${cell.char}`).join("")}`;
    if (drawn?.key === key && !drawn.marker.isDisposed) return;
    erase();
    const marker = xterm.registerMarker(0);
    const decorations: IDecoration[] = [];
    drawn = { key, marker, decorations };
    const add = (column: number, render: (element: HTMLElement) => void) => {
      const decoration = xterm.registerDecoration({ marker, x: column, width: 1, layer: "top" });
      decoration?.onRender(render);
      if (decoration) decorations.push(decoration);
    };
    for (const { column, char } of cells.cells) {
      add(column, (element) => {
        element.classList.add("terminal-local-echo");
        font(element);
        const glyph = (element.firstElementChild as HTMLElement | null) ?? element.appendChild(document.createElement("span"));
        if (glyph.textContent !== char) glyph.textContent = char;
        glyph.style.color = xterm.options.theme?.foreground ?? "inherit";
      });
    }
    add(cells.cursor, (element) => {
      element.classList.add("terminal-local-echo-cursor");
      element.dataset.cursorStyle = xterm.options.cursorStyle ?? "block";
      font(element);
      element.style.setProperty("--local-echo-cursor", xterm.options.theme?.cursor ?? xterm.options.theme?.foreground ?? "currentColor");
    });
  };

  const schedule = () => {
    clearTimeout(timer);
    timer = undefined;
    const due = echo.deadline();
    if (due === undefined) return;
    timer = setTimeout(() => {
      echo.expire(performance.now());
      update();
    }, Math.max(0, due - performance.now()));
  };

  const update = () => {
    draw();
    schedule();
  };

  const onCompositionStart = () => { composing = true; };
  // xterm types the composed text in a task after compositionend; it is not a keystroke either.
  const onCompositionEnd = () => { setTimeout(() => { composing = false; }); };
  textarea?.addEventListener("compositionstart", onCompositionStart);
  textarea?.addEventListener("compositionend", onCompositionEnd);

  return {
    /** The user typed `data` (from `xterm.onData`), before it is sent. */
    input(data: string) {
      const eligible = !composing && !xterm.options.screenReaderMode && options.eligible();
      echo.input(data, eligible ? screen() : undefined, performance.now());
      update();
    },
    /** A write ended. */
    afterWrite() {
      if (promptInput.writing()) return;
      echo.observe(echo.pending() ? screen() : undefined, performance.now());
      update();
    },
    /** The app typed into the shell (`sendInput`); that is never predicted. */
    appInput() {
      echo.other();
      update();
    },
    /** Redraws, as after a settings change. */
    update,
    /** Drops every prediction: the line can no longer be trusted (resize, buffer switch, reconnect). */
    reset() {
      echo.reset();
      update();
    },
    dispose() {
      clearTimeout(timer);
      erase();
      textarea?.removeEventListener("compositionstart", onCompositionStart);
      textarea?.removeEventListener("compositionend", onCompositionEnd);
    },
  };
}
