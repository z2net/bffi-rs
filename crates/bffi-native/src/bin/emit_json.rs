//! Write the canonical full-1 descriptor from the same aggregation as
//! the cdylib probe. The pipeline can supply its own output path.

use std::path::{Path, PathBuf};

fn main() {
    let path = std::env::args_os().nth(1).map_or_else(
        || Path::new(env!("CARGO_MANIFEST_DIR")).join(".bffi/full.api.json"),
        PathBuf::from,
    );
    if let Err(error) = bffi_native::full_module_def::emit(&path) {
        eprintln!("emit-json: {error}");
        std::process::exit(1);
    }
    println!("written {}", path.display());
}
