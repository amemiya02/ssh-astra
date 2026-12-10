import { useMemo, useSyncExternalStore } from "react";
import { parseQuickConnect, quickConnectLabel } from "@/features/connect/quick-connect";
import { hostsStore, useHosts } from "@/features/hosts/hostsStore";
import { defineSection, getSetting, setSetting, useSetting } from "@/lib/storage";
import { escapeRegExp } from "@/lib/utils";

export const privacyModeSetting = defineSection("privacyMode", false, (raw) => raw === true);

export function togglePrivacyMode(): void {
  setSetting(privacyModeSetting, !getSetting(privacyModeSetting));
}

function validIpv4(text: string): boolean {
  let octets = 0;
  let value = 0;
  let digits = 0;
  for (let i = 0; i <= text.length; i++) {
    const c = i < text.length ? text.charCodeAt(i) : 46;
    if (c >= 48 && c <= 57) {
      value = value * 10 + (c - 48);
      if (value > 255) return false;
      digits++;
    } else if (c === 46) {
      if (digits === 0 || digits > 3) return false;
      octets++;
      value = 0;
      digits = 0;
    } else {
      return false;
    }
  }
  return octets === 4;
}

/** Parses IPv6 (optionally with embedded IPv4 tail like `::ffff:192.168.1.5`) into 8 16-bit groups, or `null`. */
function ipv6Groups(address: string): number[] | null {
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const parseHalf = (half: string, allowIpv4Tail: boolean): number[] | null => {
    if (half === "") return [];
    const tokens = half.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (allowIpv4Tail && i === tokens.length - 1 && tok.includes(".")) {
        if (!validIpv4(tok)) return null;
        const [a, b, c, d] = tok.split(".").map(Number) as [number, number, number, number];
        out.push((a << 8) | b, (c << 8) | d);
      } else if (/^[0-9a-f]{1,4}$/i.test(tok)) {
        out.push(parseInt(tok, 16));
      } else {
        return null;
      }
    }
    return out;
  };
  const head = parseHalf(halves[0]!, halves.length === 1);
  if (!head) return null;
  const tail = halves.length === 2 ? parseHalf(halves[1]!, true) : [];
  if (!tail) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = new Array<number>(8);
  for (let i = 0; i < head.length; i++) groups[i] = head[i]!;
  for (let i = 0; i < missing; i++) groups[head.length + i] = 0;
  for (let i = 0; i < tail.length; i++) groups[head.length + missing + i] = tail[i]!;
  return groups;
}

function validIpv6(text: string): boolean {
  const pct = text.indexOf("%");
  const address = pct === -1 ? text : text.slice(0, pct);
  if (address === "::" || !/[0-9a-f]/i.test(address)) return false;
  return ipv6Groups(address) !== null;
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

const fakeCache = new Map<string, string>();
const MAX_FAKE_CACHE = 4096;

/**
 * The stand-in privacy mode shows for one address: another address of the same family from the
 * ranges reserved for documentation (IPv4 192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24; IPv6
 * 2001:db8::/32; names under example.com), so it can never be someone's machine. The same address
 * and `salt` always give the same stand-in, however it is written (case, brackets, a trailing dot,
 * a shortened IPv6 address). Loopback, unspecified and documentation addresses are kept, which also
 * makes running text through `hideAddresses` twice change nothing.
 */
export function fakeAddress(address: string, salt: string): string {
  const cacheKey = `${salt}\u0000${address}`;
  const hit = fakeCache.get(cacheKey);
  if (hit !== undefined) return hit;

  const result = computeFakeAddress(address, salt);
  if (fakeCache.size >= MAX_FAKE_CACHE) fakeCache.clear();
  fakeCache.set(cacheKey, result);
  return result;
}

function computeFakeAddress(address: string, salt: string): string {
  const written = address.trim();
  const bare = written.startsWith("[") && written.endsWith("]") ? written.slice(1, -1) : written;
  const key = (normal: string) => `${salt}\u0000${normal}`;

  if (bare.includes(".") && !bare.includes(":") && validIpv4(bare)) {
    const octets = bare.split(".").map(Number);
    const normal = octets.join(".");
    if (octets[0] === 127 || normal === "0.0.0.0" || ipv4Ranges.some((range) => normal.startsWith(`${range}.`))) return written;
    const h = hash32(key(normal), 4);
    return `${ipv4Ranges[h % ipv4Ranges.length]}.${1 + (Math.floor(h / ipv4Ranges.length) % 254)}`;
  }

  if (bare.includes(":")) {
    const pct = bare.indexOf("%");
    const ip = pct === -1 ? bare : bare.slice(0, pct);
    const zone = pct === -1 ? undefined : bare.slice(pct + 1);
    const fakeZone =
      zone === undefined ? "" : `%if${(hash32(key(zone.toLowerCase()), 9) % 99) + 1}`;
    const groups = ipv6Groups(ip);
    if (groups) {
      let zeros = true;
      for (let i = 0; i < 7; i++) {
        if (groups[i] !== 0) { zeros = false; break; }
      }
      if ((zeros && groups[7]! <= 1) || (groups[0] === 0x2001 && groups[1] === 0x0db8)) return written;
      const normal = groups.map((group) => group.toString(16)).join(":");
      const fake = [0, 1, 2, 3, 4, 5].map((i) => (hash32(key(normal), 6 + i) & 0xffff).toString(16));
      return `2001:db8:${fake.join(":")}${fakeZone}`;
    }
    // `host:port` (not an IPv6 literal) — mask the host portion while preserving `:port`.
    const colon = bare.lastIndexOf(":");
    if (colon > 0 && /^\d+$/.test(bare.slice(colon + 1))) {
      return `${computeFakeAddress(bare.slice(0, colon), salt)}:${bare.slice(colon + 1)}`;
    }
    const normal = ip.toLowerCase();
    const fake = [0, 1, 2, 3, 4, 5].map((i) => (hash32(key(normal), 6 + i) & 0xffff).toString(16));
    return `2001:db8:${fake.join(":")}${fakeZone}`;
  }

  const normal = bare.toLowerCase().replace(/\.$/, "");
  if (reservedName.test(normal)) return written;
  return `host-${(hash32(key(normal), 1) & 0xffffff).toString(16).padStart(6, "0")}.example.com`;
}

interface CompiledKnown {
  exact: Set<string>;
  fallback: RegExp | null;
}

const knownIndexCache = new WeakMap<readonly string[], CompiledKnown>();
const SIMPLE_HOST_RE = /^[a-z0-9._:-]+$/i;
const TOKEN_OR_IP =
  /(?:[0-9a-f]{0,4}:){2,7}(?:(?:\d{1,3}\.){3}\d{1,3}|[0-9a-f]{0,4})(?:%[\w.~-]+)?|[a-z0-9][a-z0-9._-]*\.[a-z0-9._-]*[a-z0-9]/gi;

function isWordCharCode(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function compileKnown(known: readonly string[]): CompiledKnown {
  const cached = knownIndexCache.get(known);
  if (cached) return cached;

  const exact = new Set<string>();
  const special: string[] = [];
  for (let i = 0; i < known.length; i++) {
    const trimmed = known[i]!.trim();
    if (!trimmed || (!trimmed.includes(".") && !trimmed.includes(":"))) continue;
    const lower = trimmed.toLowerCase();
    if (SIMPLE_HOST_RE.test(lower) && !lower.includes(":")) {
      exact.add(lower);
    } else if (SIMPLE_HOST_RE.test(lower) && validIpv6(lower)) {
      exact.add(lower);
    } else {
      special.push(trimmed);
    }
  }
  let fallback: RegExp | null = null;
  if (special.length > 0) {
    const uniq = [...new Set(special)].sort((a, b) => b.length - a.length);
    fallback = new RegExp(`(?<![\\w.-])(?:${uniq.map(escapeRegExp).join("|")})(?![\\w-]|\\.\\w)`, "gi");
  }
  const compiled: CompiledKnown = { exact, fallback };
  knownIndexCache.set(known, compiled);
  return compiled;
}

function hideWithCompiled(text: string, compiled: CompiledKnown, salt: string, extra?: readonly string[]): string {
  let extraExact: Set<string> | null = null;
  let extraFallback: RegExp | null = null;
  if (extra && extra.length > 0) {
    const specials: string[] = [];
    for (let i = 0; i < extra.length; i++) {
      const trimmed = extra[i]!.trim();
      if (!trimmed || (!trimmed.includes(".") && !trimmed.includes(":"))) continue;
      const lower = trimmed.toLowerCase();
      if (SIMPLE_HOST_RE.test(lower) && (!lower.includes(":") || validIpv6(lower))) {
        (extraExact ??= new Set()).add(lower);
      } else {
        specials.push(trimmed);
      }
    }
    if (specials.length > 0) {
      extraFallback = new RegExp(
        `(?<![\\w.-])(?:${specials.sort((a, b) => b.length - a.length).map(escapeRegExp).join("|")})(?![\\w-]|\\.\\w)`,
        "gi",
      );
    }
  }

  let out = text.replace(TOKEN_OR_IP, (match, offset: number) => {
    const prev = offset > 0 ? text.charCodeAt(offset - 1) : 0;
    const end = offset + match.length;
    const next = end < text.length ? text.charCodeAt(end) : 0;
    const nextAfterDot = next === 46 && end + 1 < text.length ? text.charCodeAt(end + 1) : 0;

    if (match.includes(":")) {
      if (isWordCharCode(prev) || prev === 58 || prev === 46 || isWordCharCode(next) || next === 58) return match;
      return validIpv6(match) ? fakeAddress(match, salt) : match;
    }

    const lower = match.toLowerCase();
    if (
      (compiled.exact.has(lower) || extraExact?.has(lower)) &&
      !isWordCharCode(prev) && prev !== 45 && prev !== 46 &&
      !isWordCharCode(next) && next !== 45 && !isWordCharCode(nextAfterDot)
    ) {
      return fakeAddress(match, salt);
    }

    if (
      !isWordCharCode(prev) && prev !== 46 &&
      !isWordCharCode(next) && !(next === 46 && nextAfterDot >= 48 && nextAfterDot <= 57) &&
      validIpv4(match)
    ) {
      return fakeAddress(match, salt);
    }

    return match;
  });

  if (compiled.fallback) out = out.replace(compiled.fallback, (m) => fakeAddress(m, salt));
  if (extraFallback) out = out.replace(extraFallback, (m) => fakeAddress(m, salt));
  return out;
}

/**
 * Text with each of the `known` addresses (whole names, not parts of longer ones; single-label
 * names excepted) and every IPv4 or IPv6 literal replaced by its `fakeAddress`, for showing in
 * privacy mode. Every surface that
 * shows an address goes through this; `usePrivacy` and `privateText` call it with this run's salt.
 */
export function hideAddresses(text: string, known: readonly string[], salt: string): string {
  return hideWithCompiled(text, compileKnown(known), salt);
}

/**
 * This run's salt: random, shared by every Window (the core makes it, `privacy_salt`), kept in
 * memory only. Outside the app (tests, a plain browser) each page makes its own.
 */
let salt = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
const saltListeners = new Set<() => void>();

export async function startPrivacySalt(load: () => Promise<string>): Promise<void> {
  salt = await load();
  saltListeners.forEach((listener) => listener());
}

function subscribeSalt(listener: () => void): () => void {
  saltListeners.add(listener);
  return () => saltListeners.delete(listener);
}

const hostsKnownCache = new WeakMap<readonly { address: string }[], string[]>();

/** Stable cached array of saved Hosts' addresses (rebuilt only when `hosts` reference changes). */
function hostAddresses(hosts: readonly { address: string }[]): string[] {
  let list = hostsKnownCache.get(hosts);
  if (!list) {
    list = hosts.map((host) => host.address);
    hostsKnownCache.set(hosts, list);
  }
  return list;
}

/** `text` as privacy mode shows it, with this run's stand-ins; unchanged with privacy mode off. */
export function privateText(text: string, privacyMode: boolean, extra: readonly string[] = []): string {
  if (!privacyMode) return text;
  const compiled = compileKnown(hostAddresses(hostsStore.getState().tree.hosts));
  return hideWithCompiled(text, compiled, salt, extra);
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
  const currentSalt = useSyncExternalStore(subscribeSalt, () => salt);
  return useMemo(() => {
    const compiled = compileKnown(hostAddresses(hosts));
    return {
      privacyMode,
      address: (address: string) => (privacyMode ? fakeAddress(address, currentSalt) : address),
      target: (target: { user?: string; address: string; port: number }) =>
        privacyMode ? quickConnectLabel({ address: fakeAddress(target.address, currentSalt), port: target.port }) : quickConnectLabel(target),
      text: (text: string, extra: readonly string[] = []) =>
        privacyMode ? hideWithCompiled(text, compiled, currentSalt, extra) : text,
      hostName: (host: { name: string; address?: string; temporary?: boolean }) => {
        if (!privacyMode) return host.name;
        const target = host.temporary ? parseQuickConnect(host.name) : undefined;
        if (target) return quickConnectLabel({ address: fakeAddress(target.address, currentSalt), port: target.port });
        return hideWithCompiled(host.name, compiled, currentSalt, host.address === undefined ? undefined : [host.address]);
      },
    };
  }, [privacyMode, hosts, currentSalt]);
}
