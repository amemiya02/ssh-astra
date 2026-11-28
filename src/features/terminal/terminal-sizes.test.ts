import { expect, it, vi } from "vitest";
import { createTerminalSizes } from "./terminal-sizes";

it("keeps each pane's last measured Terminal size until the Terminal goes", () => {
  const sizes = createTerminalSizes();
  const listener = vi.fn();
  sizes.subscribe(listener);
  sizes.set("a", { cols: 80, rows: 24 });
  sizes.set("b", { cols: 120, rows: 40 });
  expect(sizes.get("a")).toEqual({ cols: 80, rows: 24 });
  expect(listener).toHaveBeenCalledTimes(2);

  // The same size again is no change.
  sizes.set("a", { cols: 80, rows: 24 });
  expect(listener).toHaveBeenCalledTimes(2);
  const before = sizes.get("a");
  expect(sizes.get("a")).toBe(before);

  sizes.delete("a");
  expect(sizes.get("a")).toBeUndefined();
  expect(sizes.get("b")).toEqual({ cols: 120, rows: 40 });
  expect(listener).toHaveBeenCalledTimes(3);
  sizes.delete("a");
  expect(listener).toHaveBeenCalledTimes(3);
});
