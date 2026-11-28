import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, expect, it } from "vitest";
import i18n, { startI18n } from "@/i18n";
import { privacyModeSetting } from "@/features/workspace/privacy-mode";
import type { CommandError } from "@/lib/ipc/connect";
import { setSetting } from "@/lib/storage";
import { ConnectErrorPanel } from "./ConnectErrorPanel";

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
