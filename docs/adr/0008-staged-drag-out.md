# Dragging remote files out goes through a staging folder

Status: accepted. Ticket 271.

Dragging a remote file out of a File panel onto the desktop or a file manager already works on macOS and Windows for one file: the system asks for the file only when it is dropped (a file promise on macOS, a virtual file on Windows), and the File panel streams it then. Linux has no such path, and neither platform's path takes folders or several files. Ticket 271 adds a second path that works everywhere: download first, into a folder of the app's own, then start a plain system drag of those local files. A single file on macOS and Windows keeps the file promise.

## How Linux can start a drag of local files

SSH Astra runs on GTK 3 and WebKitGTK there. The options looked at:

- **A GTK drag from the Window** (`gtk_drag_begin_with_coordinates` with the `text/uri-list` target, answering `drag-data-get` with `file://` URIs). Chosen. Nautilus, Dolphin, Thunar, Nemo and the desktops copy a `text/uri-list` drop on X11 and on Wayland, where GTK sends the drag through the Wayland data device. GTK needs a pointer press that is still held: it takes the seat's last press (on Wayland the drag needs that press's serial), so the drag must start while the button is down over our Window. `drag-data-get` is answered on the GTK main loop, at once, so the files must already exist: a download during it would freeze the Window. This is also how the `drag` crate (`Apache-2.0 OR MIT`) does it on Linux. We write the 100 lines ourselves (`src-tauri/src/file_drag/linux.rs`) rather than take the crate: it builds URIs without percent-encoding (a space, `#` or `%` in a name breaks the drop), and it would bring a second `windows` crate version and `core-graphics` to the other platforms, where we have native code already. URIs come from `g_filename_to_uri`.
- **An HTML drag from the page** (`dragstart` with a `text/uri-list` in the `DataTransfer`). Rejected. The File panel's own drags are pointer drags (`@dnd-kit/core`), WebKitGTK passes page data to GTK only for its own drag sources, and Tauri's native drop handling sits on the same webview. It would also need the files to exist at `dragstart`.
- **X Direct Save (XDS)**, the X11 protocol in which the target names a folder and the source writes the file there, like a promise. Rejected: X11 only, gone with Wayland, and few file managers support it.
- **A lazy GTK 4 content provider.** Not available: the app is on GTK 3.
- **The `xdg-desktop-portal` file transfer** (`application/vnd.portal.filetransfer`) is for apps in a Flatpak sandbox handing files to the host. It is not needed for the AppImage and `.deb` builds, and it still needs local files.

So on Linux a drag out can only carry files that are already on disk.

## macOS and Windows

- macOS: `beginDraggingSessionWithItems:event:source:` with one `NSDraggingItem` per staged path, each an `NSURL` file URL (it is a pasteboard writer), started from the mouse-down event the app keeps (`capture_mouse_events`). Files and folders, any number. The source allows only Copy outside the app, so Finder copies even on the same volume and never moves a staged file away.
- Windows: `DoDragDrop` with the Shell's data object for the staged paths (`ILCreateFromPathW`, `SHCreateShellItemArrayFromIDLists`, `BindToHandler(BHID_DataObject)`), which carries `CF_HDROP` and the Shell ID lists that Explorer copies, with `DROPEFFECT_COPY` only. Files and folders, any number.
- A file promise or virtual file for a folder would need the whole tree described up front and streamed file by file during the drop; the existing promise path reads one file. Not worth it next to staging.

## Design

- **Two gestures.** A drag needs the button held, and a download takes time, so the drag cannot wait for it. Releasing a drag of remote entries outside the Window (`outsideViewport`; pointer events keep arriving while the button is held) starts staging when the file promise does not take it: folders, several entries, or any drag on Linux. The entries are downloaded through `TransferQueue`, so they show as ordinary downloads with progress, conflicts, cancel and retry. When every download is done, the File panel shows the staged item ("3 items ready to drag"); pressing on it and moving starts the system drag of the local copies. The item stays until dismissed, so it can be dropped in more than one place.
- **Staging folder.** `files::DragStaging` gives each staged drag an empty folder inside a `RunFolder` under `$TMPDIR/sshastra-drag`. `RunFolder` is the run-folder mechanism that Remote edit already used, moved out of `edit.rs` and shared: a per-run folder locked by `.lock`, run folders nobody holds deleted at the next start, the own folder deleted at exit. Dismissing a staged item deletes its folder at once. Staged files are not deleted right after a drop: Explorer and some file managers copy from the source after the drop has returned.
- **Commands.** `files_drag_out_stage` (makes the folder and queues the downloads, one batch), `files_drag_out_staged` (the system drag of what the folder holds; nothing when the button is already up) and `files_drag_out_discard`.

## Consequences

- Linux can drag files, folders and several entries out; macOS and Windows gain folders and several entries. The price is a second gesture and a full local copy before the drag.
- Large folders take disk space in the temp folder until dismissed or the app exits.
- The gestures are checked by hand on each platform; the staging folder and the state of a staged item have automated tests.
