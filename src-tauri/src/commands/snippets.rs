//! IPC for the saved Snippet library.

use sshastra_core::util::MutexExt;
use std::path::PathBuf;
use std::sync::Mutex;

use sshastra_core::snippets::{
    Snippet, SnippetDraft, SnippetId, SnippetImportReport, SnippetStore,
};
use tauri::ipc::Channel;
use tauri::{State, WebviewWindow};

use super::sync::SyncTouch;
use super::watch::Watcher;
use crate::error::{CommandError, CommandResult};

/// Keep the startup error so a damaged library is left untouched.
pub struct SnippetsState {
    store: Mutex<Result<SnippetStore, CommandError>>,
    changes: Watcher<Vec<Snippet>>,
    sync: SyncTouch,
}

impl SnippetsState {
    pub fn new(store: Result<SnippetStore, CommandError>, sync: SyncTouch) -> Self {
        Self {
            store: Mutex::new(store),
            changes: Watcher::default(),
            sync,
        }
    }

    pub(super) fn with<T>(
        &self,
        f: impl FnOnce(&mut SnippetStore) -> CommandResult<T>,
    ) -> CommandResult<T> {
        let mut guard = self.store.lock_or_recover();
        match guard.as_mut() {
            Ok(store) => f(store),
            Err(error) => Err(error.clone()),
        }
    }

    /// Runs a change and sends the saved list to every Window.
    pub(super) fn edit<T>(
        &self,
        f: impl FnOnce(&mut SnippetStore) -> CommandResult<T>,
    ) -> CommandResult<T> {
        self.with(|store| {
            let generation = store.generation();
            let result = f(store)?;
            if store.generation() != generation {
                self.changes.send(store.list().to_vec());
                self.sync.touch();
            }
            Ok(result)
        })
    }

    pub(crate) fn unwatch(&self, label: &str) {
        self.changes.unsubscribe(label);
    }
}

/// Returns the saved list and streams every later change to this Window.
#[tauri::command]
pub fn snippets_watch(
    window: WebviewWindow,
    snippets: State<'_, SnippetsState>,
    on_change: Channel<Vec<Snippet>>,
) -> CommandResult<Vec<Snippet>> {
    snippets.with(|store| {
        Ok(snippets
            .changes
            .subscribe(window.label(), on_change, || store.list().to_vec()))
    })
}

#[tauri::command]
pub fn snippets_list(snippets: State<'_, SnippetsState>) -> CommandResult<Vec<Snippet>> {
    snippets.with(|store| Ok(store.list().to_vec()))
}

#[tauri::command]
pub fn snippet_save(
    snippets: State<'_, SnippetsState>,
    id: Option<SnippetId>,
    draft: SnippetDraft,
) -> CommandResult<Snippet> {
    snippets.edit(|store| Ok(store.upsert(id, draft)?))
}

#[tauri::command]
pub fn snippet_delete(snippets: State<'_, SnippetsState>, id: SnippetId) -> CommandResult<()> {
    snippets.edit(|store| Ok(store.delete(&id)?))
}

#[tauri::command]
pub fn snippets_export(snippets: State<'_, SnippetsState>, path: PathBuf) -> CommandResult<()> {
    snippets.with(|store| Ok(store.export_to(&path)?))
}

#[tauri::command]
pub fn snippets_import(
    snippets: State<'_, SnippetsState>,
    path: PathBuf,
) -> CommandResult<SnippetImportReport> {
    snippets.edit(|store| Ok(store.import_from(&path)?))
}
