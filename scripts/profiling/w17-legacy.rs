// SPDX-License-Identifier: MIT
// The matched §9.1 getter and bigint bodies compiled outside the frozen checkout.
bffi::bffi_runtime_abi!(module = crate::MODULE);

#[bffi::bffi_class(tag = 0x0160)]
pub struct Scalar {
    pub count: u32,
}

#[bffi::bffi_impl]
impl Scalar {
    #[bffi::bffi_constructor]
    pub fn new(count: u32) -> Self {
        Self { count }
    }
}

#[bffi::bffi]
pub fn echo_bigint(input: u64) -> u64 {
    input
}

pub const MODULE: bffi::ModuleDef = bffi::ModuleDef {
    name: "profile_fixture",
    fns: &[bffi_meta_echo_bigint::FUNCTION],
    classes: &[bffi_meta_scalar_impl::CLASS],
    records: &[],
    enums: &[],
    errors: &[],
};
