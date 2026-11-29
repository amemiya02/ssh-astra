import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { startI18n } from "@/i18n";
import { SyncDialogs } from "./SyncDialogs";
import { syncStore } from "./sync-store";

beforeAll(startI18n);

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  act(() => root.render(<SyncDialogs />));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  syncStore.setState({ status: null, setup: { type: "idle" } });
  vi.unstubAllGlobals();
});

const button = (text: string) => [...document.body.querySelectorAll("button")].find((item) => item.textContent === text);

function type(label: string, value: string) {
  const input = [...document.body.querySelectorAll("label")].find((item) => item.textContent === label)!;
  const field = document.getElementById(input.htmlFor) as HTMLInputElement;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setValue.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return field;
}

it("offers a folder or a WebDAV address, and warns when the password would travel unencrypted", () => {
  act(() => syncStore.getState().startSetup());
  expect(button("Folder…")).toBeTruthy();
  act(() => button("WebDAV…")!.click());
  expect(syncStore.getState().setup).toMatchObject({ type: "webdav" });

  type("Address", "https://dav.example/sync");
  expect(document.body.textContent).not.toContain("unencrypted");
  type("Address", "http://nas.lan/sync");
  expect(document.body.textContent).toContain("unencrypted");
  expect(type("Password", "secret").type).toBe("password");
});

it("shows why the WebDAV address was refused", () => {
  act(() => syncStore.setState({ setup: { type: "webdav", busy: false, error: "certificate" } }));
  expect(document.body.textContent).toContain("The Sync target’s certificate isn’t trusted.");
  act(() => syncStore.setState({ setup: { type: "webdav", busy: false, error: "unauthorized" } }));
  expect(document.body.textContent).toContain("The Sync target refused the sign-in.");
});
