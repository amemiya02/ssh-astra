import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startI18n } from "@/i18n";
import { QueueQuitDialog, type QueueQuitApi } from "./QueueQuitDialog";

const cleanups: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.useRealTimers();
});

async function render({ forwards = 0, terminals = 0 } = {}) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
  let finished: () => void = () => {};
  const api: QueueQuitApi = {
    onQueueQuit: vi.fn((handler: () => void) => {
      finished = handler;
      return Promise.resolve(() => {});
    }),
    countOpenTerminals: vi.fn(() => Promise.resolve(terminals)),
    quit: vi.fn(() => Promise.resolve()),
  };
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => root.render(<QueueQuitDialog forwards={forwards} api={api} />));
  cleanups.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  return {
    api,
    /** The queue finished with Quit set. */
    finish: () => act(async () => finished()),
    text: () => document.querySelector('[role="dialog"]')?.textContent ?? "",
    button: (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === label)!,
    wait: (ms: number) => act(async () => { vi.advanceTimersByTime(ms); }),
  };
}

it("counts down and quits when the queue finishes with nothing else running", async () => {
  const dialog = await render();
  await dialog.finish();
  expect(dialog.text()).toContain("SSH Astra quits in 10 seconds.");
  await dialog.wait(9_000);
  expect(dialog.text()).toContain("SSH Astra quits in 1 second.");
  expect(dialog.api.quit).not.toHaveBeenCalled();
  await dialog.wait(1_000);
  expect(dialog.api.quit).toHaveBeenCalledTimes(1);
});

it("does not quit once the countdown is cancelled", async () => {
  const dialog = await render();
  await dialog.finish();
  await dialog.wait(3_000);
  await act(async () => dialog.button("Don't quit").click());
  await dialog.wait(20_000);
  expect(dialog.api.quit).not.toHaveBeenCalled();
  expect(dialog.text()).toBe("");
});

it("asks first, with no countdown, while Terminals or Port forwards run", async () => {
  const dialog = await render({ forwards: 1, terminals: 2 });
  await dialog.finish();
  expect(dialog.text()).toContain("2 Terminals");
  expect(dialog.text()).toContain("1 Port forward");
  expect(dialog.text()).not.toContain("quits in");
  await dialog.wait(30_000);
  expect(dialog.api.quit).not.toHaveBeenCalled();

  await act(async () => dialog.button("Quit").click());
  expect(dialog.api.quit).toHaveBeenCalledTimes(1);
});
