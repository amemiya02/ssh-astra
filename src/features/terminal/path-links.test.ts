import { describe, expect, it } from "vitest";
import { findPathLinks, maxPathLinksPerLine, resolveLinkPath } from "./path-links";

/** The links in `text` as `path[:line[:column]]`, with the text each one underlines. */
function links(text: string) {
  return findPathLinks(text).map(({ start, end, path, line, column }) => ({
    text: text.slice(start, end),
    path,
    ...(line !== undefined && { line }),
    ...(column !== undefined && { column }),
  }));
}

describe("findPathLinks", () => {
  it.each([
    ["gcc / clang", "src/main.c:12:5: error: expected ';' before 'return'",
      { text: "src/main.c:12:5", path: "src/main.c", line: 12, column: 5 }],
    ["rustc", "  --> src/lib.rs:3:9",
      { text: "src/lib.rs:3:9", path: "src/lib.rs", line: 3, column: 9 }],
    ["go", "./cmd/main.go:27:2: undefined: foo",
      { text: "./cmd/main.go:27:2", path: "./cmd/main.go", line: 27, column: 2 }],
    ["tsc", "src/app.ts(14,7): error TS2322: Type 'string' is not assignable",
      { text: "src/app.ts(14,7)", path: "src/app.ts", line: 14, column: 7 }],
    ["msbuild without column", "lib/util.cs(8): warning CS0168",
      { text: "lib/util.cs(8)", path: "lib/util.cs", line: 8 }],
    ["grep -n", "README.md:42:Install with pnpm",
      { text: "README.md:42", path: "README.md", line: 42 }],
    ["ripgrep --vimgrep", "src/index.ts:7:13:import x from 'y'",
      { text: "src/index.ts:7:13", path: "src/index.ts", line: 7, column: 13 }],
    ["Python traceback", '  File "/usr/lib/python3.12/json/decoder.py", line 355, in raw_decode',
      { text: "/usr/lib/python3.12/json/decoder.py", path: "/usr/lib/python3.12/json/decoder.py", line: 355 }],
    ["Node stack frame", "    at Object.<anonymous> (/srv/app/server.js:10:15)",
      { text: "/srv/app/server.js:10:15", path: "/srv/app/server.js", line: 10, column: 15 }],
    ["Node stack frame without a function", "    at /srv/app/lib/db.js:3:1",
      { text: "/srv/app/lib/db.js:3:1", path: "/srv/app/lib/db.js", line: 3, column: 1 }],
    ["Go panic trace", "\t/home/me/proj/main.go:12 +0x1d",
      { text: "/home/me/proj/main.go:12", path: "/home/me/proj/main.go", line: 12 }],
    ["Ruby backtrace", "/app/models/user.rb:21:in `save'",
      { text: "/app/models/user.rb:21", path: "/app/models/user.rb", line: 21 }],
    ["Perl die", "Died at /opt/tool/run.pl line 8.",
      { text: "/opt/tool/run.pl", path: "/opt/tool/run.pl", line: 8 }],
    ["home path", "~/notes/todo.md:3",
      { text: "~/notes/todo.md:3", path: "~/notes/todo.md", line: 3 }],
    ["git diff old side", "--- a/src/feature.ts",
      { text: "a/src/feature.ts", path: "src/feature.ts" }],
    ["git diff new side", "+++ b/src/feature.ts",
      { text: "b/src/feature.ts", path: "src/feature.ts" }],
    ["git status", "\tmodified:   src/features/terminal/XtermView.tsx",
      { text: "src/features/terminal/XtermView.tsx", path: "src/features/terminal/XtermView.tsx" }],
    ["absolute path in a sentence", "Config written to /etc/nginx/nginx.conf.",
      { text: "/etc/nginx/nginx.conf", path: "/etc/nginx/nginx.conf" }],
  ])("finds the path in %s output", (_, text, expected) => {
    expect(links(text)).toEqual([expected]);
  });

  it("finds both paths of a diff --git header without their a/ and b/ prefixes", () => {
    expect(links("diff --git a/src/old.ts b/src/new.ts")).toEqual([
      { text: "a/src/old.ts", path: "src/old.ts" },
      { text: "b/src/new.ts", path: "src/new.ts" },
    ]);
  });

  it("finds several paths on one line, in order", () => {
    expect(links("cp ./a/b.txt /tmp/c.txt").map(({ path }) => path)).toEqual(["./a/b.txt", "/tmp/c.txt"]);
  });

  it.each([
    ["a URL", "see https://example.com/docs/page.html for more"],
    ["a bare word", "error: something went wrong"],
    ["a time of day", "started at 12:30:45"],
    ["a fraction", "progress 3/4 done"],
    ["a diff hunk header", "@@ -1,3 +12,4 @@ function main()"],
    ["an empty line", ""],
    ["a lone slash", "cd /"],
  ])("finds nothing in %s", (_, text) => {
    expect(links(text)).toEqual([]);
  });

  it("finds at most the per-line limit", () => {
    const text = Array.from({ length: maxPathLinksPerLine + 5 }, (_, i) => `/tmp/f${i}`).join(" ");
    expect(findPathLinks(text)).toHaveLength(maxPathLinksPerLine);
  });
});

describe("resolveLinkPath", () => {
  it.each([
    ["src/main.c", "/home/me/proj", "/home/me/proj/src/main.c"],
    ["./cmd/../main.go", "/home/me/proj/", "/home/me/proj/main.go"],
    ["../lib/x.rb", "/srv/app/bin", "/srv/app/lib/x.rb"],
    ["/etc/hosts", "/home/me", "/etc/hosts"],
    ["/var/./log//syslog", undefined, "/var/log/syslog"],
    ["~/notes.md", "/tmp", "~/notes.md"],
    ["~", undefined, "~"],
  ])("resolves %s against %s", (path, base, expected) => {
    expect(resolveLinkPath(path, base)).toBe(expected);
  });

  it("leaves a relative path unresolved without a directory", () => {
    expect(resolveLinkPath("src/main.c", undefined)).toBeUndefined();
  });

  it("joins a Windows directory with backslashes and keeps a drive path", () => {
    expect(resolveLinkPath("src/main.c", "C:\\Users\\me\\proj")).toBe("C:\\Users\\me\\proj\\src\\main.c");
    expect(resolveLinkPath("C:\\temp\\out.log", "C:\\Users\\me")).toBe("C:\\temp\\out.log");
  });
});
