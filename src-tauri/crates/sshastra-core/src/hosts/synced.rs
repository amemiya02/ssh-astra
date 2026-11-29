//! Hosts and Groups from a Backup or the Sync target (ADR 0003): read at the
//! version they were written with, and replacing the whole list while each
//! Host keeps this computer's local fields.

use std::collections::HashSet;

use serde_json::{json, Value};

use super::{chain, migrate, Group, Host, HostStore, HostStoreError, InTerminalDownloads, Library};
use crate::agent::AgentPermission;

/// Groups and Hosts as a document of `version` holds them (the HostStore
/// schema of that version), read through the store's own migration.
pub(crate) fn decode_synced(
    version: u32,
    groups: Vec<Value>,
    hosts: Vec<Value>,
) -> Result<(Vec<Group>, Vec<Host>), HostStoreError> {
    let text = json!({ "version": version, "groups": groups, "hosts": hosts }).to_string();
    let library = migrate(&text)?;
    Ok((library.groups, library.hosts))
}

impl HostStore {
    /// Replaces every Group and Host with `groups` and `hosts` (siblings in
    /// list order) and saves once. A Host already saved here keeps its local
    /// fields (Agent access, OpenSSH config link, startup connection, the kept
    /// In-terminal download answer); a new one starts with their defaults.
    /// Nothing changes if a reference is missing or the Groups or Jump hosts
    /// form a loop.
    pub fn replace_synced(
        &mut self,
        groups: Vec<Group>,
        mut hosts: Vec<Host>,
    ) -> Result<(), HostStoreError> {
        for host in &mut hosts {
            match self.get(&host.id) {
                Some(local) => {
                    host.agent_access = local.agent_access;
                    host.open_ssh_source = local.open_ssh_source.clone();
                    host.open_on_startup = local.open_on_startup;
                    host.in_terminal_downloads = local.in_terminal_downloads;
                }
                None => {
                    host.agent_access = AgentPermission::Off;
                    host.open_ssh_source = None;
                    host.open_on_startup = false;
                    host.in_terminal_downloads = InTerminalDownloads::Ask;
                }
            }
        }
        let mut groups = groups;
        // A Group default naming a Host that is gone (deleted elsewhere) is dropped.
        for group in &mut groups {
            if let Some(jump) = &group.defaults.jump_host {
                if !hosts.iter().any(|host| &host.id == jump) {
                    group.defaults.jump_host = None;
                }
            }
        }
        let library = Library { groups, hosts };
        validate(&library)?;
        self.save(library)
    }
}

fn validate(library: &Library) -> Result<(), HostStoreError> {
    let mut group_ids = HashSet::new();
    if let Some(group) = library.groups.iter().find(|g| !group_ids.insert(&g.id)) {
        return Err(HostStoreError::Corrupt(format!(
            "duplicate Group {}",
            group.id
        )));
    }
    for group in &library.groups {
        library.check_group(group.parent_id.as_ref())?;
        if library.ancestors_and_self(&group.id).count() > library.groups.len() {
            return Err(HostStoreError::Corrupt("the groups form a loop".into()));
        }
    }
    let mut host_ids = HashSet::new();
    if let Some(host) = library.hosts.iter().find(|h| !host_ids.insert(&h.id)) {
        return Err(HostStoreError::DuplicateId(host.id.clone()));
    }
    for host in &library.hosts {
        library.check_group(host.group_id.as_ref())?;
        chain(library, &host.id)?;
    }
    Ok(())
}
