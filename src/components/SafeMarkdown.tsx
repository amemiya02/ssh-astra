import Markdown, { type ReactRenderer } from "marked-react";
import { Fragment, memo, type ComponentProps } from "react";
import { externalLinkDestination } from "@/lib/external-link";
import { openExternalUrl } from "@/lib/ipc/system";
import { cn } from "@/lib/utils";

// Markdown becomes React nodes only: raw HTML and images are dropped, so
// nothing in the text runs or loads. Links open only web destinations, through the opener.
const renderer: Partial<ReactRenderer> = {
  html: () => null,
  image() {
    return <Fragment key={`image-${this.elementId}`} />;
  },
  link(href, children) {
    const key = `link-${this.elementId}`;
    const url = externalLinkDestination(href);
    if (!url || !/^https?:/.test(url)) return <Fragment key={key}>{children}</Fragment>;
    return (
      <a
        key={key}
        href={url}
        title={url}
        target="_blank"
        rel="noreferrer"
        className="text-primary underline underline-offset-2"
        onClick={(event) => {
          event.preventDefault();
          void openExternalUrl(url).catch(() => undefined);
        }}
        onAuxClick={(event) => event.preventDefault()}
      >
        {children}
      </a>
    );
  },
};

/** Typography for rendered Markdown. */
const markdownClassName = cn(
  "space-y-2 [overflow-wrap:anywhere]",
  "[&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold [&_blockquote]:border-l-2 [&_blockquote]:pl-2",
  "[&_li]:ml-4 [&_ol]:list-decimal [&_ul]:list-disc",
  "[&_code]:rounded-sm [&_code]:bg-muted [&_code]:px-1 [&_pre_code]:p-0",
  "[&_pre]:overflow-x-auto [&_pre]:rounded-sm [&_pre]:bg-muted [&_pre]:p-2",
  "[&_:is(td,th)]:border [&_:is(td,th)]:px-2",
);

/** Untrusted Markdown (release notes, files from a Host) rendered with nothing that runs or loads. */
export const SafeMarkdown = memo(function SafeMarkdown({ text, className, ...props }: { text: string } & ComponentProps<"div">) {
  return (
    <div {...props} className={cn(markdownClassName, className)}>
      <Markdown value={text} renderer={renderer} />
    </div>
  );
});
