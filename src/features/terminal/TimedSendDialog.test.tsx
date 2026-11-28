import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createBroadcast } from "@/features/workspace/broadcast";
import { startI18n } from "@/i18n";
import { getSetting, setSetting } from "@/lib/storage";
import { terminalSetting } from "./terminal-prefs";
import { timedSendSetting, timedSends } from "./timed-send-runs";
import { TimedSendDialog } from "./TimedSendDialog";

beforeAll(startI18n);

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let broadcast: ReturnType<typeof createBroadcast>;
const writes = { a: vi.fn(), b: vi.fn() };
const onClose = vi.fn();

const candidates = [
  { paneId: "a", label: "web-01" },
  { paneId: "b", label: "db-01" },
  { paneId: "closed", label: "old" },
];

function render(source: string, text = "") {
  act(() => root.render(
    <TimedSendDialog broadcast={broadcast} request={{ paneId: source, text }} candidates={candidates} onClose={onClose} />,
  ));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  broadcast = createBroadcast();
  broadcast.updateWorkspace("a", ["tab"], ["a", "b"]);
  broadcast.register("tab", "a", writes.a);
  broadcast.register("tab", "b", writes.b);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  for (const run of timedSends.store.getState().runs) run.cancel();
  document.body.replaceChildren();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const field = <T extends HTMLElement>(label: string) => document.querySelector<T>(`[aria-label="${label}"]`)!;
const button = (text: string) => [...document.querySelectorAll("button")].find((item) => item.textContent === text)!;
const setValue = (element: HTMLInputElement | HTMLTextAreaElement, value: string) => act(() => {
  const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
});
const checkbox = (label: string) => document.querySelector<HTMLInputElement>(`input[type="checkbox"][aria-label="${label}"]`);

it("offers the open Terminals that take input, with the one it came from chosen", () => {
  render("a", "ls\npwd");
  expect(field<HTMLTextAreaElement>("Text to send").value).toBe("ls\npwd");
  expect(checkbox("web-01")?.checked).toBe(true);
  expect(checkbox("db-01")?.checked).toBe(false);
  expect(checkbox("old")).toBeNull();
  expect(document.body.textContent).toContain("2 lines");
});

it("chooses the Broadcast audience when the Terminal broadcasts", () => {
  broadcast.toggle("tab", "tab");
  render("a");
  expect(checkbox("db-01")?.checked).toBe(true);
});

it("sends line by line at the interval it saves, to the chosen Terminals", async () => {
  render("a");
  setValue(field("Text to send"), "uptime\nwhoami");
  setValue(field("Interval (ms)"), "50");
  act(() => checkbox("db-01")!.click());
  await act(async () => button("Send").click());
  expect(onClose).toHaveBeenCalled();
  expect(getSetting(timedSendSetting).intervalMs).toBe(50);
  await vi.waitFor(() => expect(writes.b).toHaveBeenCalledTimes(2));
  expect(writes.a.mock.calls).toEqual([["uptime\r"], ["whoami\r"]]);
});

it("asks before sending a dangerous command, showing the part that matched", async () => {
  render("a");
  setValue(field("Text to send"), "cd /srv\nsudo rm -rf build");
  await act(async () => button("Send").click());
  expect(onClose).not.toHaveBeenCalled();
  expect(writes.a).not.toHaveBeenCalled();
  expect(document.querySelector("mark")?.textContent).toBe("rm -rf");
  expect(document.body.textContent).toContain("Line 2");
  expect(document.activeElement?.textContent).toBe("Back");

  await act(async () => button("Back").click());
  expect(field<HTMLTextAreaElement>("Text to send").value).toBe("cd /srv\nsudo rm -rf build");
  await act(async () => button("Send").click());
  await act(async () => button("Send anyway").click());
  expect(onClose).toHaveBeenCalled();
  await vi.waitFor(() => expect(writes.a).toHaveBeenCalledWith("cd /srv\r"));
});

it("skips the question for one Terminal when it is turned off, never for several", async () => {
  setSetting(terminalSetting, { ...getSetting(terminalSetting), confirmDangerousCommands: false });
  try {
    render("a");
    setValue(field("Text to send"), "reboot");
    act(() => checkbox("db-01")!.click());
    await act(async () => button("Send").click());
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("This goes to 2 Terminals");

    await act(async () => button("Back").click());
    act(() => checkbox("db-01")!.click());
    await act(async () => button("Send").click());
    expect(onClose).toHaveBeenCalled();
  } finally {
    setSetting(terminalSetting, { ...getSetting(terminalSetting), confirmDangerousCommands: true });
  }
});

it("refuses an interval out of range and an empty text", () => {
  render("a");
  expect(button("Send").disabled).toBe(true);
  setValue(field("Text to send"), "ls");
  setValue(field("Interval (ms)"), "5");
  expect(button("Send").disabled).toBe(true);
  setValue(field("Interval (ms)"), "100");
  expect(button("Send").disabled).toBe(false);
});
