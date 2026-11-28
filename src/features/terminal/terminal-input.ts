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
}

/**
 * The paste rules, in one place:
 * - a single line loses its one trailing line break, so a pasted command waits for Enter;
 * - invisible characters always ask first;
 * - several lines ask first while confirmation is on, except in a full-screen program.
 */
export function planPaste(
  text: string,
  { confirm, alternateScreen }: PasteContext,
): { paste: string } | { ask: PendingPaste } | null {
  const lines = pasteLines(text);
  if (lines === 1) text = text.replace(/(\r\n|\r|\n)$/, "");
  if (lines === 0 || text === "") return null;
  const invisibleCharacters = findInvisibleCharacters(text);
  if (invisibleCharacters.length > 0) return { ask: { text, lines, invisibleCharacters } };
  return confirm && lines > 1 && !alternateScreen ? { ask: { text, lines } } : { paste: text };
}

/** Snippets use terminal paste encoding, with an optional Enter after the paste. */
export function terminalPasteInput(text: string, bracketed: boolean, enter: boolean): string {
  const normalized = text.replace(/\r?\n/g, "\r");
  const paste = normalized && bracketed ? `\x1b[200~${normalized}\x1b[201~` : normalized;
  return enter ? paste + "\r" : paste;
}
