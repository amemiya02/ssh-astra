import { expect, it } from "vitest";
import { placeCompletionList } from "./terminal-completion";

const area = { left: 8, top: 0, right: 392, bottom: 300 };
const cell = (left: number, top: number) => ({ left, top, width: 8, height: 16 });

it("hangs the list under the cursor's cell while it fits there", () => {
  expect(placeCompletionList(cell(80, 32), area, { width: 200, height: 100 })).toEqual({ left: 80, top: 48, maxHeight: 252 });
});

it("opens above the cursor near the bottom, and shifts left to stay inside the Terminal", () => {
  expect(placeCompletionList(cell(320, 260), area, { width: 200, height: 100 })).toEqual({ left: 192, top: 160, maxHeight: 260 });
});

it("takes the taller side and limits its height when neither side has room", () => {
  expect(placeCompletionList(cell(80, 100), area, { width: 200, height: 400 })).toEqual({ left: 80, top: 116, maxHeight: 184 });
  expect(placeCompletionList(cell(80, 200), area, { width: 200, height: 400 })).toEqual({ left: 80, top: 0, maxHeight: 200 });
});
