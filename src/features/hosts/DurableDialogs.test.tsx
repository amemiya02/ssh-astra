import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { Dialog } from "@/components/ui/dialog";
import { startI18n } from "@/i18n";
import type { HostFiles, RunningDurable } from "@/lib/ipc/durable";
import type { Host } from "@/lib/ipc/hosts";
import { privacyModeSetting } from "@/features/workspace/privacy-mode";
import { setSetting } from "@/lib/storage";
import { DurableTerminalsDialogContent, HostAppFilesDialogContent } from "./DurableDialogs";

const host: Host = {
  id: "prod",
  name: "Production",
  address: "prod.local",
  port: 22,
  user: "deploy",
  auth: { type: "password" },
  jumpHost: null,
  groupId: null,
  forwards: [],
  durableTerminal: true,
};

const detached: RunningDurable = { id: "0123456789abcdef", pid: 4242, startedAt: Date.UTC(2026, 10, 1, 9, 30), attached: false };
const attached: RunningDurable = { id: "fedcba9876543210", pid: 77, startedAt: Date.UTC(2026, 10, 2, 9, 30), attached: true };

let root: Root;
let container: HTMLDivElement;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render(content: ReactNode) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<Dialog open>{content}</Dialog>));
}

const dialog = () => document.querySelector('[role="dialog"]')!;
const rows = () => [...dialog().querySelectorAll("li")].map((row) => row.textContent);

async function click(label: string, scope: ParentNode = dialog()) {
  const button = [...scope.querySelectorAll("button")].find((button) => button.textContent === label);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}

it("lists the Durable Terminals running on a Host, attaches to one and ends another", async () => {
  let running = [detached, attached];
  const list = vi.fn(async () => running);
  const end = vi.fn(async (id: string) => {
    running = running.filter((terminal) => terminal.id !== id);
  });
  const attach = vi.fn();
  const onClose = vi.fn();
  await render(<DurableTerminalsDialogContent host={host} list={list} end={end} attach={attach} onClose={onClose} />);

  expect(dialog().querySelector("h2")?.textContent).toBe("Durable Terminals on Production");
  expect(rows()).toHaveLength(2);
  expect(rows()[0]).toContain("Detached");
  expect(rows()[0]).toContain("Process 4242");
  expect(rows()[1]).toContain("Attached");

  await click("End", dialog().querySelectorAll("li")[1]!);
  expect(end).toHaveBeenCalledWith(attached.id);
  expect(list).toHaveBeenCalledTimes(2);
  expect(rows()).toHaveLength(1);

  await click("Attach", dialog().querySelectorAll("li")[0]!);
  expect(attach).toHaveBeenCalledWith(detached.id);
  expect(onClose).toHaveBeenCalled();
});

it("says when nothing runs on the Host, and why looking failed", async () => {
  await render(<DurableTerminalsDialogContent host={host} list={async () => []} end={vi.fn()} attach={vi.fn()} onClose={vi.fn()} />);
  expect(dialog().textContent).toContain("No Durable Terminal is running on this Host.");
  act(() => root.unmount());
  container.remove();

  await render(<DurableTerminalsDialogContent host={host} list={async () => { throw { kind: "timedOut", message: "timed out" }; }}
    end={vi.fn()} attach={vi.fn()} onClose={vi.fn()} />);
  expect(dialog().querySelector('[role="alert"]')?.textContent).toBe("Could not look on the Host: timed out");
});

it("shows stand-ins for addresses in the Host's name and why looking failed in privacy mode", async () => {
  setSetting(privacyModeSetting, true);
  try {
    const named = { ...host, name: "deploy@10.9.8.7" };
    await render(<DurableTerminalsDialogContent host={named} list={async () => { throw { kind: "io", message: "no route to 10.9.8.7" }; }}
      end={vi.fn()} attach={vi.fn()} onClose={vi.fn()} />);
    expect(dialog().innerHTML).not.toContain("10.9.8.7");
    const [ip] = /(192\.0\.2|198\.51\.100|203\.0\.113)\.\d+/.exec(dialog().textContent!) ?? [];
    expect(dialog().querySelector("h2")?.textContent).toContain(`deploy@${ip}`);
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(`Could not look on the Host: no route to ${ip}`);
  } finally {
    setSetting(privacyModeSetting, false);
  }
});

it("shows what SSH Astra keeps on a Host and clears it", async () => {
  const files: HostFiles = {
    dir: "/home/deploy/.sshastra",
    files: [{ path: "bin/sshastra-terminal-0b8e9d4f89dee25e", size: 408472 }],
    terminals: [detached, attached],
  };
  const clear = vi.fn(async () => {});
  const onCleared = vi.fn();
  await render(<HostAppFilesDialogContent host={host} load={async () => files} clear={clear} onCleared={onCleared} onClose={vi.fn()} />);

  expect(dialog().querySelector("h2")?.textContent).toBe("App files on Production");
  expect(dialog().textContent).toContain("/home/deploy/.sshastra");
  expect(rows()).toEqual([expect.stringContaining("bin/sshastra-terminal-0b8e9d4f89dee25e")]);
  expect(rows()[0]).toContain("398.9 KiB");
  expect(dialog().textContent).toContain("2 Durable Terminals are running there and will end.");

  await click("Clear");
  expect(clear).toHaveBeenCalled();
  expect(onCleared).toHaveBeenCalledWith("/home/deploy/.sshastra");
});

it("offers nothing to clear on a Host with no app files", async () => {
  await render(<HostAppFilesDialogContent host={host} load={async () => ({ dir: "/root/.sshastra", files: [], terminals: [] })}
    clear={vi.fn()} onCleared={vi.fn()} onClose={vi.fn()} />);
  expect(dialog().textContent).toContain("SSH Astra keeps no files on this Host.");
  const clear = [...dialog().querySelectorAll("button")].find((button) => button.textContent === "Clear");
  expect(clear?.disabled).toBe(true);
});
