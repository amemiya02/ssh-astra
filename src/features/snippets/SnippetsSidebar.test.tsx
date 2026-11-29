import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { paletteActions } from "@/features/palette/palette-actions";
import { layoutSetting } from "@/features/shell/shell-layout";
import { browseModes } from "@/features/terminal/browse-mode";
import { terminalSetting } from "@/features/terminal/terminal-prefs";
import { timedSends } from "@/features/terminal/timed-send-runs";
import { createBroadcast, type Broadcast } from "@/features/workspace/broadcast";
import { toastStore } from "@/features/toasts/toastStore";
import i18n, { startI18n } from "@/i18n";
import { getSetting, setSetting } from "@/lib/storage";
import { exportSnippets, importSnippets, listSnippets, saveSnippet, type Snippet } from "@/lib/ipc/snippets";
import { pickOpenPath, pickSavePath, readClipboardText } from "@/lib/ipc/system";
import { SnippetsSidebar } from "./SnippetsSidebar";

vi.mock("@/lib/ipc/snippets", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/ipc/snippets")>(),
  listSnippets: vi.fn(), saveSnippet: vi.fn(), deleteSnippet: vi.fn(), importSnippets: vi.fn(), exportSnippets: vi.fn(),
}));
vi.mock("@/lib/ipc/system", () => ({ pickOpenPath: vi.fn(), pickSavePath: vi.fn(), readClipboardText: vi.fn() }));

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

function fixture(details?: Parameters<Broadcast["register"]>[5], host?: { address: string; user: string }) {
  const broadcast = createBroadcast();
  const write = vi.fn();
  broadcast.updateWorkspace("pane", ["tab"], ["pane"]);
  broadcast.register("tab", "pane", write, undefined, undefined, details);
  const render = (hostId?: string) => act(async () => {
    root.render(<TooltipProvider><SnippetsSidebar broadcast={broadcast} paneId="pane" hostId={hostId} host={host} hosts={[]} /></TooltipProvider>);
  });
  return { broadcast, render, write };
}

function type(field: HTMLInputElement | HTMLSelectElement, value: string) {
  act(() => {
    const prototype = field instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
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

describe("variables", () => {
  const question = () => document.querySelector("[role=dialog]");

  it("fills in the Terminal's directory, selection and Host, quoted for its shell, and reads the clipboard only when used", async () => {
    vi.mocked(listSnippets).mockResolvedValue([
      { id: "ctx", name: "Context", command: "cd ${@cwd} && grep ${@selection} ${@user}@${@address}", group: null, hostIds: [], sendEnter: true },
      { id: "clip", name: "Clip", command: "echo ${@clipboard}", group: null, hostIds: [], sendEnter: false },
    ]);
    vi.mocked(readClipboardText).mockResolvedValue("a b");
    const { render, write } = fixture({ shell: "/bin/bash", cwd: () => "/srv/my app", selection: () => "it's" }, { address: "10.0.0.5", user: "deploy" });
    await render();
    await act(async () => button("Run Context")!.click());
    expect(write).toHaveBeenCalledExactlyOnceWith("cd '/srv/my app' && grep 'it'\\''s' deploy@10.0.0.5\r");
    expect(readClipboardText).not.toHaveBeenCalled();
    await act(async () => button("Run Clip")!.click());
    expect(write).toHaveBeenLastCalledWith("echo 'a b'");
  });

  it("asks for what the context lacks, labelled by what it is", async () => {
    vi.mocked(listSnippets).mockResolvedValue([
      { id: "sel", name: "Search", command: "grep ${@selection} .", group: null, hostIds: [], sendEnter: false },
    ]);
    const { render, write } = fixture({ selection: () => "" });
    await render();
    act(() => button("Run Search")!.click());
    expect(question()?.textContent).toContain("Selected text");
    type(question()!.querySelector("input")!, "needle");
    await act(async () => button("Run")!.click());
    expect(write).toHaveBeenCalledExactlyOnceWith("grep needle .");
  });

  it("offers choices, takes a secret without echo, hides it in the question and keeps it out of history", async () => {
    vi.mocked(listSnippets).mockResolvedValue([
      { id: "db", name: "Drop", command: "mysql -p${*password} -e 'drop table ${table|users|orders}'", group: null, hostIds: [], sendEnter: true },
    ]);
    const { render, write } = fixture();
    await render();
    act(() => button("Run Drop")!.click());
    const secret = question()!.querySelector<HTMLInputElement>("input")!;
    expect(secret.type).toBe("password");
    const choice = question()!.querySelector("select")!;
    expect([...choice.options].map((option) => option.value)).toEqual(["users", "orders"]);
    expect(choice.value).toBe("users");
    type(choice, "orders");
    type(secret, "hunter2");
    act(() => button("Run")!.click());
    expect(question()?.textContent).toContain("Send dangerous commands?");
    expect(question()?.textContent).not.toContain("hunter2");
    expect(question()?.textContent).toContain("mysql -p•••••• -e 'drop table orders'");
    expect(write).not.toHaveBeenCalled();
    await act(async () => button("Send anyway")!.click());
    expect(write).toHaveBeenCalledExactlyOnceWith(" mysql -phunter2 -e 'drop table orders'\r");
  });

  it("says which value cannot be typed safely", async () => {
    vi.mocked(listSnippets).mockResolvedValue([
      { id: "sel", name: "Echo", command: "echo ${@selection}", group: null, hostIds: [], sendEnter: false },
    ]);
    const { render, write } = fixture({ selection: () => "a\u0007b" });
    await render();
    await act(async () => button("Run Echo")!.click());
    expect(write).not.toHaveBeenCalled();
    expect(toastStore.getState().visible.map(({ message }) => message(i18n.t))).toContain(
      "Selected text holds a control character, so it cannot be typed into the command.",
    );
  });
});

describe("steps", () => {
  const dialog = () => document.querySelector<HTMLElement>("[role=dialog]")!;
  const field = <T extends HTMLElement>(label: string) => dialog().querySelector<T>(`[aria-label="${label}"]`)!;
  const write = (element: HTMLTextAreaElement, value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const stepTypes = () => [...dialog().querySelectorAll<HTMLSelectElement>("select[aria-label$=' type']")].map((select) => select.value);

  it("adds, edits, reorders and removes steps, and says where a multi-step Snippet can run", async () => {
    const { render } = fixture();
    vi.mocked(saveSnippet).mockImplementation(async (draft) => ({ ...draft, id: "new" }));
    await render();
    act(() => button("New Snippet")!.click());
    type(dialog().querySelector<HTMLInputElement>("input")!, "Deploy");
    write(dialog().querySelector("textarea")!, "./deploy");
    expect(dialog().textContent).not.toContain("several Hosts");

    act(() => button("Add step")!.click());
    expect(stepTypes()).toEqual(["text", "text"]);
    expect(field<HTMLTextAreaElement>("Step 1 text").value).toBe("./deploy");
    expect(dialog().textContent).toContain("cannot be sent to several Hosts");

    type(field<HTMLSelectElement>("Step 2 type"), "waitOutput");
    type(field<HTMLInputElement>("Step 2 text to wait for"), "Done");
    expect(field<HTMLInputElement>("Step 2 timeout in seconds").value).toBe("30");
    type(field<HTMLInputElement>("Step 2 timeout in seconds"), "90");
    act(() => button("Add step")!.click());
    type(field<HTMLSelectElement>("Step 3 type"), "ask");
    expect(button("Save")!.disabled).toBe(true);
    type(field<HTMLInputElement>("Step 3 question"), "Go on?");
    type(field<HTMLSelectElement>("Step 3 answer"), "secret");
    act(() => button("Add step")!.click());
    type(field<HTMLSelectElement>("Step 4 type"), "key");
    type(field<HTMLSelectElement>("Step 4 key"), "ctrlC");

    act(() => button("Move step 2 up")!.click());
    expect(stepTypes()).toEqual(["waitOutput", "text", "ask", "key"]);
    expect(button("Move step 1 up")!.disabled).toBe(true);
    expect(button("Move step 4 down")!.disabled).toBe(true);
    act(() => button("Move step 1 down")!.click());
    act(() => button("Remove step 3")!.click());
    expect(stepTypes()).toEqual(["text", "waitOutput", "key"]);

    await act(async () => button("Save")!.click());
    expect(saveSnippet).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      name: "Deploy",
      command: "",
      steps: [
        { type: "text", text: "./deploy", enter: true },
        { type: "waitOutput", text: "Done", timeoutSeconds: 90 },
        { type: "key", key: "ctrlC" },
      ],
    }), undefined);
  });

  it("goes back to a plain command when one text step is left", async () => {
    const { render } = fixture();
    vi.mocked(saveSnippet).mockImplementation(async (draft) => ({ ...draft, id: "global" }));
    await render();
    act(() => button("Edit Show path")!.click());
    act(() => button("Add step")!.click());
    act(() => button("Remove step 2")!.click());
    expect(dialog().querySelector("select")).toBeNull();
    expect(dialog().querySelector("textarea")!.value).toBe("pwd");
    await act(async () => button("Save")!.click());
    expect(saveSnippet).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: "pwd", sendEnter: false, steps: [] }), "global");
  });

  it("runs in the focused Terminal only, after asking about a dangerous command in any step", async () => {
    vi.mocked(listSnippets).mockResolvedValue([{
      id: "clean", name: "Clean", command: "", group: null, hostIds: [], sendEnter: true,
      steps: [
        { type: "text", text: "cd ${dir}", enter: true },
        { type: "ask", question: "Delete the build?", answer: "none" },
        { type: "text", text: "rm -rf build", enter: true },
      ],
    }]);
    const { broadcast, render, write } = fixture();
    const peer = vi.fn();
    broadcast.updateWorkspace("pane", ["tab"], ["pane", "peer"]);
    broadcast.register("tab", "peer", peer);
    act(() => broadcast.toggle("tab", "tab"));
    await render();
    act(() => button("Run Clean")!.click());
    type(dialog().querySelector<HTMLInputElement>("input")!, "/srv/app");
    act(() => button("Run")!.click());
    expect(dialog().textContent).toContain("Send dangerous commands?");
    // The text steps are checked as one text, a line each, before the first is typed.
    expect(dialog().textContent).toContain("Line 2rm -rf build");
    expect(dialog().textContent).not.toContain("2 Terminals");
    expect(write).not.toHaveBeenCalled();
    await act(async () => button("Send anyway")!.click());
    await act(async () => {});
    expect(write).toHaveBeenCalledExactlyOnceWith("cd /srv/app\r");
    expect(peer).not.toHaveBeenCalled();
    const question = timedSends.runFor("pane")?.snippet?.question;
    expect(question?.text).toBe("Delete the build?");
    await act(async () => question!.reply(""));
    expect(write).toHaveBeenLastCalledWith("rm -rf build\r");
    expect(peer).not.toHaveBeenCalled();
  });
});

it("offers to send a single-step Snippet to several Hosts, and not one with steps", async () => {
  vi.mocked(listSnippets).mockResolvedValue([
    snippets[0]!,
    { id: "steps", name: "Log in", command: "", group: null, hostIds: [], sendEnter: true, steps: [{ type: "text", text: "su", enter: true }, { type: "key", key: "enter" }] },
  ]);
  const { render } = fixture();
  await render();

  expect(button("Run Log in on several Hosts")).toBeUndefined();
  const ids = paletteActions.list().map((action) => action.id);
  expect(ids).toContain("snippet.runOnHosts:global");
  expect(ids).not.toContain("snippet.runOnHosts:steps");
  act(() => button("Run Show path on several Hosts")!.click());
  expect(document.querySelector("[role=dialog]")?.textContent).toContain("Run Show path on several Hosts");
});

it("shows and hides the Snippet bar from its header button and the command palette", async () => {
  const { render } = fixture();
  await render();
  const toggle = () => button("Show Snippet bar") ?? button("Hide Snippet bar");
  expect(toggle()?.getAttribute("aria-pressed")).toBe("false");
  const action = () => paletteActions.list().find(({ id }) => id === "snippets.toggleBar");
  expect(action()?.title).toBe("Show Snippet bar");
  await act(async () => toggle()!.click());
  expect(getSetting(layoutSetting).snippetBar.shown).toBe(true);
  expect(toggle()?.getAttribute("aria-pressed")).toBe("true");
  expect(action()?.title).toBe("Hide Snippet bar");
  await act(async () => action()!.run());
  expect(getSetting(layoutSetting).snippetBar.shown).toBe(false);
  setSetting(layoutSetting, layoutSetting.defaults);
});
