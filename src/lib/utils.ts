import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** No-op subscribe function for conditional `useSyncExternalStore` calls. */
export const noopSubscribe = (): (() => void) => () => {};

/** Minimal synchronous listener registry shared by store/pane registries. */
export function createListeners() {
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    notify(): void {
      for (const listener of listeners) listener();
    },
  };
}

/** Escapes all RegExp metacharacters (`u`-mode safe). */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Runtime check for non-null plain objects (excluding arrays). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Shallow copy of `record` without `key`. */
export function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const copy = { ...record };
  delete copy[key];
  return copy;
}

/** Two-digit zero-padded integer (`00`..`99`). */
export function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Unsubscribes a pending Tauri `listen()` promise without surfacing rejections. */
export function unlistenLater(subscription: Promise<() => void>): () => void {
  return () => { void subscription.then((unlisten) => unlisten(), () => undefined); };
}
