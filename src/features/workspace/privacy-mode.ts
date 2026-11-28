import { defineSection, getSetting, setSetting } from "@/lib/storage";

export const privacyModeSetting = defineSection("privacyMode", false, (raw) => raw === true);

export function togglePrivacyMode(): void {
  setSetting(privacyModeSetting, !getSetting(privacyModeSetting));
}

export function workspaceHostName(
  host: { name: string; temporary?: boolean },
  t: (key: "quickConnect.temporaryHost") => string,
  privacyMode: boolean,
): string {
  return privacyMode && host.temporary ? t("quickConnect.temporaryHost") : host.name;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function validIpv4(text: string): boolean {
  return text.split(".").every((part) => Number(part) <= 255);
}

function validIpv6(text: string): boolean {
  const address = text.split("%")[0]!;
  if (!/[0-9a-f]/i.test(address)) return false;
  const halves = address.split("::");
  if (halves.length > 2) return false;
  const groups = halves.flatMap((half) => half === "" ? [] : half.split(":"));
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))) return false;
  return halves.length === 2 ? groups.length < 8 : groups.length === 8;
}

/**
 * Text with each of the `known` addresses (whole names, not parts of longer ones)
 * and every IPv4 or IPv6 literal replaced by `placeholder`, for showing or copying
 * in privacy mode.
 */
export function hideAddresses(text: string, known: readonly string[], placeholder: string): string {
  const names = [...new Set(known.filter((name) => name.trim() !== ""))].sort((a, b) => b.length - a.length);
  const patterns = [
    ...(names.length > 0 ? [`(?<known>(?<![\\w.-])(?:${names.map(escapeRegExp).join("|")})(?![\\w-]|\\.\\w))`] : []),
    "(?<ipv4>(?<![\\w.])(?:\\d{1,3}\\.){3}\\d{1,3}(?!\\w|\\.\\d))",
    "(?<ipv6>(?<![\\w:.])[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}(?:%[\\w.~-]+)?(?![\\w:]))",
  ];
  return text.replace(new RegExp(patterns.join("|"), "gi"), (...args: unknown[]) => {
    const match = args[0] as string;
    const groups = args.at(-1) as Record<"known" | "ipv4" | "ipv6", string | undefined>;
    if (groups.known !== undefined) return placeholder;
    if (groups.ipv4 !== undefined) return validIpv4(match) ? placeholder : match;
    return validIpv6(match) ? placeholder : match;
  });
}
