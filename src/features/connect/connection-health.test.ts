import { describe, expect, it, vi } from "vitest";
import { createEchoLatencies } from "@/features/terminal/echo-latency";
import { createConnectionHealths, paneHealth, worstHealth } from "./connection-health";

describe("paneHealth", () => {
  it("is the core's health while echoes come back quickly", () => {
    expect(paneHealth("normal", 40)).toBe("normal");
    expect(paneHealth("unresponsive", 40)).toBe("unresponsive");
    expect(paneHealth("normal", undefined)).toBe("normal");
  });

  it("turns slow when echoes take 500 ms or more", () => {
    expect(paneHealth("normal", 499)).toBe("normal");
    expect(paneHealth("normal", 500)).toBe("slow");
    expect(paneHealth("unresponsive", 900)).toBe("unresponsive");
  });
});

describe("worstHealth", () => {
  it("picks unresponsive over slow over normal", () => {
    expect(worstHealth([])).toBe("normal");
    expect(worstHealth(["normal", "slow"])).toBe("slow");
    expect(worstHealth(["slow", "unresponsive", "normal"])).toBe("unresponsive");
  });
});

describe("createConnectionHealths", () => {
  it("knows each connected pane's health and its Host's worst", () => {
    const echo = createEchoLatencies();
    const healths = createConnectionHealths(echo);
    healths.report("a", "web", "normal");
    healths.report("b", "web", "slow");
    healths.report("c", "db", "normal");
    expect(healths.pane("a")).toBe("normal");
    expect(healths.host("web")).toBe("slow");
    expect(healths.host("db")).toBe("normal");
    healths.report("c", "db", "unresponsive");
    expect(healths.host("db")).toBe("unresponsive");
  });

  it("counts a slow echo only for a connected pane", () => {
    const echo = createEchoLatencies();
    const healths = createConnectionHealths(echo);
    echo.sample("a", 800);
    expect(healths.pane("a")).toBe("normal");
    healths.report("a", "web", "normal");
    expect(healths.pane("a")).toBe("slow");
    expect(healths.host("web")).toBe("slow");
  });

  it("forgets a pane whose Connection went away", () => {
    const healths = createConnectionHealths(createEchoLatencies());
    healths.report("a", "web", "unresponsive");
    healths.clear("a");
    expect(healths.pane("a")).toBe("normal");
    expect(healths.host("web")).toBe("normal");
  });

  it("tells listeners and changes its snapshot on every change, echo latency too", () => {
    const echo = createEchoLatencies();
    const healths = createConnectionHealths(echo);
    const listener = vi.fn();
    healths.subscribe(listener);
    healths.report("a", "web", "normal");
    const before = healths.snapshot();
    expect(healths.snapshot()).toBe(before);
    echo.sample("a", 900);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(healths.snapshot()).not.toBe(before);
  });
});
