import { useCallback, useRef, useState } from "react";
import { refusal, type ConnectPrompt, type PromptAnswer } from "@/lib/ipc/connect";

interface QueuedPrompt {
  prompt: ConnectPrompt;
  resolve: (answer: PromptAnswer) => void;
}

/**
 * FIFO queue for ConnectPrompts shown one at a time in `<ConnectPromptDialog>`.
 * Call `cancelAll()` on unmount/stop so pending backend calls receive `refusal`.
 */
export function useConnectPromptQueue() {
  const queueRef = useRef<QueuedPrompt[]>([]);
  const [current, setCurrent] = useState<ConnectPrompt | undefined>();

  const ask = useCallback((prompt: ConnectPrompt) => new Promise<PromptAnswer>((resolve) => {
    queueRef.current = [...queueRef.current, { prompt, resolve }];
    setCurrent(queueRef.current[0]?.prompt);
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
