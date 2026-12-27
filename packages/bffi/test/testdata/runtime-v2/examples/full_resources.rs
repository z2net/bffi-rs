// The cdylib and the Rust ABI fixture use the same author declarations.
#[path = "../tests/support/full_resources.rs"]
mod fixture;

include!("accounting.inc");
