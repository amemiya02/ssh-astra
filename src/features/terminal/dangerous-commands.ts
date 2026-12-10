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

interface RawMatch {
  column: number;
  text: string;
}

type CommandHandler = (line: string, cmdStart: number, restStart: number, segEnd: number) => RawMatch | null;

const MAX_SHELL_DEPTH = 4;

/** Single flat prefilter: skips harmless lines/scripts in one O(N) scan. */
const PREFILTER_SOURCE =
  "\\b(?:rm|find|rmdir|rd|del|erase|Remove-Item|chmod|chown|chgrp|drop|truncate|shred|crontab|zpool|zfs|lvremove|vgremove|pvremove|git|mkfs|wipefs|blkdiscard|dd|format|diskutil|Format-Volume|Clear-Disk|shutdown|reboot|poweroff|halt|systemctl|init|Stop-Computer|Restart-Computer|sh|bash|zsh|dash|ksh|eval)\\b|:\\(\\)|\\/dev\\/|['\"\\\\]";
const PREFILTER = new RegExp(PREFILTER_SOURCE, "i");
const PREFILTER_GLOBAL = new RegExp(PREFILTER_SOURCE, "gi");

const WRAPPERS = new Set([
  "sudo",
  "doas",
  "nohup",
  "time",
  "timeout",
  "exec",
  "command",
  "builtin",
  "xargs",
  "env",
  "nice",
  "then",
  "do",
  "else",
  "if",
  "elif",
  "while",
  "until",
  "!",
]);

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

const SQL_RE = /\b(drop\s+(?:database|schema|table)|truncate\s+table)\b/gi;
const FORK_BOMB_RE = /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/g;
const DEV_REDIR_RE = />\s*\/dev\/(?:sd[a-z]|hd[a-z]|vd[a-z]|xvd[a-z]|nvme\d|mmcblk\d|disk\d)\w*(?![\w.-])/g;
const ASSIGN_RE = /^[A-Za-z_]\w*=/;
const REDIR_RE = /^(?:\d*(?:<<?-?|>>?|<>|>&|<&|&>>?))(.*)$/;
const END_CHAR_RE = /[\w.-]/;
const SHELL_C_RE = /^(?:\s+-\S+)*?\s+-[a-zA-Z]*c[a-zA-Z]*\s+(?:\$?'([^']*)'|"((?:[^"\\]|\\.)*)")/;
const EVAL_ARG_RE = /^\s+(?:\$?'([^']*)'|"((?:[^"\\]|\\.)*)")/;
const WRAPPER_ARG_RE = /^[\w./{}-]+$/;

const matchFromRest = (re: RegExp): CommandHandler => (line, cmdStart, restStart, segEnd) => {
  const m = re.exec(line.slice(restStart, segEnd));
  return m ? { column: cmdStart, text: line.slice(cmdStart, restStart + m[0].length) } : null;
};

const matchHeadOnly: CommandHandler = (line, cmdStart, restStart) => ({
  column: cmdStart,
  text: line.slice(cmdStart, restStart),
});

const winRecursive = matchFromRest(/^\s+\/s(?![\w.-])/i);
const recursiveRootPerm = matchFromRest(/^\s+(?:-\S+\s+)*-[a-zA-Z]*R\S*\s+(?:\S+\s+)?\/(?=\s|$)/);
const zfsDestroy = matchFromRest(/^\s+destroy(?![\w.-])/);

const CASE_SENSITIVE_HANDLERS = new Map<string, CommandHandler>([
  // Deleting: allow preceding flags or positional args (`rm -v -rf /`, `rm --no-preserve-root -rf /`, `rm / -rf`)
  ["rm", (line, cmdStart, restStart, segEnd) => {
    const rest = line.slice(restStart, segEnd);
    const endOfOpts = rest.indexOf(" -- ");
    const searchable = endOfOpts === -1 ? rest : rest.slice(0, endOfOpts);
    const m = /\s+(?:-[a-zA-Z]*[rRf][a-zA-Z]*|--(?:recursive|force))(?![\w.-])/.exec(searchable);
    return m ? { column: cmdStart, text: line.slice(cmdStart, restStart + m.index + m[0].length) } : null;
  }],
  ["find", (line, _cs, restStart, segEnd) => {
    const m = /\s(-delete|-exec\s+(?:\\|(?:[\w.~-]*\/)+)?rm)(?![\w.-])/.exec(line.slice(restStart, segEnd));
    return m ? { column: restStart + m.index + 1, text: m[1]! } : null;
  }],
  ["chmod", recursiveRootPerm],
  ["chown", recursiveRootPerm],
  ["chgrp", recursiveRootPerm],
  ["shred", matchHeadOnly],
  ["crontab", matchFromRest(/^\s+-r(?![\w.-])/)],
  ["zpool", zfsDestroy],
  ["zfs", zfsDestroy],
  ["lvremove", matchHeadOnly],
  ["vgremove", matchHeadOnly],
  ["pvremove", matchHeadOnly],
  ["git", matchFromRest(/^\s+clean\s+(?:-\S+\s+)*-[a-zA-Z]*f[a-zA-Z]*(?![\w.-])/)],
  // Formatting and overwriting disks
  ["mkfs", matchHeadOnly],
  ["wipefs", matchHeadOnly],
  ["blkdiscard", matchHeadOnly],
  ["dd", (line, _cs, restStart, segEnd) => {
    const m = /\s(of=\/dev\/(?!null\b|zero\b|stdout\b|stderr\b)\S+)/.exec(line.slice(restStart, segEnd));
    return m ? { column: restStart + m.index + 1, text: m[1]! } : null;
  }],
  ["diskutil", matchFromRest(/^\s+(?:erase\w*|zeroDisk|randomDisk|secureErase|partitionDisk)(?![\w.-])/)],
  // Powering off
  ["shutdown", matchHeadOnly],
  ["reboot", matchHeadOnly],
  ["poweroff", matchHeadOnly],
  ["halt", matchHeadOnly],
  ["systemctl", matchFromRest(/^\s+(?:poweroff|reboot|halt|kexec)(?![\w.-])/)],
  ["init", matchFromRest(/^\s+[06](?![\w.-])/)],
]);

const CASE_INSENSITIVE_HANDLERS = new Map<string, CommandHandler>([
  ["rmdir", winRecursive],
  ["rd", winRecursive],
  ["del", winRecursive],
  ["erase", winRecursive],
  ["remove-item", matchFromRest(/^(?:\s+\S+)*?\s+-Recurse(?![\w.-])/i)],
  ["format", matchFromRest(/^\s+[a-z]:/i)],
  ["format-volume", matchHeadOnly],
  ["clear-disk", matchHeadOnly],
  ["stop-computer", matchHeadOnly],
  ["restart-computer", matchHeadOnly],
]);

/** Unquotes shell-level single/double/backslash quoting in a command head (`r''m`, `"rm"`, `\rm`). */
function unquoteHead(token: string): string {
  if (!token.includes("'") && !token.includes('"') && !token.includes("\\")) return token;
  let out = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < token.length; i++) {
    const c = token[i]!;
    if (c === "\\" && !inSingle && i + 1 < token.length) {
      out += token[++i]!;
    } else if (c === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (c === '"' && !inSingle) {
      inDouble = !inDouble;
    } else {
      out += c;
    }
  }
  return out;
}

/** Strips a valid path prefix (`/bin/rm`, `./rm`) or alias-escape (`\rm`), returning `null` for invalid prefixes. */
function stripCommandPrefix(token: string): string | null {
  const unquoted = unquoteHead(token);
  if (unquoted.length === 0) return null;
  const slash = unquoted.lastIndexOf("/");
  if (slash === -1) return unquoted;
  // Validate path prefix characters (`[\w.~-/]*`)
  for (let i = 0; i < slash; i++) {
    const c = unquoted.charCodeAt(i);
    const ok =
      (c >= 48 && c <= 57) ||
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      c === 95 ||
      c === 46 ||
      c === 126 ||
      c === 45 ||
      c === 47;
    if (!ok) return null;
  }
  return unquoted.slice(slash + 1);
}

function isCommandKeyword(base: string): boolean {
  if (WRAPPERS.has(base) || SHELLS.has(base) || CASE_SENSITIVE_HANDLERS.has(base)) return true;
  if (/^mkfs\.\w+$/.test(base)) return true;
  return CASE_INSENSITIVE_HANDLERS.has(base.toLowerCase());
}

function isSegmentBoundary(c: number): boolean {
  // `;` `&` `|` `(` `` ` `` (standalone `{` is checked contextually so `{}` in `xargs -I {}` is not split)
  return c === 59 || c === 38 || c === 124 || c === 40 || c === 96;
}

function isStandaloneBrace(line: string, pos: number, n: number): boolean {
  if (line.charCodeAt(pos) !== 123) return false;
  const prevOk = pos === 0 || line.charCodeAt(pos - 1) <= 32 || isSegmentBoundary(line.charCodeAt(pos - 1));
  const nextOk = pos + 1 >= n || line.charCodeAt(pos + 1) <= 32;
  return prevOk && nextOk;
}

/** Linear O(N) scanner for one line; zero nested-quantifier regex backtracking. */
function scanLine(line: string, baseOffset: number, out: RawMatch[], depth: number): void {
  if (depth > MAX_SHELL_DEPTH || !PREFILTER.test(line)) return;

  if (line.includes(":()")) {
    FORK_BOMB_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = FORK_BOMB_RE.exec(line))) out.push({ column: baseOffset + m.index, text: m[0] });
  }
  if (line.includes("/dev/")) {
    DEV_REDIR_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = DEV_REDIR_RE.exec(line))) out.push({ column: baseOffset + m.index, text: m[0] });
  }
  if (/[dD][rR][oO][pP]|[tT][rR][uU][nN][cC][aA][tT][eE]/.test(line)) {
    SQL_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = SQL_RE.exec(line))) out.push({ column: baseOffset + m.index, text: m[0] });
  }

  const n = line.length;
  let i = 0;
  while (i < n) {
    while (i < n && (line.charCodeAt(i) <= 32 || isSegmentBoundary(line.charCodeAt(i)) || isStandaloneBrace(line, i, n))) i++;
    if (i >= n) break;

    // Scan to end of this command segment (respecting quotes)
    let segEnd = i;
    let inSingle = false;
    let inDouble = false;
    while (segEnd < n) {
      const c = line.charCodeAt(segEnd);
      if (c === 92 && inDouble && segEnd + 1 < n) {
        segEnd += 2;
        continue;
      }
      if (c === 39 && !inDouble) inSingle = !inSingle;
      else if (c === 34 && !inSingle) inDouble = !inDouble;
      else if (!inSingle && !inDouble) {
        if (c === 59 || c === 38 || c === 124 || c === 96 || c === 40 || isStandaloneBrace(line, segEnd, n)) break;
        if (c === 36 && segEnd + 1 < n && line.charCodeAt(segEnd + 1) === 40) break; // `$(`
      }
      segEnd++;
    }

    // Consume leading VAR=val assignments and wrappers (`sudo`, `env`, `xargs`, ...) in one flat pass
    let pos = i;
    while (pos < segEnd) {
      while (pos < segEnd && line.charCodeAt(pos) <= 32) pos++;
      if (pos >= segEnd) break;

      const tokStart = pos;
      let tokSingle = false;
      let tokDouble = false;
      while (pos < segEnd) {
        const c = line.charCodeAt(pos);
        if (!tokSingle && !tokDouble && c <= 32) break;
        if (c === 92 && tokDouble && pos + 1 < segEnd) {
          pos += 2;
          continue;
        }
        if (c === 39 && !tokDouble) tokSingle = !tokSingle;
        else if (c === 34 && !tokSingle) tokDouble = !tokDouble;
        pos++;
      }

      const token = line.slice(tokStart, pos);
      if (ASSIGN_RE.test(token)) continue;
      // Skip leading shell redirections (`</dev/null`, `2>/dev/null`, `< /dev/null`)
      const redir = REDIR_RE.exec(token);
      if (redir) {
        if (redir[1] === "") {
          // Redirection target is the next whitespace-delimited token
          while (pos < segEnd && line.charCodeAt(pos) <= 32) pos++;
          while (pos < segEnd && line.charCodeAt(pos) > 32) pos++;
        }
        continue;
      }

      const base = stripCommandPrefix(token);
      if (base === null) break;

      if (base === "eval") {
        const rest = line.slice(pos, segEnd);
        const em = EVAL_ARG_RE.exec(rest);
        if (em) {
          const rawBody = em[1] ?? em[2]!;
          const body = em[2] !== undefined ? rawBody.replace(/\\(["\\$`])/g, "$1") : rawBody;
          const quote = em[1] !== undefined ? "'" : '"';
          const bodyOff = em[0].lastIndexOf(quote + rawBody + quote) + 1;
          scanLine(body, baseOffset + pos + bodyOff, out, depth + 1);
        } else {
          scanLine(rest, baseOffset + pos, out, depth + 1);
        }
        break;
      }

      if (WRAPPERS.has(base)) {
        // Consume wrapper options (`-u root`, `-I {}`, `-C /tmp`, `--flag`) without backtracking
        while (pos < segEnd) {
          let p2 = pos;
          while (p2 < segEnd && line.charCodeAt(p2) <= 32) p2++;
          if (p2 >= segEnd || line.charCodeAt(p2) !== 45) break;
          pos = p2;
          while (pos < segEnd && line.charCodeAt(pos) > 32) pos++;
          // Peek at optional single argument to this wrapper flag
          let p3 = pos;
          while (p3 < segEnd && line.charCodeAt(p3) <= 32) p3++;
          let p4 = p3;
          while (p4 < segEnd && line.charCodeAt(p4) > 32) p4++;
          if (p4 > p3) {
            const nextTok = line.slice(p3, p4);
            const nextBase = stripCommandPrefix(nextTok);
            if (
              !nextTok.startsWith("-") &&
              !ASSIGN_RE.test(nextTok) &&
              WRAPPER_ARG_RE.test(nextTok) &&
              (nextBase === null || !isCommandKeyword(nextBase))
            ) {
              pos = p4;
            }
          }
        }
        // `timeout <duration> <cmd>` takes one positional duration before the command
        if (base === "timeout") {
          let p2 = pos;
          while (p2 < segEnd && line.charCodeAt(p2) <= 32) p2++;
          let p3 = p2;
          while (p3 < segEnd && line.charCodeAt(p3) > 32) p3++;
          if (p3 > p2 && /^\d+(?:\.\d+)?[smhd]?$/.test(line.slice(p2, p3))) pos = p3;
        }
        continue;
      }

      if (SHELLS.has(base)) {
        const rest = line.slice(pos, segEnd);
        const sm = SHELL_C_RE.exec(rest);
        if (sm) {
          const rawBody = sm[1] ?? sm[2]!;
          const body = sm[2] !== undefined ? rawBody.replace(/\\(["\\$`])/g, "$1") : rawBody;
          const quote = sm[1] !== undefined ? "'" : '"';
          const bodyOff = sm[0].lastIndexOf(quote + rawBody + quote) + 1;
          scanLine(body, baseOffset + pos + bodyOff, out, depth + 1);
        }
        break;
      }

      const mkfsExt = /^mkfs\.\w+$/.test(base);
      const handler = mkfsExt
        ? matchHeadOnly
        : CASE_SENSITIVE_HANDLERS.get(base) ?? CASE_INSENSITIVE_HANDLERS.get(base.toLowerCase());
      if (handler && (pos >= segEnd || !END_CHAR_RE.test(line[pos]!))) {
        const hit = handler(line, tokStart, pos, segEnd);
        if (hit) out.push({ column: baseOffset + hit.column, text: hit.text });
      }
      break;
    }

    // Advance past the boundary (`$(` is 2 chars, others 1)
    if (segEnd < n && line.charCodeAt(segEnd) === 36 && line.charCodeAt(segEnd + 1) === 40) {
      i = segEnd + 2;
    } else {
      i = segEnd + 1;
    }
  }
}

/** Every dangerous command in `text`, in reading order. */
export function findDangerousCommands(text: string): DangerousCommand[] {
  // Join POSIX backslash-newline line continuations (`rm \\\n-rf /`) while keeping a fast path.
  const logical = text.includes("\\\n") || text.includes("\\\r\n") ? text.replace(/\\\r?\n/g, "") : text;
  PREFILTER_GLOBAL.lastIndex = 0;
  let hit = PREFILTER_GLOBAL.exec(logical);
  if (!hit) return [];

  const found: DangerousCommand[] = [];
  let lineNo = 1;
  let countedTo = 0;
  let lastLineEnd = -1;

  while (hit) {
    const idx = hit.index;
    if (idx < lastLineEnd) {
      hit = PREFILTER_GLOBAL.exec(logical);
      continue;
    }
    // Find the start of the line containing `idx` and advance `lineNo`.
    let lineStart = idx;
    while (lineStart > countedTo) {
      const c = logical.charCodeAt(lineStart - 1);
      if (c === 10 || c === 13) break;
      lineStart--;
    }
    for (let k = countedTo; k < lineStart; k++) {
      const c = logical.charCodeAt(k);
      if (c === 10) lineNo++;
      else if (c === 13) {
        lineNo++;
        if (k + 1 < lineStart && logical.charCodeAt(k + 1) === 10) k++;
      }
    }
    let lineEnd = idx + hit[0].length;
    while (lineEnd < logical.length) {
      const c = logical.charCodeAt(lineEnd);
      if (c === 10 || c === 13) break;
      lineEnd++;
    }
    countedTo = lineStart;
    lastLineEnd = lineEnd;

    const lineText = logical.slice(lineStart, lineEnd);
    const raw: RawMatch[] = [];
    scanLine(lineText, 0, raw, 0);
    if (raw.length > 0) {
      raw.sort((a, b) => a.column - b.column);
      let reachedColumn = 0;
      for (const match of raw) {
        const column = match.column + 1;
        if (column < reachedColumn) continue;
        found.push({ line: lineNo, column, text: match.text });
        reachedColumn = column + match.text.length;
      }
    }

    PREFILTER_GLOBAL.lastIndex = lineEnd;
    hit = PREFILTER_GLOBAL.exec(logical);
  }
  return found;
}

/**
 * The matches a send must confirm before it types `text`. `confirm` is the user's
 * `confirmDangerousCommands` setting; it cannot skip the question for a text going to more than one
 * Terminal (a Broadcast, a timed send to several, a run on several Hosts).
 */
export function dangersToConfirm(
  text: string,
  { recipients, confirm }: { recipients: number; confirm: boolean },
): DangerousCommand[] {
  if (!confirm && recipients <= 1) return [];
  return findDangerousCommands(text);
}
