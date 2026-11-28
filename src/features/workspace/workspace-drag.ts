import type { Active, DragMoveEvent, Over } from "@dnd-kit/core";
import type { PaneDragSource } from "./tabs";

/** What a tab or a pane's drag handle carries (dnd-kit `data`), and what a tab or a pane takes drops as. */
export type WorkspaceDragData = PaneDragSource;

export function dragData(item: Active | Over | null): WorkspaceDragData | undefined {
  return item?.data.current as WorkspaceDragData | undefined;
}

/** Where the pointer is now. */
export function dragPointer(event: DragMoveEvent): { x: number; y: number } {
  const start = event.activatorEvent as PointerEvent;
  return { x: start.clientX + event.delta.x, y: start.clientY + event.delta.y };
}
