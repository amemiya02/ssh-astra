import type { TFunction } from "i18next";
import { privateAddress, privateText } from "@/features/workspace/privacy-mode";
import type { CommandError, ConnectProgress, ConnectPrompt, PromptAnswer } from "@/lib/ipc/connect";
import type { Host } from "@/lib/ipc/hosts";
import type { ConnectionState, X11Problem } from "@/lib/ipc/terminal";

/** How a question asked while connecting was answered; never the typed text itself. */
export type PromptOutcome = "trusted" | "trustedForRun" | "rejected" | "answered" | "answeredToSave" | "cancelled";

/**
 * One entry of a Connection's details: a step's progress, a question asked and how it
 * was answered, a change of the Connection's state, or the error the connect failed
 * with. `at` is wall-clock milliseconds.
 */
export type ConnectionDetail = { at: number } & (
  | { type: "progress"; progress: ConnectProgress }
  | { type: "prompt"; prompt: ConnectPrompt }
  | { type: "answer"; prompt: ConnectPrompt["type"]; outcome: PromptOutcome }
  | { type: "connection"; state: ConnectionState }
  | { type: "error"; error: CommandError }
  /** The server refused these of the Host's environment variables for the shell. */
  | { type: "environmentRefused"; names: string[] }
  /** X11 programs in the shell cannot show their windows. */
  | { type: "x11Unavailable"; problem: X11Problem }
);

/** A step as the UI received it: `receivedAt` (`performance.now()`) times a running step. */
export type ObservedProgress = ConnectProgress & { receivedAt: number };

/** One entry per Host and step, keeping the order in which the route was reported. */
export function updateConnectionSteps(previous: ObservedProgress[], progress: ObservedProgress): ObservedProgress[] {
  const index = previous.findIndex((step) => step.hostId === progress.hostId && step.stage === progress.stage);
  if (index < 0) return [...previous, progress];
  return previous.map((step, i) => i === index ? progress : step);
}

/** Whether a hop's address is resolved and its port reached somewhere other than this computer. */
export function reachedElsewhere(from: ConnectProgress["from"]): boolean {
  return !!from && from.kind !== "here";
}

/**
 * A step's name. Where a Jump host, the proxy or a ProxyCommand resolves and reaches the hop,
 * its one `reach` step names both and says where they run from. `shown` words a Jump host's
 * name (privacy mode).
 */
export function progressStageLabel(
  t: TFunction,
  { stage, from }: Pick<ConnectProgress, "stage" | "from">,
  shown: (text: string) => string = (text) => text,
): string {
  if (stage !== "reach" || !from || !reachedElsewhere(from)) return t(`connect.progress.stage.${stage}`);
  const where = from.kind === "jumpHost"
    ? t("connect.progress.from.jumpHost", { name: shown(from.name) })
    : from.kind === "proxy" ? t("connect.progress.from.proxy") : t("connect.progress.from.proxyCommand");
  return `${t("connect.progress.stage.resolveAndReach")} · ${where}`;
}

/** The most entries kept per Terminal; older ones go first. */
export const maxConnectionDetails = 500;

/**
 * Adds an entry, dropping the oldest past `maxConnectionDetails`. With `dropped`, the
 * Connection the entries were about has ended: they are discarded and the new entry
 * starts the details of the next one.
 */
export function addConnectionDetail(
  details: readonly ConnectionDetail[],
  detail: ConnectionDetail,
  { dropped = false }: { dropped?: boolean } = {},
): ConnectionDetail[] {
  if (dropped) return [detail];
  const next = [...details, detail];
  return next.length > maxConnectionDetails ? next.slice(next.length - maxConnectionDetails) : next;
}

/** The entry for an answer, keeping only its outcome: passwords, passphrases and answers are never kept. */
export function promptAnswered(prompt: ConnectPrompt, answer: PromptAnswer, at: number): ConnectionDetail {
  const outcome = ((): PromptOutcome => {
    switch (answer.type) {
      case "hostKey":
        return answer.decision === "saveAndTrust" ? "trusted" : answer.decision === "trustForRun" ? "trustedForRun" : "rejected";
      case "password":
        return answer.password === null ? "cancelled" : answer.save ? "answeredToSave" : "answered";
      case "passphrase":
        return answer.passphrase === null ? "cancelled" : answer.save ? "answeredToSave" : "answered";
      case "keyboardInteractive":
        return answer.answers === null ? "cancelled" : "answered";
    }
  })();
  return { at, type: "answer", prompt: prompt.type, outcome };
}

interface FormatOptions {
  host: Pick<Host, "id" | "name" | "address" | "port" | "user">;
  /** Shows a stand-in for every address (`hideAddresses`). */
  privacyMode: boolean;
  t: TFunction;
  /** Other addresses to replace in privacy mode besides the Host's own, e.g. its Jump hosts'. */
  addresses?: readonly string[];
}

const pad = (value: number, length = 2) => String(value).padStart(length, "0");
const clock = (at: number) => {
  const time = new Date(at);
  return `${pad(time.getHours())}:${pad(time.getMinutes())}:${pad(time.getSeconds())}.${pad(time.getMilliseconds(), 3)}`;
};

/**
 * The details as plain text to read or copy: a heading, the target, then one timed line per
 * entry, each naming the hop it is about. In privacy mode every address shows its stand-in.
 */
export function formatConnectionDetails(details: readonly ConnectionDetail[], { host, privacyMode, t, addresses = [] }: FormatOptions): string {
  const shown = (text: string) => privateText(text, privacyMode, [host.address, ...addresses]);
  const seconds = (ms: number) => t("connect.progress.seconds", { duration: (ms / 1000).toFixed(1) });
  /** The hop the last step was about, for the questions and answers that follow it. */
  let hop = "";
  const hopName = (progress: ConnectProgress) => {
    const name = shown(progress.hostId === host.id ? host.name : progress.hostName);
    return progress.jumpHost ? t("connect.progress.jumpHost", { name }) : name;
  };

  const line = (detail: ConnectionDetail): string => {
    const onHop = (text: string) => hop ? `${hop} · ${text}` : text;
    switch (detail.type) {
      case "progress": {
        const { progress } = detail;
        hop = hopName(progress);
        const method = progress.method ? ` (${t(`connect.progress.method.${progress.method}`)})` : "";
        const status = t(`connect.progress.status.${progress.status}`);
        const time = progress.status === "running" ? "" : ` (${seconds(progress.elapsedMs)})`;
        return `${hop} · ${progressStageLabel(t, progress, shown)}${method}: ${status}${time}`;
      }
      case "prompt": {
        const { prompt } = detail;
        switch (prompt.type) {
          case "hostKey":
            return onHop(t("connect.details.prompt.hostKey", {
              host: shown(`${prompt.host}:${prompt.port}`), algorithm: prompt.algorithm, fingerprint: prompt.fingerprint,
            }));
          case "password":
            return onHop(t(prompt.retry ? "connect.details.prompt.passwordAgain" : "connect.details.prompt.password", {
              target: shown(`${prompt.user}@${prompt.host}`),
            }));
          case "passphrase":
            return onHop(t(prompt.retry ? "connect.details.prompt.passphraseAgain" : "connect.details.prompt.passphrase", { path: prompt.keyPath }));
          case "keyboardInteractive":
            return onHop(t("connect.details.prompt.keyboardInteractive", {
              prompts: shown([prompt.name, prompt.instructions, ...prompt.prompts.map((question) => question.text)]
                .map((text) => text.trim()).filter(Boolean).join(" / ")),
            }));
        }
        break;
      }
      case "answer":
        return onHop(t(`connect.details.answer.${detail.outcome}`));
      case "connection": {
        const { state } = detail;
        if (state.state === "reconnecting") return t("connect.details.reconnecting", { attempt: state.attempt, attempts: state.attempts });
        if (state.state === "disconnected") return t("connect.details.disconnected", { reason: shown(state.reason || t("connect.lost.failed")) });
        return t(state.state === "resumed" ? "connect.details.resumed" : "connect.details.connected");
      }
      case "environmentRefused":
        return t("connect.details.environmentRefused", { names: shown(detail.names.join(", ")) });
      case "x11Unavailable":
        return shown(t(`connect.details.x11.${detail.problem.reason}`, { ...detail.problem }));
      case "error": {
        const { error } = detail;
        const jumpHost = error.details?.jumpHost;
        const message = shown(jumpHost === undefined ? error.message : `${jumpHost}: ${error.message}`);
        return t("connect.details.failed", { kind: error.kind, message });
      }
    }
    return "";
  };

  const heading = [
    t("connect.details.heading", { host: shown(host.name) }),
    t("connect.details.target", {
      target: privacyMode ? `${privateAddress(host.address, true)}:${host.port}` : `${host.user}@${host.address}:${host.port}`,
    }),
  ];
  return [...heading, "", ...details.map((detail) => `${clock(detail.at)}  ${line(detail)}`), ""].join("\n");
}
