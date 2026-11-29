import { externalLinkDestination } from "@/lib/external-link";

/** A run of text, with the web address to open when it is one. */
export interface TextPart {
  text: string;
  /** Only set for an address `externalLinkDestination` allows, as it gives it. */
  url?: string;
}

const candidate = /https?:\/\/[^\s<>"'`]+/gi;

/** Where an address written in prose ends: trailing punctuation and unmatched closing brackets are not part of it. */
function trimTrailing(address: string): string {
  let end = address.length;
  for (;;) {
    const last = address[end - 1];
    if (last && ".,;:!?".includes(last)) {
      end -= 1;
      continue;
    }
    const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
    const opener = last ? pairs[last] : undefined;
    if (opener) {
      const head = address.slice(0, end);
      if (head.split(opener).length - 1 < head.split(last!).length - 1) {
        end -= 1;
        continue;
      }
    }
    return address.slice(0, end);
  }
}

/**
 * Splits text (a server's sign-in question, a ProxyCommand's output) into plain runs and the
 * http(s) addresses in it that may be opened. Nothing else becomes a link.
 */
export function textLinks(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let plain = "";
  let at = 0;
  for (const match of text.matchAll(candidate)) {
    const address = trimTrailing(match[0]);
    const url = externalLinkDestination(address);
    if (!url) continue;
    plain += text.slice(at, match.index);
    if (plain) parts.push({ text: plain });
    plain = "";
    parts.push({ text: address, url });
    at = match.index + address.length;
  }
  plain += text.slice(at);
  if (plain) parts.push({ text: plain });
  return parts;
}
