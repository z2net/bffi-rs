// SPDX-License-Identifier: MIT
fn main() {
    let path = std::path::PathBuf::from(std::env::args_os().nth(1).unwrap());
    arithmetic::module_def::emit(&path).unwrap();
    // Count executions independently of Cargo's compilation cache.
    std::fs::write(path.with_extension("count"), "").unwrap();
}
