import { operatingSystem } from "@/features/workspace/shortcuts";
import { pickOpenPath } from "@/lib/ipc/system";

/**
 * Asks for a local application with the native picker: an `.app` bundle on macOS, an `.exe` on
 * Windows, a `.desktop` entry or program elsewhere. Resolves to its path, or null when cancelled.
 */
export function pickApplication(title: string, filterName: string): Promise<string | null> {
  const platform = operatingSystem();
  const mac = platform === "mac";
  const windows = platform === "windows";
  return pickOpenPath({
    title,
    defaultPath: mac ? "/Applications" : windows ? undefined : "/usr/share/applications",
    filters: mac || windows ? [{ name: filterName, extensions: [mac ? "app" : "exe"] }] : undefined,
  });
}
