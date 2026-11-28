import { describe, expect, it } from "vitest";
import { browseAction, createBrowseModes, moveBrowseCursor, selectionBetween, viewportToShow, type BrowsePosition } from "./browse-mode";

const key = (key: string, init: Partial<KeyboardEvent> = {}) =>
  ({ key, code: init.code ?? "", altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...init });

describe("browseAction", () => {
  it("maps the fixed set of keys", () => {
    expect(browseAction(key("ArrowUp"))).toEqual({ type: "move", move: "up" });
    expect(browseAction(key("k"))).toEqual({ type: "move", move: "up" });
    expect(browseAction(key("j"))).toEqual({ type: "move", move: "down" });
    expect(browseAction(key("h"))).toEqual({ type: "move", move: "left" });
    expect(browseAction(key("l"))).toEqual({ type: "move", move: "right" });
    expect(browseAction(key("PageUp"))).toEqual({ type: "move", move: "pageUp" });
    expect(browseAction(key("PageDown"))).toEqual({ type: "move", move: "pageDown" });
    expect(browseAction(key("Home"))).toEqual({ type: "move", move: "lineStart" });
    expect(browseAction(key("End"))).toEqual({ type: "move", move: "lineEnd" });
    expect(browseAction(key("g"))).toEqual({ type: "move", move: "top" });
    expect(browseAction(key("G", { shiftKey: true }))).toEqual({ type: "move", move: "bottom" });
    expect(browseAction(key("v"))).toEqual({ type: "select" });
    expect(browseAction(key("y"))).toEqual({ type: "copy" });
    expect(browseAction(key("Enter"))).toEqual({ type: "copy" });
    expect(browseAction(key("/"))).toEqual({ type: "find" });
    expect(browseAction(key("n"))).toEqual({ type: "findAgain", direction: "next" });
    expect(browseAction(key("N", { shiftKey: true }))).toEqual({ type: "findAgain", direction: "previous" });
    expect(browseAction(key("Escape"))).toEqual({ type: "exit" });
    expect(browseAction(key("q"))).toEqual({ type: "exit" });
  });

  it("reads letters from the physical key on a non-Latin layout, and ignores other keys", () => {
    expect(browseAction(key("о", { code: "KeyJ" }))).toEqual({ type: "move", move: "down" });
    expect(browseAction(key("x"))).toBeUndefined();
    expect(browseAction(key("Tab"))).toBeUndefined();
    expect(browseAction(key("j", { altKey: true }))).toBeUndefined();
    expect(browseAction(key("j", { ctrlKey: true }))).toBeUndefined();
  });
});

describe("moveBrowseCursor", () => {
  const screen = { cols: 10, rows: 4, length: 30, lineEnd: (row: number) => row % 10 };
  const at = (row: number, column: number): BrowsePosition => ({ row, column });

  it("moves by a cell, a row, a page and to the ends, staying inside the buffer", () => {
    expect(moveBrowseCursor(at(5, 3), "left", screen)).toEqual(at(5, 2));
    expect(moveBrowseCursor(at(5, 0), "left", screen)).toEqual(at(5, 0));
    expect(moveBrowseCursor(at(5, 9), "right", screen)).toEqual(at(5, 9));
    expect(moveBrowseCursor(at(0, 3), "up", screen)).toEqual(at(0, 3));
    expect(moveBrowseCursor(at(29, 3), "down", screen)).toEqual(at(29, 3));
    expect(moveBrowseCursor(at(10, 3), "pageUp", screen)).toEqual(at(6, 3));
    expect(moveBrowseCursor(at(2, 3), "pageUp", screen)).toEqual(at(0, 3));
    expect(moveBrowseCursor(at(27, 3), "pageDown", screen)).toEqual(at(29, 3));
    expect(moveBrowseCursor(at(7, 3), "lineStart", screen)).toEqual(at(7, 0));
    expect(moveBrowseCursor(at(7, 0), "lineEnd", screen)).toEqual(at(7, 7));
    expect(moveBrowseCursor(at(7, 4), "top", screen)).toEqual(at(0, 0));
    expect(moveBrowseCursor(at(7, 4), "bottom", screen)).toEqual(at(29, 0));
  });

  it("keeps the column inside a narrower screen", () => {
    expect(moveBrowseCursor(at(5, 15), "down", screen)).toEqual(at(6, 9));
  });
});

describe("viewportToShow", () => {
  it("scrolls the least that shows the row", () => {
    expect(viewportToShow(12, 10, 5)).toBe(10);
    expect(viewportToShow(8, 10, 5)).toBe(8);
    expect(viewportToShow(16, 10, 5)).toBe(12);
  });
});

describe("selectionBetween", () => {
  it("covers both cells, whichever comes first", () => {
    expect(selectionBetween({ row: 2, column: 3 }, { row: 2, column: 3 }, 10)).toEqual({ column: 3, row: 2, length: 1 });
    expect(selectionBetween({ row: 2, column: 3 }, { row: 3, column: 1 }, 10)).toEqual({ column: 3, row: 2, length: 9 });
    expect(selectionBetween({ row: 3, column: 1 }, { row: 2, column: 3 }, 10)).toEqual({ column: 3, row: 2, length: 9 });
  });
});

describe("createBrowseModes", () => {
  it("tells which panes browse, stops one and reports changes", () => {
    const modes = createBrowseModes();
    let changes = 0;
    modes.subscribe(() => changes++);
    let stopped = 0;
    modes.set("a", () => { stopped++; });
    expect(modes.isOn("a")).toBe(true);
    expect(modes.isOn("b")).toBe(false);
    modes.stop("a");
    expect(stopped).toBe(1);
    modes.set("a", null);
    expect(modes.isOn("a")).toBe(false);
    expect(changes).toBe(2);
  });
});
