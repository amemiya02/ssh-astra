import { expect, it } from "vitest";
import { findIpAddresses, pingCommand, unixTimestamp } from "./terminal-addresses";

const addresses = (text: string) => findIpAddresses(text).map(({ address }) => address);

it("finds IPv4 addresses with their place in the line", () => {
  expect(findIpAddresses("inet 192.168.1.20/24 brd 192.168.1.255")).toEqual([
    { address: "192.168.1.20", start: 5, end: 17, connectable: true },
    { address: "192.168.1.255", start: 25, end: 38, connectable: true },
  ]);
  expect(addresses("Connection to 10.0.0.1 port 22: refused")).toEqual(["10.0.0.1"]);
  expect(addresses("inet addr:172.16.0.5  Bcast:172.16.255.255")).toEqual(["172.16.0.5", "172.16.255.255"]);
  expect(addresses("ssh deploy@203.0.113.7")).toEqual(["203.0.113.7"]);
  expect(addresses("listening on 127.0.0.1:8080.")).toEqual(["127.0.0.1"]);
  expect(addresses("(198.51.100.4)")).toEqual(["198.51.100.4"]);
});

it("leaves out numbers that only look like IPv4 addresses", () => {
  expect(addresses("version 1.2.3.4.5")).toEqual([]);
  expect(addresses("Chrome/120.0.6099.109")).toEqual([]);
  expect(addresses("256.1.1.1 and 01.2.3.4 and 1.2.3")).toEqual([]);
  expect(addresses("v1.2.3.4 build1.2.3.4 1.2.3.4a")).toEqual([]);
});

it("finds full, compressed and IPv4-mapped IPv6 addresses", () => {
  expect(findIpAddresses("inet6 fe80::1c2b:3ff:fe4d:5e6f/64 scope link")).toEqual([
    { address: "fe80::1c2b:3ff:fe4d:5e6f", start: 6, end: 30, connectable: true },
  ]);
  expect(addresses("2001:0db8:0000:0000:0000:ff00:0042:8329")).toEqual(["2001:0db8:0000:0000:0000:ff00:0042:8329"]);
  expect(addresses("PING ::1 (::1) 56 data bytes")).toEqual(["::1", "::1"]);
  expect(addresses("from [2001:db8::7]:22")).toEqual(["2001:db8::7"]);
  expect(addresses("peer ::ffff:192.0.2.128 connected")).toEqual(["::ffff:192.0.2.128"]);
  expect(addresses("link-local fe80::1%eth0")).toEqual(["fe80::1"]);
  expect(addresses("ADDR 2001:DB8::A")).toEqual(["2001:DB8::A"]);
});

it("leaves out times, MAC addresses and code that only look like IPv6 addresses", () => {
  expect(addresses("started at 12:34:56")).toEqual([]);
  expect(addresses("ether 3c:22:fb:aa:01:9e")).toEqual([]);
  expect(addresses("std::vector<int> and crate::fs::read")).toEqual([]);
  expect(addresses("foo :: Int -> Int")).toEqual([]);
  expect(addresses("1:2:3:4:5:6:7:8:9")).toEqual([]);
});

it("does not offer to connect to unspecified, broadcast or multicast addresses", () => {
  const connectable = (text: string) => findIpAddresses(text).map((found) => found.connectable);
  expect(connectable("0.0.0.0 255.255.255.255 224.0.0.251 239.255.255.250 10.0.0.255")).toEqual([false, false, false, false, true]);
  expect(connectable("tcp6 :::22 LISTEN")).toEqual([]);
  expect(connectable("ff02::1 2001:db8::1")).toEqual([false, true]);
});

it("pings an address with the shell's own ping", () => {
  expect(pingCommand("192.0.2.1")).toBe("ping 192.0.2.1");
  expect(pingCommand("2001:db8::1")).toBe("ping 2001:db8::1");
});

it("reads a Unix timestamp in seconds or milliseconds", () => {
  expect(unixTimestamp("1700000000")).toEqual({ date: new Date("2023-11-14T22:13:20Z"), unit: "seconds" });
  expect(unixTimestamp(" 1700000000\n")).toEqual({ date: new Date("2023-11-14T22:13:20Z"), unit: "seconds" });
  expect(unixTimestamp("1700000000.25")).toEqual({ date: new Date("2023-11-14T22:13:20.250Z"), unit: "seconds" });
  expect(unixTimestamp("1700000000123")).toEqual({ date: new Date("2023-11-14T22:13:20.123Z"), unit: "milliseconds" });
  expect(unixTimestamp("1000000000")?.date).toEqual(new Date("2001-09-09T01:46:40Z"));
});

it("does not read other numbers as timestamps", () => {
  for (const text of ["", "123", "999999999", "17000000000", "170000000012", "17000000001234", "1700000000123.5", "1700000000 1700000001", "-1700000000", "0x65540000", "1,700,000,000"]) {
    expect(unixTimestamp(text), text).toBeUndefined();
  }
});
