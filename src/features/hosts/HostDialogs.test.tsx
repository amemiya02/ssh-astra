import { act, type ComponentProps } from "react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Dialog } from "@/components/ui/dialog";
import { startI18n } from "@/i18n";
import type { Group, Host } from "@/lib/ipc/hosts";
import type { LocalSshKey } from "@/lib/ipc/ssh-keys";
import { pickOpenPath } from "@/lib/ipc/system";
import { parseSshCommand, sshCommandHost } from "@/features/connect/ssh-command";
import { terminalSetting } from "@/features/terminal/terminal-prefs";
import { getSetting, setSetting } from "@/lib/storage";
import { HostFormDialogContent } from "./HostDialogs";

vi.mock("@/lib/ipc/system", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/ipc/system")>(),
  pickOpenPath: vi.fn(),
}));

type EditorProps = ComponentProps<typeof HostFormDialogContent>;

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
  terminalScheme: "ember",
  defaultDirectory: "/srv/app",
};

let root: Root;
let container: HTMLDivElement;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView ??= () => {};
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  startI18n();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function renderEditor(props: Partial<EditorProps> = {}) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <TooltipProvider>
      <Dialog open>
        <HostFormDialogContent
          host={host}
          hosts={[]}
          save={vi.fn(async () => host)}
          testConnection={vi.fn(async () => {})}
          redetectOs={vi.fn(async () => {})}
          onSaved={vi.fn()}
          onCancel={vi.fn()}
          {...props}
        />
      </Dialog>
      </TooltipProvider>,
    );
  });
}

const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((item) => item.textContent === name)!;

const steps = (hop: string) => document.querySelector(`ol[aria-label="${hop}"]`)?.textContent ?? "";

const field = (name: string) =>
  [...document.querySelectorAll<HTMLLabelElement>('[role="dialog"] label')].find((label) => label.textContent === name)!.control!;

describe("Host editor", () => {
  it("opens at the key with only that key offered when asked to choose a key", async () => {
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
    await renderEditor({ focus: "key", save });

    const keyFile = field("Private key file") as HTMLInputElement;
    expect(document.activeElement).toBe(keyFile);
    expect((field("Identities only") as HTMLButtonElement).getAttribute("aria-checked")).toBe("true");
    act(() => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setValue.call(keyFile, "~/.ssh/work");
      keyFile.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Save").click());
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ auth: { type: "key", identityFile: "~/.ssh/work" }, identitiesOnly: true }),
      host.id,
    );
  });

  describe("the key file menu", () => {
    const work: LocalSshKey = {
      name: "work", path: "~/.ssh/work", algorithm: "ssh-ed25519", fingerprint: "SHA256:x", comment: "", encrypted: false, publicKey: "ssh-ed25519 AAAA",
    };
    const openMenu = () => act(async () => {
      document.querySelector('button[aria-label="Choose a key file"]')!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const keyFile = () => (field("Private key file") as HTMLInputElement).value;

    it("lists the SSH keys once opened and fills in the chosen one's path", async () => {
      const listKeys = vi.fn(async () => ({ dir: "/home/me/.ssh", suggestedComment: "", keys: [work] }));
      await renderEditor({ focus: "key", listKeys });
      expect(listKeys).not.toHaveBeenCalled();

      await openMenu();
      expect(items().map((item) => item.textContent)).toEqual(["workssh-ed25519", "Browse…"]);
      await act(async () => items()[0]!.click());
      expect(keyFile()).toBe("~/.ssh/work");
    });

    it("still browses for a file, starting in ~/.ssh, and keeps the field when that is cancelled", async () => {
      vi.mocked(pickOpenPath).mockResolvedValueOnce("/keys/deploy").mockResolvedValueOnce(null);
      await renderEditor({ focus: "key", listKeys: async () => ({ dir: "/home/me/.ssh", suggestedComment: "", keys: [] }) });
      await openMenu();
      await act(async () => items()[0]!.click());
      expect(pickOpenPath).toHaveBeenCalledWith({ title: "Choose a key file", defaultPath: "/home/me/.ssh" });
      expect(keyFile()).toBe("/keys/deploy");

      await openMenu();
      await act(async () => items()[0]!.click());
      expect(keyFile()).toBe("/keys/deploy");
    });

    it("says when the keys cannot be listed, and typing still works", async () => {
      const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
      await renderEditor({ focus: "key", save, listKeys: () => Promise.reject({ kind: "homeUnavailable", message: "no home folder" }) });
      await openMenu();
      expect(document.querySelector('[role="menu"]')?.textContent).toContain("Could not list the keys in ~/.ssh.");
      expect(items().map((item) => item.textContent)).toEqual(["Browse…"]);
      await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

      act(() => {
        const input = field("Private key file");
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "~/.ssh/typed");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => button("Save").click());
      expect(save).toHaveBeenCalledWith(expect.objectContaining({ auth: { type: "key", identityFile: "~/.ssh/typed" } }), host.id);
    });
  });

  it("requests OS re-detection for the saved Host without saving edits", async () => {
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
    const redetectOs = vi.fn(async () => {});
    await renderEditor({ host: { ...host, detectedOs: "debian" }, save, redetectOs });

    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Debian");
    await act(async () => button("Re-detect").click());

    expect(redetectOs).toHaveBeenCalledWith(host.id);
    expect(save).not.toHaveBeenCalled();
  });

  it.each([["Automatic", "Ubuntu", "ubuntu"], ["Ubuntu", "Automatic", undefined]] as const)(
    "changes the Host icon from %s to %s",
    async (previous, next, expected) => {
      const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
      await renderEditor({ host: previous === "Ubuntu" ? { ...host, icon: "ubuntu" } : host, save });

      const icon = field("Host icon");
      expect(icon.textContent).toBe(previous);
      act(() => icon.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
        .find((item) => item.textContent?.endsWith(next))!;
      act(() => option.click());
      await act(async () => button("Save").click());

      expect(save).toHaveBeenCalledOnce();
      expect(save.mock.calls[0]?.[0].icon).toBe(expected);
    },
  );

  it.each([["Automatic", "Cyan", "cyan"], ["Cyan", "Automatic", undefined]] as const)(
    "changes the Host colour from %s to %s",
    async (previous, next, expected) => {
      const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
      await renderEditor({ host: previous === "Cyan" ? { ...host, color: "cyan" } : host, save });

      const color = field("Host colour");
      expect(color.textContent).toBe(previous);
      act(() => color.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
        .find((item) => item.textContent?.endsWith(next))!;
      act(() => option.click());
      await act(async () => button("Save").click());

      expect(save).toHaveBeenCalledOnce();
      expect(save.mock.calls[0]?.[0].color).toBe(expected);
    },
  );

  it("suggests existing Tags, removes a Tag and sends the edited Tags through HostDraft", async () => {
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
    await renderEditor({
      save,
      host: { ...host, tags: ["Old Tag"] },
      hosts: [{ ...host, id: "other", tags: ["East Coast", "old tag"] }],
    });

    const input = field("Tags") as HTMLInputElement;
    expect([...input.list!.options].map((option) => option.value)).toEqual(["East Coast"]);
    const remove = document.querySelector<HTMLButtonElement>('button[aria-label="Remove Tag Old Tag"]')!;
    act(() => remove.click());

    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const type = (value: string) => {
      setValue.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    act(() => type("  East Coast  "));
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true })));
    expect(input.value).toBe("");
    expect(save).not.toHaveBeenCalled();
    act(() => type("Production"));

    await act(async () => button("Save").click());
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ tags: ["East Coast", "Production"] }), "prod");
  });

  it("tests the current unsaved address, answers a password prompt without a save checkbox, and shows success", async () => {
    const save = vi.fn<EditorProps["save"]>();
    const testConnection = vi.fn<EditorProps["testConnection"]>().mockImplementation(async (_draft, _id, ask) => {
      expect(await ask({ type: "password", id: 1, host: "staging.local", user: "deploy", retry: false, canSave: false }))
        .toEqual({ type: "password", password: "test-secret", save: false });
    });
    await renderEditor({ save, testConnection });

    const values = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!;
    act(() => {
      const address = field("Address");
      values.set!.call(address, "staging.local");
      address.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Test connection").click());

    expect(testConnection).toHaveBeenCalledWith(expect.objectContaining({
      address: "staging.local", auth: { type: "password" },
    }), "prod", expect.any(Function), null, expect.any(Function));
    expect(save).not.toHaveBeenCalled();
    expect([...document.querySelectorAll('[role="status"]')].map((status) => status.textContent)).toContain("Testing connection…");
    expect(button("Test connection").disabled).toBe(true);
    const prompt = field("Password").closest('[role="dialog"]');
    expect(prompt?.querySelector('[role="checkbox"]')).toBeNull();
    expect(prompt?.textContent).not.toContain("No system keychain is available");

    act(() => {
      const password = field("Password");
      values.set!.call(password, "test-secret");
      password.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Connect").click());
    expect([...document.querySelectorAll('[role="status"]')].map((status) => status.textContent)).toContain("Connection test succeeded.");
  });

  it("shows each step of a connection test and where it stopped", async () => {
    const testConnection = vi.fn<EditorProps["testConnection"]>().mockImplementation(async (_draft, _id, _ask, _group, onProgress) => {
      const step = { hostId: "prod", hostName: "Production", jumpHost: false, elapsedMs: 3, method: null };
      onProgress?.({ ...step, stage: "resolve", status: "running", from: { kind: "here" } });
      onProgress?.({ ...step, stage: "resolve", status: "succeeded", from: { kind: "here" } });
      onProgress?.({ ...step, stage: "reach", status: "failed", from: { kind: "here" } });
      throw { kind: "unreachable", message: "cannot reach the host: Connection refused" };
    });
    await renderEditor({ testConnection });

    await act(async () => button("Test connection").click());

    const shown = steps("Production");
    expect(shown).toContain("Resolve addressComplete");
    expect(shown).toContain("Reach serverFailed");
    expect(shown).toContain("Verify host keyPending");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Connection refused");
  });

  it("says a Jump host resolves and reaches the target in a connection test", async () => {
    const testConnection = vi.fn<EditorProps["testConnection"]>().mockImplementation(async (_draft, _id, _ask, _group, onProgress) => {
      const jump = { hostId: "bastion", hostName: "Bastion", jumpHost: true, elapsedMs: 3, method: null, status: "succeeded" as const };
      onProgress?.({ ...jump, stage: "resolve", from: { kind: "here" } });
      onProgress?.({ ...jump, stage: "reach", from: { kind: "here" } });
      onProgress?.({ ...jump, stage: "hostKey", from: null });
      onProgress?.({ ...jump, stage: "authenticate", from: null });
      onProgress?.({
        hostId: "prod", hostName: "Production", jumpHost: false, elapsedMs: 3, method: null,
        stage: "reach", status: "failed", from: { kind: "jumpHost", name: "Bastion" },
      });
      throw { kind: "unreachable", message: "the Jump host could not open the tunnel" };
    });
    await renderEditor({ testConnection });

    await act(async () => button("Test connection").click());

    expect(steps("Jump host: Bastion")).toContain("Resolve addressComplete");
    const target = steps("Production");
    expect(target).not.toContain("Resolve addressPending");
    expect(target).toContain("Resolve address and reach server · from Jump host “Bastion”Failed");
  });

  it("shows the existing reason when a connection test fails", async () => {
    const testConnection = vi.fn<EditorProps["testConnection"]>().mockRejectedValue({
      kind: "authenticationFailed",
      message: "all authentication methods were rejected",
    });
    await renderEditor({ testConnection });

    await act(async () => button("Test connection").click());

    const error = document.querySelector('[role="alert"]');
    expect(error?.textContent).toContain("Authentication failed.");
    expect(error?.textContent).toContain("all authentication methods were rejected");
    expect(button("Test connection").disabled).toBe(false);
  });

  it("shows the connection fields by default and lets the user toggle advanced options", async () => {
    await renderEditor({ groupName: "Infrastructure" });

    const advanced = button("Advanced");
    const directory = field("File panel folder");
    expect(field("Jump host").closest("[hidden]")).toBeNull();
    expect(document.querySelector('[role="dialog"] dd')?.textContent).toBe("Infrastructure");
    expect(advanced?.getAttribute("aria-expanded")).toBe("false");
    expect(directory.closest("[hidden]")).not.toBeNull();

    act(() => advanced.click());
    expect(advanced.getAttribute("aria-expanded")).toBe("true");
    expect(directory.closest("[hidden]")).toBeNull();
    expect(field("Terminal colours").closest("[hidden]")).toBeNull();

    act(() => advanced.click());
    expect(advanced.getAttribute("aria-expanded")).toBe("false");
    expect(directory.closest("[hidden]")).not.toBeNull();
  });

  it.each([false, true])("opens Identities only in Advanced and saves when toggled from %s", async (enabled) => {
    const keyHost: Host = {
      ...host,
      auth: { type: "key", identityFile: "~/.ssh/build" },
      identitiesOnly: enabled,
    };
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(keyHost);
    await renderEditor({ host: keyHost, save });

    const identitiesOnly = field("Identities only");
    expect(identitiesOnly.closest("[hidden]")).not.toBeNull();
    act(() => button("Advanced").click());
    expect(identitiesOnly.closest("[hidden]")).toBeNull();
    expect(identitiesOnly.getAttribute("aria-checked")).toBe(String(enabled));

    act(() => identitiesOnly.click());
    await act(async () => button("Save").click());
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ identitiesOnly: !enabled }), "prod");
  });

  it.each([undefined, true])("shows the agent-forwarding risk in Advanced and saves when toggled from %s", async (enabled) => {
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
    await renderEditor({ host: { ...host, forwardAgent: enabled }, save });

    act(() => button("Advanced").click());
    const forwardAgent = field("Agent forwarding");
    expect(forwardAgent.closest("[hidden]")).toBeNull();
    expect(forwardAgent.getAttribute("aria-checked")).toBe(String(enabled ?? false));
    expect(document.getElementById(forwardAgent.getAttribute("aria-describedby")!)?.textContent)
      .toBe("While connected, the remote host can use your SSH keys through your local agent. Reconnect to apply changes.");

    act(() => forwardAgent.click());
    await act(async () => button("Save").click());
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ forwardAgent: !enabled }), "prod");
  });

  it.each([undefined, true])("shows the risk of X11 forwarding in Advanced and saves when toggled from %s", async (enabled) => {
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
    await renderEditor({ host: { ...host, forwardX11: enabled }, save });

    act(() => button("Advanced").click());
    const forwardX11 = field("X11 forwarding");
    expect(forwardX11.closest("[hidden]")).toBeNull();
    expect(forwardX11.getAttribute("aria-checked")).toBe(String(enabled ?? false));
    expect(document.getElementById(forwardX11.getAttribute("aria-describedby")!)?.textContent)
      .toContain("programs on the remote host can read your keystrokes and see and control your other X11 windows");

    act(() => forwardX11.click());
    await act(async () => button("Save").click());
    expect(save.mock.calls[0]![0].forwardX11).toBe(enabled ? undefined : true);
  });

  it.each([undefined, true])("offers Durable Terminal in Advanced, says it places files on the Host, and saves when toggled from %s", async (enabled) => {
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
    const durableSupport = vi.fn(async () => ({ included: true, unavailable: null }));
    await renderEditor({ host: { ...host, durableTerminal: enabled }, save, durableSupport });

    act(() => button("Advanced").click());
    const durable = field("Durable Terminal");
    expect(durableSupport).toHaveBeenCalledWith("prod");
    expect(durable.getAttribute("aria-checked")).toBe(String(enabled ?? false));
    expect(durable.hasAttribute("disabled")).toBe(false);
    expect(document.getElementById(durable.getAttribute("aria-describedby")!)?.textContent)
      .toContain("places a small helper program in ~/.sshastra on the Host");

    act(() => durable.click());
    await act(async () => button("Save").click());
    expect(save.mock.calls[0]?.[0].durableTerminal ?? false).toBe(!enabled);
  });

  it.each([
    ["a build without the helper", { included: false, unavailable: null }, undefined, "this build of SSH Astra does not include the helper", true],
    ["a Host detected as macOS", { included: true, unavailable: null }, "macos" as const, "runs only on Linux x86-64 and arm64.", true],
    ["a Host that reported another system", { included: true, unavailable: { kind: "unsupportedSystem" as const, system: "FreeBSD amd64" } }, undefined, "the Host reports FreeBSD amd64", true],
    ["a home too long for the socket", { included: true, unavailable: { kind: "homeTooLong" as const, home: "/home/long" } }, undefined, "/home/long is too long", true],
    ["a changed helper", { included: true, unavailable: { kind: "helperChanged" as const } }, undefined, "Remove ~/.sshastra on the Host to reset it.", false],
    ["a failed start", { included: true, unavailable: { kind: "failed" as const, reason: "noexec home" } }, undefined, "ordinary one: noexec home", false],
  ])("explains why Durable Terminal is unavailable for %s", async (_case, support, detectedOs, text, disabled) => {
    await renderEditor({ host: { ...host, detectedOs }, durableSupport: vi.fn(async () => support) });

    act(() => button("Advanced").click());
    const durable = field("Durable Terminal");
    expect(durable.hasAttribute("disabled")).toBe(disabled);
    expect(durable.getAttribute("aria-describedby")).toBe("host-form-durable-terminal-hint host-form-durable-terminal-unavailable");
    expect(document.getElementById("host-form-durable-terminal-unavailable")?.textContent).toContain(text);
  });

  it("shows the kept answer for In-terminal downloads in Advanced and saves the one chosen there", async () => {
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
    await renderEditor({ host: { ...host, inTerminalDownloads: "accept" }, save });

    act(() => button("Advanced").click());
    const downloads = field("Downloads through the Terminal");
    expect(downloads.textContent).toBe("Accept without asking");
    expect(document.getElementById(downloads.getAttribute("aria-describedby")!)?.textContent)
      .toContain("tsz");
    await act(async () => { downloads.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    const ask = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent === "Ask each time")!;
    await act(async () => { ask.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(downloads.textContent).toBe("Ask each time");
    await act(async () => button("Save").click());
    expect(save.mock.calls[0]?.[0]).not.toHaveProperty("inTerminalDownloads");
  });

  it("does not offer Durable Terminal for a Temporary Host", async () => {
    await renderEditor({ host: { ...host, temporary: true } as Host, durableSupport: vi.fn(async () => ({ included: true, unavailable: null })) });

    act(() => button("Advanced").click());
    expect([...document.querySelectorAll("label")].some((label) => label.textContent === "Durable Terminal")).toBe(false);
  });

  it.each([undefined, true])("shows the legacy algorithm risk in Advanced and saves when toggled from %s", async (enabled) => {
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
    await renderEditor({ host: { ...host, allowLegacyAlgorithms: enabled }, save });

    const allowLegacy = field("Allow legacy algorithms");
    expect(allowLegacy.closest("[hidden]")).not.toBeNull();
    act(() => button("Advanced").click());
    expect(allowLegacy.closest("[hidden]")).toBeNull();
    expect(allowLegacy.getAttribute("aria-checked")).toBe(String(enabled ?? false));
    expect(document.getElementById(allowLegacy.getAttribute("aria-describedby")!)?.textContent)
      .toBe("Older SSH algorithms offer weaker protection. Enable only for this Host if it requires them. Reconnect to apply changes.");

    act(() => allowLegacy.click());
    await act(async () => button("Save").click());
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ allowLegacyAlgorithms: !enabled }), "prod");
  });

  it.each([undefined, true])("lets the user change Open at startup from %s in Advanced", async (enabled) => {
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
    await renderEditor({ host: { ...host, openOnStartup: enabled }, save });

    const startup = field("Open at startup");
    expect(startup.closest("[hidden]")).not.toBeNull();
    act(() => button("Advanced").click());
    expect(startup.closest("[hidden]")).toBeNull();
    expect(startup.getAttribute("aria-checked")).toBe(String(enabled ?? false));

    act(() => startup.click());
    await act(async () => button("Save").click());
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ openOnStartup: !enabled }), "prod");
  });

  it.each([
    ["defaultDirectory", "File panel folder"],
    ["terminalScheme", "Terminal colours"],
  ])("opens Advanced and focuses the rejected %s field on save", async (rejectedField, label) => {
    const save = vi.fn<EditorProps["save"]>().mockRejectedValue({
      kind: "invalid",
      message: "Choose a valid value",
      details: { field: rejectedField },
    });
    await renderEditor({ save });

    await act(async () => button("Save").click());

    const control = field(label);
    expect(button("Advanced").getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(control);
    expect(control.getAttribute("aria-invalid")).toBe("true");
    const messageId = document.querySelector('[role="alert"]')?.id;
    expect(control.getAttribute("aria-describedby")?.split(" ")).toContain(messageId);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Choose a valid value");
  });

  it.each([[undefined, "0", 0], [15, "", undefined]] as const)(
    "edits the keepalive interval in Advanced from %s to %s",
    async (previous, next, expected) => {
      const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
      await renderEditor({ host: { ...host, keepaliveSeconds: previous }, save });

      const input = field("Keepalive interval (seconds)") as HTMLInputElement;
      expect(input.closest("[hidden]")).not.toBeNull();
      act(() => button("Advanced").click());
      expect(input.value).toBe(previous === undefined ? "" : String(previous));
      act(() => {
        const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setValue.call(input, next);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      act(() => button("Advanced").click());
      await act(async () => button("Save").click());

      expect(save).toHaveBeenCalledOnce();
      expect(save.mock.calls[0]?.[0].keepaliveSeconds).toBe(expected);
    },
  );

  it("saves post-login commands from Advanced in order, with their delays and texts", async () => {
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
    await renderEditor({ save });

    const labelled = (name: string) => document.querySelector<HTMLInputElement>(`[role="dialog"] input[aria-label="${name}"]`)!;
    const type = (input: HTMLInputElement, value: string) =>
      act(() => {
        const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setValue.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    const iconButton = (name: string) => document.querySelector<HTMLButtonElement>(`[role="dialog"] button[aria-label="${name}"]`)!;

    expect(labelled("Command 1").closest("[hidden]")).not.toBeNull();
    act(() => button("Advanced").click());
    const command = " printf '%s' \"$HOME\"";
    type(labelled("Command 1"), command);
    act(() => button("Add command").click());
    type(labelled("Command 2"), "sudo -i");
    type(document.getElementById("host-form-post-login-1-delay") as HTMLInputElement, "1.5");
    type(document.getElementById("host-form-post-login-1-wait") as HTMLInputElement, "$ ");
    act(() => iconButton("Move command 2 up").click());
    await act(async () => button("Save").click());

    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ postLoginCommands: [{ command: "sudo -i", delayMs: 1500, waitFor: "$ " }, { command }] }),
      "prod",
    );
  });

  it("keeps the editor open on a post-login delay out of range", async () => {
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
    await renderEditor({ save });
    act(() => button("Advanced").click());
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    for (const [id, value] of [["host-form-post-login-0-command", "ls"], ["host-form-post-login-0-delay", "90"]]) {
      const input = document.getElementById(id!) as HTMLInputElement;
      act(() => {
        setValue.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    await act(async () => button("Save").click());

    expect(save).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Enter a delay from 0 to 60 seconds");
  });

  it("shows a Host's notes with the basic fields and saves them edited", async () => {
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
    await renderEditor({ host: { ...host, notes: "Rack 4" }, save });

    const notes = field("Notes") as HTMLTextAreaElement;
    expect(notes.closest("[hidden]")).toBeNull();
    expect(notes.value).toBe("Rack 4");
    act(() => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setValue.call(notes, "Rack 5\nAsk Mei first\n");
      notes.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Save").click());

    expect(save).toHaveBeenCalledWith(expect.objectContaining({ notes: "Rack 5\nAsk Mei first" }), "prod");
  });

  it("opens Terminal charset and Backspace settings in Advanced and saves the selected values", async () => {
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
    await renderEditor({ host: { ...host, terminalCharset: "big5" }, save });

    const charset = field("Terminal character set");
    const backspace = field("Backspace sends");
    expect(charset.closest("[hidden]")).not.toBeNull();
    expect(backspace.closest("[hidden]")).not.toBeNull();
    act(() => button("Advanced").click());
    expect(charset.textContent).toBe("Big5");
    expect(backspace.textContent).toBe("DEL");

    function choose(control: HTMLElement, label: string) {
      act(() => control.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
        .find((item) => item.textContent === label)!;
      act(() => option.click());
    }

    choose(charset, "GBK");
    choose(backspace, "Ctrl-H");
    await act(async () => button("Save").click());
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ terminalCharset: "gbk", terminalBackspace: "ctrlH" }),
      "prod",
    );
  });

  it("edits a Host's own Terminal options in Advanced and saves them", async () => {
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
    await renderEditor({ host: { ...host, environment: [{ name: "LANG", value: "C" }] }, save });
    act(() => button("Advanced").click());

    function choose(control: HTMLElement, label: string) {
      act(() => control.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
        .find((item) => item.textContent === label)!;
      act(() => option.click());
    }
    const type = (input: Element, value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    choose(field("Terminal starts in"), "This directory");
    type(field("Start directory"), "~/app");
    type(field("TERM"), "vt220");
    expect((field("Variable 1 name") as HTMLInputElement).value).toBe("LANG");
    act(() => button("Add variable").click());
    type(field("Variable 2 name"), "EDITOR");
    type(field("Variable 2 value"), "vim");
    choose(field("Delete sends"), "DEL");
    await act(async () => button("Save").click());

    expect(save).toHaveBeenCalledWith(expect.objectContaining({
      terminalDirectory: { type: "path", path: "~/app" },
      terminalType: "vt220",
      environment: [{ name: "LANG", value: "C" }, { name: "EDITOR", value: "vim" }],
      terminalDelete: "del",
    }), "prod");
  });

  it("turns on idle keepalive with its interval", async () => {
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
    await renderEditor({ save });
    act(() => button("Advanced").click());
    const checkbox = field("Idle keepalive");
    act(() => (checkbox as HTMLElement).click());
    const seconds = field("After") as HTMLInputElement;
    expect(seconds.value).toBe("300");
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(seconds, "120");
      seconds.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Save").click());
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ idleKeepaliveSeconds: 120 }), "prod");
  });

  it("saves a port knocking sequence and its wait", async () => {
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
    await renderEditor({ save });
    act(() => button("Advanced").click());
    const type = (input: HTMLInputElement, text: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    type(field("Port knocking") as HTMLInputElement, "7001, 7002/udp");
    type(field("Wait after each knock (ms)") as HTMLInputElement, "500");
    await act(async () => button("Save").click());
    expect(save).toHaveBeenCalledWith(expect.objectContaining({
      portKnock: { ports: [{ port: 7001, protocol: "tcp" }, { port: 7002, protocol: "udp" }], delayMs: 500 },
    }), "prod");
  });

  it("offers idle keepalive only with Shell integration and says why", async () => {
    const prefs = getSetting(terminalSetting);
    act(() => setSetting(terminalSetting, { ...prefs, shellIntegration: false }));
    try {
      await renderEditor({ save: vi.fn<EditorProps["save"]>().mockResolvedValue(host) });
      act(() => button("Advanced").click());
      expect((field("Idle keepalive") as HTMLButtonElement).disabled).toBe(true);
      expect(document.body.textContent).toContain("Shell integration is off in Terminal settings, which idle keepalive needs.");
    } finally {
      act(() => setSetting(terminalSetting, prefs));
    }
  });

  it("refuses a relative start directory and names the field", async () => {
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
    await renderEditor({ host: { ...host, terminalDirectory: { type: "path", path: "/srv" } }, save });
    act(() => button("Advanced").click());
    const input = field("Start directory") as HTMLInputElement;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "logs");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Save").click());
    expect(save).not.toHaveBeenCalled();
    expect(input.getAttribute("aria-invalid")).toBe("true");
  });

  it("saves edits to both advanced fields after the section is collapsed again", async () => {
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
    await renderEditor({ save });

    act(() => button("Advanced").click());
    act(() => {
      const directory = field("File panel folder");
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setValue.call(directory, " ~/release ");
      directory.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => field("Terminal colours").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    const dark = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((option) => option.textContent === "Astra Dark")!;
    act(() => dark.click());
    act(() => button("Advanced").click());
    await act(async () => button("Save").click());

    expect(save).toHaveBeenCalledWith({
      name: "Production",
      address: "prod.local",
      port: 22,
      user: "deploy",
      auth: { type: "password" },
      jumpHost: null,
      terminalScheme: "dark",
      defaultDirectory: "~/release",
      identitiesOnly: false,
      forwardAgent: false,
      allowLegacyAlgorithms: false,
      openOnStartup: false,
    }, "prod");
  });
});

describe("Host editor filled from an ssh command", () => {
  const bastion: Host = { ...host, id: "bastion-id", name: "bastion", address: "10.0.0.1" };

  function paste(text: string) {
    const input = field("Fill from an ssh command") as HTMLInputElement;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("fills a new Host, lists what it leaves out and saves its Port forwards with it", async () => {
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
    await renderEditor({ host: undefined, hosts: [bastion], save });

    paste("ssh -i ~/.ssh/work -J bastion -L 8080:localhost:80 -o StrictHostKeyChecking=no -p 2200 deploy@app.example.test");
    expect((field("Address") as HTMLInputElement).value).toBe("app.example.test");
    expect((field("Port") as HTMLInputElement).value).toBe("2200");
    expect((field("User") as HTMLInputElement).value).toBe("deploy");
    const dialog = document.querySelector('[role="dialog"]')!.textContent!;
    expect(dialog).toContain("-L 8080:localhost:80");
    expect(dialog).toContain("-o StrictHostKeyChecking=no");

    act(() => (field("Name") as HTMLInputElement).focus());
    await act(async () => button("Save").click());
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        address: "app.example.test", port: 2200, user: "deploy", jumpHost: "bastion-id",
        auth: { type: "key", identityFile: "~/.ssh/work" },
      }),
      undefined,
      [{ label: "", autoStart: true, type: "local", bindAddress: "", bindPort: 8080, remoteHost: "localhost", remotePort: 80 }],
    );
  });

  it("names a Jump host that matches no saved Host", async () => {
    await renderEditor({ host: undefined, hosts: [] });
    paste("ssh -J gateway user@host");
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain("Jump host “gateway” matches no saved Host.");
  });

  it("starts from the command Home or the palette passed in", async () => {
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
    const seed = sshCommandHost(parseSshCommand("ssh -D 1080 -v root@seed.example.test")!, [])!;
    await renderEditor({ host: undefined, seed, save });
    expect((field("Address") as HTMLInputElement).value).toBe("seed.example.test");
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain("-v");
    await act(async () => button("Save").click());
    expect(save.mock.calls[0]?.[2]).toEqual([{ label: "", autoStart: true, type: "dynamic", bindAddress: "", bindPort: 1080 }]);
  });

  it("is not offered when editing a saved Host", async () => {
    await renderEditor();
    expect([...document.querySelectorAll("label")].some((label) => label.textContent === "Fill from an ssh command")).toBe(false);
  });
});

describe("Host editor in a Group with defaults", () => {
  const groups: Group[] = [{ id: "g-prod", name: "Servers", parentId: null, defaults: { user: "ops", port: 2200 } }];
  const inGroup: Host = { ...host, groupId: "g-prod", user: "ops", port: 2200, inherited: { user: "g-prod", port: "g-prod" } };

  it("shows where an inherited value comes from and saves it as still inherited", async () => {
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(inGroup);
    await renderEditor({ host: inGroup, groups, save });

    expect((field("User") as HTMLInputElement).value).toBe("");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("From Group “Servers”: ops");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("From Group “Servers”: 2200");
    await act(async () => button("Save").click());

    expect(save.mock.calls[0]![0]).toMatchObject({ user: "" });
    expect("port" in save.mock.calls[0]![0]).toBe(false);
  });

  it("puts a value the Host sets back to the Group's with one click", async () => {
    await renderEditor({ host: { ...host, groupId: "g-prod", user: "root" }, groups });

    const user = field("User") as HTMLInputElement;
    expect(user.value).toBe("root");
    act(() => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
      .find((item) => item.textContent === "Use Group value" && item.getAttribute("aria-describedby")?.includes("user"))!
      .click());
    expect(user.value).toBe("");
  });

  it("needs a user only when no Group gives one", async () => {
    const save = vi.fn<EditorProps["save"]>().mockResolvedValue(host);
    await renderEditor({ host: undefined, groups, groupId: "g-prod", save });
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    for (const [label, value] of [["Name", "new"], ["Address", "new.local"]] as const) {
      act(() => {
        const input = field(label);
        setValue.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    await act(async () => button("Save").click());
    expect(save.mock.calls[0]![0]).toMatchObject({ name: "new", user: "" });
  });
});
