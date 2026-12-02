import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import i18n, { startI18n } from "@/i18n";
import { privacyModeSetting } from "@/features/workspace/privacy-mode";
import type { CommandError } from "@/lib/ipc/connect";
import { openExternalUrl } from "@/lib/ipc/system";
import { setSetting } from "@/lib/storage";
import { ConnectErrorPanel, type ConnectErrorFixes } from "./ConnectErrorPanel";

vi.mock("@/lib/ipc/system", () => ({ openExternalUrl: vi.fn(() => Promise.resolve()) }));

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
  await i18n.changeLanguage("en");
});

afterEach(() => setSetting(privacyModeSetting, false));

function shown(error: CommandError, addresses?: string[]): string {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  act(() => root.render(<ConnectErrorPanel error={error} addresses={addresses} />));
  const html = container.innerHTML;
  act(() => root.unmount());
  container.remove();
  return html;
}

const fakeIpv4 = /(192\.0\.2|198\.51\.100|203\.0\.113)\.\d+/;

it("shows the error as it came with privacy mode off", () => {
  const html = shown({ kind: "unreachable", message: "could not reach db.corp.lan (10.9.8.7)" }, ["db.corp.lan"]);
  expect(html).toContain("could not reach db.corp.lan (10.9.8.7)");
});

it("shows stand-ins for addresses in the message, a Jump host's name and a changed host key's host in privacy mode", () => {
  setSetting(privacyModeSetting, true);
  const unreachable = shown({
    kind: "unreachable", message: "could not reach db.corp.lan (10.9.8.7)", details: { jumpHost: "10.9.8.1" },
  }, ["db.corp.lan"]);
  expect(unreachable).not.toMatch(/db\.corp\.lan|10\.9\.8\.[17]/);
  expect(unreachable).toMatch(new RegExp(`could not reach host-[0-9a-f]{6}\\.example\\.com \\(${fakeIpv4.source}\\)`));

  const keyUnreadable = shown({ kind: "keyUnreadable", message: "", details: { keyPath: "/k", reason: "fetching from 10.9.8.7 failed" } });
  expect(keyUnreadable).toMatch(new RegExp(`fetching from ${fakeIpv4.source} failed`));

  const mismatch = shown({
    kind: "hostKeyMismatch", message: "",
    details: { host: "10.9.8.7", fingerprint: "SHA256:new", knownFingerprint: "SHA256:old", line: 3, knownHostsPath: "/k" },
  });
  expect(mismatch).not.toContain("10.9.8.7");
  expect(mismatch).toMatch(fakeIpv4);
  expect(mismatch).toContain("SHA256:new");
});

it("makes web addresses in a ProxyCommand's output links that open through the opener", () => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const error: CommandError = {
    kind: "proxyCommandFailed",
    message: "the ProxyCommand closed the SSH transport\nLog in first: https://sso.example.com/start (expires in 5 min)",
  };
  try {
    act(() => root.render(<ConnectErrorPanel error={error} />));
    const links = [...container.querySelectorAll("a")];
    expect(links.map((link) => link.textContent)).toEqual(["https://sso.example.com/start"]);
    act(() => links[0]!.click());
    expect(openExternalUrl).toHaveBeenCalledWith("https://sso.example.com/start");
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

function mounted(error: CommandError, fixes: ConnectErrorFixes) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  act(() => root.render(<ConnectErrorPanel error={error} fixes={fixes} />));
  const button = (name: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === name);
  return {
    container,
    button,
    unmount() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

it("offers to allow legacy algorithms on the Host the negotiation failed with", () => {
  const allowLegacyAlgorithms = vi.fn();
  const view = mounted({
    kind: "noCommonAlgorithm",
    message: "the server offers no key exchange algorithm this Host uses",
    details: { hostId: "jump", algorithm: "kex", offered: "diffie-hellman-group14-sha1", legacyFix: true, jumpHost: "bastion" },
  }, { allowLegacyAlgorithms });
  expect(view.container.textContent).toContain("key exchange");
  expect(view.container.textContent).toContain("diffie-hellman-group14-sha1");
  act(() => view.button("Allow legacy algorithms for this Host and retry")?.click());
  expect(allowLegacyAlgorithms).toHaveBeenCalledWith("jump");
  view.unmount();
});

it("offers no legacy fix when it would not help or no one can apply it", () => {
  const error: CommandError = {
    kind: "noCommonAlgorithm",
    message: "m",
    details: { hostId: "h", algorithm: "cipher", offered: "3des-cbc", legacyFix: false },
  };
  const noFix = mounted(error, { allowLegacyAlgorithms: vi.fn() });
  expect(noFix.container.querySelector("button")).toBeNull();
  noFix.unmount();
  const noHandler = mounted({ ...error, details: { ...error.details, legacyFix: true } }, {});
  expect(noHandler.container.querySelector("button")).toBeNull();
  noHandler.unmount();
});

it("explains too many agent keys and offers to choose a key for the Host", () => {
  const chooseKey = vi.fn();
  const view = mounted({
    kind: "tooManyAgentKeys",
    message: "the server disconnected after too many authentication tries",
    details: { hostId: "h", agentKeys: 4 },
  }, { chooseKey });
  expect(view.container.textContent).toContain("4 keys");
  act(() => view.button("Choose a key for this Host")?.click());
  expect(chooseKey).toHaveBeenCalledWith("h");
  view.unmount();
});

it("words port knocking failures as their own, never as a sign-in failure, and hides addresses in privacy mode", () => {
  setSetting(privacyModeSetting, true);
  const closed = shown({ kind: "portKnockClosed", message: "the SSH port stayed closed after port knocking (cannot reach the host: 10.9.8.7 refused)" });
  expect(closed).toContain("The SSH port stayed closed after port knocking.");
  expect(closed).not.toContain("Authentication failed");
  expect(closed).not.toContain("10.9.8.7");
  const failed = shown({ kind: "portKnockFailed", message: "port knocking failed: port 7001: network is unreachable" });
  expect(failed).toContain("Port knocking failed: a knock could not be sent.");
});

it("points to the Local Network permission when macOS refuses the route at once", () => {
  const error: CommandError = { kind: "unreachable", message: "cannot reach the host: No route to host (os error 65)" };
  const agent = vi.spyOn(navigator, "userAgent", "get");
  agent.mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
  expect(shown(error)).toContain("Privacy &amp; Security → Local Network");
  expect(shown({ ...error, message: "cannot reach the host: Connection refused (os error 61)" })).not.toContain("Local Network");
  agent.mockReturnValue("Mozilla/5.0 (X11; Linux x86_64)");
  expect(shown(error)).not.toContain("Local Network");
  agent.mockRestore();
});
