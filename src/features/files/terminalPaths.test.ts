import { beforeEach, expect, it, vi } from "vitest";
import { createPaneTypings, type PaneTyped, type PaneTypings } from "@/features/terminal/pane-typing";
import { cdInTerminal, insertPathsInTerminal } from "./terminalPaths";

let typings: PaneTypings;
const insert = vi.fn<(text: string) => PaneTyped>(() => "typed");
const command = vi.fn<(commandLine: string) => PaneTyped>(() => "ran");

beforeEach(() => {
  vi.clearAllMocks();
  typings = createPaneTypings();
  typings.register("pane", { insert, command });
});

it("inserts the selected paths quoted like dropped files, with a space after and no Enter", () => {
  expect(insertPathsInTerminal(typings, "pane", ["/srv/my app/a.txt", "/srv/it's"])).toBe("typed");
  expect(insert).toHaveBeenCalledWith("'/srv/my app/a.txt' '/srv/it'\\''s' ");
  expect(command).not.toHaveBeenCalled();
});

it("takes the Terminal to a folder with cd", () => {
  expect(cdInTerminal(typings, "pane", "/srv/my app")).toBe("ran");
  expect(command).toHaveBeenCalledWith("cd '/srv/my app'");
});

it("types nothing for a name with a line break or control character", () => {
  expect(insertPathsInTerminal(typings, "pane", ["/srv/a\nrm -rf ~"])).toBe("unquotable");
  expect(cdInTerminal(typings, "pane", "/srv/\u001b]0;x\u0007")).toBe("unquotable");
  expect(insert).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});

it("refuses when the pane has no Terminal", () => {
  expect(insertPathsInTerminal(typings, "other", ["/srv"])).toBe("refused");
  expect(cdInTerminal(typings, "other", "/srv")).toBe("refused");
});
