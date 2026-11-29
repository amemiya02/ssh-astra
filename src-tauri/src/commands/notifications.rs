//! App-local desktop notifications, with native window activation on a click. A notification
//! that points at a tab brings back its Window and that tab.

use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::LazyLock;
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
use tauri::{AppHandle, Emitter, EventTarget};
use tauri::{Manager, WebviewWindow};

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
use tauri_plugin_notification::NotificationExt;

/// The `extra` keys of a notification that points at a tab: its Window's label and the tab id.
const TARGET_WINDOW: &str = "window";
const TARGET_TAB: &str = "tab";

/// The event a Window receives when a notification pointing at one of its tabs is clicked.
const OPEN_TAB: &str = "notification-open-tab";

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
pub fn listen(app: &AppHandle) -> tauri_plugin_notification::Result<()> {
    let app_handle = app.clone();
    app.notification().on_action(move |action| {
        if action.action_id() == "tap" {
            let extra = action
                .notification()
                .map(|notification| notification.extra());
            let (window, tab) = extra.map_or((None, None), |extra| target(extra));
            open_target(&app_handle, window, tab);
        }
    })
}

/// The Window label and tab id a notification was shown with, if it points at a tab.
fn target(extra: &HashMap<String, Value>) -> (Option<&str>, Option<&str>) {
    let read = |key| extra.get(key).and_then(Value::as_str);
    (read(TARGET_WINDOW), read(TARGET_TAB))
}

/// Brings the notification's Window (or else the active one) to the front and shows its tab.
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn open_target(app: &AppHandle, label: Option<&str>, tab: Option<&str>) {
    let target = label.and_then(|label| app.get_webview_window(label));
    let pointed = target.is_some();
    let Some(window) = target.or_else(|| crate::windows::active(app)) else {
        return;
    };
    if let Err(error) = window
        .show()
        .and_then(|()| window.unminimize())
        .and_then(|()| window.set_focus())
    {
        log::debug!("could not focus window after a notification click: {error}");
    }
    // The tab id means something only in the Window that showed it.
    if let (true, Some(tab)) = (pointed, tab) {
        if let Err(error) =
            window.emit_to(EventTarget::webview_window(window.label()), OPEN_TAB, tab)
        {
            log::debug!("could not show the tab of a clicked notification: {error}");
        }
    }
}

fn is_background(window: &WebviewWindow) -> bool {
    // When a native focus check fails, do not interrupt the user.
    matches!(window.is_focused(), Ok(false))
        && !window
            .app_handle()
            .webview_windows()
            .values()
            .any(|window| window.is_focused().unwrap_or(false))
}

#[tauri::command]
pub async fn notification_request_attention(window: WebviewWindow) {
    if cfg!(feature = "e2e") || !matches!(window.is_focused(), Ok(false)) {
        return;
    }
    if let Err(error) = window.request_user_attention(Some(tauri::UserAttentionType::Informational))
    {
        log::debug!("could not request Window attention: {error}");
    }
}

/// Shows a notification while every app Window is in the background. With a `tab`, a click
/// goes back to that tab of this Window; `while_focused` shows it even while a Window has
/// focus, for a tab the front end found hidden.
#[tauri::command]
pub async fn notification_show(
    window: WebviewWindow,
    title: String,
    body: String,
    tab: Option<String>,
    while_focused: Option<bool>,
) {
    if while_focused != Some(true) && !is_background(&window) {
        return;
    }
    show_notification(window, title, body, tab);
}

pub(super) fn show_in_background(window: WebviewWindow, title: String, body: String) {
    if is_background(&window) {
        show_notification(window, title, body, None);
    }
}

/// Shows a notification the user asked for, whether or not a Window has focus.
pub(super) fn show_now(window: WebviewWindow, title: String, body: String) {
    show_notification(window, title, body, None);
}

fn show_notification(window: WebviewWindow, title: String, body: String, tab: Option<String>) {
    // Never put notifications on a desktop running the automated E2E smoke tests.
    if cfg!(feature = "e2e") {
        return;
    }
    if let Err(error) = show(window, title, body, tab) {
        log::debug!("could not show desktop notification: {error}");
    }
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn show(
    window: WebviewWindow,
    title: String,
    body: String,
    tab: Option<String>,
) -> tauri_plugin_notification::Result<()> {
    // The freedesktop specification permits markup in the body. Keep Terminal
    // output and Host names as plain text when the notification server renders it.
    #[cfg(target_os = "linux")]
    let body = body
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    let mut builder = window
        .app_handle()
        .notification()
        .builder()
        .title(title)
        .body(body);
    if let Some(tab) = tab {
        builder = builder
            .extra(TARGET_WINDOW, window.label())
            .extra(TARGET_TAB, tab);
    }
    builder.show()
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
fn show(_: WebviewWindow, _: String, _: String, _: Option<String>) -> Result<(), &'static str> {
    Ok(())
}

/// The same locale identifiers and strings used by the Interface language setting.
#[derive(Clone, Copy, Default, Deserialize)]
pub(crate) enum NotificationLocale {
    #[default]
    #[serde(rename = "en")]
    English,
    #[serde(rename = "zh")]
    SimplifiedChinese,
    #[serde(rename = "zh-Hant")]
    TraditionalChinese,
}

impl NotificationLocale {
    pub(super) fn named(name: &str) -> Option<Self> {
        match name {
            "en" => Some(Self::English),
            "zh" => Some(Self::SimplifiedChinese),
            "zh-Hant" => Some(Self::TraditionalChinese),
            _ => None,
        }
    }

    /// The Interface language setting, or the system's language as the
    /// renderer reported it (`transfers_watch`).
    pub(crate) fn current(app: &tauri::AppHandle) -> Self {
        let system = app
            .try_state::<super::transfers::TransfersState>()
            .map(|transfers| transfers.system_locale())
            .unwrap_or_default();
        app.state::<super::settings::SettingsState>()
            .with(|store| {
                Ok(store
                    .sections()
                    .get("general")
                    .and_then(|value| value["language"].as_str())
                    .and_then(Self::named))
            })
            .ok()
            .flatten()
            .unwrap_or(system)
    }

    /// Every UI message in this locale (the bundled locale file).
    pub(crate) fn messages(self) -> &'static Value {
        static EN: LazyLock<Value> =
            LazyLock::new(|| locale(include_str!("../../../src/i18n/locales/en.json")));
        static ZH: LazyLock<Value> =
            LazyLock::new(|| locale(include_str!("../../../src/i18n/locales/zh.json")));
        static ZH_HANT: LazyLock<Value> =
            LazyLock::new(|| locale(include_str!("../../../src/i18n/locales/zh-Hant.json")));
        match self {
            Self::English => &EN,
            Self::SimplifiedChinese => &ZH,
            Self::TraditionalChinese => &ZH_HANT,
        }
    }

    pub(super) fn transfer_batch(
        self,
        completed: usize,
        failed: usize,
        cancelled: usize,
    ) -> (String, String) {
        let localized = &self.messages()["notifications"]["transfers"];
        let title = localized["title"]
            .as_str()
            .expect("transfer notification title");
        let body = localized["body"]
            .as_str()
            .expect("transfer notification body")
            .replace("{{completed}}", &completed.to_string())
            .replace("{{failed}}", &failed.to_string())
            .replace("{{cancelled}}", &cancelled.to_string());
        (title.to_owned(), body)
    }

    /// The notification of [`sshastra_core::files::AfterQueue::Notify`].
    pub(super) fn transfer_queue_done(self) -> (String, String) {
        let localized = &self.messages()["notifications"]["transferQueue"];
        let text = |key: &str| {
            localized[key]
                .as_str()
                .expect("transfer queue notification")
                .to_owned()
        };
        (text("title"), text("body"))
    }
}

fn locale(source: &str) -> Value {
    serde_json::from_str(source).expect("bundled UI messages are JSON")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_transfer_queue_notification_has_copy_in_every_language() {
        assert_eq!(
            NotificationLocale::English.transfer_queue_done(),
            (
                "Transfers finished".to_owned(),
                "Every transfer in the queue has finished.".to_owned()
            )
        );
        NotificationLocale::SimplifiedChinese.transfer_queue_done();
        NotificationLocale::TraditionalChinese.transfer_queue_done();
    }

    #[test]
    fn reads_the_tab_a_notification_points_at() {
        let extra: HashMap<String, Value> =
            serde_json::from_value(json!({ "window": "window-2", "tab": "work" })).unwrap();
        assert_eq!(target(&extra), (Some("window-2"), Some("work")));
        assert_eq!(target(&HashMap::new()), (None, None));
        let odd: HashMap<String, Value> =
            serde_json::from_value(json!({ "window": 3, "tab": null })).unwrap();
        assert_eq!(target(&odd), (None, None));
    }
}
