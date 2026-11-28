import { describe, expect, it } from "vitest";
import { directoryName, evaluateTitleTemplate, paneTitleLive, progressText } from "./title-template";

const full = {
  host: "web-01",
  cwd: "/var/www/app",
  title: "vim notes.md",
  command: "npm run build",
  progress: "42%",
};

describe("evaluateTitleTemplate", () => {
  it("fills every variable", () => {
    expect(evaluateTitleTemplate("{host}: {cwd} {dir} [{title}] {command} {progress}", full))
      .toBe("web-01: /var/www/app app [vim notes.md] npm run build 42%");
  });

  it("shows a separator only when both sides have a value", () => {
    expect(evaluateTitleTemplate("{dir} — {command}", full)).toBe("app — npm run build");
    expect(evaluateTitleTemplate("{dir} — {command}", { cwd: "/srv" })).toBe("srv");
    expect(evaluateTitleTemplate("{dir} — {command}", { command: "top" })).toBe("top");
  });

  it("joins the values left with the separator before the later one", () => {
    expect(evaluateTitleTemplate("{host} / {dir} — {command}", { host: "web-01", command: "top" })).toBe("web-01 — top");
  });

  it("keeps text before the first and after the last variable when something has a value", () => {
    expect(evaluateTitleTemplate("({host} — {command})", { host: "web-01" })).toBe("(web-01)");
    expect(evaluateTitleTemplate("({host} — {command})", { command: "top" })).toBe("(top)");
  });

  it("is empty when no variable has a value", () => {
    expect(evaluateTitleTemplate("[{host} — {command}]", {})).toBe("");
    expect(evaluateTitleTemplate("{dir}", { cwd: "" })).toBe("");
  });

  it("treats unknown names and text without variables as text", () => {
    expect(evaluateTitleTemplate("{nope} {host}", { host: "web-01" })).toBe("{nope} web-01");
    expect(evaluateTitleTemplate("Build box", {})).toBe("Build box");
  });

  it("trims the result", () => {
    expect(evaluateTitleTemplate("  {host}  ", { host: "web-01" })).toBe("web-01");
  });
});

describe("directoryName", () => {
  it("is the last part of a path", () => {
    expect(directoryName("/var/www/app")).toBe("app");
    expect(directoryName("/var/www/app/")).toBe("app");
    expect(directoryName("C:\\Users\\me")).toBe("me");
    expect(directoryName("~")).toBe("~");
    expect(directoryName("/")).toBe("/");
  });
});

describe("progressText", () => {
  it("shows a known percentage", () => {
    expect(progressText({ state: "normal", value: 42 })).toBe("42%");
    expect(progressText({ state: "paused", value: 7 })).toBe("7%");
    expect(progressText({ state: "error" })).toBeUndefined();
    expect(progressText({ state: "indeterminate" })).toBeUndefined();
    expect(progressText(undefined)).toBeUndefined();
  });
});

describe("paneTitleLive", () => {
  it("names only the command still running", () => {
    expect(paneTitleLive({ cwd: "/srv", command: { commandLine: "make" }, progress: { state: "normal", value: 3 } }))
      .toEqual({ cwd: "/srv", command: "make", progress: "3%" });
    expect(paneTitleLive({ command: { commandLine: "make", endedAt: 1, exitCode: 0 } }).command).toBeUndefined();
    expect(paneTitleLive(undefined)).toEqual({});
  });
});
