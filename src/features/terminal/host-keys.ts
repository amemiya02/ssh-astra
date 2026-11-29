import type { AltKey, TerminalBackspace } from "@/lib/ipc/hosts";

/** What deletes `characters` typed characters at the prompt: the Host's own Backspace byte, once each. */
export function eraseInput(characters: number, backspace: TerminalBackspace | undefined): string {
  return (backspace === "ctrlH" ? "\b" : "\x7f").repeat(characters);
}

/** Whether Option types as Meta (macOS): the Host's own choice, else the `optionAsMeta` setting. */
export function optionAsMetaFor(altKey: AltKey | undefined, setting: boolean): boolean {
  return altKey === undefined ? setting : altKey === "meta";
}
