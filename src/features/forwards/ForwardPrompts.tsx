import { useEffect, useRef, useState } from "react";
import { ConnectPromptDialog } from "@/features/connect/ConnectPromptDialog";
import { refusal, type ConnectPrompt, type PromptAnswer } from "@/lib/ipc/connect";
import { watchForwardPrompts } from "@/lib/ipc/forwards";

interface Pending {
  prompt: ConnectPrompt;
  resolve: (answer: PromptAnswer) => void;
}

/**
 * The questions on-demand Port forwards ask when a program makes them connect (a host key, a
 * password), whatever tab is shown: mounted once per Window, one question at a time.
 */
export function ForwardPrompts({ watch = watchForwardPrompts }: { watch?: typeof watchForwardPrompts }) {
  const [queue, setQueue] = useState<Pending[]>([]);
  const queueRef = useRef<Pending[]>([]);

  useEffect(() => {
    const update = (next: Pending[]) => {
      queueRef.current = next;
      setQueue(next);
    };
    let live = true;
    void watch((prompt) =>
      new Promise<PromptAnswer>((resolve) => {
        if (!live) return resolve(refusal(prompt));
        update([...queueRef.current, { prompt, resolve }]);
      }),
    ).catch(() => {});
    // A Window going away refuses its open questions, so no connect waits on them.
    return () => {
      live = false;
      for (const { prompt, resolve } of queueRef.current) resolve(refusal(prompt));
      queueRef.current = [];
    };
  }, [watch]);

  const head = queue[0];
  if (!head) return null;
  return (
    <ConnectPromptDialog
      prompt={head.prompt}
      open
      onAnswer={(answer) => {
        queueRef.current = queueRef.current.slice(1);
        setQueue(queueRef.current);
        head.resolve(answer);
      }}
    />
  );
}
