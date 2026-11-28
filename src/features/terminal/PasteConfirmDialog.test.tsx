import { createInstance } from "i18next";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resources } from "@/i18n/resources";
import { PasteConfirmDialog } from "./PasteConfirmDialog";
import { planPaste, type PasteChoice } from "./terminal-input";

afterEach(() => vi.unstubAllGlobals());

it.each([
  ["en", "Paste text with invisible characters?", "Line 1, column 3", "Cancel"],
  ["zh", "粘贴含不可见字符的内容？", "第 1 行，第 3 列", "取消"],
])("shows a localized warning with the character position in %s", async (lng, title, position, cancel) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const i18n = createInstance();
  await i18n.init({ resources, lng, interpolation: { escapeValue: false } });
  const text = "😀a\u202Eb";
  const plan = planPaste(text, { confirm: false, alternateScreen: false });
  if (!plan || !("ask" in plan)) throw new Error("Expected the paste to require confirmation");

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <PasteConfirmDialog paste={plan.ask} onConfirm={() => {}} onCancel={() => {}} />
        </I18nextProvider>,
      );
    });

    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.querySelector("h2")?.textContent).toBe(title);
    expect(dialog?.querySelector("pre")?.textContent).toBe("😀a[U+202E]b");
    expect(dialog?.querySelector("mark")?.title).toBe(position);
    expect(document.activeElement?.textContent).toBe(cancel);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

describe("editing the text and choosing how to send it", () => {
  const onConfirm = vi.fn<(answer: { choice: PasteChoice; text: string }) => void>();

  async function open(text: string, lineByLine = true) {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const i18n = createInstance();
    await i18n.init({ resources, lng: "en", interpolation: { escapeValue: false } });
    const plan = planPaste(text, { confirm: true, alternateScreen: false });
    if (!plan || !("ask" in plan)) throw new Error("Expected the paste to require confirmation");
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <PasteConfirmDialog paste={plan.ask} lineByLine={lineByLine} onConfirm={onConfirm} onCancel={() => {}} />
        </I18nextProvider>,
      );
    });
    return async () => {
      await act(async () => root.unmount());
      container.remove();
      onConfirm.mockReset();
    };
  }

  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
  const field = () => dialog().querySelector<HTMLTextAreaElement>('textarea[aria-label="Text to paste"]')!;
  const button = (label: string) => [...dialog().querySelectorAll("button")].find((node) => node.textContent === label);
  const edit = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(), value);
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });

  it.each([
    ["Paste", "asIs"],
    ["Join into one line", "joined"],
    ["Send line by line", "lineByLine"],
  ] as const)("answers %s with the edited text", async (label, choice) => {
    const close = await open("cd /tmp\nls");
    try {
      expect(field().value).toBe("cd /tmp\nls");
      edit("cd /var/log\nls -la");
      await act(async () => button(label)!.click());
      expect(onConfirm).toHaveBeenCalledExactlyOnceWith({ choice, text: "cd /var/log\nls -la" });
    } finally {
      await close();
    }
  });

  it("checks the edited text again for invisible characters", async () => {
    const close = await open("cd /tmp\nls");
    try {
      expect(dialog().querySelector("mark")).toBeNull();
      edit("cd /tmp\nl\u200Bs");
      expect(dialog().querySelector("h2")?.textContent).toBe("Paste text with invisible characters?");
      expect(dialog().querySelector("pre")?.textContent).toBe("cd /tmp\nl[U+200B]s");
      expect(dialog().querySelector("mark")?.title).toBe("Line 2, column 2");
      edit("cd /tmp\nls");
      expect(dialog().querySelector("h2")?.textContent).toBe("Paste 2 lines?");
      expect(dialog().querySelector("mark")).toBeNull();
    } finally {
      await close();
    }
  });

  it("counts the lines of the edited text and offers joining only for several lines", async () => {
    const close = await open("cd /tmp\nls");
    try {
      edit("ls");
      expect(dialog().querySelector("h2")?.textContent).toBe("Paste 1 line?");
      expect(button("Join into one line")).toBeUndefined();
      expect(button("Send line by line")).toBeUndefined();
      edit("");
      expect(button("Paste")?.disabled).toBe(true);
    } finally {
      await close();
    }
  });

  it("flags lines that delete, format or power off something", async () => {
    const close = await open("cd /tmp\nls");
    try {
      expect(dialog().querySelector('[data-danger]')).toBeNull();
      edit("cd /tmp\nrm -rf build");
      expect(dialog().querySelector('[data-danger]')?.textContent).toContain("Line 2");
      expect(dialog().querySelector('[data-danger] mark')?.textContent).toBe("rm -rf");
    } finally {
      await close();
    }
  });

  it("does not offer sending line by line where the Terminal cannot take it", async () => {
    const close = await open("cd /tmp\nls", false);
    try {
      expect(button("Join into one line")).toBeDefined();
      expect(button("Send line by line")).toBeUndefined();
    } finally {
      await close();
    }
  });
});
