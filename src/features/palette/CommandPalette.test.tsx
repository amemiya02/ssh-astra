import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostConnection } from "@/features/connect/hostConnection";
import { recentDirectoriesSetting } from "@/features/files/recent-directories";
import { hostsStore } from "@/features/hosts/hostsStore";
import { commandOutlines, type CommandOutlineSource } from "@/features/terminal/command-outline";
import type { CommandMark } from "@/features/terminal/command-marks";
import { shellIntegration } from "@/features/terminal/shellIntegration";
import { paneSignals } from "@/features/workspace/pane-signals";
import { privacyModeSetting } from "@/features/workspace/privacy-mode";
import { currentPlatform } from "@/features/workspace/shortcuts";
import { startI18n } from "@/i18n";
import type { Host, HostId } from "@/lib/ipc/hosts";
import type { TerminalId } from "@/lib/ipc/terminal";
import { setSetting } from "@/lib/storage";
import { CommandPalette, type CommandPaletteProps } from "./CommandPalette";

const parseSshLink = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ipc/launches", () => ({ parseSshLink }));

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  HTMLElement.prototype.scrollIntoView ??= () => {};
  startI18n();
});

const host = (id: string, address: string): Host =>
  ({ id, name: id, address, user: "me", port: 22, tags: [], groupId: null, forwards: [] }) as unknown as Host;
const web = host("web", "web.corp.lan");
const db = host("db", "10.0.0.5");

let root: ReturnType<typeof createRoot>;
const props = {
  onOpenHost: vi.fn(),
  onQuickConnect: vi.fn(),
  onNewHostFrom: vi.fn(),
  onActivateTab: vi.fn(),
  onFocusPane: vi.fn(),
  onOpenChange: vi.fn(),
};

beforeEach(() => {
  hostsStore.setState({ tree: { hosts: [web, db], groups: [] }, status: "ready" });
  setSetting(privacyModeSetting, false);
  Object.values(props).forEach((fn) => fn.mockClear());
  root = createRoot(document.createElement("div"));
});

afterEach(() => act(() => root.unmount()));

function render(extra: Partial<CommandPaletteProps> = {}) {
  act(() => root.render(
    <CommandPalette open tabs={[]} openHosts={new Map()} connections={new Map()} {...props} {...extra} />,
  ));
}

const input = () => document.querySelector<HTMLInputElement>("[cmdk-input]")!;
const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
const option = (value: string) => document.querySelector<HTMLElement>(`[cmdk-item][data-value="${value}"]`)!;
const status = () => document.querySelector('[role="dialog"] [role="status"]')?.textContent;
const modifier = currentPlatform() === "mac" ? { metaKey: true } : { ctrlKey: true };

function search(query: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setValue.call(input(), query);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function enter(init: KeyboardEventInit = {}) {
  act(() => input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init })));
}

it("marks open Hosts and switches to their Terminal, or opens another with the modifier held", () => {
  const connections = new Map<HostId, HostConnection>([["web", "connected"]]);
  render({ openHosts: new Map([["web", "pane-1"]]), connections });
  expect(option("host:web").textContent).toContain("Open");
  expect(option("host:web").textContent).toContain("Connected");
  expect(option("host:db").textContent).not.toContain("Open");

  act(() => option("host:web").click());
  expect(props.onFocusPane).toHaveBeenCalledWith("pane-1");
  expect(props.onOpenHost).not.toHaveBeenCalled();

  act(() => option("host:web").dispatchEvent(new MouseEvent("click", { bubbles: true, ...modifier })));
  expect(props.onOpenHost).toHaveBeenCalledWith(web);
  expect(props.onFocusPane).toHaveBeenCalledOnce();

  search("web");
  enter(modifier);
  expect(props.onOpenHost).toHaveBeenCalledTimes(2);
  search("web");
  enter();
  expect(props.onFocusPane).toHaveBeenCalledTimes(2);

  search("");
  act(() => option("host:db").click());
  expect(props.onOpenHost).toHaveBeenLastCalledWith(db);
});

it("shows only actions after >", () => {
  render({ tabs: [{ id: "t1", title: "web" }] });
  search(">");
  expect(options().every((node) => node.dataset.value?.startsWith("action:"))).toBe(true);
  search("> web");
  expect(options()).toHaveLength(0);
});

function marksSource(commands: CommandMark[], reveal = vi.fn(() => true)): CommandOutlineSource {
  return {
    marks: {
      commands: () => commands,
      subscribe: () => () => {},
      outputText: () => undefined,
      canFold: () => false,
      folded: (mark) => mark === commands[0] ? { line: 0, rows: 3 } as never : undefined,
      fold: () => false,
      unfold: () => false,
      foldAll: () => false,
      unfoldAll: () => false,
      screenText: () => "",
    },
    reveal,
    rerun: () => false,
    rerunCommand: () => false,
  };
}

const mark = (commandLine: string | null, line: number): CommandMark => ({ line, commandLine, trusted: true, startedAt: line, endedAt: line + 1, exitCode: 0 });

it("explains @ when no Terminal with Command marks is focused", () => {
  render();
  search("@");
  expect(options()).toHaveLength(0);
  expect(status()).toBe("@ lists the commands of the focused remote Terminal. Focus one first.");

  // A Local terminal, or a remote one gone, has no Command marks.
  render({ commandsPaneId: "local" });
  search("@");
  expect(status()).toBe("@ lists the commands of the focused remote Terminal. Focus one first.");
});

it("explains @ when the focused Terminal has no commands yet", () => {
  const unregister = commandOutlines.register("pane", marksSource([]));
  try {
    render({ commandsPaneId: "pane" });
    search("@");
    expect(status()).toBe("Commands appear here once Shell integration is available in this Terminal.");
  } finally {
    unregister();
  }
});

it("lists the focused Terminal's commands after @, newest first, and jumps to one", () => {
  const commands = [mark("ssh deploy@web.corp.lan", 1), mark(null, 2), mark("git status", 3)];
  const reveal = vi.fn(() => true);
  const unregister = commandOutlines.register("pane", marksSource(commands, reveal));
  try {
    render({ commandsPaneId: "pane" });
    search("@");
    expect(options().map((node) => node.textContent)).toEqual([
      "git status", "Unknown command", "ssh deploy@web.corp.lanFolded",
    ]);
    search("@ git");
    expect(options().map((node) => node.textContent)).toEqual(["git status"]);
    enter();
    expect(reveal).toHaveBeenCalledWith(commands[2]);

    search("deploy");
    expect(options().some((node) => node.textContent?.includes("ssh deploy"))).toBe(false);
  } finally {
    unregister();
  }
});

const fakeIpv4 = String.raw`(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d{1,3}`;
const fakeName = String.raw`host-[0-9a-f]{6}\.example\.com`;

it("shows stand-ins for addresses in command lines in privacy mode", () => {
  setSetting(privacyModeSetting, true);
  const unregister = commandOutlines.register("pane", marksSource([mark("ssh deploy@web.corp.lan && ping 192.168.1.4", 1)]));
  try {
    render({ commandsPaneId: "pane" });
    search("@");
    expect(options()[0]?.textContent).toMatch(new RegExp(`^ssh deploy@${fakeName} && ping ${fakeIpv4}Folded$`));
    search("@ corp");
    expect(options()).toHaveLength(0);
  } finally {
    unregister();
  }
});

it("shows Host rows and Quick connect with stand-in addresses and no user in privacy mode, still found by the real address", () => {
  setSetting(privacyModeSetting, true);
  render();
  search("10.0.0.5");
  const row = option("host:db").textContent!;
  expect(row).toMatch(new RegExp(`db${fakeIpv4}$`));
  expect(row).not.toContain("me@");
  expect(row).not.toContain("10.0.0.5");
  search("root@172.16.0.9");
  expect(options()[0]?.textContent).toMatch(new RegExp(`^Connect to ${fakeIpv4}$`));
});

describe("recent directories", () => {
  const at = (path: string, time: number) => ({ path, at: time });

  beforeEach(() => {
    setSetting(recentDirectoriesSetting, { web: [at("/srv/app", 3), at("/tmp/my dir", 2), at("/var/www", 1)], db: [at("/data", 1)] });
    shellIntegration.open("pane", 1 as TerminalId);
    shellIntegration.event("pane", { type: "availability", status: "available" });
    shellIntegration.event("pane", { type: "promptStart", promptId: 1 });
    paneSignals.cwd("pane", "/srv/app");
  });
  afterEach(() => {
    shellIntegration.close("pane");
    paneSignals.remove("pane");
  });

  it("lists the focused Terminal's Host's recent directories, not the one it is in, and cds to one", () => {
    const rerun = vi.fn(() => true);
    const unregister = commandOutlines.register("pane", { ...marksSource([]), rerun });
    try {
      render({ commandsPaneId: "pane", commandsHostId: "web" });
      expect(options().map((node) => node.dataset.value).filter((value) => value?.startsWith("directory:")))
        .toEqual(["directory:/tmp/my dir", "directory:/var/www"]);
      expect(document.body.textContent).toContain("Recent directories");
      search("/tmp");
      expect(options()[0]?.dataset.value).toBe("directory:/tmp/my dir");
      enter();
      expect(rerun).toHaveBeenCalledWith("cd '/tmp/my dir'");
    } finally {
      unregister();
    }
  });

  it("offers them only while the Terminal waits at an empty prompt", () => {
    const unregister = commandOutlines.register("pane", marksSource([]));
    try {
      shellIntegration.event("pane", { type: "commandStart", commandLine: "top", trusted: true });
      render({ commandsPaneId: "pane", commandsHostId: "web" });
      expect(options().some((node) => node.dataset.value?.startsWith("directory:"))).toBe(false);
    } finally {
      unregister();
    }
  });

  it("hides them in privacy mode", () => {
    setSetting(privacyModeSetting, true);
    const unregister = commandOutlines.register("pane", marksSource([]));
    try {
      render({ commandsPaneId: "pane", commandsHostId: "web" });
      expect(options().some((node) => node.dataset.value?.startsWith("directory:"))).toBe(false);
      search("/tmp");
      expect(options().some((node) => node.dataset.value?.startsWith("directory:"))).toBe(false);
    } finally {
      unregister();
    }
  });

  it("shows nothing for a Host with no recent directories", () => {
    const unregister = commandOutlines.register("pane", marksSource([]));
    try {
      render({ commandsPaneId: "pane", commandsHostId: "other" });
      expect(options().some((node) => node.dataset.value?.startsWith("directory:"))).toBe(false);
    } finally {
      unregister();
    }
  });
});

describe("pasted ssh commands and links", () => {
  it("connects to a plain command and offers a new Host from it, naming what it leaves out", () => {
    render();
    search("ssh -v -p 2222 deploy@new.example.test");
    const [connect, newHost] = options();
    expect(connect?.textContent).toBe("Connect to deploy@new.example.test:2222leaves out -v");
    expect(newHost?.textContent).toBe("New Host from ssh command: deploy@new.example.test:2222leaves out -v");
    act(() => newHost!.click());
    expect(props.onNewHostFrom).toHaveBeenCalledWith(expect.objectContaining({
      target: { user: "deploy", address: "new.example.test", port: 2222 }, unsupported: ["-v"],
    }));
  });

  it("offers only a new Host when the command needs more than Quick connect holds", () => {
    render();
    search("ssh -J web -L 8080:localhost:80 deploy@app.example.test");
    expect(options().map((row) => row.getAttribute("data-value"))).toEqual(["action:newHostFromCommand"]);
  });

  it("reads an ssh:// link with the core's link parser", async () => {
    parseSshLink.mockResolvedValue({ user: "deploy", address: "link.example.test", port: 2200 });
    render();
    search("ssh://deploy:secret@link.example.test:2200");
    await act(async () => {});
    expect(parseSshLink).toHaveBeenCalledWith("ssh://deploy:secret@link.example.test:2200");
    expect(options()[0]?.textContent).toBe("Connect to deploy@link.example.test:2200");
    act(() => options()[0]!.click());
    expect(props.onQuickConnect).toHaveBeenCalledWith({ user: "deploy", address: "link.example.test", port: 2200 });
  });
});
