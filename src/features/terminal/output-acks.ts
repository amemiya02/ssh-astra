import { acknowledgeTerminalOutput, type TerminalId } from "@/lib/ipc/terminal";

/**
 * Written output is acknowledged once this much has piled up. It stays below the
 * core's low water mark (`OutputFlow::LOW_WATER`, 128 KiB), so what is left over
 * between batches can never keep a paused Terminal waiting.
 */
export const OUTPUT_ACK_BATCH = 32 * 1024;

/**
 * Counts output bytes xterm has written and acknowledges them to the core.
 * `offset` is the Terminal's output offset the screen has reached: everything
 * the core sent before it is on the screen. A screen that starts from another
 * Window's copy starts at that copy's offset.
 */
export function trackOutputAcks(start = 0) {
  let id: TerminalId | undefined;
  let written = 0;
  let offset = start;
  const flush = (all: boolean) => {
    if (id === undefined || written === 0 || (!all && written < OUTPUT_ACK_BATCH)) return;
    const bytes = written;
    written = 0;
    void acknowledgeTerminalOutput(id, bytes).catch(() => undefined);
  };
  return {
    /** xterm has written `bytes` more output. */
    written(bytes: number) {
      written += bytes;
      offset += bytes;
      flush(false);
    },
    /** The Terminal opened: output written before it had an id is acknowledged now. */
    attach(opened: TerminalId) {
      id = opened;
      flush(true);
    },
    /** The output offset after the last byte on the screen. */
    offset: () => offset,
    detach() {
      id = undefined;
      written = 0;
    },
  };
}
