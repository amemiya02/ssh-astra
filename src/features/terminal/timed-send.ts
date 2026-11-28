/**
 * Timed send: types a text into Terminals one line at a time (each with Enter), waiting a set
 * interval between lines. It knows no xterm; a Terminal is a `TimedSendTarget`.
 */

export interface TimedSendTarget {
  /** The pane, for showing progress on it. */
  id: string;
  /**
   * Whether the Terminal still takes this send's input. False once it closed, its Connection
   * dropped (a reconnected shell never gets the rest), or it is in Browse mode.
   */
  live(): boolean;
  /** Types one line and Enter. A rejection leaves the target out from then on. */
  write(line: string): Promise<void>;
}

export interface TimedSendProgress {
  /** Lines sent so far. */
  sent: number;
  total: number;
  /** Targets still taking the send. */
  targets: number;
}

export interface TimedSendResult {
  /** `targetsClosed`: every target closed, dropped or refused before the last line. */
  end: "finished" | "cancelled" | "targetsClosed";
  sent: number;
  total: number;
}

export const TIMED_SEND_MIN_INTERVAL_MS = 10;
export const TIMED_SEND_MAX_INTERVAL_MS = 60_000;

/** The lines a text sends; a trailing line break adds no empty line. */
export function timedSendLines(text: string): string[] {
  if (text === "") return [];
  return text.replace(/(\r\n|\r|\n)$/, "").split(/\r\n|\r|\n/);
}

/**
 * Sends `lines` to every live target: the first at once, each next one `intervalMs` after the
 * previous line reached every target. Stops when cancelled or when no target is left.
 */
export function startTimedSend({ lines, intervalMs, targets, onProgress }: {
  lines: readonly string[];
  intervalMs: number;
  targets: readonly TimedSendTarget[];
  onProgress?(progress: TimedSendProgress): void;
}): { cancel(): void; done: Promise<TimedSendResult> } {
  const abort = new AbortController();
  const total = lines.length;
  let live = [...targets];

  const wait = () => new Promise<void>((resolve) => {
    if (abort.signal.aborted) return resolve();
    const timer = setTimeout(resolve, intervalMs);
    abort.signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });

  const run = async (): Promise<TimedSendResult> => {
    // Let the caller see the handle (and cancel) before the first line goes.
    await Promise.resolve();
    let sent = 0;
    for (const line of lines) {
      if (abort.signal.aborted) return { end: "cancelled", sent, total };
      live = live.filter((target) => target.live());
      if (live.length === 0) return { end: "targetsClosed", sent, total };
      const results = await Promise.allSettled(live.map((target) => target.write(line)));
      live = live.filter((_, index) => results[index]!.status === "fulfilled");
      sent++;
      onProgress?.({ sent, total, targets: live.length });
      if (sent === total) break;
      if (live.length === 0) return { end: "targetsClosed", sent, total };
      await wait();
    }
    return { end: "finished", sent, total };
  };

  return { cancel: () => abort.abort(), done: run() };
}
