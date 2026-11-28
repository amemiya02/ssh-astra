import { useState } from "react";
import { useTranslation } from "react-i18next";
import { evaluateTitleTemplate, type TitleTemplateContext } from "@/features/workspace/title-template";
import { CommitField } from "./CommitField";

const sampleHost = "web-01";
const samples = {
  running: { host: sampleHost, cwd: "/var/www/app", title: "vim", command: "npm run build", progress: "42%" },
  idle: { host: sampleHost, cwd: "/var/www/app" },
} satisfies Record<string, TitleTemplateContext>;

/** The tab title template field with a preview, on sample values, of what it gives while it is typed. */
export function TitleTemplateSetting({ value, onCommit }: { value: string; onCommit(value: string): void }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<string | null>(null);
  const template = draft ?? value;
  return (
    <div className="flex w-64 flex-col gap-1.5">
      <CommitField
        id="settings-terminal-title-template"
        label={t("settings.terminal.titleTemplate.label")}
        value={value}
        onCommit={onCommit}
        onDraftChange={setDraft}
        className="h-8 w-full font-mono"
      />
      <dl className="text-xs">
        {(["running", "idle"] as const).map((sample) => (
          <div key={sample} data-title-preview={sample} className="flex min-w-0 gap-2">
            <dt className="text-muted-foreground shrink-0">{t(`settings.terminal.titleTemplate.preview.${sample}`)}</dt>
            <dd className="truncate">{evaluateTitleTemplate(template, samples[sample]) || sampleHost}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
