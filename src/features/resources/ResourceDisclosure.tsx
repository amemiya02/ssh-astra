import { ChevronRight } from "lucide-react";
import { useId, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/** An optional Resource panel section: a full-width row that opens and closes it. */
export function ResourceDisclosure({ title, expanded, onExpandedChange, children }: {
  title: string;
  expanded: boolean;
  onExpandedChange(expanded: boolean): void;
  children: ReactNode;
}) {
  const bodyId = useId();
  return (
    <section className="border-t">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={bodyId}
        className="hover:bg-accent focus-visible:ring-ring flex w-full items-center gap-1.5 px-4 py-2 text-left text-xs font-semibold outline-none focus-visible:ring-2"
        onClick={() => onExpandedChange(!expanded)}
      >
        <ChevronRight className={cn("text-muted-foreground size-4 transition-transform", expanded && "rotate-90")} aria-hidden />
        {title}
      </button>
      {expanded && <div id={bodyId} className="px-4 pb-4">{children}</div>}
    </section>
  );
}

/** A muted line standing in for a section's content. */
export function ResourceNote({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground text-xs" role="status">{children}</p>;
}
