import { Terminal } from "@xterm/xterm";
import { afterEach, expect, it } from "vitest";
import { attachMouseReporting, type MouseReporting } from "./xterm-mouse";

let cleanUp: (() => void) | undefined;
afterEach(() => cleanUp?.());

async function terminal(setup: string) {
  const xterm = new Terminal({ allowProposedApi: true });
  const container = document.body.appendChild(document.createElement("div"));
  const target = container.appendChild(document.createElement("div"));
  const mouse: MouseReporting = attachMouseReporting(xterm, container);
  await new Promise<void>((resolve) => xterm.write(setup, resolve));
  const sent: string[] = [];
  const onData = xterm.onData((data) => sent.push(data));
  cleanUp = () => {
    onData.dispose();
    mouse.dispose();
    xterm.dispose();
    container.remove();
  };
  const wheel = (init: WheelEventInit) => {
    const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaMode: WheelEvent.DOM_DELTA_LINE, ...init });
    target.dispatchEvent(event);
    return event;
  };
  return { sent, wheel };
}

const alternateScreen = "\x1b[?1049h";

it("sends an arrow key for each line Alt+wheel scrolls in a full-screen program", async () => {
  const screen = await terminal(alternateScreen);
  expect(screen.wheel({ altKey: true, deltaY: 3 }).defaultPrevented).toBe(true);
  screen.wheel({ altKey: true, deltaY: -1 });
  expect(screen.sent).toEqual(["\x1b[B\x1b[B\x1b[B", "\x1b[A"]);
});

it("keeps wheel distance short of a line for the next Alt+wheel", async () => {
  const screen = await terminal(alternateScreen);
  screen.wheel({ altKey: true, deltaY: 0.5 });
  expect(screen.sent).toEqual([]);
  screen.wheel({ altKey: true, deltaY: 0.5 });
  expect(screen.sent).toEqual(["\x1b[B"]);
});

it("sends application cursor keys when the program asked for them", async () => {
  const screen = await terminal(`${alternateScreen}\x1b[?1h`);
  screen.wheel({ altKey: true, deltaY: -2 });
  expect(screen.sent).toEqual(["\x1bOA\x1bOA"]);
});

it.each([
  ["on the main screen", ""],
  ["while the program reports the mouse", `${alternateScreen}\x1b[?1000h`],
])("leaves Alt+wheel alone %s", async (_, setup) => {
  const screen = await terminal(setup);
  expect(screen.wheel({ altKey: true, deltaY: 3 }).defaultPrevented).toBe(false);
  expect(screen.sent).toEqual([]);
});

it("leaves the wheel alone without Alt, or with another modifier too", async () => {
  const screen = await terminal(alternateScreen);
  for (const modifiers of [{}, { altKey: true, shiftKey: true }, { altKey: true, ctrlKey: true }, { altKey: true, metaKey: true }]) {
    expect(screen.wheel({ ...modifiers, deltaY: 3 }).defaultPrevented).toBe(false);
  }
  expect(screen.sent).toEqual([]);
});
