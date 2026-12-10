import { Search, X } from "lucide-react";
import type { KeyboardEvent, Ref } from "react";
import { IconButton } from "@/components/IconButton";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

/** Search input with leading magnifying glass, Escape-to-clear, and trailing clear button. */
export function SearchField({
  inputRef,
  value,
  onChange,
  label,
  clearLabel,
  size = "sm",
  className,
  inputClassName,
  onKeyDown,
}: {
  inputRef?: Ref<HTMLInputElement>;
  value: string;
  onChange(value: string): void;
  label: string;
  clearLabel: string;
  size?: "sm" | "md";
  className?: string;
  inputClassName?: string;
  onKeyDown?(event: KeyboardEvent<HTMLInputElement>): void;
}) {
  const md = size === "md";
  return (
    <div className={cn("relative", className)}>
      <Search
        aria-hidden
        className={cn(
          "text-muted-foreground pointer-events-none absolute",
          md ? "top-2.5 left-3 size-4" : "top-2 left-2.5 size-3.5",
        )}
      />
      <Input
        ref={inputRef}
        type="search"
        aria-label={label}
        placeholder={label}
        className={cn(
          md ? "bg-background h-9 pr-9 pl-9" : "bg-surface h-7.5 pr-8 pl-8 text-sm",
          "[&::-webkit-search-cancel-button]:hidden",
          inputClassName,
        )}
        value={value}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape" && value) {
            event.preventDefault();
            onChange("");
            return;
          }
          onKeyDown?.(event);
        }}
      />
      {value && (
        <IconButton
          label={clearLabel}
          className={cn("absolute", md ? "top-1.5 right-1.5" : "top-0.5 right-0.5")}
          onClick={() => onChange("")}
        >
          <X />
        </IconButton>
      )}
    </div>
  );
}
