import { KeyRound } from "lucide-react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/IconButton";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { showToast } from "@/features/toasts/toastStore";
import type { SshKeyFolder } from "@/lib/ipc/ssh-keys";
import { pickOpenPath } from "@/lib/ipc/system";
import { useLoaded } from "@/lib/use-loaded";

interface Props {
  /** Asked each time the menu opens. */
  list(): Promise<SshKeyFolder>;
  /** The chosen key file, as the key file field takes it. */
  onPick(path: string): void;
}

/** Beside a Host's key file field: the SSH keys in `~/.ssh`, or any other file. */
export function KeyFileMenu(props: Props) {
  const { t } = useTranslation();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton type="button" label={t("sshKeys.file.choose")} className="size-8">
          <KeyRound />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-w-80 min-w-56">
        <KeyFileItems {...props} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function KeyFileItems({ list, onPick }: Props) {
  const { t } = useTranslation();
  const [loaded] = useLoaded(list);
  const folder = loaded.state === "loaded" ? loaded.value : null;

  const browse = async () => {
    try {
      // Opens in ~/.ssh, which file pickers hide on macOS and Linux.
      const path = await pickOpenPath({ title: t("sshKeys.file.choose"), defaultPath: folder?.dir });
      if (path) onPick(path);
    } catch {
      showToast((translate) => translate("sshKeys.file.browseFailed"), "error");
    }
  };

  const note = loaded.state === "loading" ? "sshKeys.loading"
    : loaded.state === "failed" ? "sshKeys.file.listFailed"
    : loaded.value.keys.length === 0 ? "sshKeys.empty" : null;
  return (
    <>
      {note && <p role="status" className="text-muted-foreground px-2 py-1.5 text-xs">{t(note)}</p>}
      {folder?.keys.map((key) => (
        <DropdownMenuItem key={key.name} onSelect={() => onPick(key.path)}>
          <span className="min-w-0 flex-1 truncate font-mono">{key.name}</span>
          {key.algorithm && <span className="text-muted-foreground shrink-0 text-xs">{key.algorithm}</span>}
        </DropdownMenuItem>
      ))}
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={() => void browse()}>{t("sshKeys.file.browse")}</DropdownMenuItem>
    </>
  );
}
