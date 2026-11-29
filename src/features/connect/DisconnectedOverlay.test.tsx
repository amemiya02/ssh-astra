import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, expect, it } from "vitest";
import i18n, { startI18n } from "@/i18n";
import type { ConnectionState } from "@/lib/ipc/terminal";
import { DisconnectedOverlay } from "./DisconnectedOverlay";

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
  await i18n.changeLanguage("en");
});

function shown(state: Extract<ConnectionState, { state: "disconnected" }>): string {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  act(() =>
    root.render(
      <DisconnectedOverlay host={{ id: "h", name: "web" }} state={state} steps={[]} onReconnect={() => undefined} />,
    ),
  );
  const text = container.textContent ?? "";
  act(() => root.unmount());
  container.remove();
  return text;
}

it("says the server ended the Connection on purpose, with its message", () => {
  const text = shown({
    state: "disconnected",
    kind: "serverClosed",
    reason: "Disconnected by administrator",
    reportReconnectFailure: false,
  });
  expect(text).toContain(
    "The server ended the Connection, so it was not reconnected automatically: Disconnected by administrator",
  );
  expect(text).toContain("Reconnect");
});

it("says the server ended the Connection when it gave no message", () => {
  const text = shown({ state: "disconnected", kind: "serverClosed", reason: "", reportReconnectFailure: false });
  expect(text).toContain("The server ended the Connection, so it was not reconnected automatically.");
});

it("shows a failed reconnect's reason as before", () => {
  const text = shown({ state: "disconnected", reason: "connection refused", reportReconnectFailure: true });
  expect(text).toContain("connection refused");
});
