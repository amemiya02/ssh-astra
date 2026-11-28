import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { startI18n } from "@/i18n";
import { privacyModeSetting } from "@/features/workspace/privacy-mode";
import { setSetting } from "@/lib/storage";
import { ToastRegion } from "./ToastRegion";
import { showToast, toastStore } from "./toastStore";

it("shows stand-ins for addresses in toasts in privacy mode", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    act(() => root.render(<TooltipProvider><ToastRegion /></TooltipProvider>));
    let id = 0;
    act(() => { id = showToast(() => "Upload to 10.9.8.7 failed", "error"); });
    expect(container.textContent).toContain("Upload to 10.9.8.7 failed");
    act(() => setSetting(privacyModeSetting, true));
    expect(container.innerHTML).not.toContain("10.9.8.7");
    expect(container.textContent).toMatch(/Upload to (192\.0\.2|198\.51\.100|203\.0\.113)\.\d+ failed/);
    act(() => toastStore.getState().dismiss(id));
  } finally {
    act(() => root.unmount());
    container.remove();
    setSetting(privacyModeSetting, false);
  }
});
