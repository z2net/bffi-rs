// SPDX-License-Identifier: MIT
use std::{env, process::Command};

fn main() {
    // Record the compiler used for the fixture, even when profiling on another host.
    println!("cargo:rerun-if-changed=Cargo.lock");
    let compiler = Command::new(env::var_os("RUSTC").expect("Cargo sets RUSTC"))
        .arg("--version")
        .output()
        .expect("rustc --version");
    assert!(compiler.status.success());
    let version = String::from_utf8(compiler.stdout).expect("rustc version");
    let lock = include_str!("Cargo.lock");
    let bffi = lock
        .lines()
        .skip_while(|line| *line != "name = \"bffi\"")
        .nth(1)
        .and_then(|line| line.strip_prefix("version = \""))
        .and_then(|v| v.strip_suffix('"'))
        .expect("locked bffi version");
    println!("cargo:rustc-env=PROFILE_BUILD={}|{bffi}", version.trim());
}
