import { invoke } from "@tauri-apps/api/core";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { paletteActions } from "@/features/palette/palette-actions";
import { toastStore } from "@/features/toasts/toastStore";
import i18n, { startI18n } from "@/i18n";
import type { ConnectPrompt } from "@/lib/ipc/connect";
import type { Host } from "@/lib/ipc/hosts";
import type { KeySetupOutcome, LocalSshKey } from "@/lib/ipc/ssh-keys";
import { hostsStore } from "./hostsStore";
import { useHostsController, type HostsController } from "./useHostsController";

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(),
  Channel: class<T> {
    constructor(public onmessage: (message: T) => void) {}
  },
  invoke: vi.fn(),
}));

const host: Host = {
  id: "prod", name: "Production", address: "prod.local", port: 22, user: "deploy",
  auth: { type: "password" }, jumpHost: null, groupId: null, forwards: [],
};
const key: LocalSshKey = {
  name: "id_ed25519", path: "~/.ssh/id_ed25519", algorithm: "ssh-ed25519", fingerprint: "SHA256:x", comment: "",
  encrypted: false, publicKey: "ssh-ed25519 AAAA",
};
const saved: Host = { ...host, auth: { type: "key", identityFile: key.path }, identitiesOnly: true };
const password = (id: number): ConnectPrompt => ({ type: "password", id, host: "prod.local", user: "deploy", retry: false, canSave: false });

let root: Root;
let container: HTMLDivElement;
let controller: HostsController;
/** The running `host_key_setup`: its prompt channel and how it ends. */
let setup: { ask(prompt: ConnectPrompt): void; finish(outcome: KeySetupOutcome): void };
/** The prompt channel of the running "Connect only". */
let askConnect: (prompt: ConnectPrompt) => void;

function Harness() {
  const current = useHostsController({ open() {}, openAll() {}, openSftp() {}, openForwards() {}, attachDurable() {} }, () => {});
  useEffect(() => {
    controller = current;
  });
  return current.dialogs;
}

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  startI18n();
  await i18n.changeLanguage("en");
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function mount() {
  vi.mocked(invoke).mockReset().mockImplementation(async (command, args) => {
    if (command === "connections_watch") return [];
    if (command === "ssh_keys_list") return { dir: "/home/me/.ssh", suggestedComment: "me@laptop", keys: [key] };
    if (command === "host_connect") {
      const { onPrompt } = args as unknown as { onPrompt: { onmessage(prompt: ConnectPrompt): void } };
      askConnect = (prompt) => onPrompt.onmessage(prompt);
      return new Promise(() => {});
    }
    if (command === "host_key_setup") {
      const { onPrompt } = args as unknown as { onPrompt: { onmessage(prompt: ConnectPrompt): void } };
      return new Promise((finish) => { setup = { ask: (prompt) => onPrompt.onmessage(prompt), finish }; });
    }
    return undefined;
  });
  hostsStore.setState({ tree: { groups: [], hosts: [host] }, status: "ready" });
  toastStore.setState({ visible: [] });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root.render(<TooltipProvider><Harness /></TooltipProvider>));
}

const dialogs = () => [...document.querySelectorAll('[role="dialog"]')];
const titles = () => dialogs().map((dialog) => dialog.querySelector("h2")?.textContent);
const click = (label: string) => act(async () =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) => button.textContent === label)!.click());
const answers = () => vi.mocked(invoke).mock.calls.filter(([command]) => command === "prompt_answer").map(([, args]) => args);

it("sets up key sign-in from the Host menu and shows the saved Host", async () => {
  await mount();
  await act(async () => controller.actions.setUpKeySignIn(host));
  expect(titles()).toEqual(["Key sign-in for Production"]);
  await click("Set up");
  expect(invoke).toHaveBeenCalledWith("host_key_setup", { hostId: "prod", keyName: "id_ed25519", onPrompt: expect.anything() });

  await act(async () => setup.ask(password(1)));
  expect(titles()).toContain("Password for deploy@prod.local");
  const input = document.querySelector<HTMLInputElement>('input[type="password"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "secret");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("Connect");
  expect(answers()).toEqual([{ id: 1, answer: { type: "password", password: "secret", save: false } }]);

  await act(async () => setup.finish({ installed: "added", signIn: "accepted", error: null, host: saved }));
  expect(hostsStore.getState().tree.hosts).toEqual([saved]);
  expect(dialogs()[0]?.textContent).toContain("Production now signs in with this key.");
});

it("refuses the open question and any later one once the setup dialog closes", async () => {
  await mount();
  await act(async () => controller.actions.setUpKeySignIn(host));
  await click("Set up");
  await act(async () => setup.ask(password(1)));
  await click("Close");
  expect(dialogs()).toEqual([]);
  expect(answers()).toEqual([{ id: 1, answer: { type: "password", password: null } }]);

  await act(async () => setup.ask(password(2)));
  expect(dialogs()).toEqual([]);
  expect(answers()).toHaveLength(2);
  expect(answers()[1]).toEqual({ id: 2, answer: { type: "password", password: null } });
});

it("answers every question when another connect asks during the setup", async () => {
  await mount();
  await act(async () => controller.actions.connectOnly(host));
  await act(async () => controller.actions.setUpKeySignIn(host));
  await click("Set up");
  await act(async () => setup.ask(password(1)));
  await act(async () => askConnect(password(2)));
  await act(async () => setup.ask(password(3)));
  expect(answers()).toEqual([]);

  // Closing the setup refuses its shown and its waiting question, not the other connect's.
  await click("Close");
  const refused = { type: "password", password: null };
  expect(answers()).toEqual([{ id: 1, answer: refused }, { id: 3, answer: refused }]);
  expect(titles()).toEqual(["Password for deploy@prod.local"]);
  act(() => root.render(null));
  await act(async () => {});
  expect(answers()).toHaveLength(3);
  expect(answers()[2]).toEqual({ id: 2, answer: refused });
});

it("opens the new SSH key dialog from the command palette", async () => {
  await mount();
  const action = paletteActions.list().find(({ id }) => id === "sshKeys.new")!;
  expect(action.title).toBe("New SSH key…");
  await act(async () => action.run());
  expect(titles()).toEqual(["New SSH key"]);
  await click("Cancel");
  expect(dialogs()).toEqual([]);
});
