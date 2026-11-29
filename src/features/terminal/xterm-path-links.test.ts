import { Terminal, type ILink, type ILinkProvider } from "@xterm/xterm";
import { afterEach, expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
import { createFileBrowsers } from "@/features/files/fileBrowsers";
import type { FilesApi } from "@/features/files/fileBrowserStore";
import { openPathInFilePanel } from "@/features/files/terminalPathLinks";
import type { ShellIntegrationEvent } from "@/lib/ipc/terminal";
import { attachCommandMarks, type CommandMarks } from "./command-marks";
import { createPathProbe, type ProbedPath } from "./path-probe";
import type { HoveredLink } from "./link-click";
import type { TerminalLinkOpen } from "./terminal-prefs";
import { attachPathLinks } from "./xterm-path-links";

const terminals: Terminal[] = [];
afterEach(() => {
  terminals.splice(0).forEach((terminal) => terminal.dispose());
});

/** A Host's file system: these files, and every folder above them. */
function hostFiles(files: string[]) {
  const dirs: Record<string, string[]> = {};
  for (const file of files) {
    const parts = file.split("/").slice(1);
    parts.forEach((name, i) => {
      const dir = `/${parts.slice(0, i).join("/")}`;
      const entry = i === parts.length - 1 ? name : `${name}/`;
      if (!(dirs[dir] ??= []).includes(entry)) dirs[dir].push(entry);
    });
  }
  const kind = (path: string): ProbedPath["kind"] | undefined =>
    files.includes(path) ? "file" : dirs[path] ? "dir" : undefined;
  const checked: string[][] = [];
  const check = vi.fn(async (paths: string[]) => {
    checked.push(paths);
    return paths.map((path) => {
      const found = kind(path);
      return found ? { path, kind: found, size: found === "file" ? 100 : 0 } : null;
    });
  });
  const api = {
    openFiles: vi.fn(() => Promise.resolve(3)),
    closeFiles: vi.fn(() => Promise.resolve()),
    listFiles: vi.fn(async (_id: number, path: string) => {
      const names = dirs[path];
      if (!names) throw { kind: "notFound", message: path };
      return {
        path,
        entries: names.map((name) => ({
          name: name.replace(/\/$/, ""), kind: name.endsWith("/") ? "dir" as const : "file" as const,
          size: 100, modified: null, permissions: null, linkTarget: null,
        })),
      };
    }),
    openRemoteEdit: vi.fn(() => Promise.resolve(1)),
    retryRemoteEdit: vi.fn(() => Promise.resolve()),
    closeRemoteEdit: vi.fn(() => Promise.resolve()),
  } as unknown as FilesApi;
  return { check, checked, api };
}

/** A remote Terminal pane with its File panel, linking paths the fake Host has. */
function remoteScreen(files: string[], { cols = 60, integrated = true, reported, linkOpen = "click" }: {
  cols?: number; integrated?: boolean; reported?: string; linkOpen?: TerminalLinkOpen;
} = {}) {
  const xterm = new Terminal({ cols, rows: 8, allowProposedApi: true });
  terminals.push(xterm);
  let provider!: ILinkProvider;
  const register = xterm.registerLinkProvider.bind(xterm);
  vi.spyOn(xterm, "registerLinkProvider").mockImplementation((p) => {
    provider = p;
    return register(p);
  });
  const host = hostFiles(files);
  const browsers = createFileBrowsers(host.api);
  const showPanel = vi.fn();
  const marks = attachCommandMarks(xterm, { integrated: () => integrated });
  const hovered: (HoveredLink | undefined)[] = [];
  attachPathLinks(xterm, {
    links: { hover: (link) => hovered.push(link) },
    marks,
    reportedDirectory: () => reported,
    probe: createPathProbe(host.check),
    activate: (target, alternate) => void openPathInFilePanel(browsers, { paneId: "pane-1", hostId: "web" }, target, alternate, showPanel),
    linkOpen: () => linkOpen,
    mac: true,
  });
  /** The links on buffer row `row` (0-based). */
  const linksOn = (row: number) => new Promise<ILink[]>((resolve) => provider.provideLinks(row + 1, (links) => resolve(links ?? [])));
  const click = (link: ILink, init: MouseEventInit = {}) => link.activate(new MouseEvent("click", init), link.text);
  return { xterm, marks, host, browsers, showPanel, linksOn, click, hovered };
}

const write = (xterm: Terminal, text: string) => new Promise<void>((resolve) => xterm.write(text, resolve));
const prompt = "\x1b]6973;prompt\x07$ ";
const start = (line: string) => `\x1b]6973;start;1;${encodeURIComponent(line)}\x07`;
const end = (code: number) => `\x1b]6973;end;${code}\x07`;

async function chunk(xterm: Terminal, marks: CommandMarks, text: string, events: ShellIntegrationEvent[], cwd?: string) {
  xterm.write(text);
  for (const event of events) marks.event(event, cwd);
  await write(xterm, "");
}

/** Runs `line` at a prompt in `cwd`, printing `output`. */
async function run(xterm: Terminal, marks: CommandMarks, line: string, output: string, cwd: string) {
  await chunk(xterm, marks, prompt, [{ type: "promptStart", promptId: 1 }], cwd);
  await chunk(xterm, marks, `${line}\r\n${start(line)}${output}${end(1)}`, [
    { type: "commandStart", commandLine: line, trusted: true },
    { type: "commandEnd", exitCode: 1 },
  ], cwd);
}

it("shows a compiler error's file in the File panel, resolved in the directory its command ran in", async () => {
  const { xterm, marks, host, browsers, showPanel, linksOn, click } = remoteScreen(["/home/me/proj/src/main.c", "/tmp/src/main.c"]);
  await run(xterm, marks, "make", "src/main.c:12:5: error: expected ';'\r\n", "/home/me/proj");
  await run(xterm, marks, "ls", "", "/tmp");

  const [link, ...rest] = await linksOn(1);
  expect(rest).toEqual([]);
  expect(link).toMatchObject({ text: "src/main.c:12:5", range: { start: { x: 1, y: 2 }, end: { x: 15, y: 2 } } });
  click(link!);

  expect(host.checked).toEqual([["/home/me/proj/src/main.c"]]);
  expect(showPanel).toHaveBeenCalled();
  const panel = browsers.find("pane-1")!;
  await panel.getState().connect();
  expect(panel.getState().path).toBe("/home/me/proj/src");
  expect([...panel.getState().selection]).toEqual(["main.c"]);
});

it("starts a Remote edit when the path is clicked with Cmd held", async () => {
  const { xterm, marks, host, showPanel, linksOn, click } = remoteScreen(["/srv/app/server.js"]);
  await run(xterm, marks, "node server.js", "    at main (/srv/app/server.js:10:15)\r\n", "/srv/app");

  const [link] = await linksOn(1);
  click(link!, { metaKey: true });

  await vi.waitFor(() => expect(host.api.openRemoteEdit).toHaveBeenCalledWith("web", "/srv/app/server.js", expect.any(Function), { allowBinary: false, application: null }));
  expect(showPanel).not.toHaveBeenCalled();
});

it("opens nothing on a plain or right-button click when links need Cmd, which shows the path and with Shift edits it", async () => {
  const { xterm, marks, host, showPanel, linksOn, click } = remoteScreen(["/srv/app/server.js"], { linkOpen: "modifierClick" });
  await run(xterm, marks, "node server.js", "    at main (/srv/app/server.js:10:15)\r\n", "/srv/app");
  const [link] = await linksOn(1);

  click(link!);
  click(link!, { metaKey: true, button: 2 });
  expect(showPanel).not.toHaveBeenCalled();

  click(link!, { metaKey: true });
  expect(showPanel).toHaveBeenCalledTimes(1);
  expect(host.api.openRemoteEdit).not.toHaveBeenCalled();

  click(link!, { metaKey: true, shiftKey: true });
  await vi.waitFor(() => expect(host.api.openRemoteEdit).toHaveBeenCalledWith("web", "/srv/app/server.js", expect.any(Function), { allowBinary: false, application: null }));
  expect(showPanel).toHaveBeenCalledTimes(1);
});

it("never opens a path on a right-button click", async () => {
  const { xterm, marks, showPanel, linksOn, click } = remoteScreen(["/srv/app/server.js"]);
  await run(xterm, marks, "node server.js", "    at main (/srv/app/server.js:10:15)\r\n", "/srv/app");

  click((await linksOn(1))[0]!, { button: 2 });
  expect(showPanel).not.toHaveBeenCalled();
});

it("offers the path under the pointer to the Terminal menu, whose Open link shows it in the File panel", async () => {
  const { xterm, marks, host, showPanel, linksOn, hovered } = remoteScreen(["/srv/app/server.js"], { linkOpen: "modifierClick" });
  await run(xterm, marks, "node server.js", "    at main (/srv/app/server.js:10:15)\r\n", "/srv/app");
  const [link] = await linksOn(1);

  link!.hover!(new MouseEvent("mousemove"), link!.text);
  expect(hovered).toEqual([{ address: "/srv/app/server.js", open: expect.any(Function) }]);
  (hovered[0] as { open(): void }).open();
  expect(showPanel).toHaveBeenCalledTimes(1);
  expect(host.api.openRemoteEdit).not.toHaveBeenCalled();

  link!.leave!(new MouseEvent("mouseleave"), link!.text);
  expect(hovered).toHaveLength(2);
  expect(hovered[1]).toBeUndefined();
});

it("links only paths that exist", async () => {
  const { xterm, marks, linksOn } = remoteScreen(["/home/me/real.txt"]);
  await run(xterm, marks, "grep -rn x", "real.txt:1:x\r\ngone.txt:2:x\r\n", "/home/me");

  expect((await linksOn(1)).map(({ text }) => text)).toEqual(["real.txt:1"]);
  expect(await linksOn(2)).toEqual([]);
});

it("without Shell integration resolves against the directory the shell reported last", async () => {
  const { xterm, host, linksOn } = remoteScreen(["/home/me/proj/README.md"], { integrated: false, reported: "/home/me/proj" });
  await write(xterm, "$ grep -n install README.md\r\nREADME.md:42:pnpm install\r\n");

  expect((await linksOn(1)).map(({ text }) => text)).toEqual(["README.md:42"]);
  expect(host.checked).toEqual([["/home/me/proj/README.md"]]);
});

it("leaves relative paths unlinked when no directory is known", async () => {
  const { xterm, host, linksOn } = remoteScreen(["/home/me/proj/README.md"], { integrated: false });
  await write(xterm, "README.md:42:pnpm install\r\n");

  expect(await linksOn(0)).toEqual([]);
  expect(host.check).not.toHaveBeenCalled();
});

it("links a path the screen wrapped onto the next row, from either row", async () => {
  const { xterm, linksOn } = remoteScreen(["/home/me/project/src/module.rs"], { cols: 20 });
  await write(xterm, "--> /home/me/project/src/module.rs:3:9\r\n");

  const range = { start: { x: 5, y: 1 }, end: { x: 18, y: 2 } };
  expect(await linksOn(0)).toMatchObject([{ text: "/home/me/project/src/module.rs:3:9", range }]);
  expect(await linksOn(1)).toMatchObject([{ range }]);
});
