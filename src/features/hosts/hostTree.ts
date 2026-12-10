import type { Group, GroupId, Host, HostId, HostTree } from "@/lib/ipc/hosts";
import { explicitTagQuery, hasHostTag } from "./host-tags";

/** Which characters of a Host's fields matched the search, by field. */
export type HostMatches = Partial<Record<"name" | "address" | "user", number[]>>;

export type TreeNode =
  | { kind: "group"; group: Group; children: TreeNode[] }
  | { kind: "host"; host: Host; matches?: HostMatches };

/** Single-pass O(G + H) bucket index of a `HostTree` by resolved parent id. */
function indexTree({ groups, hosts }: HostTree) {
  const groupIds = new Set<GroupId>();
  for (let i = 0; i < groups.length; i++) groupIds.add(groups[i]!.id);

  const groupsByParent = new Map<GroupId | null, Group[]>();
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i]!;
    const parent = g.parentId !== null && groupIds.has(g.parentId) ? g.parentId : null;
    let list = groupsByParent.get(parent);
    if (!list) groupsByParent.set(parent, (list = []));
    list.push(g);
  }

  const hostsByGroup = new Map<GroupId | null, Host[]>();
  for (let i = 0; i < hosts.length; i++) {
    const h = hosts[i]!;
    const parent = h.groupId !== null && groupIds.has(h.groupId) ? h.groupId : null;
    let list = hostsByGroup.get(parent);
    if (!list) hostsByGroup.set(parent, (list = []));
    list.push(h);
  }

  return { groupIds, groupsByParent, hostsByGroup };
}

/**
 * Nests Groups and Hosts for display. Each level lists its Groups, then its
 * Hosts, in saved order. Anything whose parent is missing shows at the top
 * level rather than disappearing.
 */
export function buildTree(tree: HostTree, matches?: Map<HostId, HostMatches>): TreeNode[] {
  const { groupsByParent, hostsByGroup } = indexTree(tree);
  const seen = new Set<GroupId>();

  const level = (parent: GroupId | null): TreeNode[] => {
    const nodes: TreeNode[] = [];
    const childGroups = groupsByParent.get(parent);
    if (childGroups) {
      for (let i = 0; i < childGroups.length; i++) {
        const g = childGroups[i]!;
        if (seen.has(g.id)) continue;
        seen.add(g.id);
        nodes.push({ kind: "group", group: g, children: level(g.id) });
        seen.delete(g.id);
      }
    }
    const childHosts = hostsByGroup.get(parent);
    if (childHosts) {
      for (let i = 0; i < childHosts.length; i++) {
        const h = childHosts[i]!;
        nodes.push({ kind: "host", host: h, matches: matches?.get(h.id) });
      }
    }
    return nodes;
  };
  return level(null);
}

/**
 * Recursive Host count for every Group in `tree`, computed in a single O(G + H)
 * bottom-up pass (replaces calling `groupHosts(tree, g.id).length` per Group).
 */
export function groupHostCounts(tree: HostTree): Map<GroupId, number> {
  const { groupsByParent, hostsByGroup } = indexTree(tree);
  const counts = new Map<GroupId, number>();
  const seen = new Set<GroupId>();

  const count = (parent: GroupId | null): number => {
    let total = hostsByGroup.get(parent)?.length ?? 0;
    const childGroups = groupsByParent.get(parent);
    if (childGroups) {
      for (let i = 0; i < childGroups.length; i++) {
        const g = childGroups[i]!;
        if (seen.has(g.id)) continue;
        seen.add(g.id);
        total += count(g.id);
        seen.delete(g.id);
      }
    }
    if (parent !== null) counts.set(parent, total);
    return total;
  };
  count(null);
  return counts;
}

/**
 * Allocation-free subsequence check against pre-lowercased strings: returns
 * `{ first, last, length }` when `lowerQuery` matches `lowerText`, else `null`.
 */
export function fuzzySpanLower(
  lowerText: string,
  lowerQuery: string,
): { first: number; last: number; contiguous: boolean } | null {
  if (!lowerQuery) return { first: 0, last: -1, contiguous: true };
  const at = lowerText.indexOf(lowerQuery);
  if (at >= 0) return { first: at, last: at + lowerQuery.length - 1, contiguous: true };

  let from = 0;
  let first = -1;
  let last = -1;
  for (let i = 0; i < lowerQuery.length; ) {
    const cp = lowerQuery.codePointAt(i)!;
    const ch = cp > 0xffff ? lowerQuery.slice(i, i + 2) : lowerQuery[i]!;
    const found = lowerText.indexOf(ch, from);
    if (found < 0) return null;
    if (first === -1) first = found;
    last = found;
    from = found + ch.length;
    i += ch.length;
  }
  return { first, last, contiguous: last - first + 1 === lowerQuery.length };
}

/**
 * Case-insensitive fuzzy match: the indexes of `text` that match `query`.
 * A contiguous substring wins; otherwise the query's characters in order.
 */
export function fuzzyMatch(text: string, query: string): number[] | null {
  const haystack = text.toLowerCase();
  const needle = query.toLowerCase();
  if (!needle) return [];
  const at = haystack.indexOf(needle);
  if (at >= 0) {
    const indexes = new Array<number>(needle.length);
    for (let i = 0; i < needle.length; i++) indexes[i] = at + i;
    return indexes;
  }

  const indexes: number[] = [];
  let from = 0;
  for (const char of needle) {
    const found = haystack.indexOf(char, from);
    if (found < 0) return null;
    indexes.push(found);
    from = found + 1;
  }
  return indexes;
}

/** A search's terms: split on commas (ASCII or full-width), each trimmed, blanks dropped. */
export function searchTerms(query: string): string[] {
  return query.split(/[,，]/).map((term) => term.trim()).filter(Boolean);
}

/**
 * Where one search term matches `host`: the characters it matched by field, or null. A `tag:`
 * term names one complete Tag; any other matches the name, address or user fuzzily, a Tag
 * fuzzily, or the notes as a plain substring (scattered letters in long text match too much).
 */
function matchTerm(host: Host, term: string): HostMatches | null {
  const tag = explicitTagQuery(term);
  if (tag !== undefined) return hasHostTag(host.tags, tag) ? {} : null;
  const found: HostMatches = {};
  for (const field of ["name", "address", "user"] as const) {
    const hit = fuzzyMatch(host[field], term);
    if (hit) found[field] = hit;
  }
  if (Object.keys(found).length > 0) return found;
  const lowerTerm = term.toLowerCase();
  if (host.tags?.some((value) => fuzzySpanLower(value.toLowerCase(), lowerTerm) !== null)) return found;
  return host.notes?.toLowerCase().includes(lowerTerm) ? found : null;
}

/** Where every term matches `host`, the characters matched by field; null if any term misses. */
function matchHost(host: Host, terms: readonly string[]): HostMatches | null {
  const all: Partial<Record<keyof HostMatches, Set<number>>> = {};
  for (const term of terms) {
    const found = matchTerm(host, term);
    if (!found) return null;
    for (const [field, indexes] of Object.entries(found) as [keyof HostMatches, number[]][]) {
      const set = (all[field] ??= new Set());
      for (const index of indexes) set.add(index);
    }
  }
  return Object.fromEntries(
    Object.entries(all).map(([field, set]) => [field, [...set].sort((a, b) => a - b)]),
  ) as HostMatches;
}

/**
 * The tree narrowed by the search and an optional selected Tag, inside the
 * Groups that hold the matching Hosts. Comma-separated terms must all match.
 */
export function searchTree(tree: HostTree, query: string, selectedTag: string | null = null): TreeNode[] {
  const terms = searchTerms(query);
  if (terms.length === 0 && selectedTag === null) return buildTree(tree);

  const matches = new Map<HostId, HostMatches>();
  for (const host of tree.hosts) {
    if (selectedTag !== null && !hasHostTag(host.tags, selectedTag)) continue;
    const found = matchHost(host, terms);
    if (found) matches.set(host.id, found);
  }

  const prune = (nodes: TreeNode[]): TreeNode[] =>
    nodes.flatMap((node): TreeNode[] => {
      if (node.kind === "host") return matches.has(node.host.id) ? [node] : [];
      const children = prune(node.children);
      return children.length > 0 ? [{ ...node, children }] : [];
    });
  return prune(buildTree(tree, matches));
}

/** The Hosts in Group `id` and the Groups inside it, in the order the Host list shows them. */
export function groupHosts(tree: HostTree, id: GroupId): Host[] {
  const { groupIds, groupsByParent, hostsByGroup } = indexTree(tree);
  if (!groupIds.has(id)) return [];
  const result: Host[] = [];
  const seen = new Set<GroupId>([id]);
  const collect = (groupId: GroupId) => {
    const childGroups = groupsByParent.get(groupId);
    if (childGroups) {
      for (let i = 0; i < childGroups.length; i++) {
        const g = childGroups[i]!;
        if (seen.has(g.id)) continue;
        seen.add(g.id);
        collect(g.id);
        seen.delete(g.id);
      }
    }
    const childHosts = hostsByGroup.get(groupId);
    if (childHosts) {
      for (let i = 0; i < childHosts.length; i++) result.push(childHosts[i]!);
    }
  };
  collect(id);
  return result;
}

export type DragItem = { kind: "host"; id: HostId } | { kind: "group"; id: GroupId };
/** What the item was dropped on; `root` is the empty space below the list. */
export type DropTarget = DragItem | { kind: "root" };
export type DropPosition = "before" | "after" | "inside";

/** A move for the HostStore: put `id` under `parentId` as its `index`-th sibling of its kind. */
export interface MoveOp {
  kind: "host" | "group";
  id: string;
  parentId: GroupId | null;
  index: number;
}

/**
 * Turns a drop into a HostStore move, or null when the drop is not allowed
 * (onto itself, or a Group into itself or a Group inside it).
 *
 * Hosts sit after a level's Groups, so a Host dropped on a Group goes into it
 * (last), and a Group dropped on a Host goes into that Host's Group (after
 * its other Groups). Indexes count siblings without the dragged item.
 */
export function dropMove(tree: HostTree, dragged: DragItem, target: DropTarget, position: DropPosition): MoveOp | null {
  if (target.kind !== "root" && target.kind === dragged.kind && target.id === dragged.id) return null;

  const groupById = new Map<GroupId, Group>();
  for (let i = 0; i < tree.groups.length; i++) groupById.set(tree.groups[i]!.id, tree.groups[i]!);
  const hostById = target.kind === "host" ? new Map(tree.hosts.map((h) => [h.id, h])) : null;

  const siblingCount = (parentId: GroupId | null): number => {
    let count = 0;
    if (dragged.kind === "host") {
      for (let i = 0; i < tree.hosts.length; i++) {
        const h = tree.hosts[i]!;
        if (h.groupId === parentId && h.id !== dragged.id) count++;
      }
    } else {
      for (let i = 0; i < tree.groups.length; i++) {
        const g = tree.groups[i]!;
        if (g.parentId === parentId && g.id !== dragged.id) count++;
      }
    }
    return count;
  };

  const siblingIndex = (parentId: GroupId | null, targetId: string): number => {
    let index = 0;
    if (dragged.kind === "host") {
      for (let i = 0; i < tree.hosts.length; i++) {
        const h = tree.hosts[i]!;
        if (h.groupId !== parentId || h.id === dragged.id) continue;
        if (h.id === targetId) return index;
        index++;
      }
    } else {
      for (let i = 0; i < tree.groups.length; i++) {
        const g = tree.groups[i]!;
        if (g.parentId !== parentId || g.id === dragged.id) continue;
        if (g.id === targetId) return index;
        index++;
      }
    }
    return -1;
  };

  let parentId: GroupId | null;
  let index: number;
  if (target.kind === "root") {
    parentId = null;
    index = siblingCount(null);
  } else if (target.kind === dragged.kind && !(target.kind === "group" && position === "inside")) {
    const node = target.kind === "host" ? hostById!.get(target.id) : groupById.get(target.id);
    if (!node) return null;
    parentId = "groupId" in node ? node.groupId : node.parentId;
    index = siblingIndex(parentId, target.id) + (position === "after" ? 1 : 0);
  } else {
    if (target.kind === "group") {
      if (!groupById.has(target.id)) return null;
      parentId = target.id;
    } else {
      const node = hostById!.get(target.id);
      if (!node) return null;
      parentId = node.groupId;
    }
    index = siblingCount(parentId);
  }

  if (dragged.kind === "group" && isWithin(groupById, parentId, dragged.id)) return null;
  return { kind: dragged.kind, id: dragged.id, parentId, index };
}

/** Whether `groupId` is `ancestor` or sits somewhere inside it. */
function isWithin(groups: Map<GroupId, Group>, groupId: GroupId | null, ancestor: GroupId): boolean {
  const seen = new Set<GroupId>();
  for (let id = groupId; id !== null && !seen.has(id); id = groups.get(id)?.parentId ?? null) {
    if (id === ancestor) return true;
    seen.add(id);
  }
  return false;
}
