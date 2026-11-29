import type { TFunction } from "i18next";
import { privateAddress } from "@/features/workspace/privacy-mode";
import { hostPort, parseListenPort, parsePort, shownBindAddress, type ForwardFormValues } from "./forwardForm";
import { forwardKind } from "./kinds";

/** Stands for a field the user has not filled in (or not validly) yet. */
const missing = "…";

/** Who can reach a listening end bound to `address`. */
function audience(address: string): "loopback" | "any" | "address" {
  const bare = address.trim().replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (bare === "localhost" || bare === "::1" || /^127\.\d+\.\d+\.\d+$/.test(bare)) return "loopback";
  if (bare === "" || bare === "*" || bare === "0.0.0.0" || bare === "::") return "any";
  return "address";
}

/**
 * A few sentences saying what the rule in the editor does, as it stands while the user types:
 * where it listens, where connections go, who chooses an automatic port, and who can connect.
 * A field not filled in yet shows as `…`. Privacy mode shows the addresses' stand-ins.
 */
export function describeForwardRule(values: ForwardFormValues, t: TFunction, privacyMode = false): string {
  const kind = forwardKind(values.type);
  const bindAddress = values.bindAddress.trim() || kind.defaultBindAddress;
  const address = (host: string) => privateAddress(host, privacyMode);
  const port = (text: string) => String(parsePort(text) ?? missing);
  const listenPort = parseListenPort(values);
  const automatic = listenPort === 0;
  const from = hostPort(
    address(shownBindAddress(bindAddress)),
    automatic ? t("forwards.automaticPort") : String(listenPort ?? missing),
  );
  const targetHost = values.targetHost.trim();
  const to =
    !targetHost && parsePort(values.targetPort) === null
      ? missing
      : hostPort(targetHost ? address(targetHost) : missing, port(values.targetPort));
  const who = audience(bindAddress);
  const main = t(kind.description, { from, to });
  const reach = t(`forwards.description.audience.${kind.listensOn}.${who}`, { address: address(bindAddress) });
  if (!automatic) return t("forwards.description.sentences", { main, reach });
  const chooser = t(`forwards.description.automatic.${kind.listensOn}`);
  return t("forwards.description.sentencesAutomatic", { main, automatic: chooser, reach });
}
