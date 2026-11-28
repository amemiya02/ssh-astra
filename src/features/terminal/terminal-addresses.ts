/** An IP address in a line of Terminal output. */
export interface FoundAddress {
  address: string;
  /** UTF-16 offsets of the address in the line, `end` exclusive. */
  start: number;
  end: number;
  /** A single machine one can ping or connect to: not unspecified, broadcast or multicast. */
  connectable: boolean;
}

const octet = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
/** Not part of a longer word or dotted number (`v1.2.3.4`, `1.2.3.4.5`). */
const ipv4 = new RegExp(`(?<![\\w.])${octet}(?:\\.${octet}){3}(?!\\w|\\.\\d)`, "g");
/** A whole run of hex digits, colons and dots holding a colon; validated afterwards. */
const ipv6Candidate = /(?<![\w:.])[0-9a-f:.]*:[0-9a-f:.]*(?![\w:.])/gi;

function isIpv6(text: string): boolean {
  // `::` alone is far more often syntax (`foo :: Int`) than the unspecified address.
  if (text === "::" || text.split(":").length < 3) return false;
  try {
    return new URL(`http://[${text}]/`).hostname.startsWith("[");
  } catch {
    return false;
  }
}

function connectableIpv4(address: string): boolean {
  const first = Number(address.split(".")[0]);
  return address !== "0.0.0.0" && address !== "255.255.255.255" && (first < 224 || first > 239);
}

/**
 * The IPv4 and IPv6 addresses in `text`, in order. An IPv6 address ends at a
 * zone (`%eth0`) or a bracket; times and MAC addresses are not addresses.
 */
export function findIpAddresses(text: string): FoundAddress[] {
  const found: FoundAddress[] = [];
  for (const match of text.matchAll(ipv6Candidate)) {
    const address = match[0].replace(/\.+$/, "");
    if (!isIpv6(address)) continue;
    found.push({ address, start: match.index, end: match.index + address.length, connectable: !/^ff/i.test(address) });
  }
  for (const match of text.matchAll(ipv4)) {
    const start = match.index;
    const end = start + match[0].length;
    // The IPv4 tail of `::ffff:192.0.2.1` belongs to its IPv6 address.
    if (found.some((other) => start < other.end && end > other.start)) continue;
    found.push({ address: match[0], start, end, connectable: connectableIpv4(match[0]) });
  }
  return found.sort((a, b) => a.start - b.start);
}

/** The command typed at the prompt to ping `address` (validated, so it needs no quoting). */
export function pingCommand(address: string): string {
  return `ping ${address}`;
}

/** A Unix timestamp and the unit it was written in. */
export interface UnixTimestamp {
  date: Date;
  unit: "seconds" | "milliseconds";
}

/**
 * Reads selected text that is exactly one Unix timestamp: ten digits of
 * seconds (with an optional fraction) or thirteen of milliseconds, which
 * covers 2001 to 2286. Other numbers are left alone.
 */
export function unixTimestamp(text: string): UnixTimestamp | undefined {
  const trimmed = text.trim();
  const seconds = /^([1-9]\d{9})(?:\.(\d{1,9}))?$/.exec(trimmed);
  if (seconds) {
    const fraction = seconds[2] ? Math.round(Number(`0.${seconds[2]}`) * 1000) : 0;
    return { date: new Date(Number(seconds[1]) * 1000 + fraction), unit: "seconds" };
  }
  if (/^[1-9]\d{12}$/.test(trimmed)) return { date: new Date(Number(trimmed)), unit: "milliseconds" };
}

/** A timestamp as local date and time in `locale`, and as UTC (`2023-11-14 22:13:20.123`); milliseconds only when it has them. */
export function timestampTexts({ date, unit }: UnixTimestamp, locale: string): { local: string; utc: string } {
  const millis = unit === "milliseconds" || date.getUTCMilliseconds() !== 0;
  const local = new Intl.DateTimeFormat(locale, {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
    ...(millis && { fractionalSecondDigits: 3 }), timeZoneName: "short",
  }).format(date);
  const iso = date.toISOString();
  return { local, utc: `${iso.slice(0, 10)} ${iso.slice(11, millis ? 23 : 19)}` };
}
