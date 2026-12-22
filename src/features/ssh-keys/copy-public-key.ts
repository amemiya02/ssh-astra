import { showToast } from "@/features/toasts/toastStore";
import { writeClipboardText } from "@/lib/ipc/system";

export async function copyPublicKey(publicKey: string): Promise<void> {
  try {
    await writeClipboardText(publicKey);
    showToast((t) => t("sshKeys.copied"));
  } catch {
    showToast((t) => t("sshKeys.copyFailed"), "error");
  }
}
