import { useMemo } from "react";
import { parseQuickConnect, quickConnectLabel } from "@/features/connect/quick-connect";
import { hostsStore, useHosts } from "@/features/hosts/hostsStore";
import { defineSection, getSetting, setSetting, useSetting } from "@/lib/storage";

export const privacyModeSetting = defineSection("privacyMode", false, (raw) => raw === true);

export function togglePrivacyMode(): void {
  setSetting(privacyModeSetting, !getSetting(privacyModeSetting));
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

/** The eight groups of an IPv6 address (no zone), as numbers; `null` if it is not one. */
function ipv6Groups(address: string): number[] | null {
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const parts = halves.map((half) => half === "" ? [] : half.split(":"));
  if (parts.flat().some((group) => !/^[0-9a-f]{1,4}$/i.test(group))) return null;
  const [head = [], tail = []] = parts;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  return [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail].map((group) => parseInt(group, 16));
}

/** A 32-bit FNV-1a hash finished with MurmurHash3's mixer. Not cryptographic. */
function hash32(text: string, seed: number): number {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

const ipv4Ranges = ["192.0.2", "198.51.100", "203.0.113"];
/** RFC 2606 names, kept as they are. */
const reservedName = /(^|\.)(localhost|test|example|invalid)$|(^|\.)example\.(com|net|org)$/;

/**
 * The stand-in privacy mode shows for one address: another address of the same family from the
 * ranges reserved for documentation (IPv4 192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24; IPv6
 * 2001:db8::/32; names under example.com), so it can never be someone's machine. The same address
 * and `salt` always give the same stand-in, however it is written (case, brackets, a trailing dot,
 * a shortened IPv6 address). Loopback, unspecified and documentation addresses are kept, which also
 * makes running text through `hideAddresses` twice change nothing.
 */
export function fakeAddress(address: string, salt: string): string {
  const written = address.trim();
  const bare = written.startsWith("[") && written.endsWith("]") ? written.slice(1, -1) : written;
  const key = (normal: string) => `${salt}\u0000${normal}`;

  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(bare) && validIpv4(bare)) {
    const octets = bare.split(".").map(Number);
    const normal = octets.join(".");
    if (octets[0] === 127 || normal === "0.0.0.0" || ipv4Ranges.some((range) => normal.startsWith(`${range}.`))) return written;
    const h = hash32(key(normal), 4);
    return `${ipv4Ranges[h % ipv4Ranges.length]}.${1 + (Math.floor(h / ipv4Ranges.length) % 254)}`;
  }

  if (bare.includes(":")) {
    const [ip, zone] = bare.split("%") as [string, string | undefined];
    const groups = ipv6Groups(ip);
    if (groups) {
      const zeros = groups.slice(0, 7).every((group) => group === 0);
      if ((zeros && groups[7]! <= 1) || (groups[0] === 0x2001 && groups[1] === 0x0db8)) return written;
    }
    const normal = groups ? groups.map((group) => group.toString(16)).join(":") : ip.toLowerCase();
    const fake = [0, 1, 2, 3, 4, 5].map((i) => (hash32(key(normal), 6 + i) & 0xffff).toString(16));
    return `2001:db8:${fake.join(":")}${zone === undefined ? "" : `%${zone}`}`;
  }

  const normal = bare.toLowerCase().replace(/\.$/, "");
  if (reservedName.test(normal)) return written;
  return `host-${(hash32(key(normal), 1) & 0xffffff).toString(16).padStart(6, "0")}.example.com`;
}

let cached: { names: string; pattern: RegExp } | undefined;

function addressPattern(known: readonly string[]): RegExp {
  // A single-label name ("nas", "lab") is left to address fields: as a word in text it is more
  // often an ordinary word, such as a Host's own name, and it means nothing off its network.
  const names = [...new Set(known.map((name) => name.trim()).filter((name) => /[.:]/.test(name)))].sort((a, b) => b.length - a.length);
  const key = names.join("\n");
  if (cached?.names !== key) {
    const patterns = [
      ...(names.length > 0 ? [`(?<known>(?<![\\w.-])(?:${names.map(escapeRegExp).join("|")})(?![\\w-]|\\.\\w))`] : []),
      "(?<ipv4>(?<![\\w.])(?:\\d{1,3}\\.){3}\\d{1,3}(?!\\w|\\.\\d))",
      "(?<ipv6>(?<![\\w:.])[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}(?:%[\\w.~-]+)?(?![\\w:]))",
    ];
    cached = { names: key, pattern: new RegExp(patterns.join("|"), "gi") };
  }
  return cached.pattern;
}

/**
 * Text with each of the `known` addresses (whole names, not parts of longer ones; single-label
 * names excepted) and every IPv4 or IPv6 literal replaced by its `fakeAddress`, for showing in
 * privacy mode. Every surface that
 * shows an address goes through this; `usePrivacy` and `privateText` call it with this run's salt.
 */
export function hideAddresses(text: string, known: readonly string[], salt: string): string {
  return text.replace(addressPattern(known), (...args: unknown[]) => {
    const match = args[0] as string;
    const groups = args.at(-1) as Record<"known" | "ipv4" | "ipv6", string | undefined>;
    if (groups.known !== undefined) return fakeAddress(match, salt);
    if (groups.ipv4 !== undefined) return validIpv4(match) ? fakeAddress(match, salt) : match;
    return validIpv6(match) ? fakeAddress(match, salt) : match;
  });
}

/**
 * This run's salt: random, shared by every Window (the core makes it, `privacy_salt`), kept in
 * memory only. Outside the app (tests, a plain browser) each page makes its own.
 */
let salt = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");

export async function startPrivacySalt(load: () => Promise<string>): Promise<void> {
  salt = await load();
}

/** Saved Hosts' addresses plus `extra`: the names `hideAddresses` looks for besides IP literals. */
function knownAddresses(hosts: readonly { address: string }[], extra: readonly string[]): string[] {
  return [...hosts.map((host) => host.address), ...extra];
}

/** `text` as privacy mode shows it, with this run's stand-ins; unchanged with privacy mode off. */
export function privateText(text: string, privacyMode: boolean, extra: readonly string[] = []): string {
  return privacyMode ? hideAddresses(text, knownAddresses(hostsStore.getState().tree.hosts, extra), salt) : text;
}

/** One address as privacy mode shows it. */
export function privateAddress(address: string, privacyMode: boolean): string {
  return privacyMode ? fakeAddress(address, salt) : address;
}

/**
 * `user@address:port` (port only when not 22) as Host rows, cards and the status bar show it.
 * Privacy mode leaves the user out and shows the address's stand-in.
 */
export function privateTarget(target: { user?: string; address: string; port: number }, privacyMode: boolean): string {
  return privacyMode ? quickConnectLabel({ address: fakeAddress(target.address, salt), port: target.port }) : quickConnectLabel(target);
}

/**
 * The name to show for a Host. In privacy mode an address in it shows its stand-in, and a
 * Temporary Host, named `user@address`, shows `privateTarget`.
 */
export function workspaceHostName(host: { name: string; address?: string; temporary?: boolean }, privacyMode: boolean): string {
  if (!privacyMode) return host.name;
  const target = host.temporary ? parseQuickConnect(host.name) : undefined;
  if (target) return privateTarget(target, true);
  return privateText(host.name, true, host.address === undefined ? [] : [host.address]);
}

/** Privacy mode and this run's stand-ins, for components; `text` also knows every saved Host's address. */
export function usePrivacy() {
  const [privacyMode] = useSetting(privacyModeSetting);
  const hosts = useHosts((state) => state.tree.hosts);
  return useMemo(() => {
    const known = knownAddresses(hosts, []);
    return {
      privacyMode,
      address: (address: string) => privateAddress(address, privacyMode),
      target: (target: { user?: string; address: string; port: number }) => privateTarget(target, privacyMode),
      text: (text: string, extra: readonly string[] = []) => privacyMode ? hideAddresses(text, [...known, ...extra], salt) : text,
      hostName: (host: { name: string; address?: string; temporary?: boolean }) => workspaceHostName(host, privacyMode),
    };
  }, [privacyMode, hosts]);
}
