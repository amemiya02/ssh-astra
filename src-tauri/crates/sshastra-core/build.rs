//! Embeds the Durable Terminal helpers (ADR 0004) when `pnpm helper:build`
//! has put them in the helper crate's `dist/` (or the directory named by
//! `SSHASTRA_TERMINAL_HELPER_DIR`). A build without them reports Durable
//! Terminal as not included.

use std::path::{Path, PathBuf};

const ARCHES: [&str; 2] = ["x86_64", "aarch64"];

fn main() {
    println!("cargo::rerun-if-env-changed=SSHASTRA_TERMINAL_HELPER_DIR");
    let manifest = PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").unwrap());
    let dist = std::env::var_os("SSHASTRA_TERMINAL_HELPER_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| manifest.join("../sshastra-terminal-helper/dist"));
    println!("cargo::rerun-if-changed={}", dist.display());

    let mut generated = String::new();
    for arch in ARCHES {
        let file = dist.join(format!("sshastra-terminal-{arch}"));
        println!("cargo::rerun-if-changed={}", file.display());
        let constant = arch.to_uppercase();
        let value = match file.canonicalize() {
            Ok(path) if path.is_file() => {
                format!("Some(include_bytes!({:?}))", path.display().to_string())
            }
            _ => "None".to_owned(),
        };
        generated.push_str(&format!(
            "pub(super) const {constant}: Option<&[u8]> = {value};\n"
        ));
    }
    let out = PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    write_if_changed(&out.join("terminal_helpers.rs"), &generated);
}

fn write_if_changed(path: &Path, text: &str) {
    if std::fs::read_to_string(path).ok().as_deref() != Some(text) {
        std::fs::write(path, text).unwrap();
    }
}
