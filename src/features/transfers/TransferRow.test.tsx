import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { startI18n } from "@/i18n";
import { privacyModeSetting } from "@/features/workspace/privacy-mode";
import type { Transfer } from "@/lib/ipc/transfers";
import { setSetting } from "@/lib/storage";
import { TransferRow } from "./TransferRow";

const failed: Transfer = {
  id: 1, direction: "upload", name: "app.tar", source: "/tmp/app.tar", target: "/srv/app.tar",
  targetHost: { id: "tmp", name: "deploy@10.9.8.7", temporary: true },
  state: { type: "failed", message: "connection to 10.9.8.7 reset" },
  unprotected: false, bytesDone: 0, bytesTotal: 10, filesDone: 0, filesTotal: 1,
};

it("shows a Temporary Host and a failure with stand-in addresses in privacy mode", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
  setSetting(privacyModeSetting, true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    act(() => root.render(<TooltipProvider><ul><TransferRow transfer={failed} speed={undefined} /></ul></TooltipProvider>));
    expect(container.innerHTML).not.toContain("10.9.8.7");
    expect(container.innerHTML).not.toContain("deploy@");
    const [ip] = /(192\.0\.2|198\.51\.100|203\.0\.113)\.\d+/.exec(container.textContent!) ?? [];
    expect(container.textContent).toContain(`connection to ${ip} reset`);
    expect(container.querySelector("[title]")?.getAttribute("title")).toContain(`${ip} · /srv/app.tar`);
  } finally {
    act(() => root.unmount());
    container.remove();
    setSetting(privacyModeSetting, false);
  }
});

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

function render(transfer: Transfer, speed?: number) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  act(() => root.render(<TooltipProvider><ul><TransferRow transfer={transfer} speed={speed} /></ul></TooltipProvider>));
  cleanups.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  return {
    container,
    buttons: () => [...container.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? b.textContent),
  };
}

const folder: Transfer = {
  id: 2, direction: "download", name: "site", source: "/srv/site", target: "/tmp/site",
  sourceHost: { id: "web", name: "web" },
  state: { type: "running" }, unprotected: false, bytesDone: 0, bytesTotal: 0, filesDone: 0, filesTotal: 0,
};

it("shows a folder still being walked as calculating with the files found, not as 0%", () => {
  const row = render({ ...folder, state: { type: "calculating", files: 12345 } });
  expect(row.container.textContent).toContain("Calculating… 12,345 files found");
  expect(row.container.textContent).not.toContain("0%");
  expect(row.container.querySelector("[role=progressbar]")?.hasAttribute("aria-valuenow")).toBe(false);
  expect(row.buttons()).toEqual(["Pause", "Cancel"]);
});

it("shows a stalled transfer with its progress and lets it be retried", () => {
  const stalled: Transfer = {
    ...folder, state: { type: "stalled" }, bytesDone: 512 * 1024, bytesTotal: 2048 * 1024, filesDone: 1, filesTotal: 4,
  };
  const row = render(stalled, 1000);
  expect(row.container.textContent).toContain("Stalled: nothing has moved for a while · 512 KiB of 2 MiB · 1 of 4 files");
  expect(row.container.textContent).toContain("25%");
  expect(row.container.textContent).not.toContain("/s");
  expect(row.buttons()).toEqual(["Pause", "Retry", "Cancel"]);
});

it("gives a running transfer's speed in the units of its sizes", () => {
  const row = render({ ...folder, bytesDone: 1024, bytesTotal: 4096, filesTotal: 1 }, 1536);
  expect(row.container.textContent).toContain("1 KiB of 4 KiB · 1.5 KiB/s");
});
