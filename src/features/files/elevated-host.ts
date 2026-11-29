import { createContext, useContext } from "react";

/**
 * The Host name while the File panel around it runs with Elevated file access (ADR 0005), so its
 * confirmations say so; `null` otherwise.
 */
export const ElevatedHostContext = createContext<string | null>(null);

export function useElevatedHost(): string | null {
  return useContext(ElevatedHostContext);
}
