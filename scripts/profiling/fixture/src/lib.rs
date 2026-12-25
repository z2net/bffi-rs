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

#[cfg(feature = "comparison")]
#[derive(bffi::BffiRecord)]
pub struct Packet {
    pub id: i32,
    pub payload: Vec<u8>,
}

#[cfg(feature = "comparison")]
#[bffi::bffi]
pub fn reflect(packet: Packet) -> Packet {
    packet
}

// A real JS -> Rust callback for the comparative profile.
#[cfg(feature = "comparison")]
#[bffi::bffi]
pub fn register_bytes_callback() -> Result<u64, bffi::BffiError> {
    let signature = bffi::CallbackSig::new(bffi::ValueType::I32, &[bffi::ValueType::Bytes]);
    let handle = bffi::register(
        signature,
        std::sync::Arc::new(|args| match args {
            [bffi::Value::Bytes(bytes)] => bffi::Value::I32(bytes.as_slice().len() as i32),
            _ => unreachable!("the callback registry checks the signature"),
        }),
    )?;
    Ok(handle.as_u64())
}

// Only the inner Rust loop is timed. The outer call reports elapsed ns.
#[cfg(feature = "comparison")]
#[bffi::bffi]
pub fn native_sum_ns() -> u64 {
    use std::hint::black_box;
    let mut sum = 0_u64;
    let start = std::time::Instant::now();
    for i in 0..50_000 {
        sum += u64::from(black_box(add(black_box(i), black_box(1))));
    }
    let elapsed = start.elapsed();
    assert_eq!(sum, 1_250_025_000);
    elapsed.as_nanos() as u64
}

pub const MODULE: bffi::ModuleDef = bffi::ModuleDef {
    name: "profile_fixture",
    fns: &[
        bffi_meta_bounce::FUNCTION,
        bffi_meta_provenance::FUNCTION,
        bffi_meta_add::FUNCTION,
        #[cfg(feature = "comparison")]
        bffi_meta_reflect::FUNCTION,
        #[cfg(feature = "comparison")]
        bffi_meta_native_sum_ns::FUNCTION,
        #[cfg(feature = "comparison")]
        bffi_meta_register_bytes_callback::FUNCTION,
        bffi_meta_echo::FUNCTION,
        bffi_meta_drain::FUNCTION,
        bffi_meta_answer::FUNCTION,
        bffi_meta_items::FUNCTION,
    ],
    classes: &[],
    records: &[
        #[cfg(feature = "comparison")]
        Packet::BFFI_RECORD_DEF,
    ],
    enums: &[],
    errors: &[],
};
