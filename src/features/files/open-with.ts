import { normalizeFileType, type FilesPrefs } from "./file-prefs";

/**
 * A file's type for choosing its application: the lower-case extension of the last path component,
 * or null for a dotfile or a name without one.
 */
export function fileType(path: string): string | null {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? normalizeFileType(name.slice(dot + 1)) : null;
}

/**
 * The application a Remote edit of `path` opens in: its type's rule, else the default
 * `remoteEditApplication`; null is the system default.
 */
export function editApplication(prefs: FilesPrefs, path: string): string | null {
  const type = fileType(path);
  const rule = type === null ? undefined : prefs.typeApplications.find((r) => r.type === type);
  return rule ? rule.application : prefs.remoteEditApplication;
}

/** `prefs` with `type` always opening in `application` (null: the system default); unchanged for an invalid type. */
export function withTypeApplication(prefs: FilesPrefs, type: string, application: string | null): FilesPrefs {
  const normalized = normalizeFileType(type);
  if (normalized === null) return prefs;
  return {
    ...prefs,
    typeApplications: [...prefs.typeApplications.filter((r) => r.type !== normalized), { type: normalized, application }],
  };
}

/** `prefs` with `type` back on the default application. */
export function withoutTypeApplication(prefs: FilesPrefs, type: string): FilesPrefs {
  return { ...prefs, typeApplications: prefs.typeApplications.filter((r) => r.type !== type) };
}

/** An application's display name: the last path component without its extension. */
export function applicationName(application: string): string {
  const name = application.replace(/[/\\]+$/, "").split(/[/\\]/).pop() ?? application;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

/** Every application the user has chosen (the default first, then the types'), each once, for "Open with". */
export function chosenApplications(prefs: FilesPrefs): { application: string; name: string }[] {
  const paths = [prefs.remoteEditApplication, ...prefs.typeApplications.map((r) => r.application)];
  return [...new Set(paths.filter((p): p is string => p !== null))]
    .map((application) => ({ application, name: applicationName(application) }));
}
