use bffi::{AsyncValue, BffiError, ErrorCode, spawn};

bffi::bffi_runtime_abi!(module = crate::MODULE);
bffi::bffi_callback_abi!();
bffi::bffi_async_abi!();

#[unsafe(no_mangle)]
pub extern "C" fn fixture_spawn(kind: u32) -> u64 {
    spawn(async move {
        match kind {
            0 => Ok(AsyncValue::I32(42)),
            1 => Err(BffiError::new(ErrorCode::Error, "before\0after")),
            _ => std::future::pending().await,
        }
    })
    .expect("fixture task table")
    .as_u64()
}

#[unsafe(no_mangle)]
pub extern "C" fn fixture_pump() -> u64 {
    bffi::pump()
}

bffi::bffi_stream_abi!();

#[bffi::bffi_async]
pub async fn answer() -> i32 {
    42
}

#[bffi::bffi_stream]
pub fn items() -> impl Iterator<Item = i32> + Send {
    1..=3
}

#[bffi::bffi]
pub fn signed(x: Option<i64>) -> i64 {
    x.unwrap_or(7)
}

#[bffi::bffi]
pub fn unsigned(x: Option<u64>) -> u64 {
    x.unwrap_or(8)
}

#[bffi::bffi]
pub fn size(x: Option<&[u8]>) -> i32 {
    x.map_or(-1, |bytes| bytes.len() as i32)
}

#[bffi::bffi]
pub fn maybe_text(present: bool) -> Option<String> {
    present.then(String::new)
}

#[bffi::bffi]
pub fn maybe_bytes(present: bool) -> Option<Vec<u8>> {
    present.then(Vec::new)
}

#[bffi::bffi_class(tag = 0x0160)]
pub struct Counter {
    pub value: u32,
}

#[bffi::bffi_impl]
impl Counter {
    #[bffi::bffi_constructor]
    pub fn new(start: u32) -> Self {
        Self { value: start }
    }
    pub fn doubled(&self) -> u32 {
        self.value * 2
    }
}

#[derive(Debug, bffi::BffiError)]
pub enum LookupError {
    #[bffi(code = 0x1001)]
    Missing { id: u64 },
}

#[bffi::bffi]
pub fn lookup(id: u64) -> Result<u32, LookupError> {
    Err(LookupError::Missing { id })
}

pub const MODULE: bffi::ModuleDef = bffi::ModuleDef {
    name: "fixture",
    fns: &[
        bffi_meta_lookup::FUNCTION,
        bffi_meta_answer::FUNCTION,
        bffi_meta_items::FUNCTION,
        bffi_meta_signed::FUNCTION,
        bffi_meta_unsigned::FUNCTION,
        bffi_meta_size::FUNCTION,
        bffi_meta_maybe_text::FUNCTION,
        bffi_meta_maybe_bytes::FUNCTION,
    ],
    classes: &[bffi_meta_counter_impl::CLASS],
    records: &[],
    enums: &[],
    errors: &[LookupError::BFFI_ERROR_DEF],
};

/// Synchronous owner-thread probe. Test markers are positive.
#[unsafe(no_mangle)]
pub extern "C" fn fixture_marker(handle: u64) -> i32 {
    bffi::boundary::run_extern_body_or(
        || match bffi::invoke_wait(
            bffi::Handle::from_raw(handle),
            &[bffi::Value::I32(1)],
            std::time::Duration::from_secs(1),
        ) {
            Ok(bffi::Value::I32(marker)) => marker,
            _ => -1,
        },
        -2,
    )
}
