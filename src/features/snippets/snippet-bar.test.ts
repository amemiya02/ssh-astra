import { describe, expect, it } from "vitest";
import type { Snippet } from "@/lib/ipc/snippets";
import { barSnippets, defaultSnippetBar, moveInBar, parseSnippetBar, toggleInBar } from "./snippet-bar";

const snippet = (id: string, hostIds: string[] = []): Snippet =>
  ({ id, name: id, command: `echo ${id}`, group: null, hostIds, sendEnter: true });

describe("parseSnippetBar", () => {
  it("starts hidden and empty", () => {
    expect(defaultSnippetBar).toEqual({ shown: false, snippetIds: [] });
    expect(parseSnippetBar(undefined)).toEqual({ shown: false, snippetIds: [] });
  });

  it("keeps a saved bar and repairs a damaged one", () => {
    expect(parseSnippetBar({ shown: true, snippetIds: ["a", "b"] })).toEqual({ shown: true, snippetIds: ["a", "b"] });
    expect(parseSnippetBar({ shown: "yes", snippetIds: ["a", 3, "a", "", "b"] })).toEqual({ shown: false, snippetIds: ["a", "b"] });
    expect(parseSnippetBar([1])).toEqual(defaultSnippetBar);
    expect(parseSnippetBar({ shown: true, snippetIds: "a" })).toEqual({ shown: true, snippetIds: [] });
  });
});

describe("barSnippets", () => {
  it("lists the bar's Snippets in its order, only those for the Host, skipping deleted ones", () => {
    const library = [snippet("a"), snippet("b", ["web"]), snippet("c", ["db"]), snippet("d")];
    expect(barSnippets(library, ["d", "gone", "c", "b", "a"], "web").map(({ id }) => id)).toEqual(["d", "b", "a"]);
    // A Local terminal has no Host: only Snippets for every Host.
    expect(barSnippets(library, ["d", "c", "b", "a"], undefined).map(({ id }) => id)).toEqual(["d", "a"]);
  });
});

describe("toggleInBar", () => {
  it("adds a Snippet at the end, or takes it out", () => {
    expect(toggleInBar(["a"], "b")).toEqual(["a", "b"]);
    expect(toggleInBar(["a", "b", "c"], "b")).toEqual(["a", "c"]);
  });
});

describe("moveInBar", () => {
  it("swaps a button with its shown neighbour, past buttons hidden for this Host", () => {
    // "b" is for another Host, so this bar shows a, c, d.
    expect(moveInBar(["a", "b", "c", "d"], ["a", "c", "d"], "c", -1)).toEqual(["c", "b", "a", "d"]);
    expect(moveInBar(["a", "b", "c", "d"], ["a", "c", "d"], "c", 1)).toEqual(["a", "b", "d", "c"]);
  });

  it("leaves the ends where they are", () => {
    expect(moveInBar(["a", "b"], ["a", "b"], "a", -1)).toEqual(["a", "b"]);
    expect(moveInBar(["a", "b"], ["a", "b"], "b", 1)).toEqual(["a", "b"]);
  });
});
