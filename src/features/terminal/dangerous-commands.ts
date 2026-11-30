/**
 * The fixed table of commands that delete, format or power off, checked before the app types a
 * text the user did not type key by key (a timed send, a Snippet; see `dangersToConfirm`). It looks
 * for a command where a shell would run it, so the same words as an argument (`echo rm -rf`,
 * `man reboot`, `docker rm -f`) do not count.
 */

export interface DangerousCommand {
  /** 1-based line of the text. */
  line: number;
  /** 1-based column on that line where `text` starts. */
  column: number;
  /** The part that matched, shown in the question. */
  text: string;
}

/**
 * What may come before a command's name: a path to it (`/bin/rm`, `./rm`) or a backslash, which
 * only skips an alias (`\rm`).
 */
const p = String.raw`(?:\\|(?:[\w.~-]*\/)+)?`;
/**
 * Where a command starts: the line start or a shell separator, then variable assignments and
 * wrappers that run the next word (with their options, and a path to them).
 */
const start = String.raw`(?<=^|[;&|({\x60]|\$\()\s*(?:(?:${p}(?:sudo|doas|nohup|time|exec|command|builtin|xargs|env|nice|then|do|else|!)(?:\s+-\S+(?:\s+\w+)?)*|[A-Za-z_]\w*=\S*)\s+)*`;
const end = String.raw`(?![\w.-])`;

const rules: readonly RegExp[] = [
  // Deleting
  new RegExp(String.raw`${start}(?<hit>${p}rm(?:\s+-[a-zA-Z]*[rRf][a-zA-Z]*|\s+--(?:recursive|force))${end})`, "dg"),
  new RegExp(String.raw`${start}${p}find\b[^;&|\n]*?\s(?<hit>-delete|-exec\s+${p}rm)${end}`, "dg"),
  new RegExp(String.raw`${start}(?<hit>${p}(?:rmdir|rd|del|erase)\s+\/s)${end}`, "dgi"),
  new RegExp(String.raw`${start}(?<hit>${p}Remove-Item(?:\s+\S+)*?\s+-Recurse)${end}`, "dgi"),
  new RegExp(String.raw`(?<hit>:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:)`, "dg"),
  new RegExp(String.raw`${start}(?<hit>${p}(?:chmod|chown|chgrp)\s+(?:-\S+\s+)*-[a-zA-Z]*R\S*\s+(?:\S+\s+)?\/)(?=\s|$)`, "dg"),
  new RegExp(String.raw`\b(?<hit>drop\s+(?:database|schema|table)|truncate\s+table)\b`, "dgi"),
  new RegExp(String.raw`${start}(?<hit>${p}(?:shred|crontab\s+-r|(?:zpool|zfs)\s+destroy|(?:lv|vg|pv)remove))${end}`, "dg"),
  new RegExp(String.raw`${start}(?<hit>${p}git\s+clean\s+(?:-\S+\s+)*-[a-zA-Z]*f[a-zA-Z]*)${end}`, "dg"),
  // Formatting and overwriting disks
  new RegExp(String.raw`${start}(?<hit>${p}(?:mkfs(?:\.\w+)?|wipefs|blkdiscard))${end}`, "dg"),
  new RegExp(String.raw`${start}${p}dd\b[^;&|\n]*?\s(?<hit>of=\/dev\/(?!null\b|zero\b|stdout\b|stderr\b)\S+)`, "dg"),
  new RegExp(String.raw`(?<hit>>\s*\/dev\/(?:sd[a-z]|hd[a-z]|vd[a-z]|xvd[a-z]|nvme\d|mmcblk\d|disk\d)\w*)${end}`, "dg"),
  new RegExp(String.raw`${start}(?<hit>${p}format\s+[a-z]:)`, "dgi"),
  new RegExp(String.raw`${start}(?<hit>${p}diskutil\s+(?:erase\w*|zeroDisk|randomDisk|secureErase|partitionDisk))${end}`, "dg"),
  new RegExp(String.raw`${start}(?<hit>${p}(?:Format-Volume|Clear-Disk))${end}`, "dgi"),
  // Powering off
  new RegExp(String.raw`${start}(?<hit>${p}(?:shutdown|reboot|poweroff|halt))${end}`, "dg"),
  new RegExp(String.raw`${start}(?<hit>${p}systemctl\s+(?:poweroff|reboot|halt|kexec))${end}`, "dg"),
  new RegExp(String.raw`${start}(?<hit>${p}init\s+[06])${end}`, "dg"),
  new RegExp(String.raw`${start}(?<hit>${p}(?:Stop-Computer|Restart-Computer))${end}`, "dgi"),
];

/** A shell given its command as text (`bash -c '…'`), whose text is checked like a line of its own. */
const shellText = new RegExp(
  String.raw`${start}${p}(?:sh|bash|zsh|dash|ksh)\s+(?:-\S+\s+)*?-[a-zA-Z]*c[a-zA-Z]*\s+(?:'(?<single>[^']*)'|"(?<double>(?:[^"\\]|\\.)*)")`,
  "dg",
);

/** The matches on one line, unordered, with 0-based `column`s. */
function lineMatches(lineText: string): { column: number; text: string }[] {
  const onLine: { column: number; text: string }[] = [];
  for (const rule of rules) {
    for (const match of lineText.matchAll(rule)) {
      const [from] = match.indices!.groups!.hit!;
      onLine.push({ column: from, text: match.groups!.hit! });
    }
  }
  for (const match of lineText.matchAll(shellText)) {
    const body = match.groups!.single ?? match.groups!.double!;
    const [from] = match.indices!.groups![match.groups!.single !== undefined ? "single" : "double"]!;
    for (const inner of lineMatches(body)) onLine.push({ column: from + inner.column, text: inner.text });
  }
  return onLine;
}

/** Every dangerous command in `text`, in reading order. */
export function findDangerousCommands(text: string): DangerousCommand[] {
  const found: DangerousCommand[] = [];
  text.split(/\r\n|\r|\n/).forEach((lineText, index) => {
    const onLine: DangerousCommand[] = lineMatches(lineText)
      .map(({ column, text: hit }) => ({ line: index + 1, column: column + 1, text: hit }));
    onLine.sort((a, b) => a.column - b.column);
    // One report per stretch of the line, whichever rule found it.
    let reachedColumn = 0;
    for (const match of onLine) {
      if (match.column < reachedColumn) continue;
      found.push(match);
      reachedColumn = match.column + match.text.length;
    }
  });
  return found;
}

/**
 * The matches a send must confirm before it types `text`. `confirm` is the user's
 * `confirmDangerousCommands` setting; it cannot skip the question for a text going to more than one
 * Terminal (a Broadcast, a timed send to several, a run on several Hosts).
 */
export function dangersToConfirm(text: string, { recipients, confirm }: { recipients: number; confirm: boolean }): DangerousCommand[] {
  if (!confirm && recipients <= 1) return [];
  return findDangerousCommands(text);
}
