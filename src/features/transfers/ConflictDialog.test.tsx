import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { startI18n } from "@/i18n";
import type { Transfer } from "@/lib/ipc/transfers";
import { ConflictDialog } from "./ConflictDialog";
import { transfersStore } from "./transfersStore";

const asking: Transfer = {
  id: 7, direction: "upload", name: "site", source: "/tmp/site", target: "/srv/site",
  targetHost: { id: "web", name: "web" },
  state: {
    type: "conflict",
    path: "/srv/site/index.html",
    source: { size: 2048, modified: 1_700_000_000 },
    destination: { size: 1024, modified: null },
  },
  unprotected: false, bytesDone: 0, bytesTotal: 2048, filesDone: 0, filesTotal: 1,
};

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

function render(transfer: Transfer = asking) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
  const answer = vi.fn(() => Promise.resolve());
  const original = transfersStore.getState();
  act(() => transfersStore.setState({ transfers: [transfer], answer }));
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  act(() => root.render(<TooltipProvider><ConflictDialog /></TooltipProvider>));
  cleanups.push(() => {
    act(() => root.unmount());
    container.remove();
    act(() => transfersStore.setState({ transfers: original.transfers, answer: original.answer }));
  });
  const button = (name: string) =>
    [...document.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent === name)!;
  const checkbox = (name: string) =>
    [...document.querySelectorAll("label")].find((l) => l.textContent === name)!
      .querySelector<HTMLElement>("[role=checkbox]")!;
  return { answer, button, checkbox };
}

it("shows the size and time of both files", () => {
  render();
  const text = document.body.textContent!;
  expect(text).toContain("/srv/site/index.html");
  expect(text).toContain("2 KiB");
  expect(text).toContain("1 KiB");
  expect(text).toContain("Unknown time");
  expect(text).toContain(new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" })
    .format(1_700_000_000 * 1000));
});

it("answers for this file, or for the rest of its batch when asked to", () => {
  const { answer, button, checkbox } = render();
  act(() => button("Keep both").click());
  expect(answer).toHaveBeenLastCalledWith(7, "keepBoth");

  act(() => checkbox("Do the same for the rest of this batch").click());
  act(() => button("Replace if newer").click());
  expect(answer).toHaveBeenLastCalledWith(7, "overwriteIfNewerAll");
  // The box starts cleared for the next question.
  act(() => button("Skip").click());
  expect(answer).toHaveBeenLastCalledWith(7, "skip");
});

it("into an elevated File panel says it runs as root and asks before each replacement", () => {
  const { answer, button, checkbox } = render({ ...asking, targetHost: { id: "web", name: "web", elevatedFs: 9 } });
  expect(document.body.textContent).toContain("Runs as root through sudo on web.");
  const forRest = "Skip or keep both for the rest of this batch (each replacement as root is asked)";
  act(() => checkbox(forRest).click());
  act(() => button("Replace").click());
  expect(answer).toHaveBeenLastCalledWith(7, "overwrite");
  act(() => checkbox(forRest).click());
  act(() => button("Skip").click());
  expect(answer).toHaveBeenLastCalledWith(7, "skipAll");
});
