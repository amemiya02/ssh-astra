import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";
import { startI18n } from "@/i18n";
import { localStorageBackend, setSetting, startSettings } from "@/lib/storage";
import { privacyModeSetting } from "@/features/workspace/privacy-mode";
import { notificationSetting } from "./notification-settings";
import { notifySystem, notifyTab } from "./system-notifications";

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: vi.fn(async () => undefined),
}));

it("suppresses foreground and disabled notifications and keeps each Terminal's limit independent", async () => {
  await startSettings(localStorageBackend(undefined));
  startI18n();
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const clock = vi.spyOn(performance, "now").mockReturnValue(5_000);
  const first = new AbortController();
  const second = new AbortController();
  const request = (terminal: AbortSignal, body: string) => {
    notifySystem({ category: "terminal", terminal }, () => ({ title: "Terminal notification", body }));
  };

  try {
    request(first.signal, "Foreground");
    focus.mockReturnValue(false);
    setSetting(notificationSetting, { ...notificationSetting.defaults, terminal: false });
    request(first.signal, "Disabled");
    setSetting(notificationSetting, notificationSetting.defaults);
    request(first.signal, "First Terminal");
    request(first.signal, "Throttled");
    request(second.signal, "Second Terminal");
    clock.mockReturnValue(6_000);
    request(first.signal, "One second later");
    second.abort();
    request(second.signal, "Closed Terminal");

    expect(vi.mocked(invoke).mock.calls).toEqual([
      ["notification_show", { title: "Terminal notification", body: "First Terminal" }],
      ["notification_show", { title: "Terminal notification", body: "Second Terminal" }],
      ["notification_show", { title: "Terminal notification", body: "One second later" }],
    ]);
  } finally {
    focus.mockRestore();
    clock.mockRestore();
  }
});

it("points a notification at its tab, and shows a tab's own one while the window has focus", async () => {
  await startSettings(localStorageBackend(undefined));
  startI18n();
  vi.mocked(invoke).mockClear();
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  try {
    notifySystem({ category: "reconnect" }, () => ({ title: "Lost", body: "Production" }), "work");
    focus.mockReturnValue(true);
    notifySystem({ category: "reconnect" }, () => ({ title: "Lost", body: "In front" }), "work");
    notifyTab("work", () => ({ title: "Finished", body: "ls" }));

    expect(vi.mocked(invoke).mock.calls).toEqual([
      ["notification_show", { title: "Lost", body: "Production", tab: "work" }],
      ["notification_show", { title: "Finished", body: "ls", tab: "work", whileFocused: true }],
    ]);
  } finally {
    focus.mockRestore();
  }
});

it("shows stand-ins for addresses in notifications in privacy mode", async () => {
  await startSettings(localStorageBackend(undefined));
  startI18n();
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  vi.mocked(invoke).mockClear();
  try {
    setSetting(privacyModeSetting, true);
    notifySystem({ category: "reconnect" }, () => ({ title: "10.9.8.7 reconnected", body: "deploy@10.9.8.7" }));
    notifyTab("tab-1", () => ({ title: "Done", body: "ping 10.9.8.7 finished" }));
    const sent = vi.mocked(invoke).mock.calls.map(([, args]) => args as { title: string; body: string });
    expect(sent).toHaveLength(2);
    expect(JSON.stringify(sent)).not.toContain("10.9.8.7");
    const [ip] = /(192\.0\.2|198\.51\.100|203\.0\.113)\.\d+/.exec(sent[0]!.title) ?? [];
    expect(sent[0]).toEqual({ title: `${ip} reconnected`, body: `deploy@${ip}` });
    expect(sent[1]!.body).toBe(`ping ${ip} finished`);
  } finally {
    setSetting(privacyModeSetting, false);
    focus.mockRestore();
  }
});
