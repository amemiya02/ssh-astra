import { describe, expect, it } from "vitest";
import table from "../../src-tauri/crates/sshastra-core/src/settings-portability.json";

/**
 * Every settings section is portable (travels in a Backup and through a Sync target) or local
 * (ADR 0003). The one table is the core's `settings-portability.json`; the core checks the Rust
 * sections, this test the front end's.
 */
const sources = import.meta.glob<string>(["/src/**/*.{ts,tsx}", "!/src/**/*.test.{ts,tsx}"], {
  query: "?raw",
  import: "default",
  eager: true,
});

function definedSections(): string[] {
  const keys = new Set<string>();
  for (const text of Object.values(sources)) {
    for (const match of text.matchAll(/defineSection(?:<[^>]*>)?\(\s*"([^"]+)"/g)) {
      if (match[1]) keys.add(match[1]);
    }
  }
  return [...keys].sort();
}

describe("settings portability", () => {
  it("finds the sections the front end defines", () => {
    expect(definedSections()).toEqual(expect.arrayContaining(["appearance", "terminal", "layout", "triggers"]));
  });

  it.each(definedSections())("classifies the %s section as portable or local", (section) => {
    expect(table, `add "${section}" to settings-portability.json`).toHaveProperty(section);
  });

  it("lists local fields only on portable sections", () => {
    for (const [section, entry] of Object.entries(table as Record<string, { scope: string; localFields?: string[] }>)) {
      expect(["portable", "local"], section).toContain(entry.scope);
      if (entry.localFields) expect(entry.scope, section).toBe("portable");
    }
  });
});
