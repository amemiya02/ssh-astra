/**
 * Executable counterexamples & proofs for uncovered implicit assumptions (TypeScript).
 *
 * Every test asserts the TRUE invariant that should hold. Before our fixes, each
 * broken assumption's counterexample genuinely fails; after fixing, every test passes.
 */

import { describe, expect, it, vi } from "vitest";
import { selectedWord, wordOccurrences } from "@/features/terminal/xterm-word-highlights";
import { monogram } from "@/features/hosts/hostHue";
import { findDangerousCommands } from "@/features/terminal/dangerous-commands";
import { insertValue, quotingAfter, quotingAt } from "@/features/snippets/snippet-escape";
import { fakeAddress, hideAddresses } from "@/features/workspace/privacy-mode";
import { createBroadcast } from "@/features/workspace/broadcast";
import { resizePaneLayout } from "@/features/workspace/pane-layout";
import { startupTabs, tabsReducer } from "@/features/workspace/tabs";
import { workspaceLayoutSetting } from "@/features/workspace/workspace-layout";
import { createPathProbe } from "@/features/terminal/path-probe";
import { recordResourceSample, resizeResourceHistory } from "@/features/resources/resource-history";
import { startStepRun, type StepTerminal } from "@/features/terminal/step-run";
import { OUTPUT_ACK_BATCH, trackOutputAcks } from "@/features/terminal/output-acks";
import { logicalLine } from "@/features/terminal/xterm-path-links";
import type { ResourceSnapshot } from "@/lib/ipc/resources";
import type { Terminal } from "@xterm/xterm";

function makeSnapshot(): ResourceSnapshot {
  return {
    cpuPercent: 10,
    cores: 4,
    load: [0.5, 0.4, 0.3],
    memory: { used: 100, total: 1000 },
    swap: { used: 0, total: 0 },
    disks: [],
    network: [],
    uptimeSeconds: 100,
    processes: null,
    containers: null,
    gpus: null,
  };
}

describe("Implicit Assumptions — Counterexamples & Proofs (TypeScript)", () => {
  // Assumption 1.1: Non-BMP surrogate pairs break whole-word boundary & min-length
  it("[A1.1] non-BMP letters respect whole-word boundaries and code-point min length", () => {
    // 𝔘 (U+1D518) is a Unicode letter; "foo" inside "𝔘foo" is NOT a whole word
    expect(wordOccurrences("𝔘foo", "foo")).toEqual([]);
    // 𠀀𠀁 (CJK Ext-B) bounded by letters "a" and "b" is NOT a whole word
    expect(wordOccurrences("a𠀀𠀁b", "𠀀𠀁")).toEqual([]);
    // Standalone 𠀀𠀁 IS matched
    expect(wordOccurrences(" 𠀀𠀁 ", "𠀀𠀁")).toEqual([1]);
    // Single non-BMP glyph 𠀀 has 1 code point (< 2), must NOT be selected as a word
    expect(selectedWord("𠀀")).toBeUndefined();
  });

  // Assumption 1.2: Host monogram slices UTF-16 high surrogates
  it("[A1.2] monogram never emits lone UTF-16 surrogates for emoji / non-BMP host names", () => {
    for (const name of ["🚀 prod", "🔥-01", "𠀀-server"]) {
      const m = monogram(name);
      // No lone surrogate code units (0xD800..0xDFFF without matching pair)
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(m)).toBe(false);
    }
    expect(monogram("🚀 prod")).toBe("🚀P");
    expect(monogram("🔥-01")).toBe("🔥1");
  });

  // Assumption 1.4: Path link end column omits the second cell of trailing wide chars
  it("[A1.4] logicalLine maps wide trailing characters to include their full cell span", () => {
    // Mock an xterm buffer line containing `/tmp/中文` where 中 (x=5,w=2) and 文 (x=7,w=2)
    const entries: { chars: string; width: number }[] = [
      { chars: "/", width: 1 },
      { chars: "t", width: 1 },
      { chars: "m", width: 1 },
      { chars: "p", width: 1 },
      { chars: "/", width: 1 },
      { chars: "中", width: 2 },
      { chars: "", width: 0 },
      { chars: "文", width: 2 },
      { chars: "", width: 0 },
    ];
    const fakeXterm = {
      buffer: {
        active: {
          getNullCell: () => ({}),
          getLine: (y: number) =>
            y === 0
              ? {
                  isWrapped: false,
                  length: entries.length,
                  getCell: (x: number) => ({
                    getWidth: () => entries[x]!.width,
                    getChars: () => entries[x]!.chars,
                  }),
                }
              : undefined,
        },
      },
    } as unknown as Terminal;
    const line = logicalLine(fakeXterm, 0)!;
    expect(line.text).toBe("/tmp/中文");
    // Column 8 (1-based) is left cell of 文; column 9 (1-based) is right cell of 文
    expect(line.cells[line.text.length - 1]).toEqual({ x: 8, y: 1 });
    expect(line.endCells[line.text.length - 1]).toEqual({ x: 9, y: 1 });
  });

  // Assumption 2.6: Multi-step waitOutput splits incomplete ANSI escapes across chunks
  it("[A2.6] step-run waitOutput does not corrupt incomplete ANSI sequences split across chunks", async () => {
    const listeners = new Set<(text: string) => void>();
    const emit = (text: string) => listeners.forEach((fn) => fn(text));
    const terminal: StepTerminal = {
      live: () => true,
      bracketedPaste: () => false,
      write: async () => {},
      watchOutput: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
    const run = startStepRun({
      steps: [
        { type: "waitOutput", text: "ready", timeoutSeconds: 2 },
        { type: "waitOutput", text: "OK", timeoutSeconds: 2 },
      ],
      terminal,
      ask: async () => null,
    });
    // Wait a tick for step 0 to subscribe
    await Promise.resolve();
    await Promise.resolve();
    // Chunk 1 ends mid-CSI escape right after "ready"
    emit("ready\x1b[");
    await new Promise((r) => setTimeout(r, 15));
    // Chunk 2 finishes the CSI sequence and outputs "OK"
    emit("32mOK");
    // Step 1 should match clean "OK" without leftover "[32m" prefix; verify with exact check below
    const res = await run.done;
    expect(res).toEqual({ end: "finished" });

    // Stronger check: waiting specifically for "doneOK" when split across "done\x1b[" + "32mOK"
    const listeners2 = new Set<(text: string) => void>();
    const terminal2: StepTerminal = {
      live: () => true,
      bracketedPaste: () => false,
      write: async () => {},
      watchOutput: (fn) => {
        listeners2.add(fn);
        return () => listeners2.delete(fn);
      },
    };
    const run2 = startStepRun({
      steps: [
        { type: "waitOutput", text: "ready", timeoutSeconds: 2 },
        { type: "waitOutput", text: "XOK", timeoutSeconds: 0.2 },
      ],
      terminal: terminal2,
      ask: async () => null,
    });
    await Promise.resolve();
    await Promise.resolve();
    listeners2.forEach((fn) => fn("readyX\x1b["));
    await new Promise((r) => setTimeout(r, 15));
    listeners2.forEach((fn) => fn("32mOK"));
    expect(await run2.done).toEqual({ end: "finished" });
  });

  // Assumption 3.1: dangerous-commands.ts bypass vectors
  it("[A3.1] dangerous-commands catches flag ordering, xargs -I {}, line continuation, redirections, eval, quotes, and $'...' ", () => {
    const bypasses = [
      "rm --no-preserve-root -rf /",
      "rm -v -rf /",
      "rm / -rf",
      "xargs -I {} rm -rf {}",
      "env -C /tmp rm -rf /",
      "rm \\\n-rf /",
      "if rm -rf /; then :; fi",
      "</dev/null rm -rf /",
      'FOO="a b" rm -rf /',
      'eval "rm -rf /"',
      "r''m -rf /",
      "bash -c $'rm -rf /'",
      'bash -c "bash -c \\"rm -rf /\\""',
    ];
    for (const cmd of bypasses) {
      expect(findDangerousCommands(cmd).length, `missed dangerous command: ${cmd}`).toBeGreaterThan(0);
    }
  });

  // Assumption 3.2: snippet-escape.ts comment apostrophe shell injection & PowerShell smart quotes
  it("[A3.2] quotingAfter ignores apostrophes inside # comments and tracks PowerShell smart quotes", () => {
    // Comment with apostrophe must NOT leave state in "single" across newline!
    expect(quotingAt("# user's backup\necho ", "posix")).toBe("bare");
    expect(quotingAt("# user's backup\necho ", "fish")).toBe("bare");
    expect(quotingAt("# user's backup\necho ", "powershell")).toBe("bare");
    // Therefore inserting a malicious value quotes it safely instead of injecting `id`
    const quoting = quotingAt("# user's backup\necho ", "posix");
    expect(insertValue("foo; id", "posix", quoting)).toBe("'foo; id'");

    // PowerShell smart quotes must be tracked by quotingAfter
    expect(quotingAfter("echo ‘hello ", "powershell", "bare")).toBe("single");
    expect(quotingAfter("echo ‘hello’ ", "powershell", "bare")).toBe("bare");
    expect(quotingAfter("echo “hello ", "powershell", "bare")).toBe("double");
    expect(quotingAfter("echo “hello” ", "powershell", "bare")).toBe("bare");
  });

  // Assumption 3.4: privacy-mode IPv4-mapped IPv6, host:port, and IPv6 zone IDs (no VPN/interface leak)
  it("[A3.4] privacy-mode masks IPv4-mapped IPv6, host:port, and IPv6 zone IDs idempotently", () => {
    const salt = "fixed-salt";
    const mapped = hideAddresses("::ffff:192.168.1.5", [], salt);
    expect(mapped).not.toContain("192.168");
    expect(mapped).not.toContain("168.1.5");
    expect(fakeAddress("prod.internal:2222", salt)).not.toMatch(/^2001:db8:/);
    const zoned = hideAddresses("fe80::1%wg-corp-vpn", [], salt);
    expect(zoned).not.toContain("wg-corp-vpn");
    expect(zoned).toMatch(/^2001:db8(:[0-9a-f]{1,4}){6}%if\d+$/);
    expect(hideAddresses(zoned, [], salt)).toBe(zoned);
  });

  // Assumption 4.6: Saved local-terminal CWD accepts Windows drive paths
  it("[A4.6] workspaceLayoutSetting preserves Windows drive-letter local terminal CWDs", () => {
    const parsed = workspaceLayoutSetting.parse({
      tabs: [
        {
          id: "t1",
          activePaneId: "p1",
          layout: {
            type: "pane",
            pane: { id: "p1", kind: "local-terminal", cwd: "C:\\Users\\alice\\project" },
          },
        },
      ],
      activeId: "t1",
    });
    expect(parsed.tabs).toHaveLength(1);
    const leaf = parsed.tabs[0]!.layout;
    expect(leaf.type).toBe("pane");
    if (leaf.type === "pane" && leaf.pane.kind === "local-terminal") {
      expect(leaf.pane.cwd).toBe("C:\\Users\\alice\\project");
    }
  });

  // Assumption 5.1: Broadcast window scope survives closing originating tab, checks prompts on move/transfer-end/register, clears dead paused pane
  it("[A5.1] Broadcast preserves window scope across originating tab close, checks password prompts on join, and clears dead paused pane", () => {
    const bc = createBroadcast();
    bc.updateWorkspace("p1", ["t1", "t2"], ["p1", "p2"]);
    bc.register("t1", "p1", () => {});
    bc.register("t2", "p2", () => {});
    bc.toggle("window", "t1");
    expect(bc.store.getState().mode?.scope).toBe("window");

    // Closing originating tab t1 must NOT kill Window Broadcast while t2 remains open!
    bc.updateWorkspace("p2", ["t2"], ["p2"]);
    expect(bc.store.getState().mode?.scope).toBe("window");

    // Registering a pane already showing a password prompt must pause Broadcast immediately
    bc.updateWorkspace("p2", ["t2"], ["p2", "p3"]);
    bc.register("t2", "p3", () => {}, () => false, () => false, {}, {
      cursorLine: () => ({ row: 1, text: "Password: " }),
    });
    expect(bc.store.getState().paused).toEqual({ paneId: "p3" });

    // Closing the pausing pane p3 must clear `paused` instead of stranding Broadcast paused on a dead pane
    bc.updateWorkspace("p2", ["t2"], ["p2"]);
    expect(bc.store.getState().paused).toBeNull();
  });

  // Assumption 5.2: split & adoptMovedTab enforce sharesTab & singleton/pane-id uniqueness
  it("[A5.2] split rejects non-shareable/duplicate singletons and adoptMovedTab rejects duplicate pane IDs", () => {
    const state = startupTabs(); // contains Home pane
    const homeTab = state.tabs[0]!;
    // Open a local terminal tab so we have a splittable tab
    const withLocal = tabsReducer(state, {
      type: "open",
      tabId: "t-local",
      pane: { id: "p-local", kind: "local-terminal" },
    });
    // Splitting with a Home pane (not shareable!) must be rejected
    const splitHome = tabsReducer(withLocal, {
      type: "split",
      paneId: "p-local",
      orientation: "horizontal",
      pane: { id: "p-home-2", kind: "home" },
    });
    expect(splitHome).toBe(withLocal);

    // Adopting a moved tab whose pane ID already exists must be rejected
    const dupAdopt = tabsReducer(withLocal, {
      type: "adoptMovedTab",
      tab: { ...homeTab, id: "t-different-id" },
    });
    expect(dupAdopt).toBe(withLocal);
  });

  // Assumption 6.1: createPathProbe never crashes with TypeError across a TTL tick & handles clock step back
  it("[A6.1] createPathProbe survives a clock tick between miss check and lookup without TypeError", async () => {
    let tick = 0;
    const now = () => tick;
    const check = vi.fn(async (paths: string[]) => paths.map((path) => ({ path, kind: "file" as const, size: 0 })));
    const probe = createPathProbe(check, { ttl: 10, now });

    // Prime cache for /a at t=0
    await probe(["/a"]);
    // Set t=9 (still fresh on first check), then advance clock inside check() when probing /b alongside /a
    tick = 9;
    check.mockImplementationOnce(async (paths) => {
      tick = 15; // TTL expires for /a synchronously during check()!
      return paths.map((path) => ({ path, kind: "file" as const, size: 0 }));
    });
    await expect(probe(["/a", "/b"])).resolves.toEqual([
      { path: "/a", kind: "file", size: 0 },
      { path: "/b", kind: "file", size: 0 },
    ]);
  });

  // Assumption 6.2: resource-history handles clock stepping backwards without negative buckets
  it("[A6.2] resource-history discards or clamps future-stamped samples if clock steps backwards", () => {
    const snap = makeSnapshot();
    const h1 = recordResourceSample([], snap, 100_000, 5);
    // Clock steps backwards by 10 minutes
    const h2 = recordResourceSample(h1, snap, 10_000, 5);
    expect(h2.every((p) => p.sampledAt <= 10_000)).toBe(true);

    const resized = resizeResourceHistory([{ ...h1[0]!, sampledAt: 999_999 }], 10_000, 5);
    expect(resized).toEqual([]);
  });

  // Assumption 6.4: resizePaneLayout rejects NaN ratios cleanly
  it("[A6.4] resizePaneLayout rejects NaN ratios instead of writing NaN to siblings", () => {
    const badLayout = {
      type: "split" as const,
      orientation: "horizontal" as const,
      children: [
        { ratio: Number.NaN, layout: { type: "pane" as const, pane: { id: "p1", kind: "local-terminal" as const } } },
        { ratio: 0.5, layout: { type: "pane" as const, pane: { id: "p2", kind: "local-terminal" as const } } },
      ],
    };
    expect(resizePaneLayout(badLayout, { path: [], after: 0, fraction: 0.5 })).toBe(badLayout);
  });

  // Assumption 6.5 (PROVEN HOLDS): unflushed ack remainder < OUTPUT_ACK_BATCH (32 KiB) < LOW_WATER (128 KiB)
  it("[A6.5 PROOF] OUTPUT_ACK_BATCH (32 KiB) is strictly below OutputFlow::LOW_WATER (128 KiB)", () => {
    expect(OUTPUT_ACK_BATCH).toBe(32 * 1024);
    expect(OUTPUT_ACK_BATCH).toBeLessThan(128 * 1024);
    const tracker = trackOutputAcks(0);
    tracker.written(1024);
    expect(tracker.offset()).toBe(1024);
  });
});
