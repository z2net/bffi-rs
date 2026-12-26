// SPDX-License-Identifier: MIT
use bffi::{Handle, Value, invoke_wait};
use std::time::Duration;

bffi::bffi_runtime_abi!(module = crate::MODULE);
bffi::bffi_callback_abi!();
bffi::bffi_async_abi!();
bffi::bffi_stream_abi!();

#[derive(bffi::BffiRecord)]
pub struct Point {
    pub x: u32,
}

#[bffi::bffi]
pub fn increment(value: u32) -> u32 {
    value.wrapping_add(2)
}

#[bffi::bffi]
pub fn project(point: Point, offset: Option<i64>) -> i64 {
    i64::from(point.x).wrapping_add(offset.unwrap_or_default())
}

#[bffi::bffi]
pub fn notify(handle: u64) -> i32 {
    match invoke_wait(
        Handle::from_raw(handle),
        &[Value::I32(20)],
        Duration::from_secs(2),
    ) {
        Ok(Value::I32(answer)) => answer,
        _ => -1,
    }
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
    1..=3
}

pub const MODULE: bffi::ModuleDef = bffi::ModuleDef {
    name: "mixed",
    fns: &[
        bffi_meta_increment::FUNCTION,
        bffi_meta_project::FUNCTION,
        bffi_meta_notify::FUNCTION,
        bffi_meta_drain::FUNCTION,
        bffi_meta_answer::FUNCTION,
        bffi_meta_items::FUNCTION,
    ],
    classes: &[],
    records: &[Point::BFFI_RECORD_DEF],
    enums: &[],
    errors: &[],
};
