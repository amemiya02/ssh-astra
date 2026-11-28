/** Output arriving within this long of the previous write waits to join the next one. */
export const OUTPUT_MERGE_MS = 8;

/**
 * A merged write never holds more than this: reaching it writes at once. It
 * stays well under the core's low water mark (`OutputFlow::LOW_WATER`,
 * 128 KiB), so output waiting here can never keep a paused Terminal waiting.
 */
export const OUTPUT_MERGE_LIMIT = 64 * 1024;

export interface OutputMerger {
  /** Output arrived: written now after a quiet spell, else merged into the next write. */
  push(data: Uint8Array): void;
  /** Writes what is waiting now, e.g. before work that must see it on the screen first. */
  flush(): void;
  /** Drops what is waiting; nothing more is written. */
  dispose(): void;
}

/**
 * Merges a Terminal's output that arrives close together into one screen write.
 * The first output after a quiet spell of `OUTPUT_MERGE_MS` is written at once,
 * so typed characters echo without delay. While the window is hidden, where
 * timers may be throttled or stopped, every output is written at once, so
 * output (and its acknowledgement to the core) never waits on a timer here.
 *
 * `write` gets the merged bytes and how many outputs they hold.
 */
export function mergeOutput(write: (data: Uint8Array, messages: number) => void): OutputMerger {
  let waiting: Uint8Array[] = [];
  let waitingBytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const hidden = () => document.visibilityState === "hidden";

  const writeWaiting = () => {
    if (waiting.length === 0) return;
    const chunks = waiting;
    const size = waitingBytes;
    waiting = [];
    waitingBytes = 0;
    if (chunks.length === 1) {
      write(chunks[0]!, 1);
      return;
    }
    const merged = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    write(merged, chunks.length);
  };
  const stopTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  // While output keeps arriving, a write goes out every OUTPUT_MERGE_MS; a
  // window that ends with nothing waiting leaves the merger quiet.
  const openWindow = () => {
    timer = setTimeout(() => {
      timer = undefined;
      if (waiting.length === 0) return;
      writeWaiting();
      openWindow();
    }, OUTPUT_MERGE_MS);
  };
  const onVisibility = () => {
    if (!hidden()) return;
    stopTimer();
    writeWaiting();
  };
  document.addEventListener("visibilitychange", onVisibility);

  return {
    push(data) {
      if (disposed) return;
      waiting.push(data);
      waitingBytes += data.byteLength;
      if (hidden()) {
        stopTimer();
        writeWaiting();
      } else if (timer === undefined) {
        writeWaiting();
        openWindow();
      } else if (waitingBytes >= OUTPUT_MERGE_LIMIT) {
        writeWaiting();
      }
    },
    flush() {
      if (!disposed) writeWaiting();
    },
    dispose() {
      disposed = true;
      stopTimer();
      waiting = [];
      waitingBytes = 0;
      document.removeEventListener("visibilitychange", onVisibility);
    },
  };
}
