import { expect, it, vi } from "vitest";
import { maxPathLinksPerLine } from "./path-links";
import { createPathProbe, type ProbedPath } from "./path-probe";

const file = (path: string): ProbedPath => ({ path, kind: "file", size: 1 });

/** A file system holding `existing`, recording every batch it is asked about. */
function fakeCheck(existing: string[]) {
  const batches: string[][] = [];
  const check = vi.fn(async (paths: string[]) => {
    batches.push(paths);
    return paths.map((path) => existing.includes(path) ? file(path) : null);
  });
  return { check, batches };
}

it("answers which paths exist, in the order asked", async () => {
  const { check } = fakeCheck(["/a", "/c"]);
  const probe = createPathProbe(check);
  expect(await probe(["/a", "/b", "/c"])).toEqual([file("/a"), null, file("/c")]);
});

it("asks the file system once for paths checked within the cache time, whether or not they exist", async () => {
  let now = 1_000;
  const { check, batches } = fakeCheck(["/a"]);
  const probe = createPathProbe(check, { ttl: 5_000, now: () => now });
  await probe(["/a", "/b"]);
  now += 4_999;
  expect(await probe(["/b", "/a", "/c"])).toEqual([null, file("/a"), null]);
  expect(batches).toEqual([["/a", "/b"], ["/c"]]);
  now += 1;
  await probe(["/a"]);
  expect(batches.at(-1)).toEqual(["/a"]);
});

it("shares a check still on its way", async () => {
  const { check, batches } = fakeCheck(["/a"]);
  const probe = createPathProbe(check);
  const [first, second] = await Promise.all([probe(["/a"]), probe(["/a"])]);
  expect(first).toEqual(second);
  expect(batches).toEqual([["/a"]]);
});

it("checks at most the per-line limit in one call; the rest count as missing", async () => {
  const paths = Array.from({ length: maxPathLinksPerLine + 3 }, (_, i) => `/f${i}`);
  const { check, batches } = fakeCheck(paths);
  const result = await createPathProbe(check)(paths);
  expect(batches).toEqual([paths.slice(0, maxPathLinksPerLine)]);
  expect(result.filter(Boolean)).toHaveLength(maxPathLinksPerLine);
  expect(result.slice(maxPathLinksPerLine)).toEqual([null, null, null]);
});

it("treats a failed check as missing and asks again next time", async () => {
  const check = vi.fn().mockRejectedValueOnce(new Error("not connected")).mockResolvedValue([file("/a")]);
  const probe = createPathProbe(check);
  expect(await probe(["/a"])).toEqual([null]);
  expect(await probe(["/a"])).toEqual([file("/a")]);
  expect(check).toHaveBeenCalledTimes(2);
});
