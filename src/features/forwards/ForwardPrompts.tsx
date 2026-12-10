import { useEffect } from "react";
import { ConnectPromptDialog } from "@/features/connect/ConnectPromptDialog";
import { useConnectPromptQueue } from "@/features/connect/use-connect-prompt-queue";
import { refusal } from "@/lib/ipc/connect";
import { watchForwardPrompts } from "@/lib/ipc/forwards";

/**
 * The questions on-demand Port forwards ask when a program makes them connect (a host key, a
 * password), whatever tab is shown: mounted once per Window, one question at a time.
 */
export function ForwardPrompts({ watch = watchForwardPrompts }: { watch?: typeof watchForwardPrompts }) {
  const { current, ask, answer, cancelAll } = useConnectPromptQueue();

  useEffect(() => {
    let live = true;
    void watch((prompt) => (live ? ask(prompt) : Promise.resolve(refusal(prompt)))).catch(() => {});
    // A Window going away refuses its open questions, so no connect waits on them.
    return () => {
      live = false;
      cancelAll();
    };
  }, [watch, ask, cancelAll]);

  if (!current) return null;
  return <ConnectPromptDialog prompt={current} open onAnswer={answer} />;
}
