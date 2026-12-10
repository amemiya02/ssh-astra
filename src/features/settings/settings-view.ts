import { createContext, useContext } from "react";
import type { SettingRowDefinition } from "./setting-rows";

export const SettingsViewContext = createContext<{
  visibleRows: ReadonlySet<SettingRowDefinition>;
  searching: boolean;
} | null>(null);

export function useSettingRowVisible(row: SettingRowDefinition): boolean {
  return useContext(SettingsViewContext)?.visibleRows.has(row) ?? true;
}

export const settingsSelectClass =
  "h-8 min-w-0 rounded-md border border-input bg-surface px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** Keeps a hand-edited numeric value visible in a preset list, sorted ascending. */
export function withCurrentChoice(presets: readonly number[], current: number): number[] {
  return presets.includes(current) ? [...presets] : [...presets, current].sort((a, b) => a - b);
}
