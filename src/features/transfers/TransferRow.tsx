import { ArrowDown, ArrowRight, ArrowUp, Check, FolderOpen, ListOrdered, Pause, Play, RotateCw, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/IconButton";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { formatSize, formatSpeed } from "@/features/files/fileList";
import { showToast } from "@/features/toasts/toastStore";
import { ElevatedBadge } from "@/features/files/elevated";
import { privacyModeSetting, privateText, workspaceHostName } from "@/features/workspace/privacy-mode";
import { revealDownload, type QueueMove, type Transfer, type TransferId } from "@/lib/ipc/transfers";
import { useSetting } from "@/lib/storage";
import { cn } from "@/lib/utils";
import { formatDuration, isFinished, timeLeft, transfersStore, type QueuePlace } from "./transfersStore";

export function TransferRow({ transfer, speed, canReveal = false, queuePlace }: {
  transfer: Transfer;
  speed: number | undefined;
  canReveal?: boolean;
  /** Where a queued transfer stands in line (`queuePlaces`), for its order menu. */
  queuePlace?: QueuePlace;
}) {
  const { t, i18n } = useTranslation();
  const [privacyMode] = useSetting(privacyModeSetting);
  const { state } = transfer;
  const failed = state.type === "failed";
  const stalled = state.type === "stalled";
  // Sizes are not known while a folder is walked: no percentage until they are.
  const calculating = state.type === "calculating";
  const percent =
    transfer.bytesTotal > 0
      ? Math.floor((transfer.bytesDone / transfer.bytesTotal) * 100)
      : state.type === "done"
        ? 100
        : 0;
  const Direction = { upload: ArrowUp, download: ArrowDown, copy: ArrowRight }[transfer.direction];
  const sourceName = transfer.sourceHost && workspaceHostName(transfer.sourceHost, privacyMode);
  const targetName = transfer.targetHost && workspaceHostName(transfer.targetHost, privacyMode);
  const source = sourceName ? `${sourceName} · ${transfer.source}` : transfer.source;
  const target = targetName ? `${targetName} · ${transfer.target}` : transfer.target;
  const route = `${source} → ${target}`;
  const left = timeLeft(transfer, speed);

  const count = new Intl.NumberFormat(i18n.resolvedLanguage);
  let detail: string;
  switch (state.type) {
    case "queued":
      detail = t("transfers.state.queued");
      break;
    case "paused":
      detail = t("transfers.state.paused");
      break;
    case "conflict":
      detail = t("transfers.state.conflict");
      break;
    case "failed":
      detail = privateText(state.message, privacyMode);
      break;
    case "cancelled":
      detail = t("transfers.state.cancelled");
      break;
    case "calculating":
      detail = t("transfers.state.calculating", { files: count.format(state.files) });
      break;
    default: {
      const parts = [
        t("transfers.progress", { done: formatSize(transfer.bytesDone), total: formatSize(transfer.bytesTotal) }),
      ];
      if (stalled) parts.unshift(t("transfers.state.stalled"));
      if (transfer.filesTotal > 1)
        parts.push(t("transfers.files", { done: count.format(transfer.filesDone), total: count.format(transfer.filesTotal) }));
      if (transfer.excluded) parts.push(t("transfers.excluded", { count: transfer.excluded, shown: count.format(transfer.excluded) }));
      if (state.type === "running" && speed !== undefined) parts.push(formatSpeed(speed));
      if (state.type === "running" && left !== null) parts.push(t("transfers.timeLeft", { time: formatDuration(left) }));
      detail = parts.join(" · ");
    }
  }

  const retry = (
    <Button
      variant="ghost"
      size="xs"
      className="h-6"
      onClick={() => void transfersStore.getState().retry(transfer.id)}
    >
      <RotateCw aria-hidden />
      {t("transfers.retry")}
    </Button>
  );

  return (
    <li className="group py-2">
      <div className="flex items-center gap-2">
        {state.type === "done" ? (
          <Check className="text-success size-4 shrink-0" aria-label={t("transfers.state.done")} />
        ) : (
          <Direction
            className={cn("size-4 shrink-0", failed ? "text-destructive" : "text-primary")}
            aria-label={t(`transfers.direction.${transfer.direction}`)}
          />
        )}
        <span className="min-w-0 flex-1 truncate font-medium" title={route}>
          {transfer.name}
        </span>
        {(transfer.sourceHost?.elevatedFs !== undefined || transfer.targetHost?.elevatedFs !== undefined) && <ElevatedBadge />}
        {canReveal && state.type === "done" && transfer.direction === "download" && (
          <IconButton
            label={t("transfers.reveal")}
            className="size-6"
            onClick={() => {
              void revealDownload(transfer.id).catch(() =>
                showToast((translate) => translate("transfers.revealFailed", { name: transfer.name }), "error"));
            }}
          >
            <FolderOpen />
          </IconButton>
        )}
        {state.type !== "done" && !failed && !calculating && (
          <span className="text-muted-foreground text-xs tabular-nums">{percent}%</span>
        )}
        {state.type === "queued" && <QueueOrderMenu id={transfer.id} place={queuePlace} />}
        {(state.type === "queued" || state.type === "running" || calculating || stalled) && (
          <IconButton
            label={t("transfers.pause")}
            className="size-6"
            onClick={() => void transfersStore.getState().pause(transfer.id)}
          >
            <Pause />
          </IconButton>
        )}
        {state.type === "paused" && (
          <IconButton
            label={t("transfers.resume")}
            className="size-6"
            onClick={() => void transfersStore.getState().resume(transfer.id)}
          >
            <Play />
          </IconButton>
        )}
        {stalled && !transfer.privateSource && retry}
        {failed || state.type === "cancelled" ? (
          <>
            {!transfer.privateSource && retry}
            <IconButton
              label={t("transfers.dismiss")}
              className="size-6"
              onClick={() => void transfersStore.getState().dismiss([transfer.id])}
            >
              <X />
            </IconButton>
          </>
        ) : (
          !isFinished(transfer) && (
            <IconButton
              label={t("transfers.cancel")}
              className="size-6"
              onClick={() => void transfersStore.getState().cancel(transfer.id)}
            >
              <X />
            </IconButton>
          )
        )}
      </div>
      {sourceName && targetName && (
        <p className="text-muted-foreground mt-1 truncate text-xs" title={route}>
          {sourceName} → {targetName}
        </p>
      )}
      {state.type !== "done" && (
        <div
          role="progressbar"
          aria-label={transfer.name}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={calculating ? undefined : percent}
          aria-valuetext={calculating ? detail : undefined}
          className="bg-muted mt-1.5 h-1 overflow-hidden rounded-full"
        >
          {!calculating && (
            <div
              className={cn(
                "h-full w-full origin-left rounded-full transition-transform duration-200 ease-[var(--ease-out)]",
                failed ? "bg-destructive" : stalled ? "bg-warning" : "bg-primary",
              )}
              style={{ transform: `scaleX(${Math.max(0, Math.min(100, percent)) / 100})` }}
            />
          )}
        </div>
      )}
      <p
        className={cn(
          "mt-1 truncate text-xs tabular-nums",
          failed ? "text-destructive" : stalled ? "text-warning" : "text-muted-foreground",
        )}
      >
        {detail}
      </p>
      {transfer.unprotected && (
        <p className="text-warning mt-1 text-xs">
          <span className="font-medium">{t("transfers.unprotected.label")}</span>{" "}
          {t("transfers.unprotected.detail")}
        </p>
      )}
    </li>
  );
}

const queueMoves = [
  { move: "first", label: "transfers.moveFirst", disabled: (place: QueuePlace) => place.first },
  { move: "up", label: "transfers.moveUp", disabled: (place: QueuePlace) => place.first },
  { move: "down", label: "transfers.moveDown", disabled: (place: QueuePlace) => place.last },
  { move: "last", label: "transfers.moveLast", disabled: (place: QueuePlace) => place.last },
] as const satisfies readonly { move: QueueMove; label: string; disabled(place: QueuePlace): boolean }[];

/** A queued row's menu that moves it to the top or bottom of the line, or one place up or down. */
function QueueOrderMenu({ id, place = { first: false, last: false } }: { id: TransferId; place?: QueuePlace }) {
  const { t } = useTranslation();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton label={t("transfers.order")} className="size-6">
          <ListOrdered />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {queueMoves.map(({ move, label, disabled }) => (
          <DropdownMenuItem
            key={move}
            disabled={disabled(place)}
            onSelect={() => void transfersStore.getState().move(id, move)}
          >
            {t(label)}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
