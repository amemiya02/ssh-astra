import { describe, expect, it } from "vitest";
import { settingRows } from "./setting-rows";
import { filterSettingsRows } from "./settings-search";

describe("settings search", () => {
  const rows = Object.values(settingRows);

  it.each(["  KEEPALIVE interval  ", "间隔", "間隔", "three missed checks", "三次", "heartbeat", "心跳"])(
    "finds the Connection keepalive setting by title, description, or keyword in any language (%s)",
    (query) => {
      expect(filterSettingsRows(rows, query)).toEqual([settingRows.keepalive]);
    },
  );

  it("finds latency under Terminal settings and surfaces both keepalive settings", () => {
    expect(filterSettingsRows(rows, "SSH RTT")).toEqual([settingRows.showLatency]);
    expect(filterSettingsRows(rows, "保活 往返")).toEqual([settingRows.showLatency]);
    expect(filterSettingsRows(rows, "keepalive")).toEqual([settingRows.showLatency, settingRows.keepalive]);
  });

  it("requires every search term, including terms from different languages", () => {
    expect(filterSettingsRows(rows, "regex 自定义")).toEqual([settingRows.customHighlighting]);
    expect(filterSettingsRows(rows, "syntax 規則運算式")).toEqual([settingRows.customHighlighting]);
    expect(filterSettingsRows(rows, "clipboard not-a-setting")).toEqual([]);
  });

  it("finds Terminal program notification settings in any language", () => {
    expect(filterSettingsRows(rows, "OSC system alerts")).toEqual([settingRows.terminalNotifications]);
    expect(filterSettingsRows(rows, "系统提醒 程序")).toEqual([settingRows.terminalNotifications]);
    expect(filterSettingsRows(rows, "系統提醒 程式")).toEqual([settingRows.terminalNotifications]);
  });

  it.each(["right-click copy paste", "mouse reporting Shift", "右键 复制 粘贴", "鼠标上报", "右鍵 複製 貼上", "滑鼠回報"])(
    "finds the right-click action, with its four choices and the mouse reporting rule, in any language (%s)",
    (query) => {
      expect(filterSettingsRows(rows, query)).toEqual([settingRows.rightClick]);
    },
  );

  it.each(["drag drop upload remember", "拖放 上传 记住", "拖放 上傳 記住"])(
    "finds what files dropped on a remote Terminal do, to change a remembered choice, in any language (%s)",
    (query) => {
      expect(filterSettingsRows(rows, query)).toEqual([settingRows.remoteFileDrop]);
    },
  );

  it.each(["Ctrl+C copy interrupt", "复制 中断", "複製 中斷"])("finds Ctrl+C copying a selection in any language (%s)", (query) => {
    expect(filterSettingsRows(rows, query)).toEqual([settingRows.ctrlCCopies]);
  });

  it.each(["screen select hints", "屏幕选取", "螢幕選取"])("finds what Screen select labels in any language (%s)", (query) => {
    expect(filterSettingsRows(rows, query)).toEqual(expect.arrayContaining([settingRows.screenSelectKinds, settingRows.screenSelectPattern]));
  });

  it.each(["columns rows resize", "列数 行数", "欄數 列數"])("finds the size overlay in any language (%s)", (query) => {
    expect(filterSettingsRows(rows, query)).toEqual([settingRows.sizeOverlay]);
  });

  it.each(["hide pointer typing", "隐藏 指针", "隱藏 指標"])("finds hiding the pointer while typing in any language (%s)", (query) => {
    expect(filterSettingsRows(rows, query)).toEqual([settingRows.hidePointerWhileTyping]);
  });

  it.each(["local echo latency predict", "本地回显 延迟", "本地回顯 延遲"])("finds Local echo in any language (%s)", (query) => {
    expect(filterSettingsRows(rows, query)).toEqual([settingRows.localEcho]);
  });

  it.each(["pinch trackpad", "捏合 触控板", "捏合 觸控板"])("finds the font size by its pinch zoom in any language (%s)", (query) => {
    expect(filterSettingsRows(rows, query)).toEqual([settingRows.fontSize]);
  });

  it.each(["browse mode", "只读浏览", "唯讀瀏覽"])("finds Browse mode and its keys in any language (%s)", (query) => {
    expect(filterSettingsRows(rows, query)).toEqual([settingRows.browseMode]);
  });

  it("finds the interface language setting with a Traditional Chinese keyword", () => {
    expect(filterSettingsRows(rows, "繁體")).toEqual([settingRows.language]);
  });

  it("keeps the supplied rows in order for an empty query", () => {
    expect(filterSettingsRows(rows, "  ")).toEqual(rows);
  });
});
