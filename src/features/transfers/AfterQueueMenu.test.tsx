import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { startI18n } from "@/i18n";
import type { Transfer } from "@/lib/ipc/transfers";
import { AfterQueueMenu } from "./AfterQueueMenu";
import { transfersStore } from "./transfersStore";

const running: Transfer = {
  id: 1, direction: "upload", name: "a", source: "/a", target: "/srv/a", state: { type: "running" },
  unprotected: false, bytesDone: 0, bytesTotal: 10, filesDone: 0, filesTotal: 1,
};

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

function render(transfers: Transfer[], afterQueue: "notify" | "quit" | null = null) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  startI18n();
  const before = transfersStore.getState();
  transfersStore.setState({ transfers, afterQueue });
  const setAfterQueue = vi.spyOn(transfersStore.getState(), "setAfterQueue").mockResolvedValue();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  act(() => root.render(<TooltipProvider><AfterQueueMenu /></TooltipProvider>));
  cleanups.push(() => {
    act(() => root.unmount());
    container.remove();
    setAfterQueue.mockRestore();
    transfersStore.setState({ transfers: before.transfers, afterQueue: before.afterQueue });
    vi.unstubAllGlobals();
  });
  return { container, setAfterQueue, trigger: () => container.querySelector("button")! };
}

it("sets the action to take once every transfer finishes", async () => {
  const { trigger, setAfterQueue } = render([running]);
  expect(trigger().getAttribute("aria-label")).toBe("When all transfers finish");
  await act(async () => {
    trigger().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
  });
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
  expect(items.map((item) => [item.textContent, item.getAttribute("aria-checked")])).toEqual([
    ["Do nothing", "true"],
    ["Notify me", "false"],
    ["Quit SSH Astra", "false"],
  ]);
  await act(async () => items[2]!.click());
  expect(setAfterQueue).toHaveBeenCalledWith("quit");
});

it("names the action it will take", () => {
  const { trigger } = render([running], "quit");
  expect(trigger().getAttribute("aria-label")).toBe("Quit when all transfers finish");
});

it("cannot be set while nothing is in progress", () => {
  const { trigger } = render([{ ...running, state: { type: "done" } }]);
  expect(trigger().disabled).toBe(true);
});
