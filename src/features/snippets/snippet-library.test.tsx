import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { Snippet } from "@/lib/ipc/snippets";
import { useSnippetLibrary } from "./snippet-library";

const pushed: { send?: (snippets: Snippet[]) => void } = {};

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(),
  isTauri: () => true,
}));
vi.mock("@/lib/ipc/snippets", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/ipc/snippets")>(),
  listSnippets: vi.fn(async () => []),
  watchSnippets: vi.fn(async (onChange: (snippets: Snippet[]) => void) => {
    pushed.send = onChange;
    return [];
  }),
}));

function Names() {
  const [library] = useSnippetLibrary();
  return <p>{library.status === "ready" ? library.snippets.map((s) => s.name).join(",") || "none" : library.status}</p>;
}

describe("useSnippetLibrary", () => {
  it("shows a list saved in another Window (a sync or a restore)", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<Names />));
    expect(container.textContent).toBe("none");
    act(() => pushed.send?.([{ id: "a", name: "Disk", command: "df -h", group: null, hostIds: [], sendEnter: true }]));
    expect(container.textContent).toBe("Disk");
    act(() => root.unmount());
  });
});
