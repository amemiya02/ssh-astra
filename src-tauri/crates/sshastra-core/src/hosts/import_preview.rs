//! Importing in two steps: [`HostStore::preview_import`] shows what a parsed
//! source offers, then [`HostStore::import_chosen`] saves only the checked
//! entries (plus the Jump hosts they need), with the user's answer for names
//! already taken. Nothing is saved before the second step.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use super::{open_ssh, Library};
use crate::host_import::{ConfigHost, ImportIssue, ParsedConfig};

/// What happens to a Host that is new here but whose name a Host here
/// already has (an import, or a Backup restored with Merge).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NameClash {
    /// Leave it out; references to it use the Host here.
    #[default]
    Skip,
    /// Add it under a free name (`web (2)`).
    Rename,
}

/// The first `name (2)`, `name (3)`, ... that `taken` does not hold.
pub fn numbered_name(name: &str, taken: impl Fn(&str) -> bool) -> String {
    (2..)
        .map(|n| format!("{name} ({n})"))
        .find(|candidate| !taken(candidate))
        .expect("some numbered name is free")
}

/// How an entry of the source relates to the Hosts saved here.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CandidateStatus {
    New,
    /// A saved Host has this name: skipped or renamed as the user chooses.
    NameTaken,
    /// An earlier entry of the source has this name: never imported.
    Duplicate,
    /// Already imported from this OpenSSH config: never imported again.
    Linked,
}

/// One Host the source offers, as the preview lists it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportCandidate {
    /// Its index in the source, as [`ImportChoices::selected`] names it.
    pub index: usize,
    pub name: String,
    pub address: String,
    pub port: u16,
    pub user: String,
    pub group_path: Vec<String>,
    pub identity_file: Option<PathBuf>,
    pub jump_host: Option<String>,
    /// The entry of this source that is its Jump host, if any.
    pub jump_index: Option<usize>,
    pub proxy_command: Option<String>,
    pub forwards: usize,
    pub status: CandidateStatus,
    /// What of this Host could not be imported.
    pub issues: Vec<ImportIssue>,
}

/// What an import source offers, before anything is saved.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
    pub hosts: Vec<ImportCandidate>,
    /// Issues about no listed Host: entries left out, unreadable files and
    /// directives.
    pub issues: Vec<ImportIssue>,
}

/// The user's answers to a preview.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportChoices {
    /// Indices of the checked entries.
    pub selected: BTreeSet<usize>,
    pub clash: NameClash,
}

impl ImportChoices {
    /// Every entry of `parsed`, skipping names already taken: the import
    /// without a preview.
    pub fn all(parsed: &ParsedConfig) -> Self {
        Self {
            selected: (0..parsed.hosts.len()).collect(),
            clash: NameClash::Skip,
        }
    }
}

/// Each entry's status and Jump host entry, against the saved Hosts.
pub(super) struct Plan {
    pub status: Vec<CandidateStatus>,
    pub jump_index: Vec<Option<usize>>,
}

impl Plan {
    pub fn new(library: &Library, hosts: &[ConfigHost], open_ssh: bool) -> Self {
        // An OpenSSH alias is case-insensitive; other sources' names are not.
        let key = |name: &str| {
            if open_ssh {
                name.to_ascii_lowercase()
            } else {
                name.to_owned()
            }
        };
        let saved: HashSet<&str> = library.hosts.iter().map(|h| h.name.as_str()).collect();
        let linked = open_ssh.then(|| open_ssh::source_ids(&library.hosts));
        let mut first: HashMap<String, usize> = HashMap::new();
        let status = hosts
            .iter()
            .enumerate()
            .map(|(index, entry)| {
                let duplicate = first.entry(key(&entry.name)).or_insert(index) != &index;
                if linked
                    .as_ref()
                    .is_some_and(|ids| ids.contains_key(&entry.name.to_ascii_lowercase()))
                {
                    CandidateStatus::Linked
                } else if duplicate {
                    CandidateStatus::Duplicate
                } else if saved.contains(entry.name.as_str()) {
                    CandidateStatus::NameTaken
                } else {
                    CandidateStatus::New
                }
            })
            .collect();
        let jump_index = hosts
            .iter()
            .map(|entry| first.get(&key(entry.jump_host.as_deref()?)).copied())
            .collect();
        Self { status, jump_index }
    }

    /// The entries an import saves: the checked ones that can be, and the
    /// Jump hosts of this source they need that nothing here stands in for.
    pub fn included(&self, choices: &ImportChoices) -> BTreeSet<usize> {
        let importable = |index: usize| match self.status[index] {
            CandidateStatus::New => true,
            CandidateStatus::NameTaken => choices.clash == NameClash::Rename,
            CandidateStatus::Duplicate | CandidateStatus::Linked => false,
        };
        let mut included: BTreeSet<usize> = choices
            .selected
            .iter()
            .copied()
            .filter(|&index| index < self.status.len() && importable(index))
            .collect();
        let mut pending: Vec<usize> = included.iter().copied().collect();
        while let Some(index) = pending.pop() {
            let Some(jump) = self.jump_index[index] else {
                continue;
            };
            if self.status[jump] == CandidateStatus::New && included.insert(jump) {
                pending.push(jump);
            }
        }
        included
    }
}

pub(super) fn preview(library: &Library, parsed: &ParsedConfig, open_ssh: bool) -> ImportPreview {
    let plan = Plan::new(library, &parsed.hosts, open_ssh);
    let mut preview = ImportPreview {
        hosts: parsed
            .hosts
            .iter()
            .enumerate()
            .map(|(index, entry)| ImportCandidate {
                index,
                name: entry.name.clone(),
                address: entry.address.clone(),
                port: entry.port,
                user: entry.user.clone(),
                group_path: entry.group_path.clone(),
                identity_file: entry.identity_file.clone(),
                jump_host: entry.jump_host.clone(),
                jump_index: plan.jump_index[index],
                proxy_command: entry.proxy_command.clone(),
                forwards: entry.forwards.len(),
                status: plan.status[index],
                issues: Vec::new(),
            })
            .collect(),
        issues: Vec::new(),
    };
    for (issue, host) in parsed.issues.iter().zip(parsed.issue_hosts()) {
        match host.and_then(|host| preview.hosts.get_mut(host)) {
            Some(candidate) => candidate.issues.push(issue.clone()),
            None => preview.issues.push(issue.clone()),
        }
    }
    preview
}
