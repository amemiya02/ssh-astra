# Chinese input method checks

The Terminal's input method fixes are rules in `src/features/terminal/terminal-key-rules.ts`, one per web view quirk. Unit tests replay the events each quirk produces; these checks confirm them with the real input methods. Use a build of the app (`pnpm tauri dev` is enough), a Local terminal, and a second Terminal in the same tab with Broadcast on.

In each Terminal, at an empty prompt, run `cat -v` so every byte the shell receives is echoed back, then:

1. In Chinese mode type `nihao` and pick 你好 with Space. Expect `你好` once, in both Terminals.
2. Type `,.?!;:'"()[]\` in Chinese mode. Expect the Chinese punctuation the input method shows (`，。？！；：‘“（）【】、`), never the ASCII characters.
3. Type `nihao`, then press Shift alone to switch to English. Expect what the input method commits (the letters, or nothing if it is set to discard them), typed once, and nothing left over when you type in English afterwards.
4. Type `nihao`, then press Enter to confirm the letters. Expect `nihao` and no new line: the Enter belongs to the input method. Without Shell integration, the Command outline shows no new command for it.
5. Scroll up in a Terminal with long output, then type with the input method. Expect the view to return to the bottom.
6. Switch to English mode. Expect `,.?!` to type ASCII once each.

| Platform | Input methods |
| --- | --- |
| macOS | Pinyin - Simplified (system), Sogou Pinyin for Mac |
| Windows | Microsoft Pinyin, Sogou Pinyin (Shift switches Chinese/English) |
| Linux | Fcitx5 with Pinyin (Shift switches Chinese/English), on X11 and on Wayland |
