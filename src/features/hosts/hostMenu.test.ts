import { expect, it, vi } from "vitest";
import i18n, { startI18n } from "@/i18n";
import type { Host, TemporaryHost } from "@/lib/ipc/hosts";
import type { HostListActions } from "./HostList";
import { hostMenuEntries } from "./hostMenu";

const host: Host = {
  id: "prod", name: "Production", address: "prod.local", port: 22, user: "deploy",
  auth: { type: "password" }, jumpHost: null, groupId: null, forwards: [],
};

it("offers Key sign-in setup for saved Hosts only", async () => {
  startI18n();
  await i18n.changeLanguage("en");
  const setUpKeySignIn = vi.fn();
  const actions = { isHeld: () => false, setUpKeySignIn } as unknown as HostListActions;
  const entry = (of: Host) => hostMenuEntries(of, actions, i18n.t)
    .find((item) => item.type === "item" && item.label === "Set up key sign-in…");

  const saved = entry(host);
  if (saved?.type === "item") saved.onSelect();
  expect(setUpKeySignIn).toHaveBeenCalledWith(host);

  const temporary: TemporaryHost = { ...host, temporary: true };
  expect(entry(temporary)).toBeUndefined();
});
