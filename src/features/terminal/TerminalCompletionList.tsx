import { useEffect, useId, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { CompletionCandidate } from "./command-completion";
import { placeCompletionList, type CellRect, type CompletionView } from "./terminal-completion";

const panel = "invisible absolute top-0 left-0 z-20 w-72 max-w-[calc(100%_-_1rem)] rounded-lg border border-border bg-popover px-1.5 py-1 text-popover-foreground shadow-overlay";
/** `max-h-52`: the tallest the list grows when there is room. */
const tallest = 208;
const gutter = 8;

/** Puts the list at the cursor's cell inside its parent (the Terminal's area), clear of the sticky command line. */
function usePlacement(cursor: CellRect | undefined, view: CompletionView) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const list = ref.current;
    const parent = list?.parentElement;
    if (!list || !parent) return;
    list.style.maxHeight = "";
    const base = parent.getBoundingClientRect();
    const sticky = parent.querySelector(".terminal-sticky-command:not([hidden])")?.getBoundingClientRect();
    const area = {
      left: gutter,
      top: Math.max(0, (sticky?.bottom ?? base.top) - base.top),
      right: base.width - gutter,
      bottom: base.height,
    };
    const at = cursor
      ? { ...cursor, left: cursor.left - base.left, top: cursor.top - base.top }
      : { left: area.left, top: area.bottom, width: 0, height: 0 };
    const place = placeCompletionList(at, area, { width: list.offsetWidth, height: Math.min(list.offsetHeight, tallest) });
    list.style.left = `${place.left}px`;
    list.style.top = `${place.top}px`;
    list.style.maxHeight = `${Math.min(place.maxHeight, tallest)}px`;
    list.style.visibility = "visible";
  }, [cursor, view]);
  return ref;
}

export function TerminalCompletionList({ view, textarea, cursor, accept }: {
  view: CompletionView;
  textarea: HTMLTextAreaElement | undefined;
  /** The cursor's cell in client coordinates. */
  cursor: CellRect | undefined;
  accept(candidate: CompletionCandidate): void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const placed = usePlacement(cursor, view);
  const selectedRef = useRef<HTMLButtonElement>(null);
  const selectedId = "candidates" in view ? `${id}-${view.selected}` : undefined;
  useEffect(() => {
    if (!textarea || !selectedId) return;
    selectedRef.current?.scrollIntoView?.({ block: "nearest" });
    textarea.setAttribute("aria-controls", id);
    textarea.setAttribute("aria-activedescendant", selectedId);
    return () => {
      textarea.removeAttribute("aria-controls");
      textarea.removeAttribute("aria-activedescendant");
    };
  }, [id, selectedId, textarea]);

  if ("status" in view) {
    return <div ref={placed} className={`${panel} text-muted-foreground text-xs`} role="status">{t(`terminal.completion.${view.status}`)}</div>;
  }
  return (
    <div ref={placed} id={id} className={`${panel} overflow-auto`} role="listbox" aria-label={t("terminal.completion.title")}>
      {view.candidates.map((candidate, index) =>
        <button
          key={candidate.label}
          id={`${id}-${index}`}
          ref={index === view.selected ? selectedRef : undefined}
          className="block w-full cursor-pointer truncate rounded px-2 py-1 text-left font-mono text-xs hover:bg-accent aria-selected:bg-selected"
          type="button"
          role="option"
          aria-selected={index === view.selected}
          tabIndex={-1}
          title={candidate.label}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => accept(candidate)}
        >
          {candidate.label}
        </button>
      )}
    </div>
  );
}
