import { describe, expect, it, vi } from "vitest";
import type { FileEntry, Listing } from "@/lib/ipc/files";
import { createFileBrowserStore, type FilesApi } from "./fileBrowserStore";
import { createLinkedBrowsing } from "./linked-browsing";

const dir = (name: string): FileEntry => ({ name, kind: "dir", size: 0, modified: null, permissions: 0o755, linkTarget: null });

/** A file system with these directories (each listing only its folders); `""` is `home`. */
function fakeFs(home: string, dirs: Record<string, string[]>): FilesApi {
  return {
    openFiles: vi.fn(() => Promise.resolve(1)),
    closeFiles: vi.fn(() => Promise.resolve()),
    listFiles: vi.fn((_id: number, path: string): Promise<Listing> => {
      const resolved = path === "" || path === "~" ? home : resolve(path);
      const names = dirs[resolved];
      if (!names) return Promise.reject({ kind: "notFound", message: `no such folder: ${resolved}`, details: { path: resolved } });
      return Promise.resolve({ path: resolved, entries: names.map(dir) });
    }),
  } as unknown as FilesApi;
}

/** `path` with `..` worked out, as a file system resolves it. */
function resolve(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/").filter(Boolean)) {
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

async function sftpTab(linked = true) {
  const local = createFileBrowserStore(fakeFs("/Users/me/site", {
    "/Users/me": ["site"],
    "/Users/me/site": ["src", "docs", "locked"],
    "/Users/me/site/locked": [],
    "/Users/me/site/src": ["app"],
    "/Users/me/site/docs": [],
    "/Users/me/site/src/app": [],
  }), "", null, { windows: false, openPath: () => Promise.resolve() });
  const remote = createFileBrowserStore(fakeFs("/srv/site", {
    "/": ["srv"],
    "/srv": ["site"],
    "/srv/site": ["src", "locked"],
    "/srv/site/src": ["app"],
    "/srv/site/src/app": [],
  }), "host-1");
  await local.getState().connect();
  await remote.getState().connect();
  const link = createLinkedBrowsing({ local, remote }, linked);
  return { local, remote, link };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("linked browsing", () => {
  it("enters the folder of the same name on the other side", async () => {
    const { local, remote } = await sftpTab();

    await local.getState().open(dir("src"));
    await settled();

    expect(remote.getState().path).toBe("/srv/site/src");
    expect(local.getState().path).toBe("/Users/me/site/src");
  });

  it("follows from the remote side too, and through the path bar into a child folder", async () => {
    const { local, remote } = await sftpTab();

    await remote.getState().goToPath("/srv/site/src");
    await settled();

    expect(local.getState().path).toBe("/Users/me/site/src");
  });

  it("goes up as many levels as the other side went", async () => {
    const { local, remote } = await sftpTab();
    await local.getState().open(dir("src"));
    await settled();
    await local.getState().open(dir("app"));
    await settled();
    expect(remote.getState().path).toBe("/srv/site/src/app");

    await local.getState().up();
    await settled();
    expect(remote.getState().path).toBe("/srv/site/src");

    await local.getState().navigate("/Users/me");
    await settled();
    expect(remote.getState().path).toBe("/srv");
  });

  it("pauses when the other side has no folder of that name, and resumes from where both are", async () => {
    const { local, remote, link } = await sftpTab();

    await local.getState().open(dir("docs"));
    await settled();

    expect(remote.getState().path).toBe("/srv/site");
    expect(remote.getState().error).toBeNull();
    expect(link.getState()).toMatchObject({ mode: "paused", pause: { side: "remote", reason: "missing", folder: "docs" } });

    await local.getState().up();
    await local.getState().open(dir("src"));
    await settled();
    expect(remote.getState().path).toBe("/srv/site");

    link.getState().toggle();
    expect(link.getState()).toMatchObject({ mode: "on", pause: null });
    await local.getState().up();
    await settled();
    expect(remote.getState().path).toBe("/srv");
  });

  it("pauses when the other side cannot open its folder, which shows why", async () => {
    const { local, remote, link } = await sftpTab();

    await local.getState().open(dir("locked"));
    await settled();

    expect(remote.getState()).toMatchObject({ path: "/srv/site", error: { kind: "notFound" } });
    expect(link.getState()).toMatchObject({ mode: "paused", pause: { side: "remote", reason: "failed" } });
  });

  it("pauses when the other side is already at its top", async () => {
    const { local, remote, link } = await sftpTab(false);
    await remote.getState().navigate("/");
    link.getState().toggle();

    await local.getState().up();
    await settled();

    expect(remote.getState().path).toBe("/");
    expect(link.getState()).toMatchObject({ mode: "paused", pause: { side: "remote", reason: "top" } });
  });

  it("leaves the other side alone for jumps and while off", async () => {
    const { local, remote, link } = await sftpTab(false);

    await local.getState().open(dir("src"));
    await settled();
    expect(remote.getState().path).toBe("/srv/site");

    link.getState().toggle();
    await local.getState().navigate("/Users/me/site/docs");
    await settled();
    expect(remote.getState().path).toBe("/srv/site");
    expect(link.getState().mode).toBe("on");
  });
});
