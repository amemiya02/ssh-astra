import { describe, expect, it } from "vitest";
import type { Tab } from "@/features/workspace/tabs";
import type { Host, TemporaryHost } from "@/lib/ipc/hosts";
import type { Snippet } from "@/lib/ipc/snippets";
import { resolveReference, snippetTarget } from "./launch-requests";

const host = (id: string, name: string): Host => ({
  id, name, address: `${id}.example.test`, port: 22, user: "deploy", auth: { type: "auto" },
  jumpHost: null, groupId: null, forwards: [],
});
const web = host("h-web", "Web");
const db = host("h-db", "Database");

describe("resolveReference", () => {
  it("finds a saved Host by id first, then by its exact name, then by a name in another case", () => {
    const namedLikeAnId = host("h-other", "h-web");
    expect(resolveReference([namedLikeAnId, web, db], "h-web")).toBe(web);
    expect(resolveReference([web, db], "Database")).toBe(db);
    expect(resolveReference([web, db], "database")).toBe(db);
  });

  it("never picks one of several Hosts sharing a name", () => {
    const twin = host("h-web-2", "Web");
    expect(resolveReference([web, twin], "Web")).toBe("ambiguous");
    expect(resolveReference([web, host("h-web-3", "web")], "WEB")).toBe("ambiguous");
    // An exact name wins over names that differ only in case.
    expect(resolveReference([web, host("h-web-3", "web")], "web")).toEqual(expect.objectContaining({ id: "h-web-3" }));
  });

  it("ignores Temporary Hosts and reports a name nobody has", () => {
    const temporary: TemporaryHost = { ...host("temporary-1", "Quick"), temporary: true };
    expect(resolveReference([temporary, web], "Quick")).toBe("notFound");
    expect(resolveReference([temporary, web], "temporary-1")).toBe("notFound");
    expect(resolveReference([web], "")).toBe("notFound");
  });

  it("resolves Snippets the same way", () => {
    const snippet: Snippet = { id: "s-1", name: "Restart nginx", command: "sudo systemctl restart nginx", group: null, hostIds: [], sendEnter: true };
    expect(resolveReference([snippet], "restart NGINX")).toBe(snippet);
    expect(resolveReference([snippet], "s-1")).toBe(snippet);
  });
});

describe("snippetTarget", () => {
  const remote = (id: string, of: Host, status: "connected" | "connecting" | "disconnected" = "connected") =>
    ({ id, kind: "remote-terminal" as const, host: of, status });
  const tab = (id: string, ...panes: ReturnType<typeof remote>[]): Tab => ({
    id,
    activePaneId: panes[0]!.id,
    layout: panes.length === 1
      ? { type: "pane", pane: panes[0]! }
      : {
        type: "split",
        orientation: "horizontal",
        children: panes.map((pane) => ({ layout: { type: "pane" as const, pane }, ratio: 1 / panes.length })),
      },
  });
  const local: Tab = { id: "local", activePaneId: "l", layout: { type: "pane", pane: { id: "l", kind: "local-terminal" } } };

  it("uses the focused remote Terminal when no Host is named", () => {
    const tabs = [tab("one", remote("web-1", web)), tab("two", remote("db-1", db))];
    expect(snippetTarget(tabs, "db-1", undefined)).toEqual({ paneId: "db-1", host: db });
    expect(snippetTarget([...tabs, local], "l", undefined)).toBe("noFocusedTerminal");
    expect(snippetTarget(tabs, undefined, undefined)).toBe("noFocusedTerminal");
  });

  it("prefers the focused Terminal of the named Host, then a connected one in tab order", () => {
    const tabs = [
      tab("one", remote("web-down", web, "disconnected")),
      tab("two", remote("db-1", db), remote("web-up", web)),
      tab("three", remote("web-focused", web)),
    ];
    expect(snippetTarget(tabs, "web-focused", web)).toEqual({ paneId: "web-focused", host: web });
    expect(snippetTarget(tabs, "db-1", web)).toEqual({ paneId: "web-up", host: web });
    expect(snippetTarget(tabs.slice(0, 1), undefined, web)).toEqual({ paneId: "web-down", host: web });
  });

  it("reports a Host with no Terminal open in this window", () => {
    expect(snippetTarget([tab("two", remote("db-1", db)), local], "db-1", web)).toBe("hostNotOpen");
  });
});
