// SPDX-License-Identifier: MIT
use bffi::{BffiEnum, BffiRecord, BffiWire, Handle, ModuleDef, Value};

bffi::bffi_runtime_abi!(module = MODULE);
bffi::bffi_callback_abi!();
bffi::bffi_async_abi!();
bffi::bffi_stream_abi!();

#[derive(BffiEnum, PartialEq)]
pub enum Axis {
    Horizontal,
    Vertical,
}

#[derive(BffiRecord)]
pub struct Reading {
    pub axis: Axis,
    pub value: i32,
}

#[bffi::bffi]
pub fn reading(value: i32) -> Reading {
    Reading {
        axis: Axis::Vertical,
        value,
    }
}

#[bffi::bffi_class(tag = 0x0160)]
pub struct Counter {
    value: u32,
}

#[bffi::bffi_impl]
impl Counter {
    #[bffi::bffi_constructor]
    pub fn new(value: u32) -> Self {
        Self { value }
    }

    pub fn doubled(&self) -> u32 {
        self.value * 2
    }
}

#[bffi::bffi_async]
pub async fn answer() -> i32 {
    bffi::sleep(std::time::Duration::from_millis(1)).await;
    42
}

#[bffi::bffi_stream]
pub fn items() -> impl Iterator<Item = i32> + Send {
    20..=22
}

pub const MODULE: ModuleDef = ModuleDef {
    name: "msrv-consumer",
    fns: &[
        bffi_meta_reading::FUNCTION,
        bffi_meta_answer::FUNCTION,
        bffi_meta_items::FUNCTION,
    ],
    classes: &[bffi_meta_counter_impl::CLASS],
    records: &[Reading::BFFI_RECORD_DEF],
    enums: &[Axis::BFFI_ENUM_DEF],
    errors: &[],
};

#[unsafe(no_mangle)]
pub extern "C" fn probe_reading(value: i32) -> i32 {
    let mut raw = 0;
    if bffi_reading(value, &mut raw) != 0 || raw == 0 {
        return -1;
    }
    let handle = Handle::from_raw(raw);
    let ptr = bffi::build::runtime::buffer_ptr(handle);
    let len = bffi::build::runtime::buffer_len(handle) as usize;
    if ptr.is_null() {
        bffi::build::runtime::free_buffer(handle);
        return -1;
    }
    // SAFETY: the successful shim returned a live buffer owned by this call.
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
    let decoded = Reading::bffi_wire_decode(bytes, 0);
    let freed = bffi::build::runtime::free_buffer(handle);
    match decoded {
        Ok((reading, end)) if freed && end == len && reading.axis == Axis::Vertical => reading.value,
        _ => -1,
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn probe_callback(handle: u64) -> i32 {
    bffi::boundary::run_extern_body_or(
        || match bffi::invoke_wait(
            Handle::from_raw(handle),
            &[Value::I32(21)],
            std::time::Duration::from_secs(1),
        ) {
            Ok(Value::I32(value)) => value,
            _ => -1,
        },
        -2,
    )
}

#[unsafe(no_mangle)]
pub extern "C" fn probe_pump() -> u64 {
    bffi::pump()
}

#[unsafe(no_mangle)]
pub extern "C" fn probe_executor() -> u32 {
    #[cfg(feature = "all")]
    {
        use bffi::bffi_async::{ExecutorKind, executor_kind, set_executor_kind};
        set_executor_kind(ExecutorKind::Tokio);
        return u32::from(executor_kind() == ExecutorKind::Tokio);
    }
    #[cfg(not(feature = "all"))]
    0
}
