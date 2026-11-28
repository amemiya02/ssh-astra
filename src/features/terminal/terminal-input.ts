import { dangersToConfirm } from "./dangerous-commands";

/**
 * How many lines pasting `text` would send. A single trailing line break does
 * not count as another line.
 */
export function pasteLines(text: string): number {
  if (text === "") return 0;
  return text.replace(/(\r\n|\r|\n)$/, "").split(/\r\n|\r|\n/).length;
}

interface InvisiblePasteCharacter {
  character: string;
  offset: number;
  line: number;
  column: number;
}

export interface PendingPaste {
  text: string;
  lines: number;
  invisibleCharacters?: InvisiblePasteCharacter[];
}

// Tabs and conventional line endings are normal terminal input.
const invisibleCharacter = /(?![\t\r\n])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/u;

function findInvisibleCharacters(text: string): InvisiblePasteCharacter[] {
  const positions: InvisiblePasteCharacter[] = [];
  if (!invisibleCharacter.test(text)) return positions;

  let line = 1;
  let column = 1;
  let offset = 0;
  for (const character of text) {
    if (character === "\r" || character === "\n") {
      if (character === "\r" || text[offset - 1] !== "\r") line++;
      column = 1;
    } else {
      if (invisibleCharacter.test(character)) positions.push({ character, offset, line, column });
      column++;
    }
    offset += character.length;
  }
  return positions;
}

export interface PasteContext {
  /** The multi-line paste confirmation setting. */
  confirm: boolean;
  /** Every Terminal receiving the paste shows the alternate screen (a full-screen program). */
  alternateScreen: boolean;
  /** How many Terminals the paste goes to (the Terminal and its Broadcast peers); 1 when left out. */
  recipients?: number;
}

/**
 * The paste rules, in one place:
 * - a single line loses its one trailing line break, so a pasted command waits for Enter;
 * - invisible characters always ask first;
 * - a dangerous command going to more than one Terminal always asks first (`dangersToConfirm`);
 * - several lines ask first while confirmation is on, except in a full-screen program.
 * The confirmation's answers are `answerPaste`.
 */
export function planPaste(
  text: string,
  { confirm, alternateScreen, recipients = 1 }: PasteContext,
): { paste: string } | { ask: PendingPaste } | null {
  text = singleLineWithoutEnter(text);
  if (text === "") return null;
  const review = reviewPaste(text);
  if (review.invisibleCharacters) return { ask: review };
  if (recipients > 1 && dangersToConfirm(text, { recipients, confirm: false }).length > 0) return { ask: review };
  return confirm && review.lines > 1 && !alternateScreen ? { ask: review } : { paste: text };
}

/** A single line loses its one trailing line break, so a pasted command waits for Enter. */
function singleLineWithoutEnter(text: string): string {
  return pasteLines(text) === 1 ? text.replace(/(\r\n|\r|\n)$/, "") : text;
}

/** What the confirmation shows for a text, checked again whenever it is edited there. */
export function reviewPaste(text: string): PendingPaste {
  const lines = pasteLines(text);
  const invisibleCharacters = findInvisibleCharacters(text);
  return invisibleCharacters.length > 0 ? { text, lines, invisibleCharacters } : { text, lines };
}

/** One command from several lines: trimmed, blank lines and `\` line continuations dropped, joined by a space. */
export function joinPasteLines(text: string): string {
  return text
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim().replace(/\s*\\$/, ""))
    .filter((line) => line !== "")
    .join(" ");
}

/** The confirmation's answers: the (edited) text as it is, joined into one line, or sent line by line. */
export type PasteChoice = "asIs" | "joined" | "lineByLine";

/**
 * What to do with the text the confirmation was answered with: paste it, or send it line by line
 * (each line with Enter, through the timed send). Null when nothing is left to send.
 */
export function answerPaste(text: string, choice: PasteChoice): { paste: string } | { sendLines: string } | null {
  if (choice === "lineByLine") return text === "" ? null : { sendLines: text };
  const paste = choice === "joined" ? joinPasteLines(text) : singleLineWithoutEnter(text);
  return paste === "" ? null : { paste };
}

/** Snippets use terminal paste encoding, with an optional Enter after the paste. */
export function terminalPasteInput(text: string, bracketed: boolean, enter: boolean): string {
  const normalized = text.replace(/\r?\n/g, "\r");
  const paste = normalized && bracketed ? `\x1b[200~${normalized}\x1b[201~` : normalized;
  return enter ? paste + "\r" : paste;
}
