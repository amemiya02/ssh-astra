import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startI18n } from "@/i18n";
import { ConnectionHealthBanner } from "./ConnectionHealthBanner";

let root: Root | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

function render(health: "slow" | "unresponsive") {
  const onDisconnect = vi.fn();
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  act(() => root!.render(<ConnectionHealthBanner health={health} onDisconnect={onDisconnect} />));
  return { container, onDisconnect, button: () => container.querySelector("button") };
}

describe("ConnectionHealthBanner", () => {
  it("only hints at a slow Connection", () => {
    const { container, button } = render("slow");
    expect(container.querySelector('[role="status"]')!.textContent).toContain("Slow connection");
    expect(button()).toBeNull();
  });

  it("states an unresponsive Connection and offers Disconnect", () => {
    const { container, button, onDisconnect } = render("unresponsive");
    expect(container.querySelector('[role="status"]')!.textContent).toContain("Not responding");
    act(() => button()!.click());
    expect(button()!.textContent).toBe("Disconnect");
    expect(onDisconnect).toHaveBeenCalledOnce();
  });
});
