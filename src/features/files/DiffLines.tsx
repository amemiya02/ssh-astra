import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { visibleRows } from "./fileList";
import { visibleText, type DiffRow } from "./text-diff";

/** Every row is this tall, so only the rows in view are drawn (a file may have 100,000+ lines). */
const rowHeight = 20;
const overscan = 20;

/**
 * Rows of a unified comparison: both line numbers, the sign, the text. A folded run is a button
 * when `onExpand` is given, else a label. Lines go through `visibleText`.
 */
export function DiffLines({ rows, label, onExpand, className }: {
  rows: readonly DiffRow[];
  label: string;
  onExpand?(from: number): void;
  className?: string;
}) {
  /** Width of the widest line in characters (a tab counts as four), for the horizontal scroll. */
  const { columns, digits } = useMemo(() => {
    let columns = 0;
    let highest = 0;
    for (const row of rows) {
      if (row.kind === "gap") continue;
      let tabs = 0;
      for (const char of row.text) if (char === "\t") tabs++;
      columns = Math.max(columns, row.text.length + tabs * 3);
      highest = Math.max(highest, row.kind !== "added" ? row.left : 0, row.kind !== "removed" ? row.right : 0);
    }
    return { columns, digits: String(highest).length };
  }, [rows]);
  const scroller = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(0);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const measure = () => setViewport(element.clientHeight);
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, []);
  const { start, end } = visibleRows({ scrollTop, viewport, rowHeight, count: rows.length, overscan });
  const grid = { "--diff-number": `${digits + 1}ch` } as CSSProperties;

  return (
    <div ref={scroller} role="region" aria-label={label} tabIndex={0}
      className={cn("bg-surface focus-visible:ring-ring/50 min-h-0 flex-1 overflow-auto rounded-md border font-mono text-xs outline-none focus-visible:ring-[3px] [tab-size:4]", className)}
      onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}>
      <div className="relative min-w-full" style={{ ...grid, height: rows.length * rowHeight, width: `calc(${columns + 2}ch + var(--diff-number) * 2 + 1rem)` }}>
        {rows.slice(start, end).map((row, offset) => (
          <Row key={row.kind === "gap" ? `gap${row.from}` : `${start + offset}`} row={row} top={(start + offset) * rowHeight} onExpand={onExpand} />
        ))}
      </div>
    </div>
  );
}

function Row({ row, top, onExpand }: { row: DiffRow; top: number; onExpand?(from: number): void }) {
  const { t } = useTranslation();
  const style = { top, height: rowHeight };
  if (row.kind === "gap") {
    const text = t(onExpand ? "files.compare.gap" : "files.compare.folded", { count: row.count });
    return (
      <div className="absolute inset-x-0 flex items-center" style={style}>
        {onExpand ? (
          <button type="button" onClick={() => onExpand(row.from)}
            className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring/50 h-full w-full bg-muted px-2 text-left font-sans outline-none focus-visible:ring-[3px] focus-visible:ring-inset">
            {text}
          </button>
        ) : (
          <span data-diff-gap className="text-muted-foreground flex h-full w-full items-center bg-muted px-2 font-sans">{text}</span>
        )}
      </div>
    );
  }
  const sign = row.kind === "same" ? " " : row.kind === "removed" ? "−" : "+";
  return (
    <div data-diff-line className={cn(
      "absolute inset-x-0 grid grid-cols-[var(--diff-number)_var(--diff-number)_2ch_1fr] items-center leading-5 whitespace-pre",
      row.kind === "removed" && "bg-destructive/10",
      row.kind === "added" && "bg-success/10",
    )} style={style}>
      <span className="text-muted-foreground pr-1 text-right select-none">{row.kind !== "added" ? row.left : ""}</span>
      <span className="text-muted-foreground pr-1 text-right select-none">{row.kind !== "removed" ? row.right : ""}</span>
      <span className={cn("text-center select-none", row.kind === "removed" && "text-destructive", row.kind === "added" && "text-success")}>{sign}</span>
      <span className="pr-2">{visibleText(row.text)}</span>
    </div>
  );
}
