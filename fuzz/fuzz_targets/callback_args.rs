#![no_main]

//! Fuzz target for the callback argument decoder
//! (`bffi::bffi_callback::abi::decode_args`): malformed argument
//! buffers must surface as clean `InvalidArgument` errors - never a
//! panic, never an out-of-bounds read - across the full tag table,
//! including the composite `Wire` records whose children the decoder
//! walks recursively.

use libfuzzer_sys::fuzz_target;

use bffi::bffi_callback::abi::decode_args;
use bffi::full::{callbacks::Structural, sync, value::Wire};

fn full_callback_args(data: &[u8]) -> bffi::full::value::Checked<()> {
    let mut reader = sync::arguments(data, 3)?;
    let _ = String::read(&mut reader, "$.args[0]")?;
    let _ = u64::read(&mut reader, "$.args[1]")?;
    let _ = Structural::read(&mut reader, "$.args[2]")?;
    reader.leave();
    reader.finish("$.args")
}

fuzz_target!(|data: &[u8]| {
    let _ = decode_args(data);
    let _ = full_callback_args(data);
});
