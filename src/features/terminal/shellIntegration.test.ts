import { describe, expect, it } from "vitest";
import en from "@/i18n/locales/en.json";
import { createShellIntegrationState, shellIntegrationUnavailable } from "./shellIntegration";

describe("Shell integration state", () => {
  it("only reports an empty prompt after the shell marks a new prompt", () => {
    const terminals = createShellIntegrationState();
    terminals.open("pane-a");
    terminals.open("pane-b");
    terminals.event("pane-a", { type: "availability", status: "available" });
    terminals.event("pane-a", { type: "promptStart", promptId: 1 });
    expect(terminals.get("pane-a")).toEqual({ status: "available", atEmptyPrompt: true });
    expect(terminals.get("pane-b").atEmptyPrompt).toBe(false);

    terminals.input("pane-a", "a");
    expect(terminals.get("pane-a").atEmptyPrompt).toBe(false);
    terminals.event("pane-a", { type: "commandStart", commandLine: "false", trusted: true });
    terminals.event("pane-a", { type: "commandEnd", exitCode: 1 });
    expect(terminals.get("pane-a").atEmptyPrompt).toBe(false);
    terminals.event("pane-a", { type: "promptStart", promptId: 1 });
    expect(terminals.get("pane-a").atEmptyPrompt).toBe(true);
  });

  it("keeps a prompt unverified when input was sent while its command was running", () => {
    const terminals = createShellIntegrationState();
    terminals.open("pane-a");
    terminals.event("pane-a", { type: "availability", status: "available" });
    terminals.event("pane-a", { type: "promptStart", promptId: 1 });
    terminals.event("pane-a", { type: "commandStart", commandLine: "sleep 1", trusted: true });
    terminals.input("pane-a", "a");
    terminals.event("pane-a", { type: "commandEnd", exitCode: 0 });
    terminals.event("pane-a", { type: "promptStart", promptId: 1 });
    expect(terminals.get("pane-a").atEmptyPrompt).toBe(false);
    terminals.event("pane-a", { type: "promptStart", promptId: 1 });
    expect(terminals.get("pane-a").atEmptyPrompt).toBe(false);
    terminals.input("pane-a", "\x03");
    terminals.event("pane-a", { type: "promptStart", promptId: 1 });
    expect(terminals.get("pane-a").atEmptyPrompt).toBe(true);
  });

  it("keeps a prompt unverified when input follows Enter before the command marker arrives", () => {
    const terminals = createShellIntegrationState();
    terminals.open("pane-a");
    terminals.event("pane-a", { type: "availability", status: "available" });
    terminals.event("pane-a", { type: "promptStart", promptId: 1 });
    terminals.input("pane-a", "sleep 1");
    terminals.input("pane-a", "\r");
    terminals.input("pane-a", "s");
    terminals.event("pane-a", { type: "commandStart", commandLine: "sleep 1", trusted: true });
    terminals.event("pane-a", { type: "commandEnd", exitCode: 0 });
    terminals.event("pane-a", { type: "promptStart", promptId: 1 });
    expect(terminals.get("pane-a").atEmptyPrompt).toBe(false);
  });

  it("reports why integration is unavailable and clears readiness when the shell is replaced", () => {
    let enabled = true;
    const terminals = createShellIntegrationState(() => enabled);
    terminals.open("pane-a");
    terminals.event("pane-a", { type: "availability", status: "available" });
    terminals.event("pane-a", { type: "promptStart", promptId: 1 });
    enabled = false;
    expect(terminals.get("pane-a")).toEqual({ status: "disabled", atEmptyPrompt: false });

    enabled = true;
    terminals.close("pane-a");
    expect(terminals.get("pane-a")).toEqual({ status: "disconnected", atEmptyPrompt: false });
    terminals.open("pane-a");
    terminals.event("pane-a", { type: "availability", status: "unsupported" });
    terminals.event("pane-a", { type: "promptStart", promptId: 1 });
    expect(terminals.get("pane-a")).toEqual({ status: "unsupported", atEmptyPrompt: false });
  });
});

describe("Why Shell integration is unavailable", () => {
  it("names a reason for every status that leaves it off, in the UI copy", () => {
    for (const status of ["disabled", "unsupported", "restricted", "multiplexer", "noPrompt", "timedOut"] as const) {
      const key = shellIntegrationUnavailable(status);
      expect(key, status).toBe(`terminal.shellIntegration.${status}`);
      const copy = (en.terminal.shellIntegration as Record<string, string>)[status];
      expect(copy, status).toMatch(/\S/);
    }
  });

  it("names none while it works, starts or waits for a Connection", () => {
    for (const status of ["available", "starting", "disconnected"] as const) {
      expect(shellIntegrationUnavailable(status)).toBeNull();
    }
  });

  it("says that nothing was typed where the shell got nothing", () => {
    const copy = en.terminal.shellIntegration as Record<string, string>;
    expect(copy.multiplexer).toMatch(/tmux/);
    expect(copy.restricted).toMatch(/restricted/);
    for (const status of ["restricted", "multiplexer", "noPrompt"]) {
      expect(copy[status], status).toMatch(/nothing was typed/);
    }
  });
});
