import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Dialog } from "@/components/ui/dialog";
import { toastStore } from "@/features/toasts/toastStore";
import { privacyModeSetting } from "@/features/workspace/privacy-mode";
import i18n, { startI18n } from "@/i18n";
import type { Host } from "@/lib/ipc/hosts";
import type { KeySetupOutcome, LocalSshKey, SshKeyFolder } from "@/lib/ipc/ssh-keys";
import { writeClipboardText } from "@/lib/ipc/system";
import { setSetting } from "@/lib/storage";
import { KeySetupDialogContent } from "./KeySetupDialog";

vi.mock("@/lib/ipc/system", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/ipc/system")>(),
  writeClipboardText: vi.fn(async () => {}),
}));

type Props = ComponentProps<typeof KeySetupDialogContent>;

const host: Host = {
  id: "prod", name: "Production", address: "10.9.8.7", port: 22, user: "deploy",
  auth: { type: "password" }, jumpHost: null, groupId: null, forwards: [],
};

const key = (name: string, fields: Partial<LocalSshKey> = {}): LocalSshKey => ({
  name, path: `~/.ssh/${name}`, algorithm: "ssh-ed25519", fingerprint: `SHA256:${name}`, comment: `${name}@laptop`,
  encrypted: false, publicKey: `ssh-ed25519 AAAA ${name}`, ...fields,
});

const rsa = key("a_rsa", { algorithm: "ssh-rsa" });
const ed25519 = key("id_ed25519");
const unreadable = key("old", { algorithm: null, fingerprint: null, comment: "", encrypted: true, publicKey: null });

const folder = (...keys: LocalSshKey[]): SshKeyFolder => ({ dir: "/home/me/.ssh", suggestedComment: "me@laptop", keys });

const accepted: KeySetupOutcome = {
  installed: "added", signIn: "accepted", error: null,
  host: { ...host, auth: { type: "key", identityFile: ed25519.path }, identitiesOnly: true },
};

let root: Root;
let container: HTMLDivElement;
let mounted = false;

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView ??= () => {};
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  startI18n();
  await i18n.changeLanguage("en");
});

beforeEach(() => toastStore.setState({ visible: [] }));

const close = () => {
  if (mounted) act(() => root.unmount());
  mounted = false;
  container.remove();
};

afterEach(close);

async function render(props: Partial<Props> = {}) {
  const all: Props = {
    host,
    list: vi.fn(async () => folder(rsa, ed25519, unreadable)),
    create: vi.fn(async ({ name }) => key(name)),
    setUp: vi.fn(async () => accepted),
    onClose: vi.fn(),
    ...props,
  };
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  mounted = true;
  await act(async () => root.render(<Dialog open><KeySetupDialogContent {...all} /></Dialog>));
  return all;
}

const dialog = () => document.querySelector('[role="dialog"]')!;
const button = (label: string) => [...dialog().querySelectorAll("button")].find((item) => item.textContent === label);
const steps = () => [...dialog().querySelectorAll('ol[aria-label="Steps"] li')].map((step) => step.textContent);
const alerts = () => [...dialog().querySelectorAll('[role="alert"]')].map((alert) => alert.textContent);
const chosen = () => dialog().querySelector("#key-setup-key")!.textContent;
const field = (label: string) =>
  [...dialog().querySelectorAll("label")].find((item) => item.textContent === label)?.control as HTMLInputElement | undefined;

async function click(label: string) {
  expect(button(label), label).toBeDefined();
  await act(async () => button(label)!.click());
}

function type(label: string, text: string) {
  const input = field(label)!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function choose(name: string) {
  act(() => { dialog().querySelector("#key-setup-key")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
  const option = options.find((item) => item.textContent?.startsWith(name))!;
  await act(async () => option.click());
  return options;
}

describe("Key sign-in setup", () => {
  it("offers the Ed25519 key first, adds it and says the Host signs in with it", async () => {
    const { setUp, create, onClose } = await render();
    expect(dialog().querySelector("h2")?.textContent).toBe("Key sign-in for Production");
    expect(chosen()).toContain("id_ed25519");
    expect(dialog().textContent).toContain("SHA256:id_ed25519");

    await click("Set up");
    expect(setUp).toHaveBeenCalledExactlyOnceWith("id_ed25519", expect.any(AbortSignal));
    expect(create).not.toHaveBeenCalled();
    expect(steps()).toEqual(["Added id_ed25519 to Production", "The server accepts the key"]);
    expect(dialog().textContent).toContain("Production now signs in with this key.");
    expect(button("Try again")).toBeUndefined();
    await click("Close");
    expect(onClose).toHaveBeenCalled();
  });

  it("shows that it is working until the core answers", async () => {
    await render({ setUp: () => new Promise(() => {}) });
    await click("Set up");
    expect(steps()).toEqual(["Adding id_ed25519 to Production and checking that it signs in…"]);
    expect(button("Set up")).toBeUndefined();
  });

  it("sets up another chosen key, and cannot choose one whose public key is unknown", async () => {
    const { setUp } = await render();
    const options = await choose("a_rsa");
    expect(options.find((option) => option.textContent?.startsWith("old"))?.getAttribute("aria-disabled")).toBe("true");
    await click("Set up");
    expect(setUp).toHaveBeenCalledWith("a_rsa", expect.any(AbortSignal));
  });

  it("creates a key and sets it up in one go", async () => {
    const { setUp, create } = await render({ list: async () => folder(unreadable) });
    expect(field("File name")!.value).toBe("id_ed25519");
    expect(field("Comment")!.value).toBe("me@laptop");
    expect(dialog().textContent).toContain("Without a passphrase, anyone who can read the key file can use the key.");

    await click("Create key and set up");
    expect(create).toHaveBeenCalledWith({ name: "id_ed25519", kind: "ed25519", comment: "me@laptop", passphrase: null });
    expect(setUp).toHaveBeenCalledWith("id_ed25519", expect.any(AbortSignal));
    expect(steps()).toEqual(["Created id_ed25519", "Added id_ed25519 to Production", "The server accepts the key"]);
  });

  it("uses the key it created when trying again after a failure", async () => {
    const setUp = vi.fn<Props["setUp"]>()
      .mockRejectedValueOnce({ kind: "unreachable", message: "no route to 10.9.8.7" })
      .mockResolvedValueOnce(accepted);
    const { create } = await render({ list: async () => folder(), setUp });

    await click("Create key and set up");
    expect(alerts()[0]).toContain("Could not reach the Host.");
    expect(chosen()).toContain("id_ed25519");
    expect(dialog().textContent).toContain("id_ed25519 was just created.");

    await click("Set up");
    expect(create).toHaveBeenCalledOnce();
    expect(setUp.mock.calls.map(([name]) => name)).toEqual(["id_ed25519", "id_ed25519"]);
    expect(dialog().textContent).toContain("Production now signs in with this key.");
  });

  it("goes back to the choice without an error when the connect was cancelled", async () => {
    await render({ setUp: () => Promise.reject({ kind: "cancelled", message: "cancelled" }) });
    await choose("a_rsa");
    await click("Set up");
    expect(alerts()).toEqual([]);
    expect(chosen()).toContain("a_rsa");
    expect(button("Set up")).toBeDefined();
  });

  it("says when the server wants more than the key", async () => {
    await render({ setUp: async () => ({ ...accepted, installed: "alreadyPresent", signIn: "acceptedWithMore" }) });
    await click("Set up");
    expect(steps()).toEqual(["id_ed25519 was already on Production", "The server accepts the key and asks for one more step"]);
    expect(dialog().textContent).toContain("the server still asks for something else");
  });

  it("says a refused key left the Host alone, and why that may be", async () => {
    const { setUp } = await render({ setUp: vi.fn(async () => ({ installed: "added" as const, signIn: "refused" as const, error: null, host: null })) });
    await click("Set up");
    expect(steps()).toEqual(["Added id_ed25519 to Production", "The server did not accept the key"]);
    expect(alerts()[0]).toContain("The Host’s settings are unchanged.");
    expect(alerts()[0]).toContain("PubkeyAuthentication");
    expect(alerts()[0]).toContain("authorized_keys");
    await click("Try again");
    expect(setUp).toHaveBeenCalledTimes(2);
  });

  it("says why the check did not finish and tries again", async () => {
    const setUp = vi.fn<Props["setUp"]>()
      .mockResolvedValueOnce({ installed: "added", signIn: "unchecked", error: { kind: "timedOut", message: "the host did not answer in time" }, host: null })
      .mockResolvedValueOnce({ ...accepted, installed: "alreadyPresent" });
    await render({ setUp });
    await click("Set up");
    expect(alerts()[0]).toContain("it is not known yet whether the server accepts it");
    expect(alerts()[1]).toContain(i18n.t("connect.errors.timedOut"));
    await click("Try again");
    expect(steps()).toEqual(["id_ed25519 was already on Production", "The server accepts the key"]);
  });

  it("offers the public key to add by hand where the Host cannot take it", async () => {
    await render({ setUp: () => Promise.reject({ kind: "keySetupUnsupported", message: "no shell" }) });
    await click("Set up");
    await click("Copy public key");
    expect(writeClipboardText).toHaveBeenCalledWith(ed25519.publicKey);
  });

  it("shows what the Host printed when adding the key failed", async () => {
    await render({ setUp: () => Promise.reject({ kind: "keySetupFailed", message: "failed", details: { output: "disk quota exceeded" } }) });
    await click("Set up");
    expect(alerts()[0]).toContain("Could not add the key to the Host.");
    expect(dialog().querySelector("pre")?.textContent).toBe("disk quota exceeded");
  });

  it("looks for the keys again when the chosen file is gone", async () => {
    const list = vi.fn(async () => folder(ed25519)).mockResolvedValueOnce(folder(rsa, ed25519));
    await render({ list, setUp: () => Promise.reject({ kind: "keyNotFound", message: "gone" }) });
    await choose("a_rsa");
    await click("Set up");
    expect(list).toHaveBeenCalledTimes(2);
    expect(alerts()[0]).toContain("no longer in ~/.ssh");
    expect(chosen()).toContain("id_ed25519");
  });

  it("says why the keys could not be read and tries again", async () => {
    const list = vi.fn(async () => folder(ed25519)).mockRejectedValueOnce({ kind: "homeUnavailable", message: "no home folder" });
    await render({ list });
    expect(alerts()).toEqual(["Could not read the SSH keys: no home folder"]);
    await click("Try again");
    expect(chosen()).toContain("id_ed25519");
  });

  it("aborts once closed, and tells the result in a toast", async () => {
    let finish!: (outcome: KeySetupOutcome) => void;
    let closed!: AbortSignal;
    await render({ setUp: (_name, signal) => {
      closed = signal;
      return new Promise((resolve) => { finish = resolve; });
    } });
    await click("Set up");
    expect(closed.aborted).toBe(false);
    close();
    expect(closed.aborted).toBe(true);
    await act(async () => finish(accepted));
    expect(toastStore.getState().visible.map((toast) => toast.message(i18n.t))).toEqual(["Production now signs in with id_ed25519."]);
    expect(toastStore.getState().visible[0]!.kind).toBe("status");
  });

  it.each<[string, () => Promise<KeySetupOutcome>, string[]]>([
    ["an accepted key that was not saved", () => Promise.reject({ kind: "keySetupNotSaved", message: "changed" }),
      ["Could not finish key sign-in for Production: The server accepts the key, but the Host could not be switched to it."]],
    ["a failure on the Host", () => Promise.reject({ kind: "keySetupFailed", message: "failed", details: { output: "disk quota exceeded\nmore" } }),
      ["Could not finish key sign-in for Production: Could not add the key to the Host. disk quota exceeded"]],
    ["the refused host key", () => Promise.reject({ kind: "hostKeyDeclined", message: "the host key was not trusted" }), []],
    ["a refused key that was there before", async () => ({ installed: "alreadyPresent", signIn: "refused", error: null, host: null }),
      ["The key is on Production, but the server did not accept it. The Host’s settings are unchanged."]],
    ["a connect failure", () => Promise.reject({ kind: "timedOut", message: "the host did not answer in time" }),
      ["Could not finish key sign-in for Production: the host did not answer in time"]],
    ["the cancelled connect", () => Promise.reject({ kind: "cancelled", message: "cancelled" }), []],
  ])("tells %s truthfully once closed", async (_, end, toasts) => {
    let finish!: (outcome: Promise<KeySetupOutcome>) => void;
    await render({ setUp: () => new Promise((resolve) => { finish = resolve; }) });
    await click("Set up");
    close();
    await act(async () => finish(end()));
    expect(toastStore.getState().visible.map((toast) => toast.message(i18n.t))).toEqual(toasts);
    expect(toastStore.getState().visible.every((toast) => toast.kind === "error")).toBe(true);
  });

  it.each([
    ["keySetupOtherTarget", "bastion is still connected with its earlier address, user, Jump host or proxy"],
    ["keySetupLimited", "lists this key with options of its own"],
    ["keySetupInterrupted", "it may be there already"],
    ["keySetupNotSaved", "The server accepts the key, but the Host could not be switched to it"],
  ])("does not call %s a connect error", async (kind, text) => {
    await render({ setUp: () => Promise.reject({ kind, message: "why", details: { host: "bastion" } }) });
    await click("Set up");
    expect(alerts()[0]).toContain(text);
    expect(alerts()[0]).not.toContain(i18n.t("connect.errors.generic"));
  });

  it("does not touch the Host when closed while the key was being created", async () => {
    let finish!: (made: LocalSshKey) => void;
    const { setUp } = await render({ list: async () => folder(), create: () => new Promise((resolve) => { finish = resolve; }) });
    await click("Create key and set up");
    close();
    await act(async () => finish(ed25519));
    expect(setUp).not.toHaveBeenCalled();
    expect(toastStore.getState().visible.map((toast) => toast.message(i18n.t))).toEqual(["Created the SSH key id_ed25519."]);
  });

  it("hides comments, fingerprints and addresses in privacy mode", async () => {
    setSetting(privacyModeSetting, true);
    try {
      await render({
        host: { ...host, name: "deploy@10.9.8.7" },
        setUp: async () => ({ installed: "added", signIn: "unchecked", error: { kind: "protocol", message: "10.9.8.7 hung up" }, host: null }),
      });
      expect(dialog().textContent).not.toContain("id_ed25519@laptop");
      expect(dialog().textContent).not.toContain("SHA256:");
      await click("Set up");
      expect(alerts()[1]).toContain("hung up");
      expect(dialog().innerHTML).not.toContain("10.9.8.7");
    } finally {
      setSetting(privacyModeSetting, false);
    }
  });
});

describe("a new key's form", () => {
  const protect = () => act(() => field("Protect the key with a passphrase")!.click());

  it("asks for the passphrase twice and sends it only when both match", async () => {
    const { create } = await render({ list: async () => folder() });
    protect();
    expect(dialog().textContent).not.toContain("Without a passphrase");
    await click("Create key and set up");
    expect(alerts()).toEqual(["Enter a passphrase, or clear the checkbox above."]);

    type("Passphrase", "correct horse");
    type("Type the passphrase again", "correct hose");
    await click("Create key and set up");
    expect(alerts()).toEqual(["The two passphrases don’t match."]);
    expect(create).not.toHaveBeenCalled();

    type("Type the passphrase again", "correct horse");
    await click("Create key and set up");
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ passphrase: "correct horse" }));
  });

  it("forgets a sent passphrase, so another try cannot quietly go without one", async () => {
    let refuse!: (error: unknown) => void;
    const create = vi.fn<Props["create"]>(() => new Promise((_resolve, reject) => { refuse = reject; }));
    await render({ list: async () => folder(), create });
    protect();
    type("Passphrase", "secret");
    type("Type the passphrase again", "secret");
    await click("Create key and set up");
    expect(field("Passphrase")!.value).toBe("");
    expect(field("Type the passphrase again")!.value).toBe("");
    expect(alerts()).toEqual([]);

    await act(async () => refuse({ kind: "keyExists", message: "exists" }));
    expect(alerts()).toEqual(["~/.ssh already has a file with this name.", "Enter a passphrase, or clear the checkbox above."]);
    type("File name", "work");
    expect(alerts()).toEqual(["Enter a passphrase, or clear the checkbox above."]);
    await click("Create key and set up");
    expect(create).toHaveBeenCalledOnce();
  });

  it("follows the type with the default name until one is typed, and says RSA takes a while", async () => {
    const { create } = await render({ list: async () => folder(key("id_rsa", { publicKey: null })), create: vi.fn(() => new Promise<never>(() => {})) });
    const rsaOption = [...dialog().querySelectorAll<HTMLElement>('[role="radio"]')].find((option) => option.textContent === "RSA 4096")!;
    act(() => rsaOption.click());
    expect(field("File name")!.value).toBe("id_rsa_2");
    type("File name", "id_rsa.pub");
    await click("Create key and set up");
    expect(alerts()).toEqual(["The name cannot end in .pub, which is for the public key."]);

    type("File name", "legacy");
    await click("Create key and set up");
    expect(create).toHaveBeenCalledWith({ name: "legacy", kind: "rsa4096", comment: "me@laptop", passphrase: null });
    expect(dialog().textContent).toContain("RSA 4096 can take a while.");
    expect(button("Create key and set up")!.disabled).toBe(true);
  });

  it("shows any other reason the key could not be created", async () => {
    await render({ list: async () => folder(), create: () => Promise.reject({ kind: "io", message: "read-only file system" }) });
    await click("Create key and set up");
    expect(alerts()).toEqual(["Could not create the key: read-only file system"]);
  });
});
