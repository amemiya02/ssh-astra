import fitPackage from "@xterm/addon-fit/package.json";
import webglPackage from "@xterm/addon-webgl/package.json";
import xtermPackage from "@xterm/xterm/package.json";
import { expect, it } from "vitest";
import appPackage from "../../../package.json";

/**
 * The versions the screen features were checked against. Local echo draws decorations over the
 * WebGL renderer's cells and cursor, and Command folds, the scroll pin, mouse reporting and the
 * key rules reach into xterm internals, so an upgrade is a deliberate change of these constants.
 */
const pinned = {
  "@xterm/xterm": "6.0.0",
  "@xterm/addon-webgl": "0.19.0",
  "@xterm/addon-fit": "0.11.0",
} as const;

const recheck = "Before changing the pinned versions, re-run command-folds.test.ts, scroll-pin.test.ts, " +
  "xterm-mouse.test.ts, the key rule tests (terminal-key-rules.test.ts, XtermView.test.tsx), local-echo.test.ts and " +
  "TerminalSurface.local-echo.test.tsx, and check Local echo by hand against the Docker `delayed` service " +
  "(docs/adr/0006-local-echo-over-the-screen.md).";

it("keeps the screen library at exactly the versions the screen features were checked against", () => {
  const declared = appPackage.dependencies as Record<string, string>;
  for (const [name, version] of Object.entries(pinned)) {
    expect(declared[name], `package.json must pin ${name} to exactly ${version}. ${recheck}`).toBe(version);
  }
  const installed = {
    "@xterm/xterm": xtermPackage.version,
    "@xterm/addon-webgl": webglPackage.version,
    "@xterm/addon-fit": fitPackage.version,
  };
  for (const [name, version] of Object.entries(installed)) {
    expect(version, `The installed ${name} is not the pinned one. ${recheck}`).toBe(pinned[name as keyof typeof pinned]);
  }
});
