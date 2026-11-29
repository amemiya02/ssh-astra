import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { startI18n } from "@/i18n";
import type { ConnectPrompt, PromptAnswer } from "@/lib/ipc/connect";
import { ForwardPrompts } from "./ForwardPrompts";

it("asks an on-demand rule's connect questions one at a time and refuses what is left when it goes", async () => {
  startI18n();
  let ask: (prompt: ConnectPrompt) => Promise<PromptAnswer> = () => Promise.reject(new Error("not registered"));
  const watch = vi.fn((asker: typeof ask) => {
    ask = asker;
    return Promise.resolve();
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const password = (id: number, host: string): ConnectPrompt =>
    ({ type: "password", id, host, user: "dev", retry: false, canSave: false });

  try {
    await act(async () => root.render(<ForwardPrompts watch={watch} />));
    expect(watch).toHaveBeenCalledOnce();

    let first: Promise<PromptAnswer> | undefined;
    let second: Promise<PromptAnswer> | undefined;
    act(() => {
      first = ask(password(1, "db.example.test"));
      second = ask(password(2, "cache.example.test"));
    });
    expect(document.body.textContent).toContain("db.example.test");
    expect(document.body.textContent).not.toContain("cache.example.test");

    act(() => root.unmount());
    await expect(first).resolves.toEqual({ type: "password", password: null });
    await expect(second).resolves.toEqual({ type: "password", password: null });
  } finally {
    container.remove();
    vi.unstubAllGlobals();
  }
});
