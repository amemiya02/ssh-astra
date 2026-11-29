import { quitApplication } from "@/lib/ipc/windows";
import { flushSettings } from "@/lib/storage";

/** Saves settings, then quits every Window without asking. */
export async function quitSshAstra(): Promise<void> {
  await flushSettings();
  await quitApplication();
}
