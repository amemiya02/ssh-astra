import { createContext } from "react";
import type { SplitOrientation } from "@/features/workspace/tabs";
import type { HostId, QuickConnectTarget } from "@/lib/ipc/hosts";

export const TerminalPaneMenuContext = createContext<{
  hostId?: HostId;
  split?(orientation: SplitOrientation): void;
  /** Opens a Terminal on a Temporary Host, e.g. for an IP address in the output. */
  quickConnect?(target: QuickConnectTarget): void;
} | undefined>(undefined);
