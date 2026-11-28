# Terminal line editing keys and Option as Meta

The Terminal's line editing keys are rules in `src/features/terminal/terminal-key-rules.ts` (actions `wordLeft`, `wordRight`, `deleteWordLeft`, `lineStart`, `lineEnd`, `meta`). Unit tests cover every rule on every platform and check that no rule takes a key the shortcut table binds; these checks confirm them in the real web view. Use a build of the app (`pnpm tauri dev` is enough), a Local terminal and a remote Terminal running bash, with a second Terminal in the same tab and Broadcast on.

At a bash prompt, type `echo one two three` without pressing Enter, then:

1. macOS: Option+Left twice puts the cursor at the start of `two`; Option+Right moves to the end of `two`; Option+Backspace deletes `two`. The other Terminal shows the same.
2. macOS: Cmd+Left goes to the start of the line, Cmd+Right to its end.
3. macOS: run `vim`, enter insert mode on a line of text, press Cmd+Left and Cmd+Right. The cursor goes to the start and end of the line (Home and End), and no number changes.
4. macOS: with Settings → Terminal → Option as Meta key off, Option+B types `∫`. Turn it on: in an open Terminal Option+B now moves back a word, Option+F forward, Option+D deletes the next word, and Option+E (a dead key) types no accent.
5. macOS, Option as Meta on: Cmd+Option+Arrows still swap panes, Cmd+K still opens the palette, and a shortcut recorded as an Option chord in Settings → Shortcuts runs instead of typing Meta.
6. Windows and Linux: Ctrl+Left / Ctrl+Right move by word and Ctrl+Backspace deletes the word before the cursor, at a bash and a zsh prompt. In `vim`, Ctrl+Left still moves back a word in insert mode.
7. Settings search finds Option as Meta key with `meta` (English), `单词` (简体中文) and `鍵盤` (繁體中文) on macOS, and not at all on Windows or Linux.
