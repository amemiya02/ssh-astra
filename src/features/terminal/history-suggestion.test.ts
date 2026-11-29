import { describe, expect, it } from "vitest";
import { rankHistory, selectHistorySuffix, type HistoryEntry } from "./history-suggestion";

const now = Date.UTC(2026, 10, 29, 12);
const minute = 60_000;
const day = 24 * 60 * minute;
const used = (command: string, count = 1, ago = minute): HistoryEntry => ({ command, count, lastUsed: now - ago });
const lines = (commands: readonly string[]) => commands.map((command, index) => used(command, 1, (index + 1) * minute));
const ranked = (entries: readonly HistoryEntry[], query: string) => rankHistory(entries, query, now).map(({ command }) => command);

describe("rankHistory", () => {
  it("puts prefix matches before substring matches before scattered letters, whatever their use", () => {
    const entries = [
      used("cargo test", 50),
      used("sudo git pull", 40),
      used("git status", 1, 30 * day),
      used("make", 90),
    ];
    expect(ranked(entries, "git")).toEqual(["git status", "sudo git pull"]);
    expect(ranked(entries, "gt")).toEqual(["cargo test", "sudo git pull", "git status"]);
  });

  it("weighs how often a command was used against how long ago", () => {
    const entries = [
      used("ls -la", 1, minute),
      used("ls -l /var/log", 20, day),
      used("ls -lh", 3, 30 * day),
      used("ls -lt", 20, 90 * day),
    ];
    // Twenty uses yesterday beat one a minute ago; one a minute ago beats twenty three months ago.
    expect(ranked(entries, "ls")).toEqual(["ls -l /var/log", "ls -la", "ls -lh", "ls -lt"]);
  });

  it("keeps the newer of two equally used commands first and lists everything for an empty query", () => {
    const entries = [used("pwd", 2, 2 * minute), used("whoami", 2, minute)];
    expect(ranked(entries, "")).toEqual(["whoami", "pwd"]);
  });
});

describe("selectHistorySuffix", () => {
  it("takes the best ranked prefix match and returns only the remainder", () => {
    expect(selectHistorySuffix(lines(["pwd", "git status --short", "git status"]), "git st", now)).toBe("atus --short");
    expect(selectHistorySuffix([used("git status --short", 1, 5 * day), used("git stash", 12, day)], "git st", now)).toBe("ash");
  });

  it("leaves an empty input, an exact match and case mismatches alone", () => {
    expect(selectHistorySuffix(lines(["git status"]), "", now)).toBeUndefined();
    expect(selectHistorySuffix(lines(["git status", "git status --short"]), "git status", now)).toBeUndefined();
    expect(selectHistorySuffix(lines(["git status"]), "GIT", now)).toBeUndefined();
    expect(selectHistorySuffix(lines(["echo é"]), "echo e", now)).toBeUndefined();
  });

  it("never suggests a dangerous command, however often it ran", () => {
    const entries = [used("sudo rm -rf /srv/build", 30), used("sudo reboot", 30), used("sudo systemctl status nginx", 1, day)];
    expect(selectHistorySuffix(entries, "sudo ", now)).toBe("systemctl status nginx");
    expect(selectHistorySuffix(entries, "sudo r", now)).toBeUndefined();
  });

  it.each(["\r", "\n", "\t", "\x1b", "‮", "​", "\ud800", "x".repeat(512)])(
    "skips a non-printable or oversized command before suggesting a safe Unicode command",
    (text) => expect(selectHistorySuffix(lines([`cd ${text}`, "cd 日本語"]), "cd ", now)).toBe("日本語"),
  );
});
