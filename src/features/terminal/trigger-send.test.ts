import { afterEach, describe, expect, it } from "vitest";
import { getSetting, setSetting } from "@/lib/storage";
import {
  createTriggerSendApprovals,
  looksLikeSecretPrompt,
  triggerApprovalSetting,
  triggerSendInput,
} from "./trigger-send";
import { triggerSetting, type Trigger } from "./triggers";

const send: Trigger = {
  id: "t1",
  name: "Answer yes",
  pattern: "Continue? [y/N]",
  kind: "text",
  enabled: true,
  scope: { type: "all" },
  action: { type: "send", text: "y", enter: true },
  cooldownSeconds: 0,
};
const production = { key: "host:prod", label: "Production" };

afterEach(() => {
  setSetting(triggerApprovalSetting, { decisions: [] });
  setSetting(triggerSetting, { rules: [] });
});

describe("secret prompts", () => {
  it("finds lines that ask for a password, passphrase or one-time code, in several languages", () => {
    for (const line of [
      "[sudo] password for deploy: ",
      "Enter passphrase for key '/home/me/.ssh/id_ed25519':",
      "Verification code:",
      "Enter PIN for 'PIV Card':",
      "One-time password (OATH) for `me':",
      "请输入密码：",
      "密碼：",
      "验证码:",
      "パスワード:",
    ]) expect(looksLikeSecretPrompt(line), line).toBe(true);
    for (const line of ["Continue? [y/N]", "Do you want to continue? [Y/n]", "ping 10.0.0.1", "Build finished"]) {
      expect(looksLikeSecretPrompt(line), line).toBe(false);
    }
  });
});

describe("the text a send Trigger types", () => {
  it("starts with a space at a shell prompt, so neither Command history nor the shell's history keeps it", () => {
    expect(triggerSendInput({ text: "make deploy", enter: true }, { bracketed: true, atShellPrompt: true }))
      .toBe("\x1b[200~ make deploy\x1b[201~\r");
    expect(triggerSendInput({ text: "y", enter: true }, { bracketed: false, atShellPrompt: false })).toBe("y\r");
    expect(triggerSendInput({ text: "y", enter: false }, { bracketed: false, atShellPrompt: false })).toBe("y");
  });
});

describe("approvals", () => {
  it("asks once per Host, remembers the answer and asks again once the Trigger changes", async () => {
    setSetting(triggerSetting, { rules: [send] });
    const approvals = createTriggerSendApprovals();
    const first = approvals.ask(send, production);
    const again = approvals.ask(send, production);
    const staging = approvals.ask(send, { key: "host:staging", label: "Staging" });
    expect(approvals.store.getState().questions.map(({ target }) => target.label)).toEqual(["Production", "Staging"]);

    approvals.answer(approvals.store.getState().questions[0]!.id, true);
    await expect(first).resolves.toBe(true);
    await expect(again).resolves.toBe(true);
    await expect(approvals.ask(send, production)).resolves.toBe(true);
    expect(approvals.store.getState().questions.map(({ target }) => target.label)).toEqual(["Staging"]);

    approvals.answer(approvals.store.getState().questions[0]!.id, false);
    await expect(staging).resolves.toBe(false);
    await expect(approvals.ask(send, { key: "host:staging", label: "Staging" })).resolves.toBe(false);
    expect(approvals.store.getState().questions).toEqual([]);

    // Turning it off and on again is not a change; editing it is.
    await expect(approvals.ask({ ...send, enabled: false }, production)).resolves.toBe(true);
    const edited: Trigger = { ...send, action: { type: "send", text: "yes", enter: true } };
    setSetting(triggerSetting, { rules: [edited] });
    const asked = approvals.ask(edited, { key: "host:staging", label: "Staging" });
    expect(approvals.store.getState().questions).toHaveLength(1);
    approvals.answer(approvals.store.getState().questions[0]!.id, true);
    await expect(asked).resolves.toBe(true);
  });

  it("does not send the old text when the Trigger is edited, turned off or removed while it asks", async () => {
    setSetting(triggerSetting, { rules: [send] });
    const approvals = createTriggerSendApprovals();
    const asked = approvals.ask(send, production);
    setSetting(triggerSetting, { rules: [{ ...send, enabled: false }] });
    approvals.answer(approvals.store.getState().questions[0]!.id, true);
    await expect(asked).resolves.toBe(false);
  });

  it("keeps answers for this computer only, for Triggers that still exist", async () => {
    setSetting(triggerSetting, { rules: [send] });
    const approvals = createTriggerSendApprovals();
    const asked = approvals.ask(send, production);
    approvals.answer(approvals.store.getState().questions[0]!.id, true);
    await asked;
    expect(getSetting(triggerApprovalSetting).decisions).toEqual([
      expect.objectContaining({ triggerId: "t1", target: "host:prod", allowed: true }),
    ]);

    const other: Trigger = { ...send, id: "t2" };
    setSetting(triggerSetting, { rules: [other] });
    const next = approvals.ask(other, production);
    approvals.answer(approvals.store.getState().questions[0]!.id, false);
    await next;
    expect(getSetting(triggerApprovalSetting).decisions.map(({ triggerId }) => triggerId)).toEqual(["t2"]);
    expect(triggerApprovalSetting.parse({ decisions: [{ triggerId: "x" }, "junk"] })).toEqual({ decisions: [] });
  });
});
