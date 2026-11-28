import { DndContext, PointerSensor, pointerWithin, useSensor, useSensors } from "@dnd-kit/core";
import type { ReactNode } from "react";

/**
 * One drag and drop context for the tab strip and the panes, so a tab can land on a pane's edge.
 * @dnd-kit (pointer events), not HTML5 drag and drop: Tauri's native file drop eats the latter on
 * Windows, and files dropped from the OS keep arriving through Tauri's own events.
 */
export function WorkspaceDragContext({ children }: { children: ReactNode }) {
  // After a 4px move, so clicks on a tab or a pane's handle still work.
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  return <DndContext sensors={sensors} collisionDetection={pointerWithin}>{children}</DndContext>;
}
