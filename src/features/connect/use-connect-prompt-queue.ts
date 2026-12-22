import { useCallback, useRef, useState } from "react";
import { refusal, type ConnectPrompt, type PromptAnswer } from "@/lib/ipc/connect";

interface QueuedPrompt {
  prompt: ConnectPrompt;
  resolve: (answer: PromptAnswer) => void;
}

/**
 * FIFO queue for ConnectPrompts shown one at a time in `<ConnectPromptDialog>`.
 * Call `cancelAll()` on unmount/stop so pending backend calls receive `refusal`, or give `ask` a
 * signal that aborts once nobody is there to answer: its question, shown or waiting, is refused then.
 */
export function useConnectPromptQueue() {
  const queueRef = useRef<QueuedPrompt[]>([]);
  const [current, setCurrent] = useState<ConnectPrompt | undefined>();

  const ask = useCallback((prompt: ConnectPrompt, closed?: AbortSignal) => new Promise<PromptAnswer>((resolve) => {
    if (closed?.aborted) {
      resolve(refusal(prompt));
      return;
    }
    const asked = { prompt, resolve };
    queueRef.current = [...queueRef.current, asked];
    setCurrent(queueRef.current[0]?.prompt);
    closed?.addEventListener("abort", () => {
      if (!queueRef.current.includes(asked)) return;
      queueRef.current = queueRef.current.filter((waiting) => waiting !== asked);
      setCurrent(queueRef.current[0]?.prompt);
      resolve(refusal(prompt));
    }, { once: true });
  }), []);

  const answer = useCallback((reply: PromptAnswer) => {
    const [head, ...rest] = queueRef.current;
    queueRef.current = rest;
    setCurrent(rest[0]?.prompt);
    head?.resolve(reply);
  }, []);

  const cancelAll = useCallback(() => {
    const pending = queueRef.current;
    queueRef.current = [];
    setCurrent(undefined);
    for (const { prompt, resolve } of pending) resolve(refusal(prompt));
  }, []);

  return { current, ask, answer, cancelAll };
}
