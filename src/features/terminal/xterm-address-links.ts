import type { ILink, Terminal } from "@xterm/xterm";
import type { TerminalLinks } from "./link-click";
import { findIpAddresses } from "./terminal-addresses";
import { logicalLine } from "./xterm-path-links";

/**
 * Tells `links` when the pointer is over an IP address in the output, so a
 * right-click offers Ping and Quick connect. Addresses are not underlined and a
 * click does nothing: they are everywhere in output, and a stray click must not
 * connect anywhere. Register it after the URL and path providers, which win.
 */
export function attachAddressLinks(xterm: Terminal, links: TerminalLinks): { dispose(): void } {
  return xterm.registerLinkProvider({
    provideLinks(bufferLineNumber, callback) {
      const line = logicalLine(xterm, bufferLineNumber - 1);
      const found = line ? findIpAddresses(line.text).flatMap(({ address, start, end, connectable }): ILink[] => {
        const from = line.cells[start]!;
        const to = line.cells[end - 1]!;
        if (from.y > bufferLineNumber || to.y < bufferLineNumber) return [];
        return [{
          range: { start: from, end: to },
          text: address,
          decorations: { pointerCursor: false, underline: false },
          activate: () => {},
          hover: () => links.hover({ kind: "ip", address, connectable }),
          leave: () => links.hover(undefined),
        }];
      }) : [];
      callback(found.length > 0 ? found : undefined);
    },
  });
}
