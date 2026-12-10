import { describe, expect, it } from "vitest";
import { fakeAddress, hideAddresses } from "./privacy-mode";

const salt = "0123456789abcdef0123456789abcdef";
const documentationIpv4 = /^(192\.0\.2|198\.51\.100|203\.0\.113)\.(\d{1,3})$/;
const documentationIpv6 = /^2001:db8(:[0-9a-f]{1,4}){6}$/;
const documentationIpv6Zoned = /^2001:db8(:[0-9a-f]{1,4}){6}%if([1-9]\d?)$/;
const documentationName = /^host-[0-9a-f]{6}\.example\.com$/;

describe("fakeAddress", () => {
  it("turns an IPv4 address into one from a documentation range", () => {
    for (const real of ["10.0.0.5", "192.168.1.20", "8.8.8.8", "172.16.254.1"]) {
      const fake = fakeAddress(real, salt);
      const [, , last] = documentationIpv4.exec(fake) ?? [];
      expect(last, `${real} → ${fake}`).toBeDefined();
      expect(Number(last)).toBeGreaterThanOrEqual(1);
      expect(Number(last)).toBeLessThanOrEqual(254);
    }
  });

  it("turns an IPv6 address into one under 2001:db8::/32 and masks its zone", () => {
    expect(fakeAddress("fe80::1", salt)).toMatch(documentationIpv6);
    expect(fakeAddress("2606:4700::1111", salt)).toMatch(documentationIpv6);
    const zoned = fakeAddress("fe80::1%en0", salt);
    expect(zoned).toMatch(documentationIpv6Zoned);
    expect(zoned.startsWith(`${fakeAddress("fe80::1", salt)}%if`)).toBe(true);
    expect(zoned).not.toContain("en0");
    expect(fakeAddress("fe80::1%EN0", salt)).toBe(zoned);
    expect(fakeAddress("fe80::1%wg-corp-vpn", salt)).not.toContain("wg-corp-vpn");
    expect(fakeAddress("[fe80::1]", salt)).toBe(fakeAddress("fe80::1", salt));
  });

  it("turns a hostname into one under example.com", () => {
    for (const real of ["db.internal", "web-01.prod.corp.net", "nas"]) {
      expect(fakeAddress(real, salt)).toMatch(documentationName);
    }
  });

  it("gives the same address the same stand-in, however it is written", () => {
    expect(fakeAddress("10.0.0.5", salt)).toBe(fakeAddress("10.0.0.5", salt));
    expect(fakeAddress("DB.Internal", salt)).toBe(fakeAddress("db.internal", salt));
    expect(fakeAddress("db.internal.", salt)).toBe(fakeAddress("db.internal", salt));
    expect(fakeAddress("fe80:0:0:0:0:0:0:1", salt)).toBe(fakeAddress("fe80::1", salt));
  });

  it("gives different addresses different stand-ins, and a new salt new ones", () => {
    expect(fakeAddress("db.internal", salt)).not.toBe(fakeAddress("web.internal", salt));
    expect(fakeAddress("fe80::1", salt)).not.toBe(fakeAddress("fe80::2", salt));
    const others = ["salt-a", "salt-b", "salt-c", "salt-d"].map((other) => fakeAddress("db.internal", other));
    expect(new Set(others).size).toBe(4);
    const ipv4 = Array.from({ length: 20 }, (_, i) => fakeAddress(`10.0.0.${i + 1}`, salt));
    expect(new Set(ipv4).size).toBeGreaterThan(15);
  });

  it("keeps loopback, unspecified and documentation addresses, which name nobody's machine", () => {
    for (const kept of ["127.0.0.1", "0.0.0.0", "::1", "::", "localhost", "192.0.2.7", "198.51.100.1", "203.0.113.200",
      "2001:db8::5", "web.example.com", "example.com", "box.test"]) {
      expect(fakeAddress(kept, salt)).toBe(kept);
    }
  });
});

describe("hideAddresses", () => {
  const shown = (text: string) => hideAddresses(text, ["db.lan", "10.0.0.5"], salt);
  const fake = (address: string) => fakeAddress(address, salt);

  it("replaces known addresses as whole names only", () => {
    expect(shown("connect to db.lan:22 failed")).toBe(`connect to ${fake("db.lan")}:22 failed`);
    expect(shown("connect to DB.LAN failed")).toBe(`connect to ${fake("db.lan")} failed`);
    expect(shown("db.lanes and mydb.lan stay")).toBe("db.lanes and mydb.lan stay");
  });

  it("leaves single-label names to address fields, as words in text are often ordinary ones", () => {
    expect(hideAddresses("Lab at lab", ["lab"], salt)).toBe("Lab at lab");
  });

  it("replaces every IPv4 and IPv6 literal, known or not", () => {
    expect(shown("from 192.168.1.20 and 10.0.0.5")).toBe(`from ${fake("192.168.1.20")} and ${fake("10.0.0.5")}`);
    expect(shown("[fe80::2]:22 and fe80::1%en0")).toBe(`[${fake("fe80::2")}]:22 and ${fake("fe80::1%en0")}`);
    expect(shown("from 192.168.1.20")).toMatch(/^from (192\.0\.2|198\.51\.100|203\.0\.113)\.\d+$/);
  });

  it("leaves times, versions and short numbers alone", () => {
    expect(shown("at 10:00:01, 1.2.3 and v1.2.3.4.5")).toBe("at 10:00:01, 1.2.3 and v1.2.3.4.5");
  });

  it("changes nothing when run again over its own result", () => {
    const once = shown("tester@db.lan (10.0.0.5, fe80::1, fe80::1%wg-corp-vpn) refused");
    expect(once).not.toContain("wg-corp-vpn");
    expect(shown(once)).toBe(once);
  });
});
