import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Dialog } from "@/components/ui/dialog";
import { startI18n } from "@/i18n";
import type { Group, Host } from "@/lib/ipc/hosts";
import { GroupDefaultsDialogContent } from "./GroupDefaultsDialog";

type Props = ComponentProps<typeof GroupDefaultsDialogContent>;

const outer: Group = { id: "g-prod", name: "Production", parentId: null, defaults: { user: "deploy", port: 2200 } };
const inner: Group = { id: "g-web", name: "Web", parentId: "g-prod", defaults: { port: 2222 } };
const bastion: Host = {
  id: "bastion", name: "Bastion", address: "bastion.local", port: 22, user: "admin",
  auth: { type: "auto" }, jumpHost: null, groupId: null, forwards: [],
};

let root: Root;
let container: HTMLDivElement;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView ??= () => {};
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  startI18n();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render(props: Partial<Props> = {}) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <Dialog open>
        <GroupDefaultsDialogContent
          group={inner}
          groups={[outer, inner]}
          hosts={[bastion]}
          save={vi.fn(async () => {})}
          onClose={vi.fn()}
          {...props}
        />
      </Dialog>,
    );
  });
}

const dialogText = () => document.querySelector('[role="dialog"]')?.textContent ?? "";
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((item) => item.textContent === name)!;
const field = (name: string) =>
  [...document.querySelectorAll<HTMLLabelElement>('[role="dialog"] label')].find((label) => label.textContent === name)!.control as HTMLInputElement;
const type = (name: string, value: string) => act(() => {
  const input = field(name);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});

describe("Group defaults dialog", () => {
  it("shows the Group's own values and what it takes from outer Groups", async () => {
    await render();
    expect(field("Port").value).toBe("2222");
    expect(field("User").value).toBe("");
    expect(dialogText()).toContain("From Group “Production”: deploy");
  });

  it("saves only the fields set here and closes", async () => {
    const save = vi.fn<Props["save"]>().mockResolvedValue(undefined);
    const onClose = vi.fn();
    await render({ save, onClose });
    type("User", " ops ");
    type("Port", "");
    await act(async () => button("Save").click());
    expect(save).toHaveBeenCalledWith("g-web", { user: "ops" });
    expect(onClose).toHaveBeenCalled();
  });

  it("keeps the dialog open with the reason when saving is refused", async () => {
    const save = vi.fn<Props["save"]>().mockRejectedValue({ kind: "jumpHostCycle", message: "the jump hosts form a loop" });
    const onClose = vi.fn();
    await render({ save, onClose });
    await act(async () => button("Save").click());
    expect(dialogText()).toContain("the jump hosts form a loop");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("refuses an invalid port before saving", async () => {
    const save = vi.fn<Props["save"]>();
    await render({ save });
    type("Port", "99999");
    await act(async () => button("Save").click());
    expect(save).not.toHaveBeenCalled();
  });
});
