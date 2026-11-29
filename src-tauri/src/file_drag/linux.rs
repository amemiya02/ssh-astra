//! A staged drag out on Linux (ADR 0008): a GTK drag from the Window offering
//! the staged files as a `text/uri-list`, which file managers copy on X11
//! and Wayland alike.

use std::cell::RefCell;
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::Arc;

use gtk::glib::{self, SignalHandlerId};
use gtk::prelude::{ObjectExt, SeatExt, WidgetExt};
use gtk::{gdk, TargetList};
use sshastra_core::files::FsError;
use tauri::WebviewWindow;

use super::Report;

/// Starts the drag while the press over `window` is still held (GTK takes
/// the seat's last press); reports `Ok(false)` without a drag when it is
/// not, and whether a target took a copy once the drag ends.
pub(super) fn start_files(
    window: WebviewWindow,
    paths: Vec<PathBuf>,
    report: Arc<Report>,
) -> tauri::Result<()> {
    let owner = window.clone();
    window.run_on_main_thread(move || {
        if let Err(error) = run(&owner, paths, report.clone()) {
            report.finish(Err(error));
        }
    })
}

fn run(window: &WebviewWindow, paths: Vec<PathBuf>, report: Arc<Report>) -> Result<(), FsError> {
    let gtk_window = window
        .gtk_window()
        .map_err(|error| FsError::Io(error.to_string()))?;
    let held = gtk_window
        .display()
        .default_seat()
        .and_then(|seat| seat.pointer())
        .and_then(|pointer| gtk_window.window().map(|surface| (pointer, surface)))
        .is_some_and(|(pointer, surface)| {
            let (_, _, _, mask) = surface.device_position(&pointer);
            mask.contains(gdk::ModifierType::BUTTON1_MASK)
        });
    if !held {
        report.finish(Ok(false));
        return Ok(());
    }
    let uris = paths
        .iter()
        .map(|path| glib::filename_to_uri(path, None).map(|uri| uri.to_string()))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| FsError::Io(error.to_string()))?;

    let handlers: Rc<RefCell<Vec<SignalHandlerId>>> = Rc::default();
    let failed = Rc::new(std::cell::Cell::new(false));
    handlers
        .borrow_mut()
        .push(gtk_window.connect_drag_data_get(move |_, _, data, _, _| {
            let uris: Vec<&str> = uris.iter().map(String::as_str).collect();
            data.set_uris(&uris);
        }));
    handlers.borrow_mut().push(gtk_window.connect_drag_failed({
        let failed = failed.clone();
        move |_, _, _| {
            failed.set(true);
            glib::Propagation::Proceed
        }
    }));
    handlers.borrow_mut().push(gtk_window.connect_drag_end({
        let handlers = handlers.clone();
        let report = report.clone();
        move |widget, _| {
            // `drag-failed` comes before `drag-end` for a cancelled or refused drop.
            report.finish(Ok(!failed.get()));
            let widget = widget.clone();
            let handlers = handlers.clone();
            // A handler cannot disconnect itself while it runs.
            glib::idle_add_local_once(move || {
                for handler in handlers.borrow_mut().drain(..) {
                    widget.disconnect(handler);
                }
            });
        }
    }));

    let targets = TargetList::new(&[]);
    targets.add_uri_targets(0);
    let started =
        gtk_window.drag_begin_with_coordinates(&targets, gdk::DragAction::COPY, 1, None, -1, -1);
    if started.is_none() {
        for handler in handlers.borrow_mut().drain(..) {
            gtk_window.disconnect(handler);
        }
        return Err(FsError::Io("GTK could not start the file drag".into()));
    }
    Ok(())
}
