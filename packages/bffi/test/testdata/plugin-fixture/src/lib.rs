// SPDX-License-Identifier: MIT
use bffi::full::callbacks::{self, CallKind, Direction, Type};
use bffi::{bffi_export, bffi_module, full::contract::Descriptor};
use sha2::{Digest, Sha256};

fn digest(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

fn notify() -> Descriptor {
    callbacks::declaration(
        "notify",
        "notify",
        Direction::Js,
        CallKind::Fn,
        &[Type::I32],
        Type::I32,
    )
}

#[bffi_export]
pub fn increment(value: u32) -> u32 {
    value.wrapping_add(1)
}

bffi_module!(
    module = "arithmetic", id = "fixture.arithmetic", sha256 = digest,
    functions = [increment],
    callbacks = [js notify]
);
