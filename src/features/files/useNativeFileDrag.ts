import { isTauri } from "@tauri-apps/api/core";
import type { DragEndEvent, DragStartEvent } from "@dnd-kit/core";
import { useCallback, useEffect, useRef } from "react";
import { showToast } from "@/features/toasts/toastStore";
import { dragPointer, outsideViewport } from "@/features/workspace/workspace-drag";
import { readCommandError } from "@/lib/ipc/connect";
import { cancelFileDragExit, dragFileOut, type FilePromise } from "@/lib/ipc/files";
import type { TransferHost } from "@/lib/ipc/transfers";
import { dragOutStaging } from "./drag-out-staging";
import { operationErrorText } from "./fileErrors";

declare global {
  interface Window {
    __sshastraFilePromises?: boolean;
  }
}

/** What a remote row's drag can stage for a drag out (ADR 0008): its entries on their Host. */
export interface DragOutSource {
  host: TransferHost;
  /** Absolute remote paths. */
  paths: string[];
}

let latestGesture = 0;

/**
 * Dnd-kit keeps the gesture inside the window, including moves and cross-Host copies. Leaving
 * the window with one remote file hands it to the system as a file promise (macOS, Windows);
 * releasing anything else outside the window stages it for a drag out (`finish`).
 */
export function useNativeFileDrag() {
  const activeGesture = useRef<number | null>(null);
  const stop = useCallback(() => {
    const gesture = activeGesture.current;
    activeGesture.current = null;
    if (gesture !== null) void cancelFileDragExit(gesture).catch(() => {});
  }, []);
  useEffect(() => stop, [stop]);

  const track = ({ active, activatorEvent }: DragStartEvent) => {
    stop();
    if (!window.__sshastraFilePromises || !(activatorEvent instanceof PointerEvent) ||
        activatorEvent.pointerType !== "mouse" || activatorEvent.button !== 0) return;
    const source = active.data.current?.filePromise as (() => FilePromise | null) | undefined;
    const file = source?.();
    if (!file) return;

    const { pointerId } = activatorEvent;
    // A webview reload resets module state while the native Window may survive.
    const gesture = Math.max(Date.now() * 1_000, latestGesture + 1);
    latestGesture = gesture;
    activeGesture.current = gesture;
    void dragFileOut(file, gesture, () => {
      if (activeGesture.current !== gesture) return;
      activeGesture.current = null;
      // The native session now owns the pointer release.
      document.dispatchEvent(new PointerEvent("pointercancel", { pointerId }));
    }).then((copied) => {
      if (activeGesture.current === gesture) activeGesture.current = null;
      if (copied) showToast((t) => t("files.dragOut.copied", { name: file.name }));
    }).catch((error: unknown) => {
      if (activeGesture.current === gesture) activeGesture.current = null;
      showToast((t) => t("files.dragOut.failed", {
        name: file.name, error: operationErrorText(t, readCommandError(error)),
      }), "error");
    });
  };

  /** A drag released: outside the window, remote entries no file promise took are staged. */
  const finish = (event: DragEndEvent) => {
    const promised = activeGesture.current !== null;
    stop();
    if (promised || !isTauri() || !(event.activatorEvent instanceof PointerEvent)) return;
    if (!outsideViewport(dragPointer(event), window.innerWidth, window.innerHeight)) return;
    const source = (event.active.data.current?.dragOut as (() => DragOutSource | null) | undefined)?.();
    if (!source || source.paths.length === 0) return;
    void dragOutStaging.getState().stage(source.host, source.paths).catch((error: unknown) => {
      showToast((t) => t("files.dragOut.stageFailed", { error: operationErrorText(t, readCommandError(error)) }), "error");
    });
  };
  return { track, stop, finish };
}
