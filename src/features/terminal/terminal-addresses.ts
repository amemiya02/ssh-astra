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

function isHexDigit(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function isStrictIpv4From(text: string, from: number): boolean {
  let octets = 0;
  let value = 0;
  let digits = 0;
  for (let i = from; i <= text.length; i++) {
    const c = i < text.length ? text.charCodeAt(i) : 46;
    if (c >= 48 && c <= 57) {
      if (digits > 0 && value === 0) return false;
      value = value * 10 + (c - 48);
      if (value > 255) return false;
      digits++;
    } else if (c === 46) {
      if (digits === 0) return false;
      octets++;
      value = 0;
      digits = 0;
    } else {
      return false;
    }
  }
  return octets === 4;
}

/** Zero-exception RFC 4291 IPv6 validator (replaces throwing `new URL(...)`). */
function isIpv6(text: string): boolean {
  const len = text.length;
  // `::` alone is far more often syntax (`foo :: Int`) than the unspecified address.
  if (len < 3 || len > 39 || text === "::") return false;
  let colons = 0;
  let groups = 0;
  let compressed = false;
  let i = 0;
  if (text.charCodeAt(0) === 58) {
    if (text.charCodeAt(1) !== 58) return false;
    compressed = true;
    colons = 2;
    i = 2;
  }
  while (i < len) {
    const gStart = i;
    while (i < len && isHexDigit(text.charCodeAt(i))) i++;
    const gLen = i - gStart;
    if (i < len && text.charCodeAt(i) === 46) {
      if (!isStrictIpv4From(text, gStart)) return false;
      groups += 2;
      break;
    }
    if (gLen === 0 || gLen > 4) return false;
    groups++;
    if (i === len) break;
    if (text.charCodeAt(i) !== 58) return false;
    colons++;
    i++;
    if (i < len && text.charCodeAt(i) === 58) {
      if (compressed) return false;
      compressed = true;
      colons++;
      i++;
    } else if (i === len) {
      return false;
    }
  }
  if (colons < 2) return false;
  return compressed ? groups < 8 : groups === 8;
}

function connectableIpv4(address: string): boolean {
  const first = parseInt(address, 10);
  return address !== "0.0.0.0" && address !== "255.255.255.255" && (first < 224 || first > 239);
}

/**
 * The IPv4 and IPv6 addresses in `text`, in order. An IPv6 address ends at a
 * zone (`%eth0`) or a bracket; times and MAC addresses are not addresses.
 */
export function findIpAddresses(text: string): FoundAddress[] {
  const found: FoundAddress[] = [];
  if (text.includes(":")) {
    ipv6Candidate.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ipv6Candidate.exec(text)) !== null) {
      let address = match[0];
      let end = address.length;
      while (end > 0 && address.charCodeAt(end - 1) === 46) end--;
      if (end !== address.length) address = address.slice(0, end);
      if (!isIpv6(address)) continue;
      const c0 = address.charCodeAt(0);
      const c1 = address.charCodeAt(1);
      const multicast = (c0 === 102 || c0 === 70) && (c1 === 102 || c1 === 70);
      found.push({ address, start: match.index, end: match.index + address.length, connectable: !multicast });
    }
  }
  if (text.includes(".")) {
    const v6Count = found.length;
    let v6Index = 0;
    ipv4.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ipv4.exec(text)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      // The IPv4 tail of `::ffff:192.0.2.1` belongs to its IPv6 address.
      while (v6Index < v6Count && found[v6Index]!.end <= start) v6Index++;
      if (v6Index < v6Count && start < found[v6Index]!.end && end > found[v6Index]!.start) continue;
      found.push({ address: match[0], start, end, connectable: connectableIpv4(match[0]) });
    }
  }
  return found.length > 1 ? found.sort((a, b) => a.start - b.start) : found;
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
