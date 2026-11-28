import { describe, expect, it } from "vitest";
import {
  maxTriggers,
  maxTriggerSendLength,
  matchesEmptyText,
  matchesOwnSendText,
  triggerApplies,
  triggerPatternProblem,
  triggerSetting,
  type Trigger,
} from "./triggers";

const valid: Trigger = {
  id: "t1",
  name: "Disk full",
  pattern: "No space left",
  kind: "text",
  enabled: true,
  scope: { type: "all" },
  action: { type: "notify" },
  cooldownSeconds: 30,
};

describe("the triggers settings section", () => {
  it("starts with no Triggers", () => {
    expect(triggerSetting.parse(undefined)).toEqual({ rules: [] });
    expect(triggerSetting.parse("garbage")).toEqual({ rules: [] });
    expect(triggerSetting.parse({ rules: "nope" })).toEqual({ rules: [] });
  });

  it("keeps a valid Trigger as it is", () => {
    const hint: Trigger = { ...valid, id: "t2", kind: "regex", pattern: "OOM-killer|Out of memory", action: { type: "hint", text: "Check memory" } };
    const highlight: Trigger = { ...valid, id: "t3", scope: { type: "tags", tags: ["prod"] }, action: { type: "highlight", hue: "magenta" } };
    const hosts: Trigger = { ...valid, id: "t4", scope: { type: "hosts", hostIds: ["h1", "h2"] } };
    expect(triggerSetting.parse({ rules: [valid, hint, highlight, hosts] })).toEqual({ rules: [valid, hint, highlight, hosts] });
  });

  it("drops Triggers it cannot repair: no id, a repeated id, an unknown kind or action, a pattern that matches nothing or everything", () => {
    const rules = [
      { ...valid, id: "" },
      { ...valid, id: 5 },
      valid,
      { ...valid, name: "again" },
      { ...valid, id: "kind", kind: "glob" },
      { ...valid, id: "action", action: { type: "explode" } },
      { ...valid, id: "empty", pattern: "" },
      { ...valid, id: "bad", kind: "regex", pattern: "(" },
      { ...valid, id: "star", kind: "regex", pattern: "x*" },
      { ...valid, id: "boundary", kind: "regex", pattern: "\\b" },
      { ...valid, id: "end", kind: "regex", pattern: "$" },
      null,
    ];
    expect(triggerSetting.parse({ rules }).rules.map(({ id }) => id)).toEqual(["t1"]);
  });

  it("repairs fields: name and hint text trimmed and capped, a bad colour, scope or cooldown defaulted", () => {
    const [repaired] = triggerSetting.parse({
      rules: [{
        id: "t1",
        name: `  ${"n".repeat(200)}  `,
        pattern: "error",
        kind: "regex",
        enabled: "yes",
        scope: { type: "tags", tags: ["prod", "PROD", 7, " web "] },
        action: { type: "highlight", hue: "orange" },
        cooldownSeconds: -4,
      }],
    }).rules;
    expect(repaired).toEqual({
      id: "t1",
      name: "n".repeat(80),
      pattern: "error",
      kind: "regex",
      enabled: false,
      scope: { type: "tags", tags: ["prod", "web"] },
      action: { type: "highlight", hue: "yellow" },
      cooldownSeconds: 10,
    });
    const [other] = triggerSetting.parse({
      rules: [{ ...valid, scope: { type: "planet" }, action: { type: "hint", text: 3 }, cooldownSeconds: 1.5 }],
    }).rules;
    expect(other).toMatchObject({ scope: { type: "all" }, action: { type: "hint", text: "" }, cooldownSeconds: 10 });
    const [hosts] = triggerSetting.parse({ rules: [{ ...valid, scope: { type: "hosts", hostIds: ["h1", "h1", null] } }] }).rules;
    expect(hosts?.scope).toEqual({ type: "hosts", hostIds: ["h1"] });
  });

  it("keeps a send Trigger's text on one line without control characters, and drops one with nothing to send", () => {
    const send: Trigger = { ...valid, id: "send", pattern: "Continue? [y/N]", action: { type: "send", text: "y", enter: true } };
    expect(triggerSetting.parse({ rules: [send] }).rules).toEqual([send]);

    const parsed = triggerSetting.parse({
      rules: [
        { ...send, id: "repaired", action: { type: "send", text: "  make\r\ndeploy\x1b[A\x03 now\t ", enter: "no" } },
        { ...send, id: "long", action: { type: "send", text: "x".repeat(2_000), enter: false } },
        { ...send, id: "blank", action: { type: "send", text: " \r\n\x07 ", enter: true } },
        { ...send, id: "missing", action: { type: "send" } },
      ],
    }).rules;
    expect(parsed.map(({ id, action }) => ({ id, action }))).toEqual([
      { id: "repaired", action: { type: "send", text: "make deploy[A now", enter: true } },
      { id: "long", action: { type: "send", text: "x".repeat(maxTriggerSendLength), enter: false } },
    ]);
  });

  it(`keeps at most ${maxTriggers} Triggers`, () => {
    const rules = Array.from({ length: maxTriggers + 5 }, (_, index) => ({ ...valid, id: `t${index}` }));
    const parsed = triggerSetting.parse({ rules }).rules;
    expect(parsed).toHaveLength(maxTriggers);
    expect(parsed.at(-1)?.id).toBe(`t${maxTriggers - 1}`);
  });
});

describe("patterns", () => {
  it("finds patterns that can match an empty string", () => {
    expect(matchesEmptyText("text", "")).toBe(true);
    expect(matchesEmptyText("text", "a")).toBe(false);
    for (const pattern of ["", "a*", "a?", "^", "$", "\\b", "(?=a)", "x|", "\\s*"]) {
      expect(matchesEmptyText("regex", pattern), pattern).toBe(true);
    }
    for (const pattern of ["a+", "error", "\\d+", "^\\$ ", "\\bfail\\b"]) {
      expect(matchesEmptyText("regex", pattern), pattern).toBe(false);
    }
  });

  it("finds a send Trigger whose pattern matches the text it types, which would fire on its own echo", () => {
    expect(matchesOwnSendText("text", "deploy", "make DEPLOY")).toBe(true);
    expect(matchesOwnSendText("regex", "^y$", "y")).toBe(true);
    expect(matchesOwnSendText("text", "Continue? [y/N]", "y")).toBe(false);
    expect(matchesOwnSendText("regex", "(", "y")).toBe(false);
  });

  it("names what is wrong with a pattern", () => {
    expect(triggerPatternProblem("regex", "(")).toBe("invalid");
    expect(triggerPatternProblem("regex", "a*")).toBe("matchesEmpty");
    expect(triggerPatternProblem("text", "")).toBe("matchesEmpty");
    expect(triggerPatternProblem("text", "x".repeat(501))).toBe("tooLong");
    expect(triggerPatternProblem("regex", "a+")).toBeNull();
  });
});

describe("scope", () => {
  it("applies to every Terminal, the Hosts with one of its Tags, or the Hosts it names", () => {
    const tags: Trigger = { ...valid, scope: { type: "tags", tags: ["Prod"] } };
    const hosts: Trigger = { ...valid, scope: { type: "hosts", hostIds: ["h1"] } };
    const local = {};
    const web = { hostId: "h1", tags: ["web"] };
    const db = { hostId: "h2", tags: ["prod", "db"] };
    expect([local, web, db].map((target) => triggerApplies(valid, target))).toEqual([true, true, true]);
    expect([local, web, db].map((target) => triggerApplies(tags, target))).toEqual([false, false, true]);
    expect([local, web, db].map((target) => triggerApplies(hosts, target))).toEqual([false, true, false]);
  });
});
