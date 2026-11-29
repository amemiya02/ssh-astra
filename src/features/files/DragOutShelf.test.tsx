import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { transfersStore } from "@/features/transfers/transfersStore";
import { startI18n } from "@/i18n";
import { discardDragOut, dragStagedOut } from "@/lib/ipc/files";
import { DragOutShelf } from "./DragOutShelf";
import { dragOutStaging } from "./drag-out-staging";

vi.mock("@/lib/ipc/files", async (original) => ({
  ...(await original<typeof import("@/lib/ipc/files")>()),
  stageDragOut: vi.fn(() => Promise.resolve({ id: 3, transfers: [11] })),
  dragStagedOut: vi.fn(() => Promise.resolve(true)),
  discardDragOut: vi.fn(() => Promise.resolve()),
}));

let root: Root | null = null;
let container: HTMLDivElement;

beforeAll(async () => {
  await startI18n();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
  transfersStore.setState({ transfers: [] });
});

const done = {
  id: 11, direction: "download" as const, name: "logs", source: "/srv/logs", target: "/tmp/s/logs",
  state: { type: "done" as const }, unprotected: false, bytesDone: 1, bytesTotal: 1, filesDone: 1, filesTotal: 1,
};

describe("DragOutShelf", () => {
  it("drags a ready item out once the press moves, and discards it", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<TooltipProvider><DragOutShelf /></TooltipProvider>));
    expect(container.textContent).toBe("");

    await act(async () => dragOutStaging.getState().stage({ id: "h", name: "web" }, ["/srv/logs", "/srv/a"]));
    expect(container.textContent).toContain("Getting 2 items ready to drag");

    act(() => transfersStore.setState({ transfers: [done] }));
    const row = container.querySelector("li")!;
    expect(row.textContent).toContain("Drag 2 items to the desktop or a folder");

    const pointer = (type: string, x: number, buttons: number) => row.dispatchEvent(new PointerEvent(type, {
      bubbles: true, button: 0, buttons, pointerType: "mouse", clientX: x, clientY: 5,
    }));
    act(() => pointer("pointerdown", 10, 1));
    act(() => pointer("pointermove", 12, 1));
    expect(dragStagedOut).not.toHaveBeenCalled();
    await act(async () => pointer("pointermove", 20, 1));
    expect(dragStagedOut).toHaveBeenCalledExactlyOnceWith(3);

    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Discard the copy"]')!.click());
    expect(discardDragOut).toHaveBeenCalledWith(3);
    expect(container.textContent).toBe("");
  });
});
