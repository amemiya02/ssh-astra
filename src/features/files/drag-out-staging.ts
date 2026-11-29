import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import * as files from "@/lib/ipc/files";
import type { DragStageId } from "@/lib/ipc/files";
import * as transfersIpc from "@/lib/ipc/transfers";
import type { Transfer, TransferHost, TransferId } from "@/lib/ipc/transfers";
import { isFinished, transfersStore } from "@/features/transfers/transfersStore";

/** The commands a staged drag out uses (ADR 0008); a fake in tests. */
export type DragOutApi = Pick<typeof files, "stageDragOut" | "dragStagedOut" | "discardDragOut">
  & Pick<typeof transfersIpc, "cancelTransfer">;

export type StagedDragStatus = "downloading" | "ready" | "failed";

/** Remote entries dragged out of the Window, downloaded into a staging folder of this run. */
export interface StagedDrag {
  id: DragStageId;
  /** The first entry's name. */
  name: string;
  /** How many entries were dragged. */
  count: number;
  transfers: TransferId[];
  status: StagedDragStatus;
}

export interface DragOutStagingState {
  /** Newest last. */
  items: StagedDrag[];
  /** Downloads `paths` (absolute) on `host` into a new staging folder. */
  stage(host: TransferHost, paths: string[]): Promise<void>;
  /** The system drag of a ready item's local copies, from the press still held; `true` once dropped. */
  drag(id: DragStageId): Promise<boolean>;
  /** Cancels what is still downloading and deletes the staged files. */
  dismiss(id: DragStageId): Promise<void>;
}

/**
 * The status of a staged drag from its downloads: failed while one failed or was cancelled
 * (a retry brings it back), ready once all are done. A download no longer listed counts as
 * done when it was seen done (`done`, ids collected by the caller); cleared from the list,
 * it no longer holds the item back.
 */
export function stagedDragStatus(ids: readonly TransferId[], transfers: readonly Transfer[], done: ReadonlySet<TransferId>): StagedDragStatus {
  const listed = new Map(transfers.map((transfer) => [transfer.id, transfer]));
  let ready = true;
  for (const id of ids) {
    const state = listed.get(id)?.state.type;
    if (state === "failed" || state === "cancelled") return "failed";
    if (state === undefined ? !done.has(id) : state !== "done") ready = false;
  }
  return ready ? "ready" : "downloading";
}

export function createDragOutStaging(
  api: DragOutApi,
  transfers: StoreApi<{ transfers: Transfer[] }>,
): StoreApi<DragOutStagingState> {
  const store = createStore<DragOutStagingState>()((set, get) => {
    /** Downloads of the staged drags listed that were seen done; an item's go when it is dismissed. */
    const done = new Set<TransferId>();
    const statusOf = (item: StagedDrag, list: readonly Transfer[]) => {
      const ids = new Set(item.transfers);
      for (const transfer of list) if (ids.has(transfer.id) && transfer.state.type === "done") done.add(transfer.id);
      return stagedDragStatus(item.transfers, list, done);
    };
    const refresh = (list: readonly Transfer[]) => {
      const { items } = get();
      const next = items.map((item) => {
        const status = statusOf(item, list);
        return status === item.status ? item : { ...item, status };
      });
      if (next.some((item, index) => item !== items[index])) set({ items: next });
    };
    transfers.subscribe(({ transfers: list }) => refresh(list));
    return {
      items: [],

      async stage(host, paths) {
        const { id, transfers: ids } = await api.stageDragOut(host, paths);
        const name = paths[0]?.replace(/\/+$/, "").split("/").pop() ?? "";
        const item: StagedDrag = { id, name, count: paths.length, transfers: ids, status: "downloading" };
        set({ items: [...get().items, { ...item, status: statusOf(item, transfers.getState().transfers) }] });
      },

      async drag(id) {
        const item = get().items.find((staged) => staged.id === id);
        if (item?.status !== "ready") return false;
        return api.dragStagedOut(id);
      },

      async dismiss(id) {
        const item = get().items.find((staged) => staged.id === id);
        if (!item) return;
        set({ items: get().items.filter((staged) => staged.id !== id) });
        const ids = new Set(item.transfers);
        for (const transferId of ids) done.delete(transferId);
        const running = transfers.getState().transfers
          .filter((transfer) => ids.has(transfer.id) && !isFinished(transfer));
        await Promise.all(running.map((transfer) => api.cancelTransfer(transfer.id).catch(() => {})));
        await api.discardDragOut(id);
      },
    };
  });
  return store;
}

/** The Window's staged drags out. */
export const dragOutStaging = createDragOutStaging({ ...files, ...transfersIpc }, transfersStore);

export function useDragOutStaging<T>(selector: (state: DragOutStagingState) => T): T {
  return useStore(dragOutStaging, selector);
}
