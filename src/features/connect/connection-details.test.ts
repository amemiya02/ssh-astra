import i18n from "i18next";
import { beforeAll, expect, it } from "vitest";
import { startI18n } from "@/i18n";
import type { ConnectProgress, ConnectPrompt, PromptAnswer } from "@/lib/ipc/connect";
import {
  addConnectionDetail,
  formatConnectionDetails,
  promptAnswered,
  type ConnectionDetail,
} from "./connection-details";

beforeAll(() => {
  startI18n();
  void i18n.changeLanguage("en");
});

const at = (seconds: number, ms = 0) => new Date(2026, 10, 29, 10, 0, seconds, ms).getTime();

const host = { id: "h1", name: "web-01", address: "web.corp.lan", port: 2222, user: "tester" };
const jump = { id: "j1", name: "10.20.30.7", address: "10.20.30.7" };

const step = (
  hostId: string,
  stage: ConnectProgress["stage"],
  status: ConnectProgress["status"],
  elapsedMs = 0,
  method: ConnectProgress["method"] = null,
): ConnectProgress => ({
  hostId,
  hostName: hostId === host.id ? host.name : jump.name,
  jumpHost: hostId !== host.id,
  stage,
  status,
  elapsedMs,
  method,
});

const hostKey: ConnectPrompt = {
  type: "hostKey", id: 1, host: "web.corp.lan", port: 2222, algorithm: "ssh-ed25519", fingerprint: "SHA256:abc",
};
const password: ConnectPrompt = { type: "password", id: 2, host: "web.corp.lan", user: "tester", retry: false, canSave: true };

function connectThroughJump(): ConnectionDetail[] {
  let details: ConnectionDetail[] = [];
  const add = (detail: ConnectionDetail) => { details = addConnectionDetail(details, detail); };
  add({ at: at(1), type: "progress", progress: step(jump.id, "reach", "running") });
  add({ at: at(1, 200), type: "progress", progress: step(jump.id, "reach", "succeeded", 200) });
  add({ at: at(1, 300), type: "progress", progress: step(jump.id, "authenticate", "running", 0, "agent") });
  add({ at: at(1, 900), type: "progress", progress: step(jump.id, "authenticate", "succeeded", 600, "agent") });
  add({ at: at(2), type: "progress", progress: step(host.id, "hostKey", "running") });
  add({ at: at(2, 10), type: "prompt", prompt: hostKey });
  add(promptAnswered(hostKey, { type: "hostKey", decision: "saveAndTrust" }, at(4)));
  add({ at: at(4, 5), type: "progress", progress: step(host.id, "hostKey", "succeeded", 2005) });
  add({ at: at(4, 10), type: "progress", progress: step(host.id, "authenticate", "running", 0, "password") });
  add({ at: at(4, 20), type: "prompt", prompt: password });
  add(promptAnswered(password, { type: "password", password: "hunter2", save: true }, at(6)));
  add({ at: at(6, 500), type: "progress", progress: step(host.id, "authenticate", "failed", 2490, "password") });
  add({
    at: at(6, 510),
    type: "error",
    error: { kind: "authenticationFailed", message: "tester@web.corp.lan (10.20.30.7) rejected the password" },
  });
  return details;
}

it("lists every step of every hop with its result, in order, and the error it ended with", () => {
  const text = formatConnectionDetails(connectThroughJump(), { host, privacyMode: false, t: i18n.t });

  expect(text.split("\n")).toEqual([
    "Connection details: web-01",
    "Target: tester@web.corp.lan:2222",
    "",
    "10:00:01.000  Jump host: 10.20.30.7 · Reach server: In progress",
    "10:00:01.200  Jump host: 10.20.30.7 · Reach server: Complete (0.2 s)",
    "10:00:01.300  Jump host: 10.20.30.7 · Log in (SSH agent): In progress",
    "10:00:01.900  Jump host: 10.20.30.7 · Log in (SSH agent): Complete (0.6 s)",
    "10:00:02.000  web-01 · Verify host key: In progress",
    "10:00:02.010  web-01 · Asked to trust the host key of web.corp.lan:2222 (ssh-ed25519 SHA256:abc)",
    "10:00:04.000  web-01 · Trusted and saved the host key",
    "10:00:04.005  web-01 · Verify host key: Complete (2.0 s)",
    "10:00:04.010  web-01 · Log in (password): In progress",
    "10:00:04.020  web-01 · Asked for the password of tester@web.corp.lan",
    "10:00:06.000  web-01 · Answered, to be saved in the system keychain",
    "10:00:06.500  web-01 · Log in (password): Failed (2.5 s)",
    "10:00:06.510  Failed (authenticationFailed): tester@web.corp.lan (10.20.30.7) rejected the password",
    "",
  ]);
});

it("never keeps a typed password, passphrase or answer, even in memory", () => {
  const kbd: ConnectPrompt = {
    type: "keyboardInteractive", id: 3, host: "web.corp.lan", user: "tester", name: "", instructions: "",
    prompts: [{ text: "Verification code:", echo: false, kind: "oneTimeCode" }],
  };
  const passphrase: ConnectPrompt = { type: "passphrase", id: 4, keyPath: "/home/me/.ssh/id_ed25519", retry: true, canSave: false };
  const answers: [ConnectPrompt, PromptAnswer][] = [
    [password, { type: "password", password: "hunter2" }],
    [passphrase, { type: "passphrase", passphrase: "correct horse" }],
    [kbd, { type: "keyboardInteractive", answers: ["123456"] }],
    [kbd, { type: "keyboardInteractive", answers: null }],
  ];
  const details = answers.flatMap(([prompt, answer], i) => [
    { at: at(i), type: "prompt", prompt } as const,
    promptAnswered(prompt, answer, at(i, 1)),
  ]);

  const kept = JSON.stringify(details);
  for (const secret of ["hunter2", "correct horse", "123456"]) expect(kept).not.toContain(secret);
  const text = formatConnectionDetails(details, { host, privacyMode: false, t: i18n.t });
  for (const secret of ["hunter2", "correct horse", "123456"]) expect(text).not.toContain(secret);
  expect(text).toContain("Asked for the passphrase of /home/me/.ssh/id_ed25519 again");
  expect(text).toContain("The server asked: Verification code:");
  expect(text).toContain("Cancelled");
});

const fakeIpv4 = String.raw`(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d{1,3}`;
const fakeName = String.raw`host-[0-9a-f]{6}\.example\.com`;

it("shows stand-ins for every address in privacy mode: the target, prompts, Host names that are addresses and error messages", () => {
  const text = formatConnectionDetails(connectThroughJump(), {
    host, privacyMode: true, t: i18n.t, addresses: [jump.address],
  });

  expect(text).not.toContain("web.corp.lan");
  expect(text).not.toContain("10.20.30.7");
  const target = new RegExp(`Target: (${fakeName}):2222`).exec(text);
  expect(target).not.toBeNull();
  const hop = new RegExp(`Jump host: (${fakeIpv4}) · Reach server: In progress`).exec(text);
  expect(hop).not.toBeNull();
  const [, name] = target!;
  const [, ip] = hop!;
  expect(text).toContain(`Asked to trust the host key of ${name}:2222`);
  expect(text).toContain(`Failed (authenticationFailed): tester@${name} (${ip}) rejected the password`);
});

it("starts over at a dropped Connection and keeps at most the newest entries", () => {
  let details: ConnectionDetail[] = [];
  for (let i = 0; i < 600; i++) {
    details = addConnectionDetail(details, { at: at(0, i), type: "progress", progress: step(host.id, "reach", "running") });
  }
  expect(details).toHaveLength(500);
  expect(details[0]!.at).toBe(at(0, 100));

  details = addConnectionDetail(details, { at: at(5), type: "connection", state: { state: "reconnecting", attempt: 1, attempts: 3 } }, { dropped: true });
  details = addConnectionDetail(details, {
    at: at(6), type: "connection", state: { state: "disconnected", reason: "connection reset by 10.0.0.5", reportReconnectFailure: false },
  });
  expect(formatConnectionDetails(details, { host, privacyMode: true, t: i18n.t }).split("\n").slice(3)).toEqual([
    "10:00:05.000  Connection lost. Reconnecting, try 1 of 3",
    expect.stringMatching(new RegExp(`^10:00:06\\.000  Disconnected: connection reset by ${fakeIpv4}$`)),
    "",
  ]);
});

it("lists the environment variables the server refused for the shell", () => {
  const details: ConnectionDetail[] = [{ at: at(7), type: "environmentRefused", names: ["LANG", "DEPLOY_ENV"] }];
  for (const privacyMode of [false, true]) {
    expect(formatConnectionDetails(details, { host, privacyMode, t: i18n.t }).split("\n").slice(3)).toEqual([
      "10:00:07.000  Environment variables refused by the server: LANG, DEPLOY_ENV",
      "",
    ]);
  }
});

it("says why X11 programs cannot show their windows, with a stand-in for a remote X server in privacy mode", () => {
  const details: ConnectionDetail[] = [
    { at: at(7), type: "x11Unavailable", problem: { reason: "refused" } },
    { at: at(8), type: "x11Unavailable", problem: { reason: "noDisplay" } },
    { at: at(9), type: "x11Unavailable", problem: { reason: "noServer", display: "10.0.0.5:6000" } },
  ];
  const lines = (privacyMode: boolean) => formatConnectionDetails(details, { host, privacyMode, t: i18n.t }).split("\n").slice(3);
  expect(lines(false)).toEqual([
    "10:00:07.000  X11 forwarding refused by the server. Its SSH server must allow X11Forwarding and have xauth installed.",
    "10:00:08.000  X11 forwarding is not available: DISPLAY names no X server on this computer.",
    expect.stringMatching(/^10:00:09\.000 {2}No X server answers at 10\.0\.0\.5:6000\./),
    "",
  ]);
  expect(lines(true)[2]).toMatch(new RegExp(`No X server answers at ${fakeIpv4}:6000\\.`));
});

it("says where a Jump host or a proxy resolves and reaches a hop, with stand-ins in privacy mode", () => {
  const reach = (from: ConnectProgress["from"]): ConnectionDetail => ({
    at: at(1), type: "progress", progress: { ...step(host.id, "reach", "failed", 100), from },
  });
  const lines = (details: ConnectionDetail[], privacyMode = false) =>
    formatConnectionDetails(details, { host, privacyMode, t: i18n.t }).split("\n").slice(3).filter(Boolean);

  expect(lines([reach({ kind: "here" })])).toEqual(["10:00:01.000  web-01 · Reach server: Failed (0.1 s)"]);
  expect(lines([reach({ kind: "proxy" })])).toEqual([
    "10:00:01.000  web-01 · Resolve address and reach server · through the proxy: Failed (0.1 s)",
  ]);
  const viaJump = lines([reach({ kind: "jumpHost", name: jump.name })], true);
  expect(viaJump[0]).toMatch(/^10:00:01\.000 {2}web-01 · Resolve address and reach server · from Jump host “[^”]+”: Failed/);
  expect(viaJump[0]).not.toContain("10.20.30.7");
});
