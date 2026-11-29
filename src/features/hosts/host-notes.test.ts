import { describe, expect, it } from "vitest";
import { shownNotes } from "./host-notes";

describe("shownNotes", () => {
  it("shows a Host's notes outside privacy mode", () => {
    expect(shownNotes({ notes: "Rack 4\nAsk Mei first" }, false)).toBe("Rack 4\nAsk Mei first");
  });

  it("shows no notes in privacy mode, whatever they say", () => {
    expect(shownNotes({ notes: "Jump via 10.0.0.1, password on the wiki" }, true)).toBeUndefined();
  });

  it("shows nothing for a Host without notes", () => {
    expect(shownNotes({}, false)).toBeUndefined();
    expect(shownNotes({ notes: "" }, false)).toBeUndefined();
  });
});
