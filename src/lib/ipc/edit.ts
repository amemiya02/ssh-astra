import { Channel, invoke } from "@tauri-apps/api/core";
import { connectPromptChannel, type ConnectPrompt, type PromptAnswer } from "./connect";
import type { FsId } from "./files";
import type { HostId } from "./hosts";

/** Mirrors `sshastra_core::edit::EditId`: one remote file open in the user's editor. */
export type EditId = number;

/** Mirrors `sshastra_core::edit::EditEvent`: what happened to a save. */
type EditUploadEvent =
  | { state: "uploading" }
  | { state: "uploaded" }
  /**
   * `kind`: the failure as an error kind (`permissionDenied` offers Save with sudo); `output`:
   * visudo's, for `sudoersInvalid`.
   */
  | { state: "uploadFailed"; reason: string; kind?: string; output?: string }
  | { state: "conflict"; conflictId: number; reason?: string };

export type EditEvent = EditUploadEvent | { state: "applicationFallback" };

interface OpenedEdit {
  id: EditId;
  applicationFallback: boolean;
}

/** The largest file opened for editing (`sshastra_core::edit::MAX_EDIT_SIZE`); bigger ones are downloaded instead. */
export const maxEditSize = 10 * 1024 * 1024;

/**
 * Downloads a remote file to a temp file and opens it in `application` (an absolute path; null or
 * absent: the system default; a failing one falls back to it with `applicationFallback`); each
 * save there is uploaded again, reported to `onEvent`. Uses the Host's live Connection. Opening a
 * file that is already open shows it again and resolves to the same id. Rejects with `notFound`,
 * `permissionDenied`, `notConnected`, `notAFile`, `tooLarge` (over `maxEditSize`), `binary` (a NUL
 * byte near the start; pass `allowBinary` once the user agrees), `openFailed` (no application for
 * it), `io` or `protocol`. `elevatedFs`: the elevated File panel session it is opened from (ADR
 * 0005); the edit reads and uploads through it only, apart from an ordinary edit of the path.
 */
export async function openRemoteEdit(
  hostId: HostId,
  path: string,
  onEvent: (event: EditEvent) => void,
  { allowBinary = false, application = null, elevatedFs = null }:
    { allowBinary?: boolean; application?: string | null; elevatedFs?: FsId | null } = {},
): Promise<EditId> {
  return openEdit("edit_open", { hostId, path, allowBinary, application, elevatedFs }, onEvent);
}

/** Opens the remote revision as a separate edit in `application`, leaving the original local copy in place. */
export function openRemoteEditConflictCopy(
  id: EditId,
  conflictId: number,
  onEvent: (event: EditEvent) => void,
  application: string | null = null,
): Promise<EditId> {
  return openEdit("edit_open_conflict_copy", { id, conflictId, application }, onEvent);
}

async function openEdit(
  command: "edit_open" | "edit_open_conflict_copy",
  args: ({ hostId: HostId; path: string; allowBinary: boolean; elevatedFs: FsId | null } | { id: EditId; conflictId: number })
    & { application: string | null },
  onEvent: (event: EditEvent) => void,
): Promise<EditId> {
  const { id, applicationFallback } = await invoke<OpenedEdit>(command, {
    ...args, onEvent: new Channel<EditUploadEvent>(onEvent),
  });
  if (applicationFallback) onEvent({ state: "applicationFallback" });
  return id;
}

/** Uploads the latest local save after the user explicitly approves the conflict. */
export function overwriteRemoteEdit(id: EditId, conflictId: number): Promise<void> {
  return invoke("edit_overwrite", { id, conflictId });
}

/** Uploads the temp file again now, e.g. after `uploadFailed`. */
export function retryRemoteEdit(id: EditId): Promise<void> {
  return invoke("edit_retry", { id });
}

/**
 * "Save with sudo" (ADR 0005): uploads the temp file once through a one-off Elevated file access
 * session, `ask` answering sudo's password question (`sudoPassword`, never saved). A sudoers file
 * passes `visudo` first. The edit's events report the upload. Rejects as `openElevatedFiles` does
 * (`cancelled` leaves the edit as it was), with `sudoersInvalid` (`details.output`) or the upload's
 * error.
 */
export function saveRemoteEditWithSudo(id: EditId, ask: (prompt: ConnectPrompt) => Promise<PromptAnswer>): Promise<void> {
  return invoke("edit_save_elevated", { id, onPrompt: connectPromptChannel(ask) });
}

/** Stops uploading and deletes the temp file. */
export function closeRemoteEdit(id: EditId): Promise<void> {
  return invoke("edit_close", { id });
}
