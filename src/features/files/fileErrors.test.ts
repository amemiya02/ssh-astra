import { beforeAll, describe, expect, it } from "vitest";
import i18n, { startI18n } from "@/i18n";
import { errorText, operationErrorText } from "./fileErrors";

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

describe("errorText", () => {
  it("says why a path with environment variables could not be opened", () => {
    expect(errorText(i18n.t, { kind: "environmentUnavailable", message: "channel refused" }, "web-1"))
      .toBe("Environment variables could not be read on web-1: channel refused");
    expect(errorText(i18n.t, { kind: "commandTimedOut", message: "late" }, "web-1"))
      .toBe("The command on the Host did not finish in time.");
  });
});
