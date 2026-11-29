import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { startI18n } from "@/i18n";
import type { AgentReviewRequest, WritePreview } from "@/lib/ipc/agent-review";
import { setSetting } from "@/lib/storage";
import { agentAccessSetting } from "./agent-access";
import { agentReview, openAgentReview } from "./agent-review";
import { AgentReviewDialog } from "./AgentReviewDialog";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => "rejected"), isTauri: () => false }));

let root: Root | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  startI18n();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  agentReview.setState(null, true);
  setSetting(agentAccessSetting, { enabled: false });
  document.body.innerHTML = "";
});

const hash = (char: string) => char.repeat(64);

function review(preview: WritePreview): HTMLElement {
  setSetting(agentAccessSetting, { enabled: true });
  const request: AgentReviewRequest = { kind: "fileWrite", id: 5, terminalId: 7, host: "Production", path: "/srv/app.conf", preview };
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(<AgentReviewDialog />));
  act(() => openAgentReview({ request, paneId: "pane", eligible: () => true }));
  return document.body.querySelector<HTMLElement>('[role="dialog"]')!;
}

/** Each drawn line as its sign and text, gaps as their label. */
function lines(dialog: HTMLElement): string[] {
  return Array.from(dialog.querySelectorAll("[data-diff-line], [data-diff-gap]"), (row) =>
    row.hasAttribute("data-diff-gap") ? row.textContent! : `${row.children[2]!.textContent}${row.children[3]!.textContent}`);
}

it("shows a new file as every line added", () => {
  const dialog = review({
    current: null,
    proposed: { size: 8, sha256: hash("a") },
    body: {
      kind: "diff",
      rows: [{ kind: "added", right: 1, text: "one" }, { kind: "added", right: 2, text: "two\u001b" }],
      added: 2, removed: 0, identical: false, approximate: false,
      lineEndings: { left: "none", right: "lf" }, finalNewline: { left: false, right: true },
    },
  });
  expect(dialog.textContent).toContain("New file");
  expect(dialog.textContent).toContain("8 bytes");
  expect(dialog.textContent).toContain("2 added · 0 removed");
  // Control characters from the agent are drawn visibly.
  expect(lines(dialog)).toEqual(["+one", "+two␛"]);
  expect(dialog.textContent).not.toContain("SHA-256");
});

it("shows a change as a unified diff with folded unchanged lines", () => {
  const dialog = review({
    current: { size: 120, sha256: hash("b") },
    proposed: { size: 121, sha256: hash("c") },
    body: {
      kind: "diff",
      rows: [
        { kind: "gap", from: 0, count: 6 },
        { kind: "same", left: 7, right: 7, text: "keep" },
        { kind: "removed", left: 8, text: "port = 80" },
        { kind: "added", right: 8, text: "port = 8080" },
      ],
      added: 1, removed: 1, identical: false, approximate: false,
      lineEndings: { left: "lf", right: "lf" }, finalNewline: { left: true, right: false },
    },
  });
  expect(dialog.textContent).toContain("120 bytes");
  expect(dialog.textContent).toContain("121 bytes");
  expect(lines(dialog)).toEqual(["6 unchanged lines", " keep", "−port = 80", "+port = 8080"]);
  // The core folded the run; the review cannot expand it.
  expect(dialog.querySelector("[data-diff-gap]")?.closest("button")).toBeNull();
  expect(dialog.textContent).toContain("The proposed file has no line break at the end.");
});

it("falls back to sizes and SHA-256 hashes for binary and oversized files", () => {
  let dialog = review({
    current: { size: 3, sha256: hash("d") },
    proposed: { size: 4, sha256: hash("e") },
    body: { kind: "binary" },
  });
  expect(dialog.textContent).toContain("Binary content is not shown.");
  expect(dialog.textContent).toContain(`SHA-256: ${hash("d")}`);
  expect(dialog.textContent).toContain(`SHA-256: ${hash("e")}`);
  expect(lines(dialog)).toEqual([]);
  act(() => root?.unmount());
  agentReview.setState(null, true);

  dialog = review({
    current: { size: 20 * 1024 * 1024, sha256: null },
    proposed: { size: 4, sha256: hash("f") },
    body: { kind: "tooLarge" },
  });
  expect(dialog.textContent).toContain("larger than 10 MiB, so it was not read");
  expect(dialog.textContent).toContain("20,971,520 bytes");
  expect(dialog.textContent).toContain("SHA-256: not read");
  expect(dialog.textContent).toContain(`SHA-256: ${hash("f")}`);
});

it("says so when the proposed content is the current content", () => {
  const dialog = review({
    current: { size: 4, sha256: hash("a") },
    proposed: { size: 4, sha256: hash("a") },
    body: {
      kind: "diff", rows: [], added: 0, removed: 0, identical: true, approximate: false,
      lineEndings: { left: "lf", right: "lf" }, finalNewline: { left: true, right: true },
    },
  });
  expect(dialog.textContent).toContain("The proposed content is the same as the current file.");
});
