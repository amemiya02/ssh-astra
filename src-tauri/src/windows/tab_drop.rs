//! Where a tab dragged out of its Window lands: on another open Window, or on the desktop,
//! where a new Window opens under the pointer.
use serde::{Deserialize, Serialize};
use tauri::{LogicalSize, Manager, PhysicalPosition, WebviewWindow};

use super::Windows;

/// A rectangle in desktop (physical) pixels.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    fn contains(&self, (x, y): (f64, f64)) -> bool {
        x >= self.x && y >= self.y && x < self.x + self.width && y < self.y + self.height
    }
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum DropTarget {
    /// Still over its own Window (e.g. its title bar): nothing moves.
    Inside,
    /// Over another open Window, which takes the tab.
    Window {
        label: String,
    },
    Desktop,
}

/// The pointer and where the drag started, in the source Window's client (logical) coordinates.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TabDrop {
    x: f64,
    y: f64,
    grab_x: f64,
    grab_y: f64,
}

impl TabDrop {
    fn finite(&self) -> bool {
        [self.x, self.y, self.grab_x, self.grab_y]
            .iter()
            .all(|value| value.is_finite())
    }
}

/// The source Window first, then the others in any order (their stacking is unknown).
pub(super) fn classify<'a>(
    point: (f64, f64),
    source: Option<Rect>,
    others: impl IntoIterator<Item = (&'a str, Rect)>,
) -> DropTarget {
    if source.is_some_and(|rect| rect.contains(point)) {
        return DropTarget::Inside;
    }
    others
        .into_iter()
        .find(|(_, rect)| rect.contains(point))
        .map_or(DropTarget::Desktop, |(label, _)| DropTarget::Window {
            label: label.into(),
        })
}

/// The new Window's outer top-left: placed as though the old Window had been dragged by the tab
/// (`grab` is the pointer's offset in the client area, `frame` the client area's offset in the
/// window), kept on the work area of the monitor under the pointer where it fits.
pub(super) fn new_window_origin(
    drop: (f64, f64),
    grab: (f64, f64),
    frame: (f64, f64),
    outer_size: (f64, f64),
    work_area: Option<Rect>,
) -> (f64, f64) {
    let x = drop.0 - grab.0 - frame.0;
    let y = drop.1 - grab.1 - frame.1;
    let Some(area) = work_area else {
        return (x, y);
    };
    let fit =
        |value: f64, start: f64, room: f64, size: f64| value.min(start + room - size).max(start);
    (
        fit(x, area.x, area.width, outer_size.0),
        fit(y, area.y, area.height, outer_size.1),
    )
}

fn outer_rect(window: &WebviewWindow) -> Option<Rect> {
    let position = window.outer_position().ok()?;
    let size = window.outer_size().ok()?;
    Some(Rect {
        x: position.x.into(),
        y: position.y.into(),
        width: size.width.into(),
        height: size.height.into(),
    })
}

/// The drop point on the desktop, from the source Window's client area. `None` where the
/// platform does not tell window positions (Wayland).
fn desktop_point(window: &WebviewWindow, x: f64, y: f64) -> Option<(f64, f64)> {
    let scale = window.scale_factor().ok()?;
    let inner = window.inner_position().ok()?;
    Some((
        f64::from(inner.x) + x * scale,
        f64::from(inner.y) + y * scale,
    ))
}

#[tauri::command]
pub(crate) fn window_tab_drop_target(window: WebviewWindow, x: f64, y: f64) -> DropTarget {
    if !x.is_finite() || !y.is_finite() {
        return DropTarget::Inside;
    }
    let Some(point) = desktop_point(&window, x, y) else {
        return DropTarget::Desktop;
    };
    let app = window.app_handle();
    let windows = app.state::<Windows>();
    let labels: Vec<String> = {
        let closing = windows.closing.lock().unwrap();
        windows
            .resources
            .lock()
            .unwrap()
            .keys()
            .filter(|label| label.as_str() != window.label() && !closing.contains(*label))
            .cloned()
            .collect()
    };
    let others: Vec<(String, Rect)> = labels
        .into_iter()
        .filter_map(|label| {
            let other = app.get_webview_window(&label)?;
            let shown =
                other.is_visible().unwrap_or(false) && !other.is_minimized().unwrap_or(true);
            Some((label, outer_rect(&other).filter(|_| shown)?))
        })
        .collect();
    classify(
        point,
        outer_rect(&window),
        others.iter().map(|(label, rect)| (label.as_str(), *rect)),
    )
}

/// Where a Window opened by a drop goes and how big it is (the source Window's size).
pub(super) struct Placement {
    pub position: PhysicalPosition<i32>,
    pub size: LogicalSize<f64>,
}

pub(super) fn placement(source: &WebviewWindow, drop: TabDrop) -> Option<Placement> {
    if !drop.finite() {
        return None;
    }
    let scale = source.scale_factor().ok()?;
    let point = desktop_point(source, drop.x, drop.y)?;
    let inner = source.inner_position().ok()?;
    let outer = source.outer_position().ok()?;
    let inner_size = source.inner_size().ok()?;
    let outer_size = source.outer_size().ok()?;
    let work_area = source
        .monitor_from_point(point.0, point.1)
        .ok()
        .flatten()
        .map(|monitor| {
            let area = monitor.work_area();
            Rect {
                x: area.position.x.into(),
                y: area.position.y.into(),
                width: area.size.width.into(),
                height: area.size.height.into(),
            }
        });
    let (x, y) = new_window_origin(
        point,
        (drop.grab_x * scale, drop.grab_y * scale),
        (f64::from(inner.x - outer.x), f64::from(inner.y - outer.y)),
        (outer_size.width.into(), outer_size.height.into()),
        work_area,
    );
    Some(Placement {
        position: PhysicalPosition::new(x.round() as i32, y.round() as i32),
        size: inner_size.to_logical(scale),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SOURCE: Rect = Rect {
        x: 100.0,
        y: 100.0,
        width: 800.0,
        height: 600.0,
    };
    const OTHER: Rect = Rect {
        x: 1000.0,
        y: 100.0,
        width: 800.0,
        height: 600.0,
    };

    #[test]
    fn a_drop_over_another_window_goes_into_it() {
        assert_eq!(
            classify((1200.0, 300.0), Some(SOURCE), [("window-2", OTHER)]),
            DropTarget::Window {
                label: "window-2".into()
            }
        );
    }

    #[test]
    fn a_drop_on_the_desktop_opens_a_window_and_one_on_its_own_frame_does_nothing() {
        assert_eq!(
            classify((950.0, 300.0), Some(SOURCE), [("window-2", OTHER)]),
            DropTarget::Desktop
        );
        // The title bar is outside the client area but still the source Window.
        assert_eq!(
            classify((300.0, 110.0), Some(SOURCE), [("window-2", OTHER)]),
            DropTarget::Inside
        );
        // Overlapping its own Window, the source wins over one behind it.
        assert_eq!(
            classify(
                (850.0, 300.0),
                Some(SOURCE),
                [("window-2", Rect { x: 800.0, ..OTHER })]
            ),
            DropTarget::Inside
        );
    }

    #[test]
    fn the_new_window_appears_as_though_dragged_by_the_tab() {
        // Grabbed 300 px in and 20 px down the client area, under a 28 px title bar.
        assert_eq!(
            new_window_origin(
                (1500.0, 500.0),
                (300.0, 20.0),
                (0.0, 28.0),
                (800.0, 628.0),
                None
            ),
            (1200.0, 452.0)
        );
    }

    #[test]
    fn the_new_window_stays_on_the_monitor_under_the_pointer() {
        let area = Rect {
            x: 0.0,
            y: 25.0,
            width: 1440.0,
            height: 875.0,
        };
        assert_eq!(
            new_window_origin(
                (1430.0, 890.0),
                (100.0, 10.0),
                (0.0, 0.0),
                (800.0, 600.0),
                Some(area)
            ),
            (640.0, 300.0)
        );
        assert_eq!(
            new_window_origin(
                (10.0, 30.0),
                (100.0, 10.0),
                (0.0, 0.0),
                (800.0, 600.0),
                Some(area)
            ),
            (0.0, 25.0)
        );
        // Larger than the work area: its top-left corner stays on screen.
        assert_eq!(
            new_window_origin(
                (700.0, 400.0),
                (100.0, 10.0),
                (0.0, 0.0),
                (2000.0, 1000.0),
                Some(area)
            ),
            (0.0, 25.0)
        );
    }
}
