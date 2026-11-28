import type { IDecoration, IMarker, Terminal } from "@xterm/xterm";
import type { CommandMark, CommandMarks } from "./command-marks";

interface Options {
  /** The text on a folded command's row, for how many rows it hides. */
  label(rows: number): string;
  /** The tooltip that says a click unfolds it. */
  title: string;
}

/**
 * Labels the blank row a folded command leaves (`marks.fold`) with how many rows
 * of output it hides; a click on it unfolds the command.
 */
export function attachCommandFolds(xterm: Terminal, marks: CommandMarks, options: Options) {
  const shown = new Map<CommandMark, { marker: IMarker; decoration: IDecoration }>();

  const remove = (view: CommandMark) => {
    shown.get(view)?.decoration.dispose();
    shown.delete(view);
  };

  const show = (view: CommandMark, marker: IMarker, rows: number) => {
    const decoration = xterm.registerDecoration({ marker, width: xterm.cols, layer: "top" });
    if (!decoration) return;
    let styled: HTMLElement | undefined;
    decoration.onRender((element) => {
      const { fontFamily, fontSize, theme } = xterm.options;
      Object.assign(element.style, {
        fontFamily: fontFamily ?? "",
        fontSize: fontSize ? `${fontSize}px` : "",
        color: theme?.foreground ?? "",
      });
      if (styled === element) return;
      styled = element;
      element.classList.add("terminal-command-fold");
      element.textContent = options.label(rows);
      element.title = options.title;
      // Keep a press on the row from starting a selection.
      element.addEventListener("mousedown", (event) => event.stopPropagation());
      element.addEventListener("click", (event) => {
        event.stopPropagation();
        marks.unfold(view);
        xterm.focus();
      });
    });
    decoration.onDispose(() => {
      if (shown.get(view)?.decoration === decoration) shown.delete(view);
    });
    shown.set(view, { marker, decoration });
  };

  const sync = () => {
    const folded = new Map(marks.commands().flatMap((view) => {
      const fold = marks.folded(view);
      return fold ? [[view, fold] as const] : [];
    }));
    for (const view of [...shown.keys()]) if (shown.get(view)?.marker !== folded.get(view)?.marker) remove(view);
    for (const [view, fold] of folded) if (!shown.has(view)) show(view, fold.marker, fold.rows);
  };

  const unsubscribe = marks.subscribe(sync);
  sync();

  return {
    dispose() {
      unsubscribe();
      [...shown.keys()].forEach(remove);
    },
  };
}
