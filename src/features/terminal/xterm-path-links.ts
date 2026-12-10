import type { IBufferCellPosition, ILink, Terminal } from "@xterm/xterm";
import type { CommandMarks } from "./command-marks";
import { linkClick, type TerminalLinks } from "./link-click";
import { findPathLinks, resolveLinkPath } from "./path-links";
import type { PathProbe, ProbedPath } from "./path-probe";
import type { TerminalLinkOpen } from "./terminal-prefs";

/** A path link the user clicked: the existing file or folder, and the line and column the output named. */
export interface PathLinkTarget extends ProbedPath {
  line?: number;
  column?: number;
}

export interface PathLinkOptions {
  /** The Terminal's Command marks, whose directories relative paths resolve against. */
  marks?: Pick<CommandMarks, "commandAt">;
  /** The directory the shell reported last: for lines no command with a directory owns. */
  reportedDirectory(): string | undefined;
  probe: PathProbe;
  /** A click that opens the link (`linkClick`); `alternate` asks for the link's other action. */
  activate(target: PathLinkTarget, alternate: boolean): void;
  /** The `linkOpen` setting, read on every click. */
  linkOpen(): TerminalLinkOpen;
  /** The pointer moved onto a link (`target`) or off it (`undefined`). */
  hover?(target: PathLinkTarget | undefined, event: MouseEvent): void;
  /** Told the link under the pointer, for the Terminal menu: its path, and the main action. */
  links?: TerminalLinks;
  mac: boolean;
}

/** A logical line longer than this many rows is not searched for paths. */
const maxRows = 20;

/** One logical line: its text and, for each UTF-16 unit, the start and end cells it occupies. */
export function logicalLine(
  xterm: Terminal,
  row: number,
): { text: string; cells: IBufferCellPosition[]; endCells: IBufferCellPosition[]; first: number } | undefined {
  const buffer = xterm.buffer.active;
  let first = row;
  while (first > 0 && buffer.getLine(first)?.isWrapped && row - first < maxRows) first--;
  if (buffer.getLine(first)?.isWrapped) return;
  let text = "";
  const cells: IBufferCellPosition[] = [];
  const endCells: IBufferCellPosition[] = [];
  const scratch = buffer.getNullCell();
  for (let y = first; y < first + maxRows; y++) {
    const line = buffer.getLine(y);
    if (!line || (y > first && !line.isWrapped)) break;
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x, scratch);
      const width = cell?.getWidth() ?? 0;
      if (!cell || width === 0) continue;
      const chars = cell.getChars() || " ";
      text += chars;
      const startPos = { x: x + 1, y: y + 1 };
      const endPos = width > 1 ? { x: x + width, y: y + 1 } : startPos;
      for (let i = 0; i < chars.length; i++) {
        cells.push(startPos);
        endCells.push(endPos);
      }
    }
  }
  return { text, cells, endCells, first };
}

/**
 * Makes the file paths in Terminal output links, once the file system says
 * they exist. A relative path resolves against the directory of the command
 * whose output it is in, or else the directory the shell reported last.
 */
export function attachPathLinks(xterm: Terminal, options: PathLinkOptions): { dispose(): void } {
  const directory = (line: number) => {
    const fromMark = xterm.buffer.active.type === "normal" ? options.marks?.commandAt(line)?.cwd : undefined;
    return fromMark ?? options.reportedDirectory();
  };

  return xterm.registerLinkProvider({
    provideLinks(bufferLineNumber, callback) {
      const row = bufferLineNumber - 1;
      const line = logicalLine(xterm, row);
      if (!line) {
        callback(undefined);
        return;
      }
      const base = directory(line.first);
      const found = findPathLinks(line.text)
        .map((link) => ({
          link,
          resolved: resolveLinkPath(link.path, base),
          start: line.cells[link.start]!,
          end: line.endCells[link.end - 1]!,
        }))
        .filter(({ resolved, start, end }) => resolved !== undefined && start.y <= bufferLineNumber && end.y >= bufferLineNumber);
      if (found.length === 0) {
        callback(undefined);
        return;
      }
      void options.probe(found.map(({ resolved }) => resolved!)).then((probed) => {
        const links = found.flatMap(({ link, start, end }, i): ILink[] => {
          const existing = probed[i];
          if (!existing) return [];
          const target: PathLinkTarget = {
            ...existing,
            ...(link.line !== undefined && { line: link.line }),
            ...(link.column !== undefined && { column: link.column }),
          };
          return [{
            range: { start, end },
            text: line.text.slice(link.start, link.end),
            decorations: { pointerCursor: true, underline: true },
            activate: (event) => {
              const action = linkClick(event, options.linkOpen(), options.mac);
              if (action) options.activate(target, action === "alternate");
            },
            hover: (event) => {
              options.hover?.(target, event);
              options.links?.hover({ address: target.path, open: () => options.activate(target, false) });
            },
            leave: (event) => {
              options.hover?.(undefined, event);
              options.links?.hover(undefined);
            },
          }];
        });
        callback(links.length > 0 ? links : undefined);
      });
    },
  });
}
