import type { ReactNode } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

/** Labeled form input shared across sync, backup, and setup dialogs. */
export function LabeledInput({
  id,
  label,
  value,
  onChange,
  autoFocus,
  autoComplete,
  type = "password",
  placeholder,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoFocus?: boolean;
  autoComplete: string;
  type?: "password" | "text" | "url";
  placeholder?: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type={type}
        autoComplete={autoComplete}
        autoFocus={autoFocus}
        placeholder={placeholder}
        value={value}
        spellCheck={type === "password" ? undefined : false}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

/** Centered status or error message for file comparison and preview panels. */
export function StatusNotice({
  children,
  alert = false,
  compact = false,
}: {
  children: ReactNode;
  alert?: boolean;
  compact?: boolean;
}) {
  return (
    <p
      role={alert ? "alert" : compact ? undefined : "status"}
      className={cn(
        alert ? "text-destructive" : "text-muted-foreground",
        compact
          ? "flex items-center justify-center gap-2 p-3 text-center text-xs"
          : "flex min-h-24 flex-1 items-center justify-center gap-2 p-3 text-center text-sm",
      )}
    >
      {children}
    </p>
  );
}
