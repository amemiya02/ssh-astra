import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createBroadcast } from "@/features/workspace/broadcast";
import { startI18n } from "@/i18n";
import { TimedSendProgress } from "./TimedSendControls";
import { timedSends } from "./timed-send-runs";

let root: Root;
let mount: HTMLDivElement;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
});
beforeEach(() => {
  mount = document.createElement("div");
  document.body.append(mount);
  root = createRoot(mount);
});
afterEach(() => {
  act(() => root.unmount());
  mount.remove();
});

const button = (label: string) => [...mount.querySelectorAll("button")].find((button) => button.textContent === label);

it("shows a Snippet's step and asks its question over the Terminal, typing a secret answer", async () => {
  const broadcast = createBroadcast();
  const write = vi.fn();
  broadcast.updateWorkspace("pane", ["tab"], ["pane"]);
  broadcast.register("tab", "pane", write);
  const onAnswered = vi.fn();
  act(() => root.render(<TimedSendProgress paneId="pane" onAnswered={onAnswered} />));
  const run = timedSends.startSteps({
    broadcast, paneId: "pane", name: "Login",
    steps: [{ type: "ask", question: "Token?", answer: "secret" }, { type: "ask", question: "Done?", answer: "none" }],
  })!;
  await act(async () => {});
  expect(mount.textContent).toContain("Login: step 1 of 2");
  expect(mount.textContent).toContain("Token?");
  const input = mount.querySelector<HTMLInputElement>("input")!;
  expect(input.type).toBe("password");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "abc");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button("Continue")!.click());
  expect(write).toHaveBeenCalledExactlyOnceWith("abc\r");
  expect(onAnswered).toHaveBeenCalledOnce();
  expect(mount.textContent).toContain("Login: step 2 of 2");
  expect(mount.querySelector("input")).toBeNull();

  await act(async () => button("Stop")!.click());
  await expect(run.done).resolves.toEqual({ end: "cancelled", step: 1 });
  expect(mount.textContent).toBe("");
});
