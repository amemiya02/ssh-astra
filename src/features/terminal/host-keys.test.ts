import { expect, it } from "vitest";
import { eraseInput, optionAsMetaFor } from "./host-keys";

it("deletes typed text with the Host's own Backspace byte", () => {
  expect(eraseInput(3, undefined)).toBe("\x7f\x7f\x7f");
  expect(eraseInput(2, "del")).toBe("\x7f\x7f");
  expect(eraseInput(2, "ctrlH")).toBe("\b\b");
  expect(eraseInput(0, "ctrlH")).toBe("");
});

it("lets a Host's Alt key choice override the Option as Meta setting", () => {
  expect(optionAsMetaFor(undefined, true)).toBe(true);
  expect(optionAsMetaFor(undefined, false)).toBe(false);
  expect(optionAsMetaFor("meta", false)).toBe(true);
  expect(optionAsMetaFor("characters", true)).toBe(false);
});
