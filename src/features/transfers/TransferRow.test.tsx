import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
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
