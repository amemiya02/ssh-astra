//! The global hotkey: one system-wide chord that shows or hides SSH Astra from any app.
//!
//! Unlike the in-app shortcut table it is one per machine, works while another app is in
//! front, and can be refused because the system or another program owns the chord. It is
//! registered here, from Rust, so the webview needs no `global-shortcut` permission: the
//! front end saves the `globalHotkey` settings section and reads back `{ shortcut, status }`.

use std::ffi::OsString;
use std::str::FromStr;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{
    Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutEvent, ShortcutState,
};

use crate::commands::settings::SettingsState;
use crate::error::{CommandError, CommandResult};
use crate::windows;

pub(crate) const SECTION: &str = "globalHotkey";

/// The recorded keys, as the shortcut editor writes them (`CapturedStroke` in `shortcuts.ts`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Chord {
    code: String,
    key: String,
    mods: Vec<String>,
}

/// What the Settings tab shows next to the recorded keys.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Status {
    /// No hotkey is set.
    #[default]
    Off,
    Active,
    /// The system or another program owns the chord.
    Taken,
    /// Wayland sessions give apps no system-wide key grabs.
    Wayland,
    /// No hotkey service here (no X display, the E2E build).
    Unavailable,
}

#[derive(Debug, PartialEq, Eq)]
enum Support {
    Available,
    Wayland,
    Unavailable,
}

/// Whether this session can grab a system-wide key. `var` reads the environment.
fn support(var: impl Fn(&str) -> Option<OsString>) -> Support {
    if cfg!(feature = "e2e") {
        return Support::Unavailable;
    }
    if !cfg!(target_os = "linux") {
        return Support::Available;
    }
    let set = |name: &str| var(name).is_some_and(|value| !value.is_empty());
    // An X11 grab under XWayland only fires while an X11 window has focus.
    if set("WAYLAND_DISPLAY")
        || var("XDG_SESSION_TYPE").is_some_and(|value| value.eq_ignore_ascii_case("wayland"))
    {
        return Support::Wayland;
    }
    if set("DISPLAY") {
        Support::Available
    } else {
        Support::Unavailable
    }
}

/// The plugin's shortcut for recorded keys: Ctrl, Alt or the system key is required, so a
/// hotkey never takes a key other apps type with.
fn shortcut(chord: &Chord) -> Option<Shortcut> {
    let mut mods = Modifiers::empty();
    for name in &chord.mods {
        let modifier = match name.as_str() {
            "ctrl" => Modifiers::CONTROL,
            "alt" => Modifiers::ALT,
            "shift" => Modifiers::SHIFT,
            "meta" => Modifiers::SUPER,
            _ => return None,
        };
        if mods.contains(modifier) {
            return None;
        }
        mods |= modifier;
    }
    if !mods.intersects(Modifiers::CONTROL | Modifiers::ALT | Modifiers::SUPER) {
        return None;
    }
    let code = Code::from_str(&chord.code).ok()?;
    let modifier_key = matches!(
        code,
        Code::ControlLeft
            | Code::ControlRight
            | Code::AltLeft
            | Code::AltRight
            | Code::ShiftLeft
            | Code::ShiftRight
            | Code::MetaLeft
            | Code::MetaRight
            | Code::Fn
            | Code::FnLock
            | Code::Unidentified
    );
    (!modifier_key).then(|| Shortcut::new(Some(mods), code))
}

/// The chord a section value names; `None` for no hotkey or one this build can't read.
fn chord_in(section: &Value) -> Option<Chord> {
    serde_json::from_value(section.get("shortcut")?.clone()).ok()
}

struct WindowView {
    label: String,
    focused: bool,
    /// Visible and not minimized.
    shown: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum Toggle {
    /// SSH Astra is in front: put these shown Windows away.
    Hide(Vec<String>),
    /// Bring back the Windows the hotkey put away, then the last focused Window on top.
    Show(Vec<String>),
}

/// The hotkey hides SSH Astra while one of its Windows has focus and shows it otherwise:
/// minimized, hidden, behind another app or on another desktop.
fn toggle(windows: &[WindowView], put_away: &[String]) -> Toggle {
    if windows.iter().any(|window| window.focused && window.shown) {
        return Toggle::Hide(
            windows
                .iter()
                .filter(|window| window.shown)
                .map(|window| window.label.clone())
                .collect(),
        );
    }
    Toggle::Show(
        put_away
            .iter()
            .filter(|label| {
                windows
                    .iter()
                    .any(|window| &window.label == *label && !window.shown)
            })
            .cloned()
            .collect(),
    )
}

#[derive(Default)]
pub(crate) struct GlobalHotkey {
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    chord: Option<Chord>,
    registered: Option<Shortcut>,
    status: Status,
    plugin: bool,
    /// Windows the last Hide put away.
    put_away: Vec<String>,
}

enum Refusal {
    Taken,
    Unsupported,
    Invalid,
}

impl From<Refusal> for CommandError {
    fn from(refusal: Refusal) -> Self {
        match refusal {
            Refusal::Taken => CommandError::global_hotkey_taken(),
            Refusal::Unsupported => CommandError::global_hotkey_unavailable(),
            Refusal::Invalid => CommandError::global_hotkey_invalid(),
        }
    }
}

/// Runs `f` on the main thread (macOS requires it for hotkeys) and waits for it; inline
/// when already there. Callers hold no lock the main thread could wait on.
fn on_main<T: Send + 'static>(
    app: &AppHandle,
    f: impl FnOnce(&AppHandle) -> T + Send + 'static,
) -> Option<T> {
    let (send, receive) = std::sync::mpsc::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = send.send(f(&handle));
    })
    .ok()?;
    receive.recv().ok()
}

fn support_here() -> Support {
    support(|name| std::env::var_os(name))
}

/// Registers the saved hotkey, if any. A refusal is only reported in Settings; it never
/// stops the app from starting.
pub(crate) fn start(app: &AppHandle) {
    app.manage(GlobalHotkey::default());
    let saved = app
        .state::<SettingsState>()
        .with(|store| Ok(store.sections().get(SECTION).and_then(chord_in)))
        .ok()
        .flatten();
    let state = app.state::<GlobalHotkey>();
    let mut inner = state.inner.lock().unwrap();
    inner.status = status_without(support_here());
    if let Some(chord) = saved {
        inner.chord = Some(chord.clone());
        match apply(app, &mut inner, Some(chord)) {
            Ok(()) => {}
            Err(Refusal::Taken) => {
                log::warn!("The global hotkey is taken by the system or another app");
                inner.status = Status::Taken;
            }
            Err(Refusal::Invalid) => inner.chord = None,
            Err(Refusal::Unsupported) => {}
        }
    }
}

fn status_without(support: Support) -> Status {
    match support {
        Support::Available => Status::Off,
        Support::Wayland => Status::Wayland,
        Support::Unavailable => Status::Unavailable,
    }
}

/// The section value Settings shows: the saved keys and whether they work.
pub(crate) fn status(app: &AppHandle) -> Value {
    let Some(state) = app.try_state::<GlobalHotkey>() else {
        return json!({ "shortcut": null, "status": Status::Unavailable });
    };
    let inner = state.inner.lock().unwrap();
    json!({ "shortcut": inner.chord, "status": inner.status })
}

/// Registers `chord` in place of the current hotkey, or only unregisters for `None`. A
/// refused chord leaves the current hotkey working.
fn apply(app: &AppHandle, inner: &mut Inner, chord: Option<Chord>) -> Result<(), Refusal> {
    let Some(chord) = chord else {
        if let Some(old) = inner.registered.take() {
            if let Err(error) = app.global_shortcut().unregister(old) {
                log::debug!("Could not unregister the global hotkey: {error}");
            }
        }
        inner.chord = None;
        inner.status = status_without(support_here());
        return Ok(());
    };
    let next = shortcut(&chord).ok_or(Refusal::Invalid)?;
    if support_here() != Support::Available {
        return Err(Refusal::Unsupported);
    }
    if inner.registered != Some(next) {
        if !inner.plugin {
            let plugin = tauri_plugin_global_shortcut::Builder::new()
                .with_handler(on_shortcut)
                .build();
            if let Err(error) = app.plugin(plugin) {
                log::warn!("Could not start the global hotkey service: {error}");
                return Err(Refusal::Unsupported);
            }
            inner.plugin = true;
        }
        if let Err(error) = app.global_shortcut().register(next) {
            log::debug!("Could not register the global hotkey: {error}");
            return Err(Refusal::Taken);
        }
        if let Some(old) = inner.registered.replace(next) {
            if let Err(error) = app.global_shortcut().unregister(old) {
                log::debug!("Could not unregister the previous global hotkey: {error}");
            }
        }
    }
    inner.chord = Some(chord);
    inner.status = Status::Active;
    Ok(())
}

/// `settings_set` for the section: registers first, then saves, so only keys that work are kept.
pub(crate) fn set(app: &AppHandle, value: &Value) -> CommandResult<Value> {
    let chord = match value.get("shortcut") {
        None | Some(Value::Null) => None,
        Some(_) => Some(chord_in(value).ok_or_else(CommandError::global_hotkey_invalid)?),
    };
    on_main(app, move |app| -> CommandResult<Value> {
        let state = app.state::<GlobalHotkey>();
        let mut inner = state.inner.lock().unwrap();
        let previous = inner
            .registered
            .is_some()
            .then(|| inner.chord.clone())
            .flatten();
        apply(app, &mut inner, chord.clone())?;
        let saved = app
            .state::<SettingsState>()
            .with(|store| Ok(store.set(SECTION, json!({ "shortcut": chord }))?));
        if let Err(error) = saved {
            let _ = apply(app, &mut inner, previous);
            return Err(error);
        }
        Ok(json!({ "shortcut": inner.chord, "status": inner.status }))
    })
    .ok_or_else(CommandError::global_hotkey_unavailable)?
}

fn on_shortcut(app: &AppHandle, _shortcut: &Shortcut, event: ShortcutEvent) {
    if event.state != ShortcutState::Pressed {
        return;
    }
    // X11 reports from its own thread; Windows are changed on the main one.
    let handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || toggle_windows(&handle)) {
        log::debug!("Could not handle the global hotkey: {error}");
    }
}

fn toggle_windows(app: &AppHandle) {
    let all = app.webview_windows();
    let views: Vec<WindowView> = all
        .iter()
        .map(|(label, window)| WindowView {
            label: label.clone(),
            focused: window.is_focused().unwrap_or(false),
            shown: window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false),
        })
        .collect();
    let state = app.state::<GlobalHotkey>();
    let put_away = std::mem::take(&mut state.inner.lock().unwrap().put_away);
    match toggle(&views, &put_away) {
        Toggle::Hide(labels) => {
            // macOS hides the app, which hands focus back to the app used before;
            // elsewhere the Windows minimize, so the taskbar can bring them back too.
            #[cfg(target_os = "macos")]
            if let Err(error) = app.hide() {
                log::debug!("Could not hide SSH Astra: {error}");
            }
            #[cfg(not(target_os = "macos"))]
            for label in &labels {
                if let Some(window) = all.get(label) {
                    if let Err(error) = window.minimize() {
                        log::debug!("Could not minimize a Window: {error}");
                    }
                }
            }
            state.inner.lock().unwrap().put_away = labels;
        }
        Toggle::Show(labels) => {
            let front = windows::active(app);
            for label in &labels {
                if front.as_ref().is_some_and(|window| window.label() == label) {
                    continue;
                }
                if let Some(window) = all.get(label) {
                    if let Err(error) = windows::present(window) {
                        log::debug!("Could not show a Window: {error}");
                    }
                }
            }
            windows::show_active(app);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chord(code: &str, mods: &[&str]) -> Chord {
        Chord {
            code: code.into(),
            key: String::new(),
            mods: mods.iter().map(|m| (*m).into()).collect(),
        }
    }

    #[cfg(not(feature = "e2e"))]
    fn env<'a>(vars: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<OsString> + 'a {
        move |name| {
            vars.iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| OsString::from(value))
        }
    }

    fn window(label: &str, focused: bool, shown: bool) -> WindowView {
        WindowView {
            label: label.into(),
            focused,
            shown,
        }
    }

    #[test]
    fn recorded_keys_become_the_plugin_shortcut() {
        assert_eq!(
            shortcut(&chord("Space", &["alt"])),
            Some(Shortcut::new(Some(Modifiers::ALT), Code::Space))
        );
        assert_eq!(
            shortcut(&chord("KeyT", &["ctrl", "shift", "meta"])),
            Some(Shortcut::new(
                Some(Modifiers::CONTROL | Modifiers::SHIFT | Modifiers::SUPER),
                Code::KeyT
            ))
        );
    }

    #[test]
    fn keys_other_apps_type_with_are_refused() {
        assert_eq!(shortcut(&chord("KeyT", &[])), None);
        assert_eq!(shortcut(&chord("KeyT", &["shift"])), None);
        assert_eq!(shortcut(&chord("F5", &[])), None);
        assert_eq!(shortcut(&chord("ShiftLeft", &["ctrl"])), None);
        assert_eq!(shortcut(&chord("NotAKey", &["ctrl"])), None);
        assert_eq!(shortcut(&chord("KeyT", &["ctrl", "ctrl"])), None);
        assert_eq!(shortcut(&chord("KeyT", &["hyper"])), None);
    }

    #[test]
    fn a_saved_section_names_its_chord() {
        let saved = json!({ "shortcut": { "code": "Space", "key": " ", "mods": ["alt"] } });
        assert_eq!(
            chord_in(&saved),
            Some(Chord {
                code: "Space".into(),
                key: " ".into(),
                mods: vec!["alt".into()]
            })
        );
        assert_eq!(chord_in(&json!({ "shortcut": null })), None);
        assert_eq!(chord_in(&json!({ "shortcut": "Alt+Space" })), None);
        assert_eq!(chord_in(&json!(null)), None);
    }

    #[test]
    #[cfg(all(target_os = "linux", not(feature = "e2e")))]
    fn linux_grabs_keys_only_in_an_x11_session() {
        assert_eq!(support(env(&[("DISPLAY", ":0")])), Support::Available);
        assert_eq!(
            support(env(&[("DISPLAY", ":0"), ("WAYLAND_DISPLAY", "wayland-0")])),
            Support::Wayland
        );
        assert_eq!(
            support(env(&[("DISPLAY", ":1"), ("XDG_SESSION_TYPE", "wayland")])),
            Support::Wayland
        );
        assert_eq!(
            support(env(&[("XDG_SESSION_TYPE", "x11")])),
            Support::Unavailable
        );
        assert_eq!(support(env(&[])), Support::Unavailable);
    }

    #[test]
    #[cfg(all(not(target_os = "linux"), not(feature = "e2e")))]
    fn other_systems_always_grab_keys() {
        assert_eq!(support(env(&[])), Support::Available);
        assert_eq!(
            support(env(&[("XDG_SESSION_TYPE", "wayland")])),
            Support::Available
        );
    }

    #[test]
    fn hides_every_shown_window_while_one_has_focus() {
        let windows = [
            window("main", true, true),
            window("window-1", false, true),
            window("window-2", false, false),
        ];
        assert_eq!(
            toggle(&windows, &[]),
            Toggle::Hide(vec!["main".into(), "window-1".into()])
        );
    }

    #[test]
    fn shows_the_windows_it_put_away_when_none_has_focus() {
        let windows = [
            window("main", false, false),
            window("window-1", false, false),
            window("window-2", false, true),
        ];
        let put_away = ["main".into(), "window-1".into(), "window-9".into()];
        assert_eq!(
            toggle(&windows, &put_away),
            Toggle::Show(vec!["main".into(), "window-1".into()])
        );
    }

    #[test]
    fn shows_a_window_behind_another_app_or_minimized_by_hand() {
        let windows = [
            window("main", false, true),
            window("window-1", false, false),
        ];
        assert_eq!(toggle(&windows, &[]), Toggle::Show(vec![]));
    }

    #[test]
    fn a_minimized_window_with_focus_is_shown_not_hidden() {
        let windows = [window("main", true, false)];
        assert_eq!(toggle(&windows, &[]), Toggle::Show(vec![]));
    }
}
