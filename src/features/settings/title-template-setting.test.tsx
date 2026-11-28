import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { startI18n } from "@/i18n";
import { TitleTemplateSetting } from "./title-template-setting";

beforeAll(() => {
  startI18n();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

function render(value: string, onCommit = vi.fn()) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  act(() => root.render(<TitleTemplateSetting value={value} onCommit={onCommit} />));
  cleanup = () => {
    act(() => root.unmount());
    container.remove();
  };
  const input = container.querySelector<HTMLInputElement>('[aria-label="Tab title template"]')!;
  const preview = () => [...container.querySelectorAll("[data-title-preview]")].map((row) => row.textContent);
  const type = (text: string) => act(() => {
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return { input, preview, type, onCommit };
}

it("previews the template while it is typed, with and without a running command", () => {
  const { input, preview, type, onCommit } = render("{dir} — {command}");
  expect(input.value).toBe("{dir} — {command}");
  expect(preview()).toEqual(["Running a commandapp — npm run build", "At the promptapp"]);

  type("{host}: {dir} {progress}");
  expect(preview()).toEqual(["Running a commandweb-01: app 42%", "At the promptweb-01: app"]);
  expect(onCommit).not.toHaveBeenCalled();

  act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(onCommit).toHaveBeenCalledWith("{host}: {dir} {progress}");
});

it("previews the Host name when the template leaves nothing", () => {
  const { preview, type } = render("{command}");
  expect(preview()).toEqual(["Running a commandnpm run build", "At the promptweb-01"]);
  type("{title}");
  expect(preview()).toEqual(["Running a commandvim", "At the promptweb-01"]);
});
