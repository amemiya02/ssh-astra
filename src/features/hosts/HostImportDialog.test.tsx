import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Dialog } from "@/components/ui/dialog";
import { startI18n } from "@/i18n";
import { recognizeImportSource, type RecognizedSource } from "@/lib/ipc/hosts";
import { pickOpenPath } from "@/lib/ipc/system";
import { HostImportDialogContent } from "./HostImportDialog";

vi.mock("@/lib/ipc/system", () => ({ pickOpenPath: vi.fn() }));
vi.mock("@/lib/ipc/hosts", () => ({ recognizeImportSource: vi.fn() }));

let root: Root;
let container: HTMLDivElement;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
});

beforeEach(() => {
  vi.mocked(pickOpenPath).mockReset();
  vi.mocked(recognizeImportSource).mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render() {
  const onImport = vi.fn(async () => {});
  const onClose = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <Dialog open>
        <HostImportDialogContent onImport={onImport} onClose={onClose} />
      </Dialog>,
    );
  });
  return { onImport, onClose };
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const button = (name: string) =>
  [...dialog().querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === name);

async function choose(path: string | null, recognized: RecognizedSource, action: string) {
  vi.mocked(pickOpenPath).mockResolvedValueOnce(path);
  vi.mocked(recognizeImportSource).mockResolvedValueOnce(recognized);
  await act(async () => button(action)!.click());
}

describe("HostImportDialogContent", () => {
  it("reads a chosen file as the source its content shows", async () => {
    const { onImport } = await render();
    expect(dialog().textContent).toContain("CSV, PuTTY, MobaXterm");
    await choose("/exports/sessions.txt", { folder: false, format: "mobaxterm" }, "Choose a file…");
    expect(pickOpenPath).toHaveBeenCalledWith({ title: "Choose a file to import Hosts from" });
    expect(recognizeImportSource).toHaveBeenCalledWith("/exports/sessions.txt");
    expect(onImport).toHaveBeenCalledWith({ kind: "mobaxterm", path: "/exports/sessions.txt" });
  });

  it("reads a chosen folder as the source its sessions show", async () => {
    const { onImport } = await render();
    await choose("/exports/Sessions", { folder: true, format: "securecrt" }, "Choose a folder…");
    expect(pickOpenPath).toHaveBeenCalledWith({ title: "Choose a folder to import Hosts from", directory: true });
    expect(onImport).toHaveBeenCalledWith({ kind: "securecrt", path: "/exports/Sessions" });
  });

  it("asks for the source when the content shows none, offering the sources of its kind", async () => {
    const { onImport } = await render();
    await choose("/exports/hosts.dat", { folder: false, format: null }, "Choose a file…");
    expect(onImport).not.toHaveBeenCalled();
    expect(dialog().querySelector('[role="alert"]')?.textContent)
      .toBe("Could not tell which app hosts.dat comes from. Choose its source.");
    expect(button("Xshell")).toBeUndefined();
    await act(async () => button("PuTTY")!.click());
    expect(onImport).toHaveBeenCalledWith({ kind: "putty", path: "/exports/hosts.dat" });
  });

  it("offers folder sources for a folder it does not recognize", async () => {
    const { onImport } = await render();
    await choose("/exports/Unknown", { folder: true, format: null }, "Choose a folder…");
    expect(button("CSV")).toBeUndefined();
    await act(async () => button("Xshell")!.click());
    expect(onImport).toHaveBeenCalledWith({ kind: "xshell", path: "/exports/Unknown" });
  });

  it("stays on the choices when the picker is cancelled and reports a file it cannot read", async () => {
    const { onImport } = await render();
    vi.mocked(pickOpenPath).mockResolvedValueOnce(null);
    await act(async () => button("Choose a file…")!.click());
    expect(recognizeImportSource).not.toHaveBeenCalled();

    vi.mocked(pickOpenPath).mockResolvedValueOnce("/exports/locked.csv");
    vi.mocked(recognizeImportSource).mockRejectedValueOnce({ kind: "io", message: "Permission denied" });
    await act(async () => button("Choose a file…")!.click());
    expect(dialog().querySelector('[role="alert"]')?.textContent)
      .toBe("Could not read locked.csv: Permission denied");
    expect(onImport).not.toHaveBeenCalled();
  });

  it("imports ~/.ssh/config without a picker", async () => {
    const { onImport } = await render();
    await act(async () => button("Import ~/.ssh/config")!.click());
    expect(pickOpenPath).not.toHaveBeenCalled();
    expect(onImport).toHaveBeenCalledWith({ kind: "sshConfig" });
  });
});
