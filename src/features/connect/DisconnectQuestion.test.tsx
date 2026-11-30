import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startI18n } from "@/i18n";
import { disconnectDropsMore } from "./disconnect-impact";
import { DisconnectQuestion } from "./DisconnectQuestion";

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

describe("disconnectDropsMore", () => {
  it("asks only when something besides the Terminal uses the Connection", () => {
    expect(disconnectDropsMore({ otherTerminals: 0, forwards: 0, held: false })).toBe(false);
    expect(disconnectDropsMore({ otherTerminals: 1, forwards: 0, held: false })).toBe(true);
    expect(disconnectDropsMore({ otherTerminals: 0, forwards: 2, held: false })).toBe(true);
    expect(disconnectDropsMore({ otherTerminals: 0, forwards: 0, held: true })).toBe(true);
  });
});

describe("DisconnectQuestion", () => {
  it("names what drops with the Connection and disconnects only when confirmed", () => {
    const onDisconnect = vi.fn();
    const onCancel = vi.fn();
    root = createRoot(document.body.appendChild(document.createElement("div")));
    act(() => root!.render(
      <DisconnectQuestion host="web-01" impact={{ otherTerminals: 2, forwards: 1, held: true }}
        onDisconnect={onDisconnect} onCancel={onCancel} />,
    ));
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Disconnect web-01?");
    expect(dialog.textContent).toContain("2 other Terminals");
    expect(dialog.textContent).toContain("1 running Port forward");
    expect(dialog.textContent).toContain("Connect only");
    const buttons = [...dialog.querySelectorAll("button")];
    expect(document.activeElement).toBe(buttons.find((button) => button.textContent === "Cancel"));
    act(() => buttons.find((button) => button.textContent === "Disconnect")!.click());
    expect(onDisconnect).toHaveBeenCalledOnce();
    expect(onCancel).not.toHaveBeenCalled();
  });
});
