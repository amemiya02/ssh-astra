import { expect, it } from "vitest";
import catalog from "./completion-catalog.json";
import { completePaths, planCompletion } from "./command-completion";

it("replaces the typed fragment with the whole command name, subcommand or option", () => {
  expect(planCompletion(catalog, "gi")).toMatchObject({ fragment: "gi" });
  expect(planCompletion(catalog, "gi").candidates).toContainEqual({ label: "git", insert: "git " });
  expect(planCompletion(catalog, "git ch")).toMatchObject({ fragment: "ch" });
  expect(planCompletion(catalog, "git ch").candidates).toContainEqual({ label: "checkout", insert: "checkout " });
  expect(planCompletion(catalog, "docker image pu").candidates).toContainEqual({ label: "push", insert: "push " });
  // A quote the user opened is part of the fragment, so the plain name replaces it.
  expect(planCompletion(catalog, "git 'ch")).toMatchObject({ fragment: "'ch" });
  expect(planCompletion(catalog, "git 'ch").candidates).toContainEqual({ label: "checkout", insert: "checkout " });
});

it("matches a fragment typed in another case and lists exact-case matches first", () => {
  const plan = planCompletion(catalog, "git CH");
  expect(plan.fragment).toBe("CH");
  expect(plan.candidates).toContainEqual({ label: "checkout", insert: "checkout " });
  expect(planCompletion(catalog, "GI").candidates).toContainEqual({ label: "git", insert: "git " });
  expect(planCompletion(catalog, "git checkout --TR").candidates).toContainEqual({ label: "--track", insert: "--track " });
});

it("completes options in context and stops suggesting them after --", () => {
  expect(planCompletion(catalog, "git checkout --tr").candidates).toContainEqual({ label: "--track", insert: "--track " });
  expect(planCompletion(catalog, "git checkout -- --tr").candidates).toEqual([]);
  expect(planCompletion(catalog, "curl ")).toMatchObject({ fragment: "" });
  expect(planCompletion(catalog, "curl ").candidates).toContainEqual({ label: "--abstract-unix-socket", insert: "--abstract-unix-socket " });
});

it("requests an explicit directory only for a path position", () => {
  expect(planCompletion(catalog, "grep pat", "/work").paths).toBeUndefined();
  expect(planCompletion(catalog, "grep pat '../a b/f", "/work")).toMatchObject({
    fragment: "'../a b/f", paths: { directory: "/work/../a b/", directoriesOnly: false, prefix: "f" },
  });
  expect(planCompletion(catalog, "cd ~/do", "/work")).toMatchObject({
    fragment: "~/do", paths: { directory: "~/", directoriesOnly: true, prefix: "do" },
  });
  // After `--option=` only the value is replaced.
  expect(planCompletion(catalog, "grep --file=/tmp/ab", "/work")).toMatchObject({
    fragment: "/tmp/ab", paths: { directory: "/tmp/", prefix: "ab" },
  });
  expect(planCompletion(catalog, "cat ", undefined)).toMatchObject({ missingDirectory: true });
  expect(planCompletion(catalog, "cat $(pwd)/", "/work").paths).toBeUndefined();
  expect(planCompletion(catalog, "echo ok; cat ", "/work").paths).toBeUndefined();
});

it("writes the whole path as a literal word for a visible entry", () => {
  const query = planCompletion(catalog, "cat 'we", "/work").paths!;
  const regular = (name: string) => ({ name, kind: "file" as const, linkTarget: null });
  expect(completePaths(query, [
    regular("we'ird; $HOME"),
    regular("we‮evil"),
    regular("we\nevil"),
    regular("we/escape"),
    regular(".well-hidden"),
    { name: "website", kind: "dir", linkTarget: null },
  ])).toEqual([
    { label: "we'ird; $HOME", insert: "'we'\\''ird; $HOME' " },
    { label: "website/", insert: "website/" },
  ]);

  const nested = planCompletion(catalog, "cat 'a b/re", "/work").paths!;
  expect(completePaths(nested, [regular("report")])).toEqual([{ label: "a b/report", insert: "'a b/report' " }]);

  const home = planCompletion(catalog, "cd ~/'my do", "/work").paths!;
  expect(completePaths(home, [{ name: "my docs", kind: "dir", linkTarget: null }]))
    .toEqual([{ label: "~/my docs/", insert: "~/'my docs'/" }]);

  const cd = planCompletion(catalog, "cd ", "/work").paths!;
  expect(completePaths(cd, [regular("notes"), { name: "-dash", kind: "dir", linkTarget: null }]))
    .toEqual([{ label: "./-dash/", insert: "./-dash/" }]);
});

it("matches path entries whatever the case of the typed prefix, exact case first", () => {
  const query = planCompletion(catalog, "cat docs/RE", "/work").paths!;
  const regular = (name: string) => ({ name, kind: "file" as const, linkTarget: null });
  expect(completePaths(query, [regular("report"), regular("README"), regular("other")])).toEqual([
    { label: "docs/README", insert: "docs/README " },
    { label: "docs/report", insert: "docs/report " },
  ]);
});
