import { createContext } from "react";
import type { SplitOrientation } from "@/features/workspace/tabs";
import type { Host, HostId, QuickConnectTarget } from "@/lib/ipc/hosts";

export const TerminalPaneMenuContext = createContext<{
  hostId?: HostId;
  /** The remote Terminal's Host, for Snippet context variables. */
  host?: Pick<Host, "address" | "user">;
  split?(orientation: SplitOrientation): void;
  /** Opens a Terminal on a Temporary Host, e.g. for an IP address in the output. */
  quickConnect?(target: QuickConnectTarget): void;
} | undefined>(undefined);
