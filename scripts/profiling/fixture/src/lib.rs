// SPDX-License-Identifier: MIT
bffi::bffi_runtime_abi!(module = crate::MODULE);
bffi::bffi_callback_abi!();
bffi::bffi_async_abi!();
bffi::bffi_stream_abi!();

#[bffi::bffi]
pub fn add(a: u32, b: u32) -> u32 {
    a.wrapping_add(b)
}

#[bffi::bffi]
pub fn echo(input: &[u8]) -> Vec<u8> {
    input.to_vec()
}

#[bffi::bffi]
pub fn drain() -> u64 {
    bffi::pump()
}

#[bffi::bffi_async]
pub async fn answer() -> i32 {
    42
}

#[bffi::bffi_stream]
pub fn items() -> impl Iterator<Item = i32> + Send {
    0..64
}

#[bffi::bffi]
pub fn bounce(handle: u64) -> Result<i32, bffi::BffiError> {
    match bffi::invoke_wait(
        bffi::Handle::from_raw(handle),
        &[],
        std::time::Duration::from_secs(1),
    )? {
        bffi::Value::I32(v) => Ok(v),
        _ => Err(bffi::BffiError::new(
            bffi::ErrorCode::InvalidArgument,
            "expected i32",
        )),
    }
}

#[bffi::bffi]
pub fn provenance() -> String {
    env!("PROFILE_BUILD").to_owned()
}

pub const MODULE: bffi::ModuleDef = bffi::ModuleDef {
    name: "profile_fixture",
    fns: &[
        bffi_meta_bounce::FUNCTION,
        bffi_meta_provenance::FUNCTION,
        bffi_meta_add::FUNCTION,
        bffi_meta_echo::FUNCTION,
        bffi_meta_drain::FUNCTION,
        bffi_meta_answer::FUNCTION,
        bffi_meta_items::FUNCTION,
    ],
    classes: &[],
    records: &[],
    enums: &[],
    errors: &[],
};
