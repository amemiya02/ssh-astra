import { describe, expect, it } from "vitest";
import { defaultFilesPrefs, filesSetting } from "./file-prefs";
import { chosenApplications, editApplication, fileType, withoutTypeApplication, withTypeApplication } from "./open-with";

describe("applications by file type in the files section", () => {
  it("keeps an earlier Remote edit application as the default for every type", () => {
    const prefs = filesSetting.parse({ showHidden: true, remoteEditApplication: "/Applications/Editor.app" });
    expect(prefs.remoteEditApplication).toBe("/Applications/Editor.app");
    expect(prefs.typeApplications).toEqual([]);
  });

  it("repairs damaged rules: types are lower case without dots, one rule per type, the last wins", () => {
    expect(filesSetting.parse({
      typeApplications: [
        { type: ".MD", application: "/Applications/Writer.app" },
        { type: "log", application: null },
        { type: "md", application: "/Applications/Other.app" },
        { type: "", application: "/Applications/Editor.app" },
        { type: "a/b", application: "/Applications/Editor.app" },
        { type: "tar gz", application: "/Applications/Editor.app" },
        { type: "png", application: "  " },
        { type: "jpg", application: 7 },
        { type: "csv" },
        "txt",
        null,
      ],
    }).typeApplications).toEqual([
      { type: "log", application: null },
      { type: "md", application: "/Applications/Other.app" },
    ]);
    expect(filesSetting.parse({ typeApplications: "md" }).typeApplications).toEqual([]);
    expect(defaultFilesPrefs.typeApplications).toEqual([]);
  });
});

describe("the application a Remote edit opens with", () => {
  const prefs = {
    ...defaultFilesPrefs,
    remoteEditApplication: "/Applications/Editor.app",
    typeApplications: [
      { type: "md", application: "/Applications/Writer.app" },
      { type: "png", application: null },
    ],
  };

  it("takes the file type's rule, else the default application, else the system default", () => {
    expect(editApplication(prefs, "/srv/README.MD")).toBe("/Applications/Writer.app");
    expect(editApplication(prefs, "photo.png")).toBeNull();
    expect(editApplication(prefs, "/etc/nginx.conf")).toBe("/Applications/Editor.app");
    expect(editApplication(defaultFilesPrefs, "/srv/README.md")).toBeNull();
  });

  it("gives dotfiles and names without an extension no type", () => {
    expect(fileType("/home/me/.bashrc")).toBeNull();
    expect(fileType("Makefile")).toBeNull();
    expect(fileType("name.")).toBeNull();
    expect(fileType("/srv/a.d/archive.tar.GZ")).toBe("gz");
    expect(editApplication({ ...prefs, typeApplications: [{ type: "bashrc", application: null }] }, ".bashrc"))
      .toBe("/Applications/Editor.app");
  });
});

describe("choosing applications", () => {
  it("always opening a type with an application replaces its rule and moves it last", () => {
    const prefs = {
      ...defaultFilesPrefs,
      typeApplications: [{ type: "md", application: "/Applications/Writer.app" }, { type: "log", application: null }],
    };
    expect(withTypeApplication(prefs, "MD", null).typeApplications).toEqual([
      { type: "log", application: null },
      { type: "md", application: null },
    ]);
    expect(withoutTypeApplication(prefs, "md").typeApplications).toEqual([{ type: "log", application: null }]);
    expect(withTypeApplication(prefs, "a/b", null)).toBe(prefs);
  });

  it("offers each chosen application once, by name", () => {
    expect(chosenApplications({
      ...defaultFilesPrefs,
      remoteEditApplication: "/Applications/Editor.app",
      typeApplications: [
        { type: "md", application: "C:\\Program Files\\Writer\\writer.exe" },
        { type: "txt", application: "/Applications/Editor.app" },
        { type: "png", application: null },
        { type: "svg", application: "/usr/share/applications/org.example.Draw.desktop" },
      ],
    })).toEqual([
      { application: "/Applications/Editor.app", name: "Editor" },
      { application: "C:\\Program Files\\Writer\\writer.exe", name: "writer" },
      { application: "/usr/share/applications/org.example.Draw.desktop", name: "org.example.Draw" },
    ]);
  });
});
