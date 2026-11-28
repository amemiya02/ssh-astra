import { CircleCheck, CircleX, LoaderCircle, MessageCircleQuestion } from "lucide-react";
import type { TerminalProgress } from "@/features/terminal/terminal-progress";
import { cn } from "@/lib/utils";
import type { TabCommandStatus } from "./tab-status";

const progressTone: Record<TerminalProgress["state"], string> = {
  normal: "text-primary",
  indeterminate: "text-primary",
  error: "text-destructive",
  paused: "text-muted-foreground",
};

/** A 12px ring filled to the reported percentage. */
function ProgressRing({ kind, progress, className }: { kind: "running" | "progress"; progress: TerminalProgress; className: string }) {
  if (progress.state === "indeterminate") {
    return <LoaderCircle aria-hidden data-tab-status={kind} className={cn(className, "text-primary motion-safe:animate-spin")} />;
  }
  const value = progress.value ?? 100;
  const circumference = 2 * Math.PI * 5;
  return (
    <svg
      aria-hidden
      data-tab-status={kind}
      data-progress={progress.value}
      viewBox="0 0 14 14"
      className={cn(className, "-rotate-90", progressTone[progress.state])}
    >
      <circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" strokeWidth="2.5" opacity="0.25" />
      <circle
        cx="7"
        cy="7"
        r="5"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeDasharray={`${(circumference * value) / 100} ${circumference}`}
      />
    </svg>
  );
}

/**
 * The one status glyph after a tab's title (in the icon-only column, at the
 * tab's top right corner): a pulsing question for a sign-in question, a red
 * cross for a failed command, a spinner (or progress ring) while one runs, a
 * green check once it succeeded, or the dot for new output.
 */
export function TabStatusIndicator({ status, compact }: { status: TabCommandStatus | null; compact: boolean }) {
  if (!status) return null;
  const icon = cn("shrink-0", compact ? "absolute top-0.5 right-0.5 size-2.5" : "size-3");
  switch (status.kind) {
    case "newOutput":
      return <span aria-hidden data-unread-output data-tab-status="newOutput" className={cn(
        "bg-primary size-1.5 shrink-0 rounded-full",
        compact && "absolute top-1 right-1",
      )} />;
    case "needsInput":
      return <MessageCircleQuestion aria-hidden data-tab-status="needsInput" className={cn(icon, "text-primary motion-safe:animate-pulse")} />;
    case "failed":
      return <CircleX aria-hidden data-tab-status="failed" className={cn(icon, "text-destructive")} />;
    case "succeeded":
      return <CircleCheck aria-hidden data-tab-status="succeeded" className={cn(icon, "text-success")} />;
    case "progress":
      return <ProgressRing kind="progress" progress={status.progress} className={icon} />;
    case "running":
      return status.progress
        ? <ProgressRing kind="running" progress={status.progress} className={icon} />
        : <LoaderCircle aria-hidden data-tab-status="running" className={cn(icon, "text-primary motion-safe:animate-spin")} />;
  }
}
