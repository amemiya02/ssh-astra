import { invoke } from "@tauri-apps/api/core";

export interface AgentActivity {
  timestamp: number;
  tool: "list_terminals" | "read_terminal" | "list_directory" | "read_file" | "request_command_review" | "write_file" | "unknown";
  host?: string;
  path?: string;
  outcome: "allowed" | "denied" | "timedOut" | "failed" | "unconfirmed" | "protected";
  /** The backup of the file a write replaced, kept on its Host. */
  backup?: AgentWriteBackup;
}

export interface AgentWriteBackup {
  hostId: string;
  id: string;
}

interface ActivityCursor {
  day: number;
  segment: number;
}

export interface AgentActivityPage {
  records: AgentActivity[];
  nextBefore?: ActivityCursor;
}

export const listAgentActivity = (before?: ActivityCursor) =>
  invoke<AgentActivityPage>("agent_activity_list", { before });
export const clearAgentActivity = () => invoke<void>("agent_activity_clear");
/** Puts back the file an agent write replaced; resolves with its path. */
export const restoreAgentBackup = ({ hostId, id }: AgentWriteBackup) =>
  invoke<string>("agent_backup_restore", { hostId, backupId: id });
