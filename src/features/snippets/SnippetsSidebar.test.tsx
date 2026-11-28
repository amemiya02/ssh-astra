import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { browseModes } from "@/features/terminal/browse-mode";
import { terminalSetting } from "@/features/terminal/terminal-prefs";
import { createBroadcast } from "@/features/workspace/broadcast";
import { toastStore } from "@/features/toasts/toastStore";
import i18n, { startI18n } from "@/i18n";
import { getSetting, setSetting } from "@/lib/storage";
import { exportSnippets, importSnippets, listSnippets, saveSnippet, type Snippet } from "@/lib/ipc/snippets";
import { pickOpenPath, pickSavePath } from "@/lib/ipc/system";
import { SnippetsSidebar } from "./SnippetsSidebar";

vi.mock("@/lib/ipc/snippets", () => ({
  listSnippets: vi.fn(), saveSnippet: vi.fn(), deleteSnippet: vi.fn(), importSnippets: vi.fn(), exportSnippets: vi.fn(),
}));
vi.mock("@/lib/ipc/system", () => ({ pickOpenPath: vi.fn(), pickSavePath: vi.fn() }));

const snippets: Snippet[] = [
  { id: "global", name: "Show path", command: "pwd", group: null, hostIds: [], sendEnter: false },
  { id: "scoped", name: "Find logs", command: "ls ${path:/var/log}", group: "Ops", hostIds: ["saved"], sendEnter: true },
];

let root: Root;
let mount: HTMLDivElement;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(listSnippets).mockResolvedValue(snippets);
  mount = document.createElement("div");
  document.body.append(mount);
  root = createRoot(mount);
});

afterEach(() => {
  act(() => root.unmount());
  mount.remove();
});

function button(label: string) {
  return [...document.querySelectorAll<HTMLButtonElement>("button")]
    .find((button) => (button.getAttribute("aria-label") ?? button.textContent) === label);
}

function fixture() {
  const broadcast = createBroadcast();
  const write = vi.fn();
  broadcast.updateWorkspace("pane", ["tab"], ["pane"]);
  broadcast.register("tab", "pane", write);
  const render = (hostId?: string) => act(async () => {
    root.render(<TooltipProvider><SnippetsSidebar broadcast={broadcast} paneId="pane" hostId={hostId} hosts={[]} /></TooltipProvider>);
  });
  return { broadcast, render, write };
}

it("shows scoped snippets only for a matching Host and sends only on an explicit Run", async () => {
  const { render, write } = fixture();
  await render();
  expect(mount.textContent).toContain("Show path");
  expect(mount.textContent).not.toContain("Find logs");

  await render("other");
  expect(mount.textContent).not.toContain("Find logs");
  await render("saved");
  expect(mount.textContent).toContain("Ops");
  expect(write).not.toHaveBeenCalled();

  await act(async () => button("Run Show path")!.click());
  expect(write).toHaveBeenCalledExactlyOnceWith("pwd");

  act(() => button("Run Find logs")!.click());
  expect(write).toHaveBeenCalledTimes(1);
  expect(document.querySelector<HTMLInputElement>("[role=dialog] input")!.value).toBe("/var/log");
  act(() => button("Cancel")!.click());
  expect(write).toHaveBeenCalledTimes(1);

  act(() => button("Run Find logs")!.click());
  await act(async () => button("Run")!.click());
  expect(write).toHaveBeenLastCalledWith("ls /var/log\r");
  expect(write).toHaveBeenCalledTimes(2);
});

it("sends nothing from a Terminal in browse mode, and says why", async () => {
  const { render, write } = fixture();
  browseModes.set("pane", () => {});
  try {
    await render();
    await act(async () => button("Run Show path")!.click());
    expect(write).not.toHaveBeenCalled();
    expect(toastStore.getState().visible.map(({ message }) => message(i18n.t))).toContain(
      "Browse mode is on, so nothing is typed into this Terminal. Press Esc to leave it.",
    );
  } finally {
    browseModes.set("pane", null);
  }
});

it("retains the editor and the saved list when an edit fails", async () => {
  const { render, write } = fixture();
  vi.mocked(saveSnippet).mockRejectedValue({ kind: "io", message: "Disk is full" });
  await render();
  act(() => button("Edit Show path")!.click());
  await act(async () => button("Save")!.click());
  expect(document.querySelector("[role=dialog] [role=alert]")?.textContent).toContain("Disk is full");
  expect(mount.textContent).toContain("Show path");
  expect(write).not.toHaveBeenCalled();
});

it("uses native pickers for Snippet transfer, reports duplicate names, and only saves the imported commands", async () => {
  const { render, write } = fixture();
  const file = "/tmp/sshastra-snippets.json";
  const imported = { ...snippets[0]!, id: "uptime", name: "Check uptime", command: "uptime" };
  vi.mocked(pickSavePath).mockResolvedValueOnce(null).mockResolvedValueOnce(file);
  vi.mocked(pickOpenPath).mockResolvedValueOnce(null).mockResolvedValueOnce(file);
  vi.mocked(importSnippets).mockResolvedValue({ added: [imported], skipped: ["Show path", "Check uptime", "Show path"] });
  await render();

  expect(button("Export Snippets")).toBeDefined();
  await act(async () => button("Export Snippets")!.click());
  expect(exportSnippets).not.toHaveBeenCalled();
  await act(async () => button("Export Snippets")!.click());
  expect(exportSnippets).toHaveBeenCalledExactlyOnceWith(file);

  await act(async () => button("Import Snippets")!.click());
  expect(importSnippets).not.toHaveBeenCalled();
  expect(document.querySelector("[role=dialog]")).toBeNull();
  await act(async () => button("Import Snippets")!.click());
  expect(importSnippets).toHaveBeenCalledExactlyOnceWith(file);
  const report = document.querySelector("[role=dialog]")!;
  expect(report.textContent).toContain("Imported 1 Snippet.");
  expect([...report.querySelectorAll("li")].map((item) => item.textContent)).toEqual(["Show path", "Check uptime", "Show path"]);
  expect(write).not.toHaveBeenCalled();
  act(() => button("Close")!.click());
  expect(mount.textContent).toContain("Check uptime");
});

describe("dangerous commands", () => {
  const dangerous: Snippet[] = [
    { id: "reboot", name: "Restart", command: "sudo reboot", group: null, hostIds: [], sendEnter: true },
    { id: "clean", name: "Clean", command: "cd ${dir} && rm -rf build", group: null, hostIds: [], sendEnter: true },
  ];
  const question = () => document.querySelector("[role=dialog]");

  beforeEach(() => {
    vi.mocked(listSnippets).mockResolvedValue(dangerous);
  });
  afterEach(() => {
    setSetting(terminalSetting, { ...getSetting(terminalSetting), confirmDangerousCommands: true });
  });

  it("asks before sending, showing the part that matched, and sends nothing on Back", async () => {
    const { render, write } = fixture();
    await render();
    act(() => button("Run Restart")!.click());
    expect(question()?.textContent).toContain("Send dangerous commands?");
    expect([...question()!.querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual(["reboot"]);
    expect(question()?.textContent).toContain("sudo reboot");
    act(() => button("Back")!.click());
    expect(question()).toBeNull();
    expect(write).not.toHaveBeenCalled();

    act(() => button("Run Restart")!.click());
    await act(async () => button("Send anyway")!.click());
    expect(write).toHaveBeenCalledExactlyOnceWith("sudo reboot\r");
    expect(question()).toBeNull();
  });

  it("checks the text with its variables filled in", async () => {
    const { render, write } = fixture();
    await render();
    act(() => button("Run Clean")!.click());
    const input = document.querySelector<HTMLInputElement>("[role=dialog] input")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "/srv/app");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => button("Run")!.click());
    expect(write).not.toHaveBeenCalled();
    expect(question()?.textContent).toContain("cd /srv/app && rm -rf build");
    await act(async () => button("Send anyway")!.click());
    expect(write).toHaveBeenCalledExactlyOnceWith("cd /srv/app && rm -rf build\r");
  });

  it("sends at once to one Terminal when the question is off, but still asks before a Broadcast", async () => {
    setSetting(terminalSetting, { ...getSetting(terminalSetting), confirmDangerousCommands: false });
    const { broadcast, render, write } = fixture();
    await render();
    await act(async () => button("Run Restart")!.click());
    expect(write).toHaveBeenCalledExactlyOnceWith("sudo reboot\r");

    const peer = vi.fn();
    broadcast.updateWorkspace("pane", ["tab"], ["pane", "peer"]);
    broadcast.register("tab", "peer", peer);
    act(() => broadcast.toggle("tab", "tab"));
    act(() => button("Run Restart")!.click());
    expect(question()?.textContent).toContain("Send dangerous commands?");
    expect(question()?.textContent).toContain("2 Terminals");
    expect(peer).not.toHaveBeenCalled();
    await act(async () => button("Send anyway")!.click());
    expect(write).toHaveBeenCalledTimes(2);
    expect(peer).toHaveBeenCalledExactlyOnceWith("sudo reboot\r");
  });
});
