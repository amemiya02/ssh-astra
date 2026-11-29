import type { ReactNode } from "react";
import { openExternalUrl } from "@/lib/ipc/system";
import { textLinks } from "@/lib/text-links";

/**
 * A link to a web address that `externalLinkDestination` allowed. It opens only through the
 * opener, never in the webview. `title` is what hovering shows (a privacy stand-in, say).
 */
export function ExternalLink({ url, title = url, children }: { url: string; title?: string; children: ReactNode }) {
  return (
    <a
      href={url}
      title={title}
      target="_blank"
      rel="noreferrer"
      className="text-primary underline underline-offset-2 [overflow-wrap:anywhere]"
      onClick={(event) => {
        event.preventDefault();
        void openExternalUrl(url).catch(() => undefined);
      }}
      onAuxClick={(event) => event.preventDefault()}
    >
      {children}
    </a>
  );
}

/**
 * Untrusted plain text (a server's sign-in question, a ProxyCommand's output) with its web
 * addresses made links. `shown` changes only what is displayed (privacy mode); a link opens
 * the real address.
 */
export function LinkedText({ text, shown = (part) => part }: { text: string; shown?: (text: string) => string }) {
  return textLinks(text).map((part, index) =>
    part.url ? (
      <ExternalLink key={index} url={part.url} title={shown(part.url)}>
        {shown(part.text)}
      </ExternalLink>
    ) : (
      shown(part.text)
    ),
  );
}
