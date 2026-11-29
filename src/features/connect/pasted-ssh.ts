import { useEffect, useMemo, useState } from "react";
import type { ForwardDraft } from "@/lib/ipc/forwards";
import type { Host, QuickConnectTarget } from "@/lib/ipc/hosts";
import { parseSshLink, type SshLinkTarget } from "@/lib/ipc/launches";
import { isSshCommand, isSshLink, parseSshCommand, sshCommandHost, type SshCommandHost } from "./ssh-command";

/** What a search field holds when it is an `ssh` command or an `ssh://` link. */
export type PastedSsh =
  | { kind: "none" }
  /** The link parser has not answered yet. */
  | { kind: "pending" }
  /** It looks like one but cannot be read (an open quote, a bad port, no destination). */
  | { kind: "unreadable" }
  | { kind: "link"; target: QuickConnectTarget }
  | { kind: "command"; host: SshCommandHost };

/**
 * Reads `text` as an `ssh` command or an `ssh://` link. Links (also as a command's destination)
 * go through the core's link parser, so the answer for one arrives a moment later.
 */
export function usePastedSsh(text: string, hosts: readonly Host[], readLink: (link: string) => Promise<SshLinkTarget | null> = parseSshLink): PastedSsh {
  const command = useMemo(() => isSshCommand(text) ? parseSshCommand(text) ?? null : undefined, [text]);
  const linkText = isSshLink(text) ? text.trim() : command?.destination.kind === "link" ? command.destination.link : undefined;
  const [answer, setAnswer] = useState<{ link: string; target: SshLinkTarget | null }>();

  useEffect(() => {
    if (linkText === undefined) return;
    let current = true;
    readLink(linkText).then(
      (target) => { if (current) setAnswer({ link: linkText, target }); },
      () => { if (current) setAnswer({ link: linkText, target: null }); },
    );
    return () => { current = false; };
  }, [linkText, readLink]);

  const link = linkText !== undefined && answer?.link === linkText ? answer.target : undefined;
  return useMemo((): PastedSsh => {
    if (command === undefined && linkText === undefined) return { kind: "none" };
    if (command === null) return { kind: "unreadable" };
    if (linkText !== undefined && link === undefined) return { kind: "pending" };
    if (!command) return link ? { kind: "link", target: link } : { kind: "unreadable" };
    const host = sshCommandHost(command, hosts, link);
    return host ? { kind: "command", host } : { kind: "unreadable" };
  }, [command, linkText, link, hosts]);
}

/** A rule as ssh would write it, for showing what a command brings along. */
export function forwardSpec(forward: ForwardDraft): string {
  const at = (address: string) => address.includes(":") ? `[${address}]` : address;
  const bind = forward.bindAddress ? `${at(forward.bindAddress)}:` : "";
  switch (forward.type) {
    case "local":
      return `-L ${bind}${forward.bindPort}:${at(forward.remoteHost)}:${forward.remotePort}`;
    case "remote":
      return `-R ${bind}${forward.bindPort}:${at(forward.localHost)}:${forward.localPort}`;
    default:
      return `-D ${bind}${forward.bindPort}`;
  }
}
