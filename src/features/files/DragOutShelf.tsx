import { CircleAlert, GripVertical, LoaderCircle, X } from "lucide-react";
import { useRef, type PointerEvent } from "react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/IconButton";
import { showToast } from "@/features/toasts/toastStore";
import { readCommandError } from "@/lib/ipc/connect";
import { cn } from "@/lib/utils";
import { dragOutStaging, useDragOutStaging, type StagedDrag } from "./drag-out-staging";
import { operationErrorText } from "./fileErrors";

/** How far a press on a ready item moves before the system drag starts. */
const dragThreshold = 4;

/**
 * Remote entries released outside the Window (ADR 0008): each downloads into a staging folder,
 * then its row is pressed and dragged to the desktop or a file manager as local files. A row
 * stays until discarded, so its copy can be dropped in more than one place.
 */
export function DragOutShelf() {
  const { t } = useTranslation();
  const items = useDragOutStaging((s) => s.items);
  if (items.length === 0) return null;
  return (
    <section aria-label={t("files.dragOut.title")} className="shrink-0 border-t px-2 py-1">
      <ul className="flex flex-col gap-1">
        {items.map((item) => <StagedRow key={item.id} item={item} />)}
      </ul>
    </section>
  );
}

function StagedRow({ item }: { item: StagedDrag }) {
  const { t } = useTranslation();
  const press = useRef<{ x: number; y: number } | null>(null);
  const ready = item.status === "ready";
  const label = item.status === "failed"
    ? t("files.dragOut.downloadFailed")
    : t(ready ? "files.dragOut.ready" : "files.dragOut.downloading", { count: item.count, name: item.name });

  const down = (event: PointerEvent) => {
    press.current = ready && event.button === 0 && event.pointerType === "mouse"
      ? { x: event.clientX, y: event.clientY }
      : null;
  };
  const move = (event: PointerEvent) => {
    const start = press.current;
    if (!start || (event.buttons & 1) === 0) {
      press.current = null;
      return;
    }
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < dragThreshold) return;
    press.current = null;
    void dragOutStaging.getState().drag(item.id).then((dropped) => {
      if (dropped) showToast((t) => t("files.dragOut.dropped"));
    }).catch((error: unknown) => {
      showToast((t) => t("files.dragOut.failed", {
        name: item.name, error: operationErrorText(t, readCommandError(error)),
      }), "error");
    });
  };

  return (
    <li
      className={cn(
        "flex h-9 items-center gap-2 rounded-md pr-0.5 pl-2 select-none",
        ready ? "bg-muted hover:bg-accent cursor-grab active:cursor-grabbing" : "text-muted-foreground",
      )}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={() => { press.current = null; }}
    >
      {item.status === "failed"
        ? <CircleAlert className="text-destructive size-4 shrink-0" aria-hidden />
        : ready
          ? <GripVertical className="text-muted-foreground size-4 shrink-0" aria-hidden />
          : <LoaderCircle className="size-4 shrink-0 animate-spin" aria-hidden />}
      <span role="status" className="min-w-0 flex-1 truncate">{label}</span>
      <IconButton label={t("files.dragOut.discard")} onPointerDown={(event) => event.stopPropagation()}
        onClick={() => void dragOutStaging.getState().dismiss(item.id)}>
        <X />
      </IconButton>
    </li>
  );
}
