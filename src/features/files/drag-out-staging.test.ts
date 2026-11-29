import { describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import type { Transfer, TransferState } from "@/lib/ipc/transfers";
import { createDragOutStaging, type DragOutApi } from "./drag-out-staging";

const host = { id: "h1", name: "web" };

function transfer(id: number, state: TransferState): Transfer {
  return {
    id, direction: "download", name: `f${id}`, source: `/srv/f${id}`, target: `/tmp/stage/f${id}`, state,
    unprotected: false, bytesDone: 0, bytesTotal: 0, filesDone: 0, filesTotal: 0,
  };
}

function setup() {
  const api: DragOutApi = {
    stageDragOut: vi.fn(async () => ({ id: 7, transfers: [1, 2] })),
    dragStagedOut: vi.fn(async () => true),
    discardDragOut: vi.fn(async () => {}),
    cancelTransfer: vi.fn(async () => {}),
  };
  const transfers = createStore<{ transfers: Transfer[] }>(() => ({ transfers: [] }));
  const staging = createDragOutStaging(api, transfers);
  return { api, transfers, staging };
}

describe("staged drag out", () => {
  it("downloads the dragged entries and is ready to drag once every download is done", async () => {
    const { api, transfers, staging } = setup();
    await staging.getState().stage(host, ["/srv/logs", "/srv/a.txt"]);

    expect(api.stageDragOut).toHaveBeenCalledWith(host, ["/srv/logs", "/srv/a.txt"]);
    expect(staging.getState().items).toEqual([
      { id: 7, name: "logs", count: 2, transfers: [1, 2], status: "downloading" },
    ]);

    transfers.setState({ transfers: [transfer(1, { type: "done" }), transfer(2, { type: "running" })] });
    expect(staging.getState().items[0]?.status).toBe("downloading");
    transfers.setState({ transfers: [transfer(1, { type: "done" }), transfer(2, { type: "done" })] });
    expect(staging.getState().items[0]?.status).toBe("ready");

    // Clearing the finished downloads from the list keeps it ready.
    transfers.setState({ transfers: [] });
    expect(staging.getState().items[0]?.status).toBe("ready");
  });

  it("shows a failed or cancelled download, and recovers when it is retried", async () => {
    const { transfers, staging } = setup();
    await staging.getState().stage(host, ["/srv/a", "/srv/b"]);

    transfers.setState({ transfers: [transfer(1, { type: "done" }), transfer(2, { type: "failed", message: "gone" })] });
    expect(staging.getState().items[0]?.status).toBe("failed");
    transfers.setState({ transfers: [transfer(1, { type: "done" }), transfer(2, { type: "cancelled" })] });
    expect(staging.getState().items[0]?.status).toBe("failed");
    transfers.setState({ transfers: [transfer(1, { type: "done" }), transfer(2, { type: "running" })] });
    expect(staging.getState().items[0]?.status).toBe("downloading");
    transfers.setState({ transfers: [transfer(1, { type: "done" }), transfer(2, { type: "done" })] });
    expect(staging.getState().items[0]?.status).toBe("ready");
  });

  it("drags only a ready item, and dismissing deletes its files", async () => {
    const { api, transfers, staging } = setup();
    await staging.getState().stage(host, ["/srv/a"]);

    expect(await staging.getState().drag(7)).toBe(false);
    expect(api.dragStagedOut).not.toHaveBeenCalled();

    transfers.setState({ transfers: [transfer(1, { type: "done" }), transfer(2, { type: "done" })] });
    expect(await staging.getState().drag(7)).toBe(true);
    expect(api.dragStagedOut).toHaveBeenCalledWith(7);
    // It stays, so the same copy can be dropped somewhere else too.
    expect(staging.getState().items).toHaveLength(1);

    await staging.getState().dismiss(7);
    expect(api.discardDragOut).toHaveBeenCalledWith(7);
    expect(staging.getState().items).toEqual([]);
  });

  it("dismissing an item still downloading cancels its downloads", async () => {
    const { api, transfers, staging } = setup();
    await staging.getState().stage(host, ["/srv/a"]);
    transfers.setState({ transfers: [transfer(1, { type: "done" }), transfer(2, { type: "running" })] });

    await staging.getState().dismiss(7);

    expect(api.cancelTransfer).toHaveBeenCalledTimes(1);
    expect(api.cancelTransfer).toHaveBeenCalledWith(2);
    expect(api.discardDragOut).toHaveBeenCalledWith(7);
    expect(staging.getState().items).toEqual([]);
  });
});
