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

/** Where a command starts: the line start or a shell separator, then wrappers that run the next word. */
const start = String.raw`(?<=^|[;&|({\x60]|\$\()\s*(?:(?:sudo|doas|nohup|time|exec|command|builtin|xargs|env|nice|then|do|else|!)(?:\s+-\S+(?:\s+\w+)?)*\s+)*`;
const end = String.raw`(?![\w.-])`;

const rules: readonly RegExp[] = [
  // Deleting
  new RegExp(String.raw`${start}(?<hit>rm(?:\s+-[a-zA-Z]*[rRf][a-zA-Z]*|\s+--(?:recursive|force))${end})`, "dg"),
  new RegExp(String.raw`${start}find\b[^;&|\n]*?\s(?<hit>-delete|-exec\s+rm)${end}`, "dg"),
  new RegExp(String.raw`${start}(?<hit>(?:rmdir|rd|del|erase)\s+\/s)${end}`, "dgi"),
  new RegExp(String.raw`${start}(?<hit>Remove-Item(?:\s+\S+)*?\s+-Recurse)${end}`, "dgi"),
  new RegExp(String.raw`(?<hit>:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:)`, "dg"),
  new RegExp(String.raw`${start}(?<hit>(?:chmod|chown|chgrp)\s+(?:-\S+\s+)*-[a-zA-Z]*R\S*\s+(?:\S+\s+)?\/)(?=\s|$)`, "dg"),
  new RegExp(String.raw`\b(?<hit>drop\s+(?:database|schema|table)|truncate\s+table)\b`, "dgi"),
  new RegExp(String.raw`${start}(?<hit>shred|crontab\s+-r|(?:zpool|zfs)\s+destroy|(?:lv|vg|pv)remove)${end}`, "dg"),
  new RegExp(String.raw`${start}(?<hit>git\s+clean\s+(?:-\S+\s+)*-[a-zA-Z]*f[a-zA-Z]*)${end}`, "dg"),
  // Formatting and overwriting disks
  new RegExp(String.raw`${start}(?<hit>mkfs(?:\.\w+)?|wipefs|blkdiscard)${end}`, "dg"),
  new RegExp(String.raw`${start}dd\b[^;&|\n]*?\s(?<hit>of=\/dev\/(?!null\b|zero\b|stdout\b|stderr\b)\S+)`, "dg"),
  new RegExp(String.raw`(?<hit>>\s*\/dev\/(?:sd[a-z]|hd[a-z]|vd[a-z]|xvd[a-z]|nvme\d|mmcblk\d|disk\d)\w*)${end}`, "dg"),
  new RegExp(String.raw`${start}(?<hit>format\s+[a-z]:)`, "dgi"),
  new RegExp(String.raw`${start}(?<hit>diskutil\s+(?:erase\w*|zeroDisk|randomDisk|secureErase|partitionDisk))${end}`, "dg"),
  new RegExp(String.raw`${start}(?<hit>Format-Volume|Clear-Disk)${end}`, "dgi"),
  // Powering off
  new RegExp(String.raw`${start}(?<hit>shutdown|reboot|poweroff|halt)${end}`, "dg"),
  new RegExp(String.raw`${start}(?<hit>systemctl\s+(?:poweroff|reboot|halt|kexec))${end}`, "dg"),
  new RegExp(String.raw`${start}(?<hit>init\s+[06])${end}`, "dg"),
  new RegExp(String.raw`${start}(?<hit>Stop-Computer|Restart-Computer)${end}`, "dgi"),
];

/** Every dangerous command in `text`, in reading order. */
export function findDangerousCommands(text: string): DangerousCommand[] {
  const found: DangerousCommand[] = [];
  text.split(/\r\n|\r|\n/).forEach((lineText, index) => {
    const onLine: DangerousCommand[] = [];
    for (const rule of rules) {
      for (const match of lineText.matchAll(rule)) {
        const [from] = match.indices!.groups!.hit!;
        onLine.push({ line: index + 1, column: from + 1, text: match.groups!.hit! });
      }
    }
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
