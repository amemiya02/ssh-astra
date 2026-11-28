import { useCallback } from "react";
import { layoutSetting } from "@/features/shell/shell-layout";
import { getSetting, setSetting, useSetting } from "@/lib/storage";
import type { SnippetBarLayout } from "./snippet-bar";

/** Changes this Window's Snippet bar, saved with its layout. */
export function updateSnippetBar(change: (bar: SnippetBarLayout) => SnippetBarLayout) {
  // Read the latest value at call time, like the rest of the layout.
  const layout = getSetting(layoutSetting);
  setSetting(layoutSetting, { ...layout, snippetBar: change(layout.snippetBar) });
}

export function useSnippetBar() {
  const [layout] = useSetting(layoutSetting);
  const setShown = useCallback((shown: boolean) => updateSnippetBar((bar) => ({ ...bar, shown })), []);
  return { bar: layout.snippetBar, setShown };
}
