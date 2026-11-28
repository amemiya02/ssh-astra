import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { contextVariables, type ContextVariable } from "./snippet-template";

/** A field's label: a variable's name, or what a context variable stands for. */
export function useFieldLabel() {
  const { t } = useTranslation();
  return useCallback((name: string) => {
    const context = name.startsWith("@") ? name.slice(1) : undefined;
    return context && (contextVariables as readonly string[]).includes(context) ? t(`snippets.context.${context as ContextVariable}`) : name;
  }, [t]);
}
