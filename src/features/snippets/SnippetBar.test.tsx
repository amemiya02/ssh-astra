import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { layoutSetting } from "@/features/shell/shell-layout";
import { createBroadcast } from "@/features/workspace/broadcast";
import { startI18n } from "@/i18n";
import { listSnippets, type Snippet } from "@/lib/ipc/snippets";
import { getSetting, setSetting } from "@/lib/storage";
import { useSnippetLibrary } from "./snippet-library";
import { SnippetBar } from "./SnippetBar";

vi.mock("@/lib/ipc/snippets", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/ipc/snippets")>(),
  listSnippets: vi.fn(),
}));

const library: Snippet[] = [
  { id: "status", name: "Status", command: "git status", group: null, hostIds: [], sendEnter: true },
  { id: "logs", name: "Logs", command: "journalctl -f", group: "Ops", hostIds: ["web"], sendEnter: true },
  { id: "disk", name: "Disk", command: "df -h", group: null, hostIds: [], sendEnter: true },
  { id: "db", name: "Backup", command: "pg_dump", group: null, hostIds: ["db"], sendEnter: true },
];

let root: Root;
let mount: HTMLDivElement;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // The menus measure their trigger.
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  startI18n();
});

beforeEach(() => {
  vi.mocked(listSnippets).mockReset().mockResolvedValue(library);
  setSetting(layoutSetting, { ...layoutSetting.defaults, snippetBar: { shown: true, snippetIds: ["disk", "db", "logs"] } });
  mount = document.body.appendChild(document.createElement("div"));
  root = createRoot(mount);
});

afterEach(() => {
  act(() => root.unmount());
  mount.remove();
  setSetting(layoutSetting, layoutSetting.defaults);
});

function fixture({ hostId = "web", live = true }: { hostId?: string; live?: boolean } = {}) {
  const broadcast = createBroadcast();
  broadcast.updateWorkspace("pane", ["tab"], ["pane"]);
  if (live) broadcast.register("tab", "pane", vi.fn());
  const onRun = vi.fn();
  const render = () => act(async () => {
    root.render(<TooltipProvider><SnippetBar broadcast={broadcast} paneId="pane" hostId={hostId} onRun={onRun} /></TooltipProvider>);
  });
  return { onRun, render };
}

const bar = () => document.querySelector<HTMLElement>('[role="toolbar"]')!;
const buttons = () => [...bar().querySelectorAll<HTMLButtonElement>("button[data-snippet]")];
const names = () => buttons().map((button) => button.textContent);
const saved = () => getSetting(layoutSetting).snippetBar;

function menuItem(label: string) {
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemcheckbox"]')]
    .find((item) => item.textContent === label);
}

async function openEditMenu() {
  const trigger = bar().querySelector<HTMLButtonElement>('[aria-label="Choose Snippets for the bar"]')!;
  await act(async () => {
    trigger.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
  });
}

async function openButtonMenu(name: string) {
  const button = buttons().find((candidate) => candidate.textContent === name)!;
  await act(async () => {
    button.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 4, clientY: 4 }));
  });
}

it("shows the bar's Snippets for this Host in their saved order and runs one when clicked", async () => {
  const { onRun, render } = fixture();
  await render();
  // "Backup" is only for the db Host.
  expect(names()).toEqual(["Disk", "Logs"]);
  await act(async () => buttons()[1]!.click());
  expect(onRun).toHaveBeenCalledWith(library[1]);
});

it("keeps its buttons off while the Terminal takes no input", async () => {
  const { onRun, render } = fixture({ live: false });
  await render();
  expect(buttons().every((button) => button.disabled)).toBe(true);
  await act(async () => buttons()[0]!.click());
  expect(onRun).not.toHaveBeenCalled();
});

it("says how to fill the bar when it has nothing for this Host", async () => {
  setSetting(layoutSetting, { ...layoutSetting.defaults, snippetBar: { shown: true, snippetIds: ["db"] } });
  const { render } = fixture();
  await render();
  expect(buttons()).toEqual([]);
  expect(bar().textContent).toContain("Choose Snippets for the bar");
});

it("adds and removes Snippets from its menu, which lists those for this Host, and hides from there", async () => {
  setSetting(layoutSetting, { ...layoutSetting.defaults, snippetBar: { shown: true, snippetIds: ["disk"] } });
  const { render } = fixture();
  await render();
  await openEditMenu();
  const offered = [...document.querySelectorAll('[role="menuitemcheckbox"]')].map((item) => [item.textContent, item.getAttribute("aria-checked")]);
  expect(offered).toEqual([["Status", "false"], ["Logs", "false"], ["Disk", "true"]]);
  await act(async () => menuItem("Logs")!.click());
  expect(saved().snippetIds).toEqual(["disk", "logs"]);
  expect(names()).toEqual(["Disk", "Logs"]);
  // The menu stays open to choose more.
  await act(async () => menuItem("Disk")!.click());
  expect(saved().snippetIds).toEqual(["logs"]);
  await act(async () => menuItem("Hide Snippet bar")!.click());
  expect(saved()).toEqual({ shown: false, snippetIds: ["logs"] });
});

it("moves a button left or right past buttons hidden for this Host, and removes it, from its own menu", async () => {
  setSetting(layoutSetting, { ...layoutSetting.defaults, snippetBar: { shown: true, snippetIds: ["status", "db", "logs", "disk"] } });
  const { render } = fixture();
  await render();
  await openButtonMenu("Logs");
  expect(menuItem("Move right")).toBeDefined();
  await act(async () => menuItem("Move left")!.click());
  expect(saved().snippetIds).toEqual(["logs", "db", "status", "disk"]);
  expect(names()).toEqual(["Logs", "Status", "Disk"]);
  await openButtonMenu("Disk");
  expect(menuItem("Move right")?.getAttribute("aria-disabled")).toBe("true");
  await act(async () => menuItem("Remove from bar")!.click());
  expect(saved().snippetIds).toEqual(["logs", "db", "status"]);
});

it("follows a change saved through another view of the library", async () => {
  let replace!: ReturnType<typeof useSnippetLibrary>[1];
  function Sidebar() {
    replace = useSnippetLibrary()[1];
    return null;
  }
  const broadcast = createBroadcast();
  await act(async () => {
    root.render(<TooltipProvider><Sidebar /><SnippetBar broadcast={broadcast} paneId="pane" hostId="web" onRun={vi.fn()} /></TooltipProvider>);
  });
  expect(names()).toEqual(["Disk", "Logs"]);
  await act(async () => replace({ status: "ready", snippets: library.map((snippet) => snippet.id === "disk" ? { ...snippet, name: "Free space" } : snippet) }));
  expect(names()).toEqual(["Free space", "Logs"]);
});
