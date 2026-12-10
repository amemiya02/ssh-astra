//! Which settings sections travel in a Backup and through a Sync target
//! (ADR 0003, "Settings portability"). The one table is
//! `settings-portability.json`; a section missing from it is local.

use std::collections::BTreeMap;
use std::sync::OnceLock;

use serde::Deserialize;
use serde_json::{Map, Value};

/// The section whose `rules` travel as `trigger` items, not as a setting.
pub const TRIGGERS_SECTION: &str = "triggers";
pub(crate) const TRIGGER_RULES: &str = "rules";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Scope {
    Portable,
    Local,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    scope: Scope,
    #[serde(default)]
    local_fields: Vec<String>,
}

/// The portability table.
#[derive(Debug)]
pub struct Portability(BTreeMap<String, Entry>);

impl Portability {
    /// The table compiled into this build.
    pub fn table() -> &'static Self {
        static TABLE: OnceLock<Portability> = OnceLock::new();
        TABLE.get_or_init(|| {
            Self(
                serde_json::from_str(include_str!("../settings-portability.json"))
                    .expect("settings-portability.json is valid"),
            )
        })
    }

    /// Every section the table names.
    pub fn sections(&self) -> impl Iterator<Item = &str> {
        self.0.keys().map(String::as_str)
    }

    pub fn scope(&self, section: &str) -> Scope {
        self.0
            .get(section)
            .map_or(Scope::Local, |entry| entry.scope)
    }

    pub fn is_portable(&self, section: &str) -> bool {
        self.scope(section) == Scope::Portable
    }

    /// A top-level field of a portable object section that travels as a
    /// `setting` item.
    pub fn is_portable_field(&self, section: &str, field: &str) -> bool {
        self.0.get(section).is_some_and(|entry| {
            entry.scope == Scope::Portable
                && !entry.local_fields.iter().any(|local| local == field)
                && !(section == TRIGGERS_SECTION && field == TRIGGER_RULES)
        })
    }

    /// The `setting` items of `sections` (the settings file's sections):
    /// `(item id, value)`, one per portable field of an object section
    /// (`terminal.fontSize`), one per portable section that is not an object
    /// (`homeLayout`).
    pub(crate) fn setting_items(&self, sections: &Map<String, Value>) -> Vec<(String, Value)> {
        let mut items = Vec::new();
        for (section, value) in sections {
            if !self.is_portable(section) {
                continue;
            }
            match value {
                Value::Object(fields) => items.extend(
                    fields
                        .iter()
                        .filter(|(field, _)| self.is_portable_field(section, field))
                        .map(|(field, value)| (format!("{section}.{field}"), value.clone())),
                ),
                other => items.push((section.clone(), other.clone())),
            }
        }
        items
    }

    /// The sections to write so that `sections` (the settings file's) hold
    /// exactly the portable values `settings` (item id → value) and
    /// `triggers`, with every local section and local field left as it is.
    /// Only sections whose value changes are returned.
    pub fn sections_to_write(
        &self,
        sections: &Map<String, Value>,
        settings: &BTreeMap<String, Value>,
        triggers: &[Value],
    ) -> Vec<(String, Value)> {
        let mut changed = Vec::new();
        for section in self.sections().filter(|s| self.is_portable(s)) {
            let current = sections.get(section);
            let prefix = format!("{section}.");
            let fields: Map<String, Value> = settings
                .iter()
                .filter_map(|(id, value)| {
                    id.strip_prefix(&prefix)
                        .filter(|field| self.is_portable_field(section, field))
                        .map(|field| (field.to_owned(), value.clone()))
                })
                .collect();
            let next = if let Some(whole) = settings.get(section) {
                match (whole, current) {
                    (Value::Object(incoming), _)
                        if current.is_some_and(Value::is_object)
                            || self
                                .0
                                .get(section)
                                .is_some_and(|e| !e.local_fields.is_empty()) =>
                    {
                        let mut object = match current {
                            Some(Value::Object(object)) => object.clone(),
                            _ => Map::new(),
                        };
                        object.retain(|field, _| !self.is_portable_field(section, field));
                        for (field, value) in incoming {
                            if self.is_portable_field(section, field) {
                                object.insert(field.clone(), value.clone());
                            }
                        }
                        if section == TRIGGERS_SECTION {
                            object.insert(TRIGGER_RULES.into(), Value::Array(triggers.to_vec()));
                        }
                        Some(Value::Object(object))
                    }
                    _ => Some(whole.clone()),
                }
            } else if current.is_some_and(Value::is_object)
                || !fields.is_empty()
                || (section == TRIGGERS_SECTION && !triggers.is_empty())
            {
                let mut object = match current {
                    Some(Value::Object(object)) => object.clone(),
                    _ => Map::new(),
                };
                object.retain(|field, _| !self.is_portable_field(section, field));
                object.extend(fields);
                if section == TRIGGERS_SECTION {
                    object.insert(TRIGGER_RULES.into(), Value::Array(triggers.to_vec()));
                }
                Some(Value::Object(object))
            } else {
                None
            };
            if let Some(next) = next.filter(|next| current != Some(next)) {
                changed.push((section.to_owned(), next));
            }
        }
        changed
    }
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use serde_json::json;

    use super::*;

    fn rust_files(dir: &Path, files: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                rust_files(&path, files);
            } else if path.extension().is_some_and(|e| e == "rs") {
                files.push(path);
            }
        }
    }

    /// Every settings section the Rust code names (`SECTION` constants in the
    /// core and the app crate) is in the table. The front end's sections are
    /// checked by `settings-portability.test.ts`.
    #[test]
    fn every_rust_settings_section_is_classified() {
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
        let mut files = Vec::new();
        rust_files(&manifest.join("src"), &mut files);
        rust_files(&manifest.join("../../src"), &mut files);
        let constant = regex::Regex::new(
            r#"const (?:SECTION|PREFERENCES|SESSION): &(?:'static )?str = "(\w+)""#,
        )
        .unwrap();
        let mut found = Vec::new();
        for file in files {
            let text = std::fs::read_to_string(&file).unwrap();
            found.extend(constant.captures_iter(&text).map(|c| c[1].to_owned()));
        }
        assert!(found.len() >= 8, "{found:?}");
        let table = Portability::table();
        for section in found {
            assert!(
                table.sections().any(|s| s == section),
                "{section} is missing from settings-portability.json"
            );
        }
    }

    #[test]
    fn local_fields_and_local_sections_never_become_settings_items() {
        let sections = json!({
            "terminal": { "fontSize": 14, "localShell": "zsh" },
            "homeLayout": "list",
            "layout": { "width": 3 },
            "unknownSection": 1,
            "triggers": { "rules": [] }
        });
        let items = Portability::table().setting_items(sections.as_object().unwrap());
        assert_eq!(
            items,
            [
                ("homeLayout".to_owned(), json!("list")),
                ("terminal.fontSize".to_owned(), json!(14)),
            ]
        );
    }

    #[test]
    fn writing_settings_keeps_local_fields_and_changes_only_what_differs() {
        let sections = json!({
            "terminal": { "fontSize": 14, "cursorStyle": "bar", "localShell": "zsh" },
            "homeLayout": "list",
            "general": { "language": "en" }
        });
        let settings: BTreeMap<String, Value> = [
            ("terminal.fontSize".to_owned(), json!(16)),
            ("homeLayout".to_owned(), json!("list")),
            ("general.language".to_owned(), json!("en")),
            ("notifications.sound".to_owned(), json!(false)),
        ]
        .into();
        let rules = [json!({ "id": "t" })];
        let written = Portability::table().sections_to_write(
            sections.as_object().unwrap(),
            &settings,
            &rules,
        );
        assert_eq!(
            written,
            [
                ("notifications".to_owned(), json!({ "sound": false })),
                (
                    "terminal".to_owned(),
                    json!({ "fontSize": 16, "localShell": "zsh" })
                ),
                ("triggers".to_owned(), json!({ "rules": [{ "id": "t" }] })),
            ]
        );
    }
}
