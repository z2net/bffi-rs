//! Legacy descriptor aggregation for the frozen v1 reference exports.

use bffi::{FunctionDef, ModuleDef};

/// The `#[bffi]` functions of this library, in declaration order.
pub const FUNCTIONS: &[FunctionDef] = &[
    crate::bffi_meta_add::FUNCTION,
    crate::bffi_meta_shout::FUNCTION,
    crate::bffi_meta_version::FUNCTION,
];

/// The full module definition.
pub const MODULE: ModuleDef = ModuleDef {
    name: "native",
    fns: FUNCTIONS,
    classes: &[],
    records: &[],
    enums: &[],
    errors: &[],
};
