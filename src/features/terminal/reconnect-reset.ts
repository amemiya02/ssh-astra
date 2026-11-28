/**
 * Written to the screen when a remote Terminal's Connection comes back, ahead
 * of the new shell's output. The lost shell (or a full-screen program in it)
 * may have left modes on that the new shell knows nothing about, so a click
 * would type mouse reports, a paste would arrive wrapped in bracket markers
 * and the arrow keys would send application sequences.
 *
 * - Mouse reports off (X10, normal, button-event, any-event tracking and the
 *   UTF-8, SGR, urxvt and SGR-pixel encodings), focus reports off.
 * - Bracketed paste off, normal cursor keys, synchronized output ended.
 * - Back to the normal screen: `ESC 7` saves the cursor on whichever screen is
 *   shown, then 1049 leaves the alternate screen and restores the normal
 *   screen's cursor saved on entry. On the normal screen it just restores the
 *   position saved a moment ago, so the cursor stays put.
 * - Cursor shown.
 */
export const RECONNECT_RESET =
  "\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?1016l\x1b[?1004l"
  + "\x1b[?2004l\x1b[?1l\x1b[?2026l"
  + "\x1b7\x1b[?1049l"
  + "\x1b[?25h";
