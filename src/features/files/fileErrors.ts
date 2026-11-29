import type { TFunction } from "i18next";
import type { CommandError } from "@/lib/ipc/connect";

/** What went wrong, for the panel. */
export function errorText(
  t: TFunction,
  error: CommandError,
  hostName: string,
): string {
  const path = String(error.details?.path ?? "");
  switch (error.kind) {
    case "notConnected":
      return t("files.errors.notConnected", { host: hostName });
    case "notFound":
      return t("files.errors.notFound", { path });
    case "permissionDenied":
      return t("files.errors.permissionDenied", { path });
    case "notADirectory":
      return t("files.errors.notADirectory", { path });
    case "timedOut":
      return t("files.errors.timedOut");
    case "undefinedVariable":
      return t("files.errors.undefinedVariable", { name: String(error.details?.name ?? ""), host: hostName });
    case "commandTimedOut":
      return t("files.operationErrors.commandTimedOut");
    case "environmentUnavailable":
      return t("files.errors.environmentUnavailable", { host: hostName, message: error.message });
    case "sftpUnavailable":
      return t("files.errors.sftpUnavailable", { host: hostName });
    case "toolMissing":
      return t("files.operationErrors.toolMissing", { tool: String(error.details?.tool ?? "") });
    case "sudoUnavailable":
    case "sftpServerNotFound":
    case "sudoPasswordIncorrect":
    case "sudoRefused":
    case "sudoTimedOut":
      return t(`files.elevated.errors.${error.kind}`, { host: hostName });
    case "cancelled":
      return t("files.elevated.errors.cancelled");
    default:
      return t("files.errors.other", { message: error.message });
  }
}

/** Why a file operation failed, for the control that submitted it. */
export function operationErrorText(t: TFunction, error: CommandError): string {
  const path = String(error.details?.path ?? "");
  switch (error.kind) {
    case "notFound":
      return t("files.operationErrors.notFound", { path });
    case "permissionDenied":
      return t("files.operationErrors.permissionDenied", { path });
    case "notADirectory":
      return t("files.errors.notADirectory", { path });
    case "ownershipUnavailable":
      return t("files.operationErrors.ownershipUnavailable", { path });
    case "invalidName":
      return t("sftp.invalidName");
    case "alreadyExists":
      return t("files.operationErrors.alreadyExists", { path });
    case "archiveToolMissing":
      return t("files.operationErrors.archiveToolMissing", { tool: String(error.details?.tool ?? "") });
    case "toolMissing":
      return t("files.operationErrors.toolMissing", { tool: String(error.details?.tool ?? "") });
    case "archiveUnsupported":
      return t("files.operationErrors.archiveUnsupported", { path });
    case "archiveNotAFile":
      return t("files.operationErrors.archiveNotAFile");
    case "archiveUnavailable":
      return t("files.operationErrors.archiveUnavailable");
    case "archiveIncomplete":
      return t("files.operationErrors.archiveIncomplete", { path, message: error.message });
    case "archiveFailed":
      return t("files.operationErrors.archiveFailed", { message: error.message });
    case "commandTimedOut":
      return t("files.operationErrors.commandTimedOut");
    case "moveIntoSelf":
      return t("files.operationErrors.moveIntoSelf");
    case "copyIntoItself":
      return t("files.operationErrors.copyIntoItself");
    case "unsupported":
      return t("files.operationErrors.unsupported");
    case "notConnected":
    case "notOpen":
      return t("files.operationErrors.notOpen");
    case "timedOut":
      return t("files.errors.timedOut");
    default:
      return t("files.operationErrors.other", { message: error.message });
  }
}
