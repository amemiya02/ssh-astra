import type { IDisposable, Terminal as XTerm } from "@xterm/xterm";

/**
 * Keeps an xterm showing a tmux pane from answering the program's queries (device attributes,
 * cursor position, mode and setting reports, colour queries): tmux answered them already, and an
 * answer typed into the pane would reach the program as input.
 */
export function ignoreTerminalQueries(xterm: XTerm): () => void {
  const swallow = () => true;
  const { parser } = xterm;
  const handlers: IDisposable[] = [
    parser.registerCsiHandler({ final: "c" }, swallow),
    parser.registerCsiHandler({ prefix: ">", final: "c" }, swallow),
    parser.registerCsiHandler({ prefix: "=", final: "c" }, swallow),
    parser.registerCsiHandler({ final: "n" }, swallow),
    parser.registerCsiHandler({ prefix: "?", final: "n" }, swallow),
    parser.registerCsiHandler({ intermediates: "$", final: "p" }, swallow),
    parser.registerCsiHandler({ prefix: "?", intermediates: "$", final: "p" }, swallow),
    parser.registerCsiHandler({ prefix: ">", final: "q" }, swallow),
    parser.registerDcsHandler({ intermediates: "$", final: "q" }, swallow),
    // Setting a colour still applies; only `?` asks.
    ...[4, 10, 11, 12].map((ident) => parser.registerOscHandler(ident, (data) => data.split(";").includes("?"))),
  ];
  return () => {
    for (const handler of handlers) handler.dispose();
  };
}
