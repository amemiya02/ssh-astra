import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, expect, it, vi } from "vitest";
import { openExternalUrl } from "@/lib/ipc/system";
import i18n, { startI18n } from "@/i18n";
import type { ConnectPrompt } from "@/lib/ipc/connect";
import { privacyModeSetting } from "@/features/workspace/privacy-mode";
import { setSetting } from "@/lib/storage";
import { ConnectPromptDialog } from "./ConnectPromptDialog";

vi.mock("@/lib/ipc/system", () => ({ openExternalUrl: vi.fn(() => Promise.resolve()) }));

const prompt: ConnectPrompt = {
  type: "hostKey", id: 1, host: "example.com", port: 22,
  algorithm: "ssh-ed25519", fingerprint: "SHA256:test",
};

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
});

it.each([
  ["en", "Reject", "Trust for this run", "Save and trust"],
  ["zh", "拒绝", "仅本次运行信任", "保存并信任"],
])("submits each host key choice in %s", async (language, reject, trustForRun, saveAndTrust) => {
  await i18n.changeLanguage(language);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const onAnswer = vi.fn();
  try {
    await act(async () => root.render(<ConnectPromptDialog prompt={prompt} open onAnswer={onAnswer} />));
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')];
    for (const label of [reject, trustForRun, saveAndTrust]) {
      const button = buttons.find((button) => button.textContent === label);
      expect(button?.textContent).toBe(label);
      act(() => button?.click());
    }
    act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(onAnswer.mock.calls).toEqual([
      [{ type: "hostKey", decision: "reject" }],
      [{ type: "hostKey", decision: "trustForRun" }],
      [{ type: "hostKey", decision: "saveAndTrust" }],
      [{ type: "hostKey", decision: "reject" }],
    ]);
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it("shows stand-ins for the address in host key, password and keyboard-interactive questions in privacy mode", async () => {
  await i18n.changeLanguage("en");
  setSetting(privacyModeSetting, true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const shown = () => document.querySelector('[role="dialog"]')!.textContent!;
  const questions: ConnectPrompt[] = [
    { ...prompt, host: "db.corp.lan", port: 2222 },
    { type: "password", id: 2, host: "10.9.8.7", user: "deploy", retry: false, canSave: false },
    { type: "keyboardInteractive", id: 3, host: "db.corp.lan", user: "deploy", name: "", instructions: "Code for db.corp.lan (10.9.8.7)",
      prompts: [{ text: "Code sent to 10.9.8.7:", echo: true, kind: "oneTimeCode" }] },
  ];
  try {
    for (const question of questions) {
      await act(async () => root.render(<ConnectPromptDialog prompt={question} open onAnswer={() => {}} />));
      expect(shown()).not.toContain("db.corp.lan");
      expect(shown()).not.toContain("10.9.8.7");
    }
    await act(async () => root.render(<ConnectPromptDialog prompt={questions[0]!} open onAnswer={() => {}} />));
    expect(shown()).toMatch(/host-[0-9a-f]{6}\.example\.com:2222/);
    expect(shown()).toContain("SHA256:test");
    await act(async () => root.render(<ConnectPromptDialog prompt={questions[1]!} open onAnswer={() => {}} />));
    expect(shown()).toMatch(/deploy@(192\.0\.2|198\.51\.100|203\.0\.113)\.\d+/);
  } finally {
    act(() => root.unmount());
    container.remove();
    setSetting(privacyModeSetting, false);
  }
});

it("lets a verification code question offer one-time codes and nothing else", async () => {
  await i18n.changeLanguage("en");
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const question: ConnectPrompt = {
    type: "keyboardInteractive", id: 4, host: "web-01", user: "deploy", name: "", instructions: "",
    prompts: [
      { text: "Password:", echo: false, kind: "password" },
      { text: "Verification code:", echo: false, kind: "oneTimeCode" },
    ],
  };
  try {
    await act(async () => root.render(<ConnectPromptDialog prompt={question} open onAnswer={() => {}} />));
    const inputs = [...document.querySelectorAll<HTMLInputElement>('[role="dialog"] input')];
    expect(inputs.map((input) => input.getAttribute("autocomplete"))).toEqual(["off", "one-time-code"]);
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it("makes web addresses in a sign-in question links that open through the opener", async () => {
  await i18n.changeLanguage("en");
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const question: ConnectPrompt = {
    type: "keyboardInteractive", id: 5, host: "web-01", user: "deploy", name: "",
    instructions: "Sign in at https://sso.example.com/device?code=XY-1. Never javascript:alert(1)",
    prompts: [{ text: "Code from https://otp.example.com:", echo: true, kind: "oneTimeCode" }],
    timeLeftMs: null,
  };
  try {
    await act(async () => root.render(<ConnectPromptDialog prompt={question} open onAnswer={() => {}} />));
    const links = [...document.querySelectorAll<HTMLAnchorElement>('[role="dialog"] a')];
    expect(links.map((link) => link.textContent)).toEqual(["https://sso.example.com/device?code=XY-1", "https://otp.example.com"]);
    act(() => links[0]!.click());
    expect(openExternalUrl).toHaveBeenCalledWith("https://sso.example.com/device?code=XY-1");
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it("shows the stand-in of an address inside a link in privacy mode but opens the real one", async () => {
  await i18n.changeLanguage("en");
  setSetting(privacyModeSetting, true);
  vi.mocked(openExternalUrl).mockClear();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const question: ConnectPrompt = {
    type: "keyboardInteractive", id: 6, host: "web-01", user: "deploy", name: "",
    instructions: "Approve at http://10.9.8.7/approve", prompts: [{ text: "Code:", echo: true, kind: "oneTimeCode" }],
  };
  try {
    await act(async () => root.render(<ConnectPromptDialog prompt={question} open onAnswer={() => {}} />));
    expect(document.querySelector('[role="dialog"]')!.textContent).not.toContain("10.9.8.7");
    const link = document.querySelector<HTMLAnchorElement>('[role="dialog"] a')!;
    expect(link.title).not.toContain("10.9.8.7");
    act(() => link.click());
    expect(openExternalUrl).toHaveBeenCalledWith("http://10.9.8.7/approve");
  } finally {
    act(() => root.unmount());
    container.remove();
    setSetting(privacyModeSetting, false);
  }
});

it.each([
  ["en", 14_200, "15 s"],
  ["zh", 3_000, "3 秒"],
])("shows the handshake time left, standing still while the question is open, in %s", async (language, timeLeftMs, expected) => {
  await i18n.changeLanguage(language);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const question: ConnectPrompt = {
    type: "keyboardInteractive", id: 7, host: "web-01", user: "deploy", name: "", instructions: "",
    prompts: [{ text: "Code:", echo: true, kind: "oneTimeCode" }], timeLeftMs,
  };
  try {
    await act(async () => root.render(<ConnectPromptDialog prompt={question} open onAnswer={() => {}} />));
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain(expected);
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
