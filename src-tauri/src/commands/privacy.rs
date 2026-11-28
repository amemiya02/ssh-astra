//! Privacy mode's salt for this run.

use std::collections::hash_map::RandomState;
use std::hash::BuildHasher;
use std::sync::OnceLock;

/// A random salt made once per run and shared by every Window, so privacy mode shows the
/// same stand-in for an address in all of them. Kept in memory only, never saved.
#[tauri::command]
pub fn privacy_salt() -> String {
    static SALT: OnceLock<String> = OnceLock::new();
    SALT.get_or_init(|| {
        let random = RandomState::new();
        format!("{:016x}{:016x}", random.hash_one(0u8), random.hash_one(1u8))
    })
    .clone()
}

#[cfg(test)]
mod tests {
    use super::privacy_salt;

    #[test]
    fn the_salt_stays_the_same_for_the_whole_run() {
        let salt = privacy_salt();
        assert_eq!(salt.len(), 32);
        assert_eq!(privacy_salt(), salt);
    }
}
