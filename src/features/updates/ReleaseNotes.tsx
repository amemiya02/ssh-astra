import { memo, useId } from "react";
import { useTranslation } from "react-i18next";
import { SafeMarkdown } from "@/components/SafeMarkdown";

export const ReleaseNotes = memo(function ReleaseNotes({ notes }: { notes?: string }) {
  const { t } = useTranslation();
  const heading = useId();
  return (
    <section className="min-w-0 space-y-1.5 text-sm">
      <h3 id={heading} className="font-medium">{t("updates.releaseNotes")}</h3>
      {notes?.trim() ? (
        <SafeMarkdown
          text={notes}
          tabIndex={0}
          aria-labelledby={heading}
          role="region"
          className="max-h-[min(18rem,35vh)] overflow-auto rounded-lg border p-3"
        />
      ) : (
        <p className="text-muted-foreground">{t("updates.noReleaseNotes")}</p>
      )}
    </section>
  );
});
