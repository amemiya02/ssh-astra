# Terminal graphics acceleration and its recovery

Each Terminal draws through WebGL while it is on screen and through xterm's standard renderer otherwise (`src/features/terminal/terminal-renderer.ts`). A lost graphics context is rebuilt. A third incident within a minute switches every Terminal to standard rendering until the app restarts, with one notice. Context losses less than a second apart count as one incident, because a GPU reset takes every shown Terminal's context at once. When the Window comes back from the background or enters or leaves full screen, the shown Terminals rebuild their glyph cache. `XtermView.renderer.test.tsx` covers the rules with a stand-in WebGL addon. These checks confirm them with a real GPU.

Use a debug build (`pnpm tauri dev`), which allows the web inspector (right-click → Inspect Element). Open a tab with a Local terminal and a remote Terminal side by side, a second tab with one more Terminal, and in the left Terminal run a few commands so it shows Command marks. Then search for a word with Find, highlight a selection from the right-click menu (Highlight selection), and turn on a keyword highlighting rule or a Trigger that colours a word on the screen. Keep these decorations on the screen for every check below.

In the inspector console, this counts the Terminals drawing with WebGL (standard rendering adds an `.xterm-rows` element):

```js
[...document.querySelectorAll(".xterm-screen")].filter((screen) => !screen.querySelector(".xterm-rows")).length
```

This loses the first shown Terminal's context, as a GPU reset does. The Terminal waits three seconds for the context to come back before it rebuilds it:

```js
document.querySelector(".xterm-screen canvas").getContext("webgl2").getExtension("WEBGL_lose_context").loseContext()
```

## Every platform (macOS, Windows, Linux)

1. With the first tab shown, the count is 2. Switch to the second tab: it is 1. Switch back: 2. Hidden Terminals hold no context.
2. Lose a context. After about three seconds the Terminal draws normally again, never black, and the count is back to 2. The Command marks, find matches, manual highlight, keyword or Trigger colours and the scrollbar ticks are all still shown.
3. Ten seconds later, lose a context again: the same recovery.
4. Within a minute of step 2, lose a context a third time. One notice says graphics acceleration kept failing. Every Terminal keeps drawing, the count is 0, and it stays 0 when you switch tabs or open a new Terminal. All decorations from step 2 are still shown. Nothing else repeats the notice until you restart the app.
5. Restart the app: the count is back to 2.
6. Full screen: enter and leave full screen (macOS: the green button or Ctrl+Cmd+F; Windows and Linux: the window manager's full-screen key, often F11). Text stays sharp, with no wrong or missing glyphs, while the Terminals scroll output (`seq 100000`).
7. Background: minimize the Window, or move to another workspace or Space, for a minute; bring it back and scroll. The glyphs are correct.
8. Sleep and wake: with output on screen, put the computer to sleep for at least a minute and wake it. The Terminals show correct text, never a black or garbled area, within a few seconds of waking. If waking lost the contexts, they rebuild as in step 2.

## Switching graphics cards

9. macOS with two GPUs (an Intel or AMD MacBook Pro): connect or disconnect an external display, which moves the app to the other GPU, or turn Automatic graphics switching off and on in System Settings → Battery. The Terminals keep drawing, and the count stays 2 or returns to 2 after the rebuild.
10. Windows: in Device Manager, disable and re-enable the display adapter, or press Win+Ctrl+Shift+B, which resets the graphics driver. The Terminals recover as in step 2, or after three resets within a minute show the notice once and draw with standard rendering.
11. Linux (X11 or Wayland, Mesa or NVIDIA): suspend and resume, or switch the active GPU with the distribution's tool (for example `prime-select` or switcheroo-control) where it works without logging out. The Terminals recover as above. On a WebKitGTK build without WebGL 2 the count is always 0 and the Terminals draw with standard rendering, with no notice.
