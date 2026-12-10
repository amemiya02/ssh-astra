import { useCallback, useLayoutEffect, useRef, useState, type RefObject, type UIEvent } from "react";
import { visibleRows } from "@/features/files/fileList";

/** Tracks a scrollable container's viewport height and scroll position to compute visible virtual rows. */
export function useVirtualRows({
  count,
  rowHeight,
  overscan,
  headerRef,
  fallbackViewport = 0,
}: {
  count: number;
  rowHeight: number;
  overscan: number;
  headerRef?: RefObject<HTMLElement | null>;
  fallbackViewport?: number;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(0);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const measure = () =>
      setViewport(Math.max(0, element.clientHeight - (headerRef?.current?.offsetHeight ?? 0)));
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, [headerRef]);

  const { start, end } = visibleRows({
    scrollTop,
    viewport: viewport || fallbackViewport,
    rowHeight,
    count,
    overscan,
  });

  const onScroll = (event: UIEvent<HTMLDivElement>) => setScrollTop(event.currentTarget.scrollTop);
  const resetScroll = useCallback(() => {
    setScrollTop(0);
    if (scroller.current) scroller.current.scrollTop = 0;
  }, []);

  /** Scrolls row `index` into view; `"top"` aligns to top when outside, `"nearest"` scrolls minimally. */
  const scrollToRow = useCallback((index: number, align: "top" | "nearest" = "nearest") => {
    const element = scroller.current;
    if (!element || index < 0) return;
    const top = index * rowHeight;
    const height = align === "top"
      ? element.clientHeight - (headerRef?.current?.offsetHeight ?? 0)
      : viewport;
    if (align === "top") {
      if (top < element.scrollTop || top + rowHeight > element.scrollTop + height) {
        element.scrollTop = top;
      }
    } else if (top < element.scrollTop) {
      element.scrollTop = top;
    } else if (top + rowHeight > element.scrollTop + height) {
      element.scrollTop = top + rowHeight - height;
    }
  }, [headerRef, rowHeight, viewport]);

  return { scroller, start, end, viewport, onScroll, resetScroll, scrollToRow };
}
