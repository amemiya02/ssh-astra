import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { hostsStore } from "@/features/hosts/hostsStore";
import { triggerSetting } from "@/features/terminal/triggers";
import { startI18n } from "@/i18n";
import type { Host } from "@/lib/ipc/hosts";
import { getSetting, setSetting } from "@/lib/storage";
import { TriggersSection } from "./triggers-section";

beforeAll(startI18n);

const host = (id: string, name: string, tags?: string[]): Host => ({
  id, name, address: `${id}.local`, port: 22, user: "deploy", auth: { type: "password" }, jumpHost: null, groupId: null, forwards: [], tags,
});

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const original = hostsStore.getState().tree;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  hostsStore.setState({ tree: { groups: [], hosts: [host("h1", "web-01", ["prod"]), host("h2", "db-01", ["prod", "db"])] } });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  act(() => root.render(<TriggersSection />));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  setSetting(triggerSetting, { rules: [] });
  hostsStore.setState({ tree: original });
  vi.unstubAllGlobals();
});

const setValue = (element: HTMLInputElement | HTMLSelectElement, value: string) => act(() => {
  const prototype = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
});
const field = <T extends HTMLElement>(label: string) => document.querySelector<T>(`[aria-label="${label}"]`)!;
const button = (text: string) => [...document.querySelectorAll("button")].find((item) => item.textContent === text)!;
const click = (element: HTMLElement) => act(() => element.click());
const saved = () => getSetting(triggerSetting).rules;

it("adds a Trigger, refusing a pattern that matches an empty line", () => {
  click(button("Add Trigger"));
  const save = button("Save");
  expect(save.disabled).toBe(true);

  setValue(field("Name"), "OOM");
  setValue(field<HTMLSelectElement>("Pattern type"), "regex");
  setValue(field("Pattern"), "(oom)?");
  expect(document.querySelector('[role="status"]')?.textContent).toBe("This pattern can match an empty line. Make it match some text.");
  expect(save.disabled).toBe(true);
  setValue(field("Pattern"), "out of memory|oom-killer");

  setValue(field<HTMLSelectElement>("Action"), "hint");
  setValue(field("Hint text"), "Check the memory limits");
  setValue(field<HTMLSelectElement>("Applies to"), "tags");
  expect(save.disabled).toBe(true);
  expect([...document.querySelectorAll('[aria-label="Tags"] label')].map((label) => label.textContent)).toEqual(["db", "prod"]);
  click(field("prod"));
  setValue(field("Cooldown in seconds"), "60");
  click(save);

  expect(saved()).toEqual([{
    id: expect.any(String),
    name: "OOM",
    pattern: "out of memory|oom-killer",
    kind: "regex",
    enabled: true,
    scope: { type: "tags", tags: ["prod"] },
    action: { type: "hint", text: "Check the memory limits" },
    cooldownSeconds: 60,
  }]);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(container.querySelector('[aria-label="Triggers"] li')?.textContent).toContain("OOM");
});

it("adds a Trigger that types text, warning that the text is saved in plain text", () => {
  click(button("Add Trigger"));
  setValue(field("Name"), "Confirm");
  setValue(field("Pattern"), "continue");
  setValue(field<HTMLSelectElement>("Action"), "send");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("never put a password here");
  const save = button("Save");
  setValue(field("Text to type"), "  \t ");
  expect(save.disabled).toBe(true);
  setValue(field("Text to type"), "Continue now");
  expect(document.querySelector('[role="status"]')?.textContent).toBe("This pattern matches the text it types, so it would fire again on its own echo.");
  expect(save.disabled).toBe(true);
  setValue(field("Text to type"), " y ");
  click(field("Press Enter after the text"));
  click(save);

  expect(saved()).toEqual([expect.objectContaining({ name: "Confirm", action: { type: "send", text: "y", enter: false } })]);
  expect(container.querySelector('[aria-label="Triggers"] li')?.textContent).toContain("Type text");
});

it("edits, turns off and removes a Trigger", () => {
  act(() => setSetting(triggerSetting, { rules: [{
    id: "t1", name: "Disk", pattern: "No space left", kind: "text", enabled: true,
    scope: { type: "all" }, action: { type: "notify" }, cooldownSeconds: 10,
  }] }));

  click(field("Edit Disk"));
  setValue(field<HTMLSelectElement>("Action"), "highlight");
  setValue(field<HTMLSelectElement>("Highlight colour"), "magenta");
  setValue(field<HTMLSelectElement>("Applies to"), "hosts");
  click(field("db-01"));
  click(button("Save"));
  expect(saved()[0]).toMatchObject({ id: "t1", action: { type: "highlight", hue: "magenta" }, scope: { type: "hosts", hostIds: ["h2"] } });

  click(field("Edit Disk"));
  setValue(field("Name"), "Changed my mind");
  click(button("Cancel"));
  expect(saved()[0]?.name).toBe("Disk");

  click(field("Turn on Disk"));
  expect(saved()[0]?.enabled).toBe(false);
  click(field("Remove Disk"));
  expect(saved()).toEqual([]);
});
