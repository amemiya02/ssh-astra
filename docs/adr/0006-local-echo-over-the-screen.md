# Local echo is drawn over the screen and confirmed from it

Status: accepted. Research ticket 205; ticket 206 implements it.

On a slow link, Local echo shows the characters the user types at a remote shell prompt before the Host echoes them. They are drawn in a faded style, turn normal once the echo arrives, and disappear if the echo differs. The research found it feasible. Ticket 206 should go ahead with the design below. Predicted characters are never written into xterm's buffer. They are xterm decorations drawn over the cells after the cursor. After each write, the app reads the input line on the screen through xterm's public buffer API to confirm or drop them. Prediction runs only at a bash or zsh prompt identified by Shell integration. This design adds no access to xterm internals. It depends on the experimental decoration API, which the inline suggestions already use, so `@xterm/xterm` stays pinned and a dedicated test guards upgrades.

## Considered options

- **Write the predictions into xterm and undo them later.** Rejected. Every feature that reads the buffer would then see characters the Host never sent. That includes Command marks (the command line), Triggers, path links, Screen select, search, Browse mode copying, the Agent screen read and the serialized screen a moved tab takes to another Window. Undoing a prediction needs either control sequences mixed into the Host's output or direct edits to `_core.buffers` rows, as `buffer-fold.ts` makes. Mixed-in sequences break the rule that what xterm writes equals the bytes acknowledged to the core (`output-acks.ts`), which a moved screen uses as its resume offset. Matching the echo byte for byte also fails for zsh highlighters, which redraw the whole line with colours.
- **Predict everywhere** (REPLs, editors, nested `ssh`, tmux) by modelling the whole screen. Rejected. Only a prompt marker tells the app that the remote side is a line editor that echoes typed text. Without one, a wrong guess is likely, and a password could be shown.
- **Measure latency with SSH keepalives.** Rejected as the trigger for Auto. Keepalives come every 30 s by default and can be turned off. The core also keeps one latency subscription per Terminal: `start_latency` in `terminal_handoff.rs` replaces the previous subscriber, and the status bar latency segment is that subscriber. Local echo must not call `terminal_latency_start`.

## Interfaces it depends on (xterm 6.0.0)

| Interface | Status | Already used by |
| --- | --- | --- |
| `registerDecoration({ marker, x, width, layer: "top" })`, `IDecoration.onRender` / `element` / `dispose` | Experimental, needs `allowProposedApi` (already on) | inline suggestions, search, Command decorations, word and manual highlights |
| `registerMarker`, `IMarker.line` / `onDispose` | public | Command marks, inline suggestions |
| `buffer.active`: `getLine`, `getCell`, `translateToString`, `isWrapped`, `cursorX`/`cursorY`, `baseY`/`viewportY`, `type`; `buffer.onBufferChange` | public | `trackShellPromptInput` (`shell-prompt-input.ts`) |
| `parser.registerOscHandler(6973, …)` | public | `trackShellPromptInput`: the boundary between the prompt and the input |
| `write(data, callback)`, `onData`, `onResize`, `options` | public | `TerminalSurface`, `XtermView` |

Checked in the 6.0.0 source (`src/browser/decorations/BufferDecorationRenderer.ts`, `css/xterm.css`): a decoration's `left` is `x` times the CSS cell width and its `width` is the rounded cell count times that width, so a one-cell decoration lines up with the renderer's cell. A top-layer decoration has `z-index: 7`, above the renderer's canvases and cursor. A new decoration is drawn in the next refresh frame. `registerDecoration` returns `undefined` while the alternate buffer is active, and existing decorations are hidden there.

Other features already reach into xterm internals. Local echo adds none of these: `buffer-fold.ts` (`_core.buffers`, `_bufferService`, `_inputHandler`), `scroll-pin.ts` (`_bufferService.isUserScrolling` / `scrollLines`, `coreService.onUserInput`), `xterm-mouse.ts` (`_selectionService.shouldForceSelection`, `_bufferService.scrollLines`, `_renderService.dimensions`) and `xterm-key-rules.ts` (`_keyDownSeen`).

## Pinning

- `@xterm/xterm` stays at exactly `6.0.0` (no range), and CI installs with `--frozen-lockfile`. `@xterm/addon-webgl` (`^0.19.0`) and `@xterm/addon-fit` (`^0.11.0`) use caret ranges. Ticket 206 pins them exactly too, because the WebGL renderer draws the cells and the cursor that the decorations must cover.
- Ticket 206 adds a guard test (`xterm-pin.test.ts`). It fails when `package.json` or the installed `@xterm/xterm` / `@xterm/addon-webgl` differ from the pinned versions, and its message names the checks to re-run. An upgrade changes the test's constants on purpose after these pass: `command-folds.test.ts`, `scroll-pin.test.ts`, `xterm-mouse.test.ts`, the key rule tests, the Local echo screen tests, and the manual check against the `delayed` service below.

## Measuring echo latency

Echo latency is the time from a printable keystroke leaving `xterm.onData` (`performance.now()`) to the end of the write that puts it on the screen, which is xterm's write callback. It includes the IPC to the core, SSH, the network both ways, the remote shell, the core's Channel, the output merge (none after a quiet spell, at most `OUTPUT_MERGE_MS` while output flows, `output-merge.ts`) and xterm's parse. It leaves out at most one frame of painting. The prediction engine measures it as a side effect. Each confirmation gives one sample, from the newest confirmed keystroke. The samples are smoothed with an exponentially weighted moving average (weight 1/8). In Auto mode the engine also runs, without drawing, while latency is low, so the value stays current. Theme 18's Connection health ("slow" when echo latency is high) can read the same value, which belongs in a per-pane store.

Manual check: the Docker `delayed` service (`--profile performance`, netem adds 100 ms to each round trip, see `docs/baseline.md`) should read about 100 ms plus a few. The loopback `ssh` service should read under 10 ms.

## Design for ticket 206

### Setting

`localEcho: "off" | "auto" | "on"` in the `terminal` settings section (`TerminalPrefs`, repaired by `normalizeTerminalPrefs`). The default is `"off"`. A Settings row goes in `terminal-section.tsx`, with copy and search keywords in all three locales. It applies to remote Terminals only (`TerminalSurface`), never to a Local terminal. `"off"` attaches nothing. `"auto"` shows predictions once smoothed echo latency is at least 50 ms and hides them again at 30 ms or less. Before the first sample it shows nothing. `"on"` always shows them when the conditions below hold.

### When it predicts

Every one of these must hold:

- Shell integration is available, and `shellIntegration.canPasteAtPrompt(paneId)` is true: a prompt is shown and no input is queued. The input boundary from `OSC 6973;input` is still live. This rules out everything after Enter until the next prompt: running commands, `sudo` and `ssh` password prompts, `read -s`, REPLs, nested shells, and the time before the first prompt.
- The normal buffer is active, the view is at the bottom, and the line is readable by `trackShellPromptInput`. The cursor is at the end of the typed text; ghost text after it, such as an autosuggestion, may remain. The predicted text fits on the cursor's row, so a wrap is never predicted.
- Browse mode and Screen select are off (both already take every key), no input method composition is under way, the Terminal is connected and not moving to another Window, and xterm's `screenReaderMode` is off.
- The cursor's line does not match `looksLikeSecretPrompt`.
- No prediction was rolled back since this prompt appeared.

The spec's exclusion list of full-screen programs by name is not needed. While the shell shows its prompt, no other program is in the foreground. The prompt condition already excludes every full-screen program, and the alternate-buffer condition excludes anything that switches screens. Ticket 206 should drop the list rather than build one that never applies.

### What it predicts

Only the user's own keystrokes, as `TerminalSurface`'s `xterm.onData` handler receives them. They have already passed `XtermView`'s key handler (key rules, shortcuts, Browse mode, Screen select).

- One printable ASCII character (0x20–0x7e) appends to the expected line.
- DEL (0x7f) or BS removes the last character of the expected line, whether predicted or already confirmed. A deleted character is drawn as a blank cell.
- Any other input adds no prediction: Enter, Tab, arrows, Escape and Meta sequences, control keys, pastes, input method text, other non-ASCII text, and protocol replies. Pending predictions can still be confirmed. New ones start once `promptInput.read()` shows the line again with the cursor at its end, which is the existing wait after an editing key. Escape and unknown control sequences reset the tracker, so prediction stops until the next prompt.
- Input that the app types (`sendInput`: Broadcast, Triggers, suggestions, completions, dropped paths) is never predicted. Broadcast recipients never predict.
- Prediction never changes, delays or holds back what is sent.

### Confirmation and rollback

This is a pure module, `local-echo.ts`. It keeps the screen line at the start, S0 (the text up to the cursor), and one expected line S1…Sn per predicted keystroke, with its send time. After every write, once no writes are pending (the `afterOutput` path), it reads the rendered line. That needs a new `rendered()` accessor on `trackShellPromptInput` that skips the pending-echo filter `read()` applies.

- The line equals the current confirmed state Si: still waiting.
- The line equals Sk for some k > i: the keystrokes through k are confirmed, keystroke k gives a latency sample, and i becomes k. Once i = n, nothing is pending. Matching any later state also covers a DEL that the shell has not processed yet.
- The line is unreadable because the prompt went away (a command started, a resize, a buffer switch, a reconnect, a move fence): everything is dropped and nothing is counted against the Host.
- Anything else is a rollback. Everything is dropped, prediction pauses until the next prompt, and a miss is counted.
- If S(i+1) has not appeared within max(1 s, 3 × the smoothed latency), that is also a rollback. This covers `stty -echo` at the prompt and a stalled shell.

A rollback only removes decorations. The cells under them already hold what the Host sent, so a wrong guess corrects itself on the next frame. The work per write is at most n comparisons of lines of at most 1,024 columns, and only while predictions are pending.

### Drawing

`xterm-local-echo.ts` draws one decoration per cell, from the first column where the screen and Sn differ to the end of Sn, or to the old end of the line for deletions. The decorations hang on a marker on the cursor's row, with `layer: "top"`, `x` set to the column and `width` 1, so xterm's own cell width places them without internals. Each cell has an opaque terminal-background fill, which covers the real cursor and any ghost text. Its character is the theme foreground at reduced opacity. A class `terminal-local-echo` in `index.css` gives the faded style, recorded in `DESIGN.md`. The font is copied from xterm's options as the inline suggestion does. One more decoration after Sn draws a cursor in xterm's `cursorStyle`. Any change disposes the decorations and registers them again. While predictions are pending, the inline suggestion and the completion list stay hidden. That needs no new code, because `promptInput.read()` withholds the line until the echo matches. Decorations never reach the buffer, so nothing that serializes or reads the screen sees them.

### Tests

- Unit tests for `local-echo.ts`: partial and full confirmation, a DEL before and after its echo, a mismatch, a timeout, and Auto's hysteresis.
- Screen tests (`TerminalSurface.local-echo.test.tsx`), on the pattern of `TerminalSurface.history.test.tsx`: a prompt through `OSC 6973`, keydowns, then a delayed echo through `receive`. They cover a prediction confirmed; a prediction denied and rolled back (the Host echoes other text); a zsh-style redraw (`\r$ ab\x1b[K`) that still confirms; nothing in the alternate buffer (`\x1b[?1049h`); and nothing at a password prompt (after Enter, `[sudo] password for tester:` with no prompt marker).
- The pin guard test above.
- Manual: against `delayed`, Auto shows predictions and they turn normal about 100 ms later. Against the loopback `ssh` service, Auto shows none.

## Risks

- The decoration API is marked experimental and could change in a minor xterm release. The pin and the screen tests catch that.
- DOM text does not look exactly like the canvas renderer's glyphs, and the opaque fill can differ from a row's SGR background or a transparent theme. The faded style makes the difference read as "pending". Syntax highlighting colours appear when the echo confirms.
- A shell that rebinds printable keys makes predictions wrong: zsh vi command mode, `magic-space` expanding `!!`, abbreviation plugins. The result is one brief flash, then a pause until the next prompt.
- Coverage: prediction works only at bash or zsh prompts with Shell integration. Fish, REPLs, nested `ssh` sessions and programs inside tmux get none. Wide and other non-ASCII characters are not predicted.
