// SPDX-License-Identifier: MIT
fn main() -> Result<(), Box<dyn std::error::Error>> {
    bffi::build::loader_json::write_to_file(
        &msrv_consumer::MODULE,
        std::path::Path::new("module.json"),
    )?;
    Ok(())
}
