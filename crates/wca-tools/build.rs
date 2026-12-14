//! Stamp the binary with the checkout it was built from.
//!
//! `wca-tools --version` reports this as `build`. A tarball without `.git` (or a build host without
//! git) still builds: the label is then the literal `dev`, never an empty string or a failure.

use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    // A fresh build is normal here, but watching HEAD keeps an incremental rebuild honest when the
    // checkout moves. Both paths are optional; cargo ignores a path that does not exist.
    println!("cargo:rerun-if-changed=../../.git/HEAD");
    println!("cargo:rerun-if-changed=../../.git/index");

    let build = Command::new("git")
        .args(["rev-parse", "--short", "HEAD"])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "dev".to_string());

    println!("cargo:rustc-env=WCA_TOOLS_BUILD={build}");
}
