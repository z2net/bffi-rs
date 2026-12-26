// SPDX-License-Identifier: MIT
pub const MODULE: bffi::ModuleDef = bffi::ModuleDef {
    name: "arithmetic",
    fns: &[bffi_meta_increment::FUNCTION],
    classes: &[],
    records: &[],
    enums: &[],
    errors: &[],
};

bffi::bffi_runtime_abi!(module = crate::MODULE);

#[bffi::bffi]
pub fn increment(value: u32) -> u32 {
    value.wrapping_add(1)
}
