import { beforeAll, describe, expect, it } from "vitest";
import i18n, { startI18n } from "@/i18n";
import { operationErrorText } from "./fileErrors";

beforeAll(async () => {
  startI18n();
  await i18n.changeLanguage("en");
});

describe("operationErrorText", () => {
  it("says a command on the Host ran out of time", () => {
    expect(
      operationErrorText(i18n.t, {
        kind: "commandTimedOut",
        message: "the command on the Host did not finish in time",
      }),
    ).toBe("The command on the Host did not finish in time.");
  });
});
