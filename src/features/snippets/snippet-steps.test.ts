import { expect, it } from "vitest";
import type { Snippet } from "@/lib/ipc/snippets";
import { canRunOnSeveralHosts, collapseSteps, parseSteps, snippetSteps, stepComplete } from "./snippet-steps";

const plain: Snippet = { id: "p", name: "Plain", command: "ls ${dir}", group: null, hostIds: [], sendEnter: false };

it("a plain Snippet is one text step and can go to several Hosts; one with steps cannot", () => {
  expect(snippetSteps(plain)).toEqual([{ type: "text", text: "ls ${dir}", enter: false }]);
  expect(canRunOnSeveralHosts(plain)).toBe(true);
  const multi = { ...plain, command: "", steps: [{ type: "key", key: "enter" }, { type: "key", key: "tab" }] } satisfies Snippet;
  expect(snippetSteps(multi)).toBe(multi.steps);
  expect(canRunOnSeveralHosts(multi)).toBe(false);
});

it("asks once for a variable used in several steps and expands each text step for the shell", () => {
  const template = parseSteps([
    { type: "text", text: "cd ${dir:/srv}", enter: true },
    { type: "waitCommand", timeoutSeconds: 10 },
    { type: "text", text: "tar czf ${name}.tgz ${dir}", enter: true },
    { type: "waitOutput", text: "${name}", timeoutSeconds: 5 },
    { type: "ask", question: "Upload ${name}?", answer: "none" },
  ]);
  expect(template.fields({}).map((field) => field.name)).toEqual(["dir", "name"]);
  expect(template.expand(new Map([["name", "a b"]]), { shell: "posix", context: {} })).toEqual({
    text: "cd /srv\ntar czf 'a b'.tgz /srv",
    secrets: [],
    steps: [
      { type: "text", text: "cd /srv", enter: true },
      { type: "waitCommand", timeoutSeconds: 10 },
      { type: "text", text: "tar czf 'a b'.tgz /srv", enter: true },
      // Waits and questions are literal text.
      { type: "waitOutput", text: "${name}", timeoutSeconds: 5 },
      { type: "ask", question: "Upload ${name}?", answer: "none" },
    ],
  });
  expect(template.expand(new Map(), { shell: "posix", context: {} })).toEqual({ missing: ["name"] });
});

it("reads context only for steps that use it and moves secrets onto the joined text", () => {
  const template = parseSteps([
    { type: "text", text: "echo ${@cwd}", enter: true },
    { type: "text", text: "login ${*token}", enter: true },
  ]);
  expect(template.uses("cwd")).toBe(true);
  expect(template.uses("clipboard")).toBe(false);
  const expanded = template.expand(new Map([["token", "s3cret"]]), { shell: "posix", context: { cwd: "/tmp" } });
  expect(expanded).toMatchObject({ text: "echo /tmp\n login s3cret" });
  const { text, secrets } = expanded as { text: string; secrets: [number, number][] };
  expect(secrets.map(([start, end]) => text.slice(start, end))).toEqual(["s3cret"]);
});

it("reports a value unsafe in any step", () => {
  const template = parseSteps([{ type: "text", text: "a", enter: true }, { type: "text", text: "echo ${v}", enter: true }]);
  expect(template.expand(new Map([["v", "x\u0007"]]), { shell: "posix", context: {} })).toEqual({ unsafe: ["v"] });
});

it("saves one text step as a plain command", () => {
  expect(collapseSteps({ ...plain, steps: [{ type: "text", text: "pwd", enter: true }] }))
    .toEqual({ ...plain, command: "pwd", sendEnter: true, steps: [] });
  const multi = { ...plain, steps: [{ type: "key", key: "enter" }] } satisfies Snippet;
  expect(collapseSteps(multi)).toEqual({ ...multi, command: "" });
});

it("a secret in one step stays secret in the others", () => {
  const template = parseSteps([{ type: "text", text: "a ${*t}", enter: true }, { type: "text", text: "b ${t}", enter: true }]);
  expect(template.fields({})).toEqual([{ name: "t", kind: "secret" }]);
  const expanded = template.expand(new Map([["t", "pw"]]), { shell: "posix", context: {} });
  const { text, secrets } = expanded as { text: string; secrets: [number, number][] };
  expect(text).toBe(" a pw\n b pw");
  expect(secrets.map(([start, end]) => text.slice(start, end))).toEqual(["pw", "pw"]);
});

it("a step is complete with what it needs and a timeout from 1 s to an hour", () => {
  expect(stepComplete({ type: "text", text: " ", enter: true })).toBe(true);
  expect(stepComplete({ type: "text", text: " ", enter: false })).toBe(false);
  expect(stepComplete({ type: "waitOutput", text: "$", timeoutSeconds: 3600 })).toBe(true);
  expect(stepComplete({ type: "waitOutput", text: "", timeoutSeconds: 5 })).toBe(false);
  expect(stepComplete({ type: "waitCommand", timeoutSeconds: 0 })).toBe(false);
  expect(stepComplete({ type: "waitCommand", timeoutSeconds: 1.5 })).toBe(false);
  expect(stepComplete({ type: "ask", question: "", answer: "text" })).toBe(false);
});
