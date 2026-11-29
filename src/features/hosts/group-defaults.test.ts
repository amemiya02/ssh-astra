import { describe, expect, it } from "vitest";
import type { Group } from "@/lib/ipc/hosts";
import { groupDefaultsFormFrom, inheritedValue, parseGroupDefaultsForm } from "./group-defaults";

const groups: Group[] = [
  { id: "prod", name: "Production", parentId: null, defaults: { user: "deploy", port: 2200, jumpHost: "bastion", keepaliveSeconds: 0, tags: ["prod"], proxy: { mode: "direct" } } },
  { id: "web", name: "Web", parentId: "prod", defaults: { port: 2222, tags: [], proxy: { mode: "inherit" } } },
  { id: "loose", name: "Loose", parentId: null },
];

describe("inheritedValue", () => {
  it("takes the nearest Group that sets the field", () => {
    expect(inheritedValue(groups, "web", "port")).toEqual({ value: 2222, group: groups[1] });
    expect(inheritedValue(groups, "web", "user")).toEqual({ value: "deploy", group: groups[0] });
  });

  it("skips Groups whose value means unset", () => {
    expect(inheritedValue(groups, "web", "tags")).toEqual({ value: ["prod"], group: groups[0] });
    expect(inheritedValue(groups, "web", "proxy")).toEqual({ value: { mode: "direct" }, group: groups[0] });
    expect(inheritedValue(groups, "web", "keepaliveSeconds")).toEqual({ value: 0, group: groups[0] });
  });

  it("gives nothing outside Groups or where no Group sets the field", () => {
    expect(inheritedValue(groups, null, "user")).toBeUndefined();
    expect(inheritedValue(groups, "loose", "user")).toBeUndefined();
    expect(inheritedValue(groups, "web", "terminalScheme")).toBeUndefined();
  });

  it("never makes a Host its own Jump host", () => {
    expect(inheritedValue(groups, "web", "jumpHost", "bastion")).toBeUndefined();
    expect(inheritedValue(groups, "web", "jumpHost", "other")?.value).toBe("bastion");
  });

  it("stops on a damaged parent loop", () => {
    const looped: Group[] = [
      { id: "a", name: "A", parentId: "b" },
      { id: "b", name: "B", parentId: "a" },
    ];
    expect(inheritedValue(looped, "a", "user")).toBeUndefined();
  });
});

describe("Group defaults form", () => {
  it("round-trips a Group's defaults", () => {
    const defaults = {
      user: "deploy", port: 2200, jumpHost: "bastion", keepaliveSeconds: 0, terminalScheme: "ember",
      tags: ["prod"], proxy: { mode: "override" as const, config: { kind: "socks5" as const, address: "proxy.local", port: 1080 } },
    };
    expect(parseGroupDefaultsForm(groupDefaultsFormFrom(defaults))).toEqual({ ok: true, defaults });
  });

  it("leaves out what is blank, so the field is not set by the Group", () => {
    expect(parseGroupDefaultsForm({ ...groupDefaultsFormFrom(undefined), user: "  ", port: " " })).toEqual({ ok: true, defaults: {} });
  });

  it("reports an invalid port, keepalive or proxy", () => {
    const form = groupDefaultsFormFrom(undefined);
    expect(parseGroupDefaultsForm({ ...form, port: "0", keepaliveSeconds: "x" })).toEqual({
      ok: false, errors: { port: "port", keepaliveSeconds: "keepaliveSeconds" },
    });
    expect(parseGroupDefaultsForm({ ...form, proxy: { mode: "socks5", address: "", port: "1", username: "" } })).toEqual({
      ok: false, errors: { proxyAddress: "proxyAddress" },
    });
  });
});
