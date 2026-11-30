# Drag out to the desktop

Manual checks for dragging remote entries out of a File panel (ADR 0008). Run each on macOS, Windows and Linux (X11 and Wayland where available), from the File panel and from the SFTP tab's remote column.

1. **One file, macOS and Windows.** Drag one remote file out of the Window onto the desktop. It is copied where it is dropped, with no drag-out row (the file promise, unchanged).
2. **One file, Linux.** Drag one remote file out and release it outside the Window. A download appears in Transfers and a drag-out row "Getting “name” ready to drag…", then "Drag “name” to the desktop or a folder". Press the row, move, drop on the desktop: the file is there with the same bytes, and a status toast says it was copied.
3. **A folder.** Same as 2 with a folder holding nested folders and an empty file. The whole tree arrives.
4. **Several entries.** Select two files and a folder, drag them out together, then drag the row onto a file manager window. All three arrive.
5. **Names.** Include a name with a space, `#`, `%` and Chinese characters. They arrive unchanged (Linux URIs are percent-encoded).
6. **Copy, not move.** Drop the row on a folder on the same disk as the temp folder. The row can be dragged again and drops a second copy elsewhere.
7. **Escape and a refused drop.** Press Escape during the drag, or drop on a place that refuses files. Nothing is copied and the row stays.
8. **Failure.** Disconnect the Host while a large staged download runs. The row turns to "Some files did not download"; Retry in Transfers brings it back to ready.
9. **Discard.** Discard a row while it still downloads: its transfer is cancelled and its folder under the temp folder (`sshastra-drag/<run>/<n>`) is gone. Discard a ready row: its folder is gone.
10. **Cleanup.** Leave a ready row, quit: the run folder under `sshastra-drag` is gone. Leave one, kill the app (crash), start again: the old run folder is deleted at startup.
11. **Inside the Window.** Releasing a drag inside the Window (a folder row, another panel) moves or copies as before and stages nothing.
12. **Wayland, without a press serial.** In a Wayland session (not XWayland), stage an entry as in 2 and press its row. The GTK drag starts from the row (`drag_begin_with_coordinates`, run on the main thread outside a GTK event, so with no press serial): the pointer shows a drag, and dropping on the desktop or a file manager copies the entry. If the compositor refuses a drag without a serial, nothing happens and no error shows; note the compositor and version.
13. **Shared temp folder (Linux).** As another local user, make `/tmp/sshastra-drag` a link to a folder of yours, then start the app: it refuses that base (stderr names it), drags still work from a private `sshastra-drag-<pid>-<id>` folder, and nothing in the linked folder is deleted. Run folders are mode 0700.
