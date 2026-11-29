import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Dialog } from "@/components/ui/dialog";
import { startI18n } from "@/i18n";
import type { ImportCandidate, ImportPreview } from "@/lib/ipc/hosts";
import { ImportPreviewDialogContent } from "./ImportPreviewDialog";

type Props = ComponentProps<typeof ImportPreviewDialogContent>;

function candidate(index: number, name: string, extra: Partial<ImportCandidate> = {}): ImportCandidate {
  return {
    index, name, address: `${name}.example.test`, port: 22, user: "ops", groupPath: [], identityFile: null,
    jumpHost: null, jumpIndex: null, proxyCommand: null, forwards: 0, status: "new", issues: [], ...extra,
  };
}

let root: Root;
let container: HTMLDivElement;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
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

async function render(preview: ImportPreview, props: Partial<Props> = {}) {
  const onCommit = vi.fn(async () => {});
  const onCancel = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <Dialog open>
        <ImportPreviewDialogContent preview={preview} source="csv" onCommit={onCommit} onCancel={onCancel} {...props} />
      </Dialog>,
    );
  });
  return { onCommit, onCancel };
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const button = (name: string) =>
  [...dialog().querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === name)!;
const rowBox = (name: string) =>
  dialog().querySelector<HTMLButtonElement>(`button[role="checkbox"][aria-label="${name}"]`)!;

describe("ImportPreviewDialogContent", () => {
  it("lists a large source without rendering every row, and checks every entry it can import", async () => {
    const hosts = Array.from({ length: 2000 }, (_, i) => candidate(i, `host-${i}`));
    await render({ id: 1, hosts, issues: [] });
    expect(dialog().textContent).toContain("2000 of 2000 checked");
    const rows = dialog().querySelectorAll('button[role="checkbox"][aria-label^="host-"]');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(100);
  });

  it("commits only the checked entries with the answer for taken names", async () => {
    const preview = {
      id: 7,
      hosts: [candidate(0, "alpha"), candidate(1, "beta", { status: "nameTaken" }), candidate(2, "gamma")],
      issues: [],
    };
    const { onCommit } = await render(preview);
    await act(async () => rowBox("gamma").click());
    expect(dialog().textContent).toContain("2 of 3 checked");
    expect(dialog().textContent).toContain("To import: 1 · To skip: 1");
    await act(async () => dialog().querySelector<HTMLButtonElement>('[role="radio"][aria-checked="false"]')!.click());
    expect(dialog().textContent).toContain("To import: 2 · To skip: 0");
    await act(async () => button("Import").click());
    expect(onCommit).toHaveBeenCalledWith({ selected: [0, 1], clash: "rename" });
  });

  it("keeps a needed Jump host checked and says which Host needs it", async () => {
    const preview = {
      id: 1,
      hosts: [candidate(0, "bastion"), candidate(1, "app", { jumpHost: "bastion", jumpIndex: 0 })],
      issues: [],
    };
    const { onCommit } = await render(preview);
    await act(async () => rowBox("bastion").click());
    expect(rowBox("bastion").getAttribute("aria-checked")).toBe("true");
    expect(rowBox("bastion").disabled).toBe(true);
    expect(dialog().textContent).toContain("Jump host of app");
    await act(async () => button("Import").click());
    expect(onCommit).toHaveBeenCalledWith({ selected: [1], clash: "skip" });
  });

  it("shows a Host's partial issues and ProxyCommand, and what the source left out", async () => {
    const preview: ImportPreview = {
      id: 1,
      hosts: [
        candidate(0, "web", {
          proxyCommand: 'nc "%h" %p',
          issues: [{ entry: "web", dropped: false, problem: { kind: "puttyCredentials" } }],
        }),
        candidate(1, "web", { status: "duplicate" }),
      ],
      issues: [{ entry: "", line: 3, dropped: true, problem: { kind: "csvInvalidPort" } }],
    };
    await render(preview);
    expect(rowBox("web").getAttribute("aria-checked")).toBe("true");
    const duplicate = dialog().querySelectorAll<HTMLButtonElement>('button[role="checkbox"][aria-label="web"]')[1]!;
    expect(duplicate.disabled).toBe(true);
    expect(dialog().textContent).toContain("Saved credentials were omitted.");
    expect(dialog().querySelector("code")?.textContent).toBe('nc "%h" %p');
    expect(dialog().textContent).toContain("Line 3: Port must be a whole number from 1 to 65535.");
  });

  it("cancels without saving", async () => {
    const { onCommit, onCancel } = await render({ id: 1, hosts: [candidate(0, "alpha")], issues: [] });
    await act(async () => button("Cancel").click());
    expect(onCancel).toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("reads the file again as another source of the same layout", async () => {
    const onReadAs = vi.fn(async () => {});
    await render({ id: 1, hosts: [], issues: [] }, { source: "mobaxterm", onReadAs });
    expect(dialog().textContent).toContain("The MobaXterm file has no Hosts to import.");
    const readAs = dialog().querySelector('[role="radiogroup"][aria-label="Read as"]')!;
    const options = [...readAs.querySelectorAll('[role="radio"]')];
    expect(options.map((option) => option.textContent)).toEqual(["CSV", "PuTTY", "MobaXterm", "WindTerm", "electerm"]);
    expect(readAs.querySelector('[aria-checked="true"]')?.textContent).toBe("MobaXterm");
    await act(async () => (options[1] as HTMLButtonElement).click());
    expect(onReadAs).toHaveBeenCalledWith("putty");

    onReadAs.mockRejectedValueOnce({ kind: "io", message: "Permission denied" });
    await act(async () => (options[0] as HTMLButtonElement).click());
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe("Could not import the CSV file: Permission denied");
  });

  it("offers no other reading for ~/.ssh/config", async () => {
    await render({ id: 1, hosts: [candidate(0, "alpha")], issues: [] }, { source: "sshConfig", onReadAs: vi.fn() });
    expect(dialog().querySelector('[aria-label="Read as"]')).toBeNull();
  });
});
