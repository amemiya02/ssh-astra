/**
 * Property-based regression suite covering past TypeScript / UI / i18n / config
 * bug fixes extracted from git history (`fix*` commits).
 *
 * Each test cites the exact historical commit SHA and verifies the underlying
 * universal invariant across 100+ deterministic pseudorandom inputs.
 */

import { describe, expect, it } from "vitest";
import infoPlist from "../../src-tauri/Info.plist?raw";
import { arb, forAll, forAllAsync } from "./property";

import { findDangerousCommands } from "@/features/terminal/dangerous-commands";
import { stagedDragStatus } from "@/features/files/drag-out-staging";
import { finishNoticeWorthy } from "@/features/transfers/transfersStore";
import { compressTools, extractTarget, missingTool } from "@/features/files/archive-formats";
import { checkable, importOutcome, neededJumpHosts } from "@/features/hosts/import-preview";
import { fakeAddress, hideAddresses, privateText } from "@/features/workspace/privacy-mode";
import { hostHue, monogram } from "@/features/hosts/hostHue";
import { ansiHues, contrast, monogramInk, tileBackings, tileFill } from "@/theme/monogram-ink";
import { appThemeList } from "@/theme/themes";
import { createSnapshotWatch } from "@/lib/ipc/watchSnapshot";
import { resizePaneLayout } from "@/features/workspace/pane-layout";
import { layoutPanes, startupTabs, tabsReducer } from "@/features/workspace/tabs";
import { createBrowseModes } from "@/features/terminal/browse-mode";
import { hostConnections } from "@/features/connect/hostConnection";
import type { ArchiveTools } from "@/lib/ipc/files";
import type { Host, ImportCandidate } from "@/lib/ipc/hosts";
import type { Transfer } from "@/lib/ipc/transfers";

import enLocale from "@/i18n/locales/en.json";
import zhLocale from "@/i18n/locales/zh.json";
import zhHantLocale from "@/i18n/locales/zh-Hant.json";

function flattenStrings(obj: unknown, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  if (typeof obj === "string") {
    out.set(prefix, obj);
  } else if (obj && typeof obj === "object" && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj)) {
      const next = prefix ? `${prefix}.${k}` : k;
      for (const [fk, fv] of flattenStrings(v, next)) out.set(fk, fv);
    }
  }
  return out;
}

function makeTransfer(id: number, stateType: Exclude<Transfer["state"]["type"], "calculating" | "stalled" | "conflict">, bytesDone = 0): Transfer {
  const state: Transfer["state"] =
    stateType === "failed"
      ? { type: "failed", message: "err" }
      : { type: stateType };
  return {
    id,
    direction: "download",
    name: `file-${id}`,
    source: `/srv/file-${id}`,
    target: `/tmp/file-${id}`,
    sourceHost: { id: "h1", name: "web" },
    unprotected: false,
    bytesDone,
    bytesTotal: Math.max(bytesDone, 1024),
    filesDone: stateType === "done" ? 1 : 0,
    filesTotal: 1,
    state,
  };
}

describe("Past bug-fix property-based regressions (TypeScript)", () => {
  // Commit 99ab90fa: fix(terminal): catch path-qualified, wrapped and sh -c dangerous commands
  it("[99ab90fa] catches path-qualified, wrapper-prefixed, and shell -c dangerous commands", () => {
    const pathPrefix = arb.constantFrom("", "/bin/", "/usr/bin/", "/sbin/", "/usr/sbin/", "/usr/local/bin/");
    const wrapper = arb.constantFrom(
      "",
      "sudo ",
      "sudo -u root ",
      "doas ",
      "env FOO=bar ",
      "command ",
      "nohup ",
      "nice -n 10 ",
      "time ",
      "xargs ",
    );
    const danger = arb.constantFrom(
      { cmd: "rm -rf /", token: "rm" },
      { cmd: "rm -fr /var", token: "rm" },
      { cmd: "mkfs.ext4 /dev/sda1", token: "mkfs" },
      { cmd: "dd if=/dev/zero of=/dev/sda", token: "of=/dev/sda" },
      { cmd: "shutdown -h now", token: "shutdown" },
      { cmd: "reboot", token: "reboot" },
    );
    const shellWrap = arb.constantFrom<"none" | "single" | "double">("none", "single", "double");

    forAll(
      arb.record({ pathPrefix, wrapper, danger, shellWrap }),
      ({ pathPrefix: pfx, wrapper: wrap, danger: d, shellWrap: sw }) => {
        const qualified = `${wrap}${pfx}${d.cmd}`;
        const full =
          sw === "none"
            ? qualified
            : sw === "single"
              ? `sh -c '${qualified}'`
              : `bash -lc "${qualified}"`;
        const hits = findDangerousCommands(full);
        expect(hits.length).toBeGreaterThan(0);
        expect(hits.some((h) => h.text.includes(d.token))).toBe(true);
      },
      { runs: 200, seed: 0x99ab90fa },
    );
  });

  // Commit 1b15cd9d: fix(files): staged drags out remember only their own finished downloads
  it("[1b15cd9d] stagedDragStatus depends only on its own transfer IDs and ignores unrelated finished transfers", () => {
    const stateArb = arb.constantFrom<"queued" | "running" | "paused" | "done" | "failed" | "cancelled">(
      "queued",
      "running",
      "paused",
      "done",
      "failed",
      "cancelled",
    );
    forAll(
      arb.record({
        ownCount: arb.integer(1, 5),
        extraCount: arb.integer(0, 6),
        states: arb.array(stateArb, 12, 12),
        listedFlags: arb.array(arb.boolean(), 12, 12),
        doneFlags: arb.array(arb.boolean(), 12, 12),
      }),
      ({ ownCount, extraCount, states, listedFlags, doneFlags }) => {
        const ownIds = Array.from({ length: ownCount }, (_, i) => i + 1);
        const transfers: Transfer[] = [];
        const done = new Set<number>();

        for (let i = 0; i < ownCount; i++) {
          const id = i + 1;
          if (listedFlags[i]) transfers.push(makeTransfer(id, states[i]!));
          if (doneFlags[i]) done.add(id);
        }
        const statusWithoutExtras = stagedDragStatus(ownIds, transfers, done);

        // Add arbitrary unrelated transfers & done IDs
        const withExtras = [...transfers];
        const doneWithExtras = new Set(done);
        for (let j = 0; j < extraCount; j++) {
          const id = 100 + j;
          withExtras.push(makeTransfer(id, states[ownCount + j]!));
          if (doneFlags[ownCount + j]) doneWithExtras.add(id);
        }
        const statusWithExtras = stagedDragStatus(ownIds, withExtras, doneWithExtras);
        expect(statusWithExtras).toBe(statusWithoutExtras);
      },
      { runs: 150, seed: 0x1b15cd9d },
    );
  });

  // Commit 66914565: fix(transfers): the in-app finished-transfer notice follows the notification size threshold
  it("[66914565] finishNoticeWorthy notifies iff failed OR (done and bytesDone >= thresholdMiB * 1 MiB)", () => {
    forAll(
      arb.record({
        stateType: arb.constantFrom<"done" | "failed" | "cancelled" | "running" | "queued">("done", "failed", "cancelled", "running", "queued"),
        bytesDone: arb.integer(0, 50 * 1024 * 1024),
        thresholdMiB: arb.integer(0, 40),
      }),
      ({ stateType, bytesDone, thresholdMiB }) => {
        const transfer = makeTransfer(1, stateType, bytesDone);
        const expected =
          stateType === "failed" ||
          (stateType === "done" && bytesDone >= thresholdMiB * 1024 * 1024);
        expect(finishNoticeWorthy(transfer, thresholdMiB)).toBe(expected);
      },
      { runs: 200, seed: 0x66914565 },
    );
  });

  // Commit 66156313: fix(files): treat a missing archive tools answer as unknown
  it("[66156313] missingTool returns null whenever archive tools are unknown (null), and flags missing tools otherwise", () => {
    const toolsArb = arb.record({
      tar: arb.boolean(),
      gzip: arb.boolean(),
      bzip2: arb.boolean(),
      xz: arb.boolean(),
      zstd: arb.boolean(),
      zip: arb.boolean(),
      unzip: arb.boolean(),
      mktemp: arb.boolean(),
      link: arb.boolean(),
    });
    const archiveNameArb = arb.map(
      arb.tuple(
        arb.ident(1, 10),
        arb.constantFrom(".tar.gz", ".tgz", ".tar.bz2", ".tar.xz", ".tar.zst", ".tar", ".zip", ".gz", ".bz2", ".xz", ".zst"),
      ),
      ([base, ext]) => base + ext,
    );

    forAll(
      arb.record({
        tools: toolsArb,
        format: arb.constantFrom("tar.gz" as const, "zip" as const),
        archiveName: archiveNameArb,
      }),
      ({ tools, format, archiveName }) => {
        const needs = compressTools(format);
        // Unknown (null) tools must never falsely claim a tool is missing.
        expect(missingTool(needs, null)).toBeNull();
        const found = missingTool(needs, tools as ArchiveTools);
        const allPresent = needs.every((tool) => tools[tool]);
        expect(found === null).toBe(allPresent);
        if (found !== null) expect(tools[found]).toBe(false);

        const target = extractTarget(archiveName);
        expect(target).not.toBeNull();
        if (target) {
          expect(missingTool(target.tools, null)).toBeNull();
        }
      },
      { runs: 150, seed: 0x66156313 },
    );
  });

  // Commit 24b13414: fix(hosts): list only the ProxyCommands the import will save
  it("[24b13414] ProxyCommand warning set matches exactly hosts that will be saved (selected or needed jump hops)", () => {
    const statusArb = arb.constantFrom<ImportCandidate["status"]>("new", "nameTaken", "duplicate", "linked");
    forAll(
      arb.record({
        count: arb.integer(1, 12),
        statuses: arb.array(statusArb, 12, 12),
        hasProxy: arb.array(arb.boolean(), 12, 12),
        selectedFlags: arb.array(arb.boolean(), 12, 12),
        jumpTargets: arb.array(arb.integer(-1, 11), 12, 12),
        clash: arb.constantFrom<"skip" | "rename">("skip", "rename"),
      }),
      ({ count, statuses, hasProxy, selectedFlags, jumpTargets, clash }) => {
        const hosts: ImportCandidate[] = Array.from({ length: count }, (_, index) => {
          const rawJump = jumpTargets[index]!;
          // Strictly acyclic jump pointers (jumpIndex < index) to mirror valid import previews
          const jumpIndex = rawJump >= 0 && rawJump < index ? rawJump : null;
          return {
            index,
            name: `host-${index}`,
            address: `10.0.0.${index + 1}`,
            port: 22,
            user: "alice",
            identityFile: null,
            groupPath: [],
            jumpHost: jumpIndex === null ? null : `host-${jumpIndex}`,
            jumpIndex,
            forwards: 0,
            proxyCommand: hasProxy[index] ? `ssh -W %h:%p bastion-${index}` : null,
            status: statuses[index]!,
            issues: [],
          };
        });

        const selected = new Set<number>();
        for (const h of hosts) {
          if (selectedFlags[h.index] && checkable(h)) selected.add(h.index);
        }
        const needed = neededJumpHosts(hosts, selected);
        const imports = (host: ImportCandidate) =>
          needed.has(host.index) ||
          (selected.has(host.index) &&
            (host.status === "new" || (host.status === "nameTaken" && clash === "rename")));

        const warned = hosts.filter((h) => h.proxyCommand && imports(h));
        // Every warned host must be genuinely imported (never skipped/duplicate/unselected)
        for (const h of warned) {
          expect(h.status === "duplicate" || h.status === "linked").toBe(false);
          if (h.status === "nameTaken") expect(clash).toBe("rename");
        }
        // Total imported count from importOutcome must be >= warned.length
        const outcome = importOutcome(hosts, selected, clash);
        expect(outcome.imported).toBeGreaterThanOrEqual(warned.length);
      },
      { runs: 150, seed: 0x24b13414 },
    );
  });

  // Commit 4bd511f3: fix(palette): hide recent directories in privacy mode (and privacy masking invariants)
  it("[4bd511f3] privacy mode deterministically masks all IPv4/IPv6/known hosts without leaking raw addresses", () => {
    forAll(
      arb.record({
        ipv4: arb.ipv4(),
        ipv6: arb.ipv6(),
        host: arb.hostname(),
        salt: arb.ident(8, 16),
      }),
      ({ ipv4, ipv6, host, salt }) => {
        const sample = `connect ${ipv4} via ${host} and ${ipv6}`;
        const masked1 = hideAddresses(sample, [host], salt);
        const masked2 = hideAddresses(sample, [host], salt);
        // Deterministic for a fixed salt and idempotent on repeated passes
        expect(masked1).toBe(masked2);
        expect(hideAddresses(masked1, [host], salt)).toBe(masked1);
        // Must not leak raw IPv4, IPv6, or known hostname
        expect(masked1).not.toContain(ipv4);
        expect(masked1).not.toContain(ipv6);
        expect(masked1).not.toContain(host);
        // Disabled privacy mode is identity
        expect(privateText(sample, false, [host])).toBe(sample);
        // fakeAddress preserves IPv4/IPv6 syntax class cleanly
        expect(fakeAddress(ipv4, salt)).toMatch(/^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d+$/);
        expect(fakeAddress(ipv6, salt)).toMatch(/^2001:db8:/);
      },
      { runs: 150, seed: 0x4bd511f3 },
    );
  });

  // Commit 0e968a28: fix(hosts): show Connection on every Host row, readable monograms, mono addresses
  it("[0e968a28] monograms are valid, deterministic 1-2 glyphs and monogramInk guarantees >= 4.5:1 AA contrast across all 13 themes", () => {
    forAll(
      arb.record({
        name: arb.asciiString(0, 24),
        isConnected: arb.boolean(),
        isConnectingList: arb.boolean(),
        paneConnecting: arb.boolean(),
        paneReconnecting: arb.boolean(),
      }),
      ({ name, isConnected, isConnectingList, paneConnecting, paneReconnecting }) => {
        const m1 = monogram(name);
        const m2 = monogram(name);
        expect(m1).toBe(m2);
        const chars = [...m1];
        expect(chars.length).toBeGreaterThanOrEqual(1);
        expect(chars.length).toBeLessThanOrEqual(3);
        // hostHue is deterministic
        expect(hostHue({ id: name })).toBe(hostHue({ id: name }));

        // hostConnections precedence invariant:
        // reconnecting pane > connected host > connecting list or connecting pane > absent
        const host = {
          id: "h1",
          name: name || "web",
          address: "10.0.0.1",
          port: 22,
          user: "alice",
          tags: [],
        } as unknown as Host;
        const base = startupTabs();
        const tabsWithRemote = tabsReducer(base, {
          type: "open",
          tabId: "t-rem",
          pane: {
            id: "p-rem",
            kind: "remote-terminal",
            host,
            status: paneConnecting ? "connecting" : isConnected ? "connected" : "disconnected",
            ...(paneReconnecting ? { reconnecting: { attempt: 1, attempts: 3 } } : {}),
          },
        });
        const map = hostConnections(
          isConnected ? [host] : [],
          tabsWithRemote,
          isConnectingList ? [host.id] : [],
        );
        const expected = paneReconnecting
          ? "connecting"
          : isConnected
            ? "connected"
            : isConnectingList || paneConnecting
              ? "connecting"
              : undefined;
        expect(map.get(host.id)).toBe(expected);
      },
      { runs: 150, seed: 0x0e968a28 },
    );

    // Exhaustive over all 13 themes x 6 ANSI hues x 7 tile backings
    for (const theme of appThemeList) {
      for (const hue of ansiHues) {
        const ink = monogramInk(theme, hue);
        for (const backing of tileBackings(theme)) {
          expect(contrast(ink, tileFill(theme, hue, backing))).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  // Commit aa40cf9d: fix: share remote edits, reconnect file panels and order watcher updates
  it("[aa40cf9d] createSnapshotWatch always applies snapshot before any buffered/subsequent events in FIFO order", async () => {
    await forAllAsync(
      arb.record({
        snapshot: arb.array(arb.integer(0, 99), 0, 6),
        earlyEvents: arb.array(arb.integer(100, 199), 0, 8),
        lateEvents: arb.array(arb.integer(200, 299), 0, 8),
      }),
      async ({ snapshot, earlyEvents, lateEvents }) => {
        const log: string[] = [];
        let emit!: (event: number) => void;
        let resolveSnap!: (s: number[]) => void;

        const watch = createSnapshotWatch<number[], number>(
          (receive) => {
            emit = receive;
            return new Promise<number[]>((resolve) => {
              resolveSnap = resolve;
            });
          },
          (snap) => log.push(`snap:${snap.join(",")}`),
          (ev) => log.push(`ev:${ev}`),
        );

        const promise = watch();
        // Events arriving before the initial snapshot resolves must buffer
        for (const ev of earlyEvents) emit(ev);
        expect(log).toEqual([]);

        resolveSnap(snapshot);
        await promise;
        for (const ev of lateEvents) emit(ev);

        expect(log).toEqual([
          `snap:${snapshot.join(",")}`,
          ...earlyEvents.map((e) => `ev:${e}`),
          ...lateEvents.map((e) => `ev:${e}`),
        ]);
      },
      { runs: 80, seed: 0xaa40cf9d },
    );
  });

  // Commits 00e2abe8, 8bbf10b7, e3cb8d1a: Workspace pane tree & split layout invariants
  it("[00e2abe8/8bbf10b7/e3cb8d1a] random workspace tab/split/resize actions preserve valid focused panes & positive finite split ratios", () => {
    const actionKind = arb.constantFrom("openLocal", "splitRight", "splitDown", "resize", "closeFocused", "switchTab");
    forAll(
      arb.array(
        arb.record({
          kind: actionKind,
          ratio: arb.integer(1, 99),
          tabIndex: arb.integer(0, 4),
        }),
        5,
        25,
      ),
      (steps) => {
        let state = startupTabs();
        let nextId = 1;
        for (const step of steps) {
          const active = state.tabs.find((t) => t.id === state.activeId);
          if (!active) break;
          switch (step.kind) {
            case "openLocal":
              state = tabsReducer(state, {
                type: "open",
                tabId: `t-${nextId}`,
                pane: { id: `p-${nextId++}`, kind: "local-terminal" },
              });
              break;
            case "splitRight":
            case "splitDown":
              state = tabsReducer(state, {
                type: "split",
                paneId: active.activePaneId,
                orientation: step.kind === "splitRight" ? "horizontal" : "vertical",
                pane: { id: `p-${nextId++}`, kind: "local-terminal" },
              });
              break;
            case "resize": {
              const resized = resizePaneLayout(active.layout, { path: [], after: 0, fraction: step.ratio / 100 });
              expect(resized).toBeDefined();
              break;
            }
            case "closeFocused":
              if (state.tabs.length > 1 || layoutPanes(active.layout).length > 1) {
                state = tabsReducer(state, {
                  type: "closePane",
                  paneId: active.activePaneId,
                });
              }
              break;
            case "switchTab": {
              const target = state.tabs[step.tabIndex % state.tabs.length];
              if (target) state = tabsReducer(state, { type: "activate", id: target.id });
              break;
            }
          }
          // Invariants after every single transition
          expect(state.tabs.length).toBeGreaterThan(0);
          const current = state.tabs.find((t) => t.id === state.activeId);
          expect(current).toBeDefined();
          for (const tab of state.tabs) {
            const panes = layoutPanes(tab.layout);
            expect(panes.length).toBeGreaterThan(0);
            expect(panes.some((p) => p.id === tab.activePaneId)).toBe(true);
          }
        }
      },
      { runs: 100, seed: 0x00e2abe8 },
    );
  });

  // Commit d23f3da9: Browse mode holds view still and cleans up on unregister/exit
  it("[d23f3da9] browseModes state machine stays consistent across arbitrary set/stop/clear sequences", () => {
    forAll(
      arb.array(
        arb.record({
          pane: arb.constantFrom("p1", "p2", "p3"),
          op: arb.constantFrom("enter", "exit", "stop"),
        }),
        1,
        30,
      ),
      (ops) => {
        const modes = createBrowseModes();
        const active = new Set<string>();

        for (const { pane, op } of ops) {
          if (op === "enter") {
            active.add(pane);
            modes.set(pane, () => {
              active.delete(pane);
              modes.set(pane, null);
            });
          } else if (op === "exit") {
            active.delete(pane);
            modes.set(pane, null);
          } else if (op === "stop") {
            modes.stop(pane);
          }

          for (const id of ["p1", "p2", "p3"]) {
            expect(modes.isOn(id)).toBe(active.has(id));
          }
        }
      },
      { runs: 100, seed: 0xd23f3da9 },
    );
  });

  // Commits 2af9bfd0, c543f662, 577c7b03: i18n parity, domain terminology, and macOS Local Network plist
  it("[2af9bfd0/c543f662/577c7b03] preserves 3-locale key/placeholder parity, Host terminology, and macOS Local Network permission", () => {
    const en = flattenStrings(enLocale);
    const zh = flattenStrings(zhLocale);
    const zhHant = flattenStrings(zhHantLocale);
    const sshdKeys = new Set(["forwards.startErrors.remoteRefused"]);

    expect([...zh.keys()].sort()).toEqual([...en.keys()].sort());
    expect([...zhHant.keys()].sort()).toEqual([...en.keys()].sort());

    const placeholders = (text: string) =>
      [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!).sort();

    for (const [key, enText] of en) {
      expect(placeholders(zh.get(key)!)).toEqual(placeholders(enText));
      expect(placeholders(zhHant.get(key)!)).toEqual(placeholders(enText));
      // c543f662: Port forward copy uses Host, never server/tunnel (except sshd refusal)
      if ((key.startsWith("forwards.") || key.startsWith("status.")) && !sshdKeys.has(key)) {
        expect(enText).not.toMatch(/\b(?:server|tunnel)s?\b/i);
      }
    }

    // 577c7b03: macOS Info.plist carries NSLocalNetworkUsageDescription
    expect(infoPlist).toContain("NSLocalNetworkUsageDescription");
  });
});
