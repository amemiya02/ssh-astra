import { useCallback, useEffect, useState } from "react";
import type { TmuxTab } from "@/features/workspace/tabs";
import { tmuxViews } from "./tmux-view";

/**
 * Reports the size of the element it is the ref of, while `shown` names the tmux window whose tab
 * it shows, to that window's tmux view (`area`), which sizes tmux's client to it.
 */
export function useTmuxArea(shown: TmuxTab | undefined): (element: HTMLElement | null) => void {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const view = shown?.view;
  const window = shown?.window;
  useEffect(() => {
    if (!element || view === undefined || window === undefined || typeof ResizeObserver === "undefined") return;
    const report = () => {
      const { width, height } = element.getBoundingClientRect();
      tmuxViews.get(view)?.area(window, { width, height });
    };
    const observer = new ResizeObserver(report);
    observer.observe(element);
    report();
    return () => observer.disconnect();
  }, [element, view, window]);
  return useCallback((next: HTMLElement | null) => setElement(next), []);
}
