import { useCallback, useEffect, useRef, useState } from "react";
import { readCommandError } from "@/lib/ipc/connect";

/** Loading, the loaded value, or why loading failed. */
export type Loaded<T> = { state: "loading" } | { state: "loaded"; value: T } | { state: "failed"; message: string };

/** Runs `load` on mount and on `reload()`. */
export function useLoaded<T>(load: () => Promise<T>) {
  const [loaded, setLoaded] = useState<Loaded<T>>({ state: "loading" });
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });
  const reload = useCallback(async () => {
    try {
      const value = await loadRef.current();
      setLoaded({ state: "loaded", value });
    } catch (e) {
      setLoaded({ state: "failed", message: readCommandError(e).message });
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);
  return [loaded, reload] as const;
}
