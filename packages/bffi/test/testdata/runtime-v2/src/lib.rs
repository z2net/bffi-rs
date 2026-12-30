//! Trusted dual fixture. Only this fixture depends on RustCrypto.
use sha2::{Digest, Sha256};

#[derive(Debug, bffi::BffiError)]
pub enum LookupError {
    #[bffi(code = 0x1001)]
    Missing { id: u64 },
    #[bffi(code = 0x1002)]
    Empty,
}

#[bffi::bffi]
pub fn lookup(id: u64) -> Result<u32, LookupError> {
    match id {
        0 => Ok(42),
        1 => Err(LookupError::Empty),
        _ => Err(LookupError::Missing { id }),
    }
}

const LEGACY: bffi::ModuleDef = bffi::ModuleDef {
    name: "lookup",
    fns: &[bffi_meta_lookup::FUNCTION],
    classes: &[],
    records: &[],
    enums: &[],
    errors: &[LookupError::BFFI_ERROR_DEF],
};
bffi::bffi_runtime_abi!(module = crate::LEGACY);

pub fn legacy() -> String {
    bffi::build::loader_json::to_json(&LEGACY)
}

// Explicit author binding retains context before the legacy text projection.
pub struct Context(bffi::BffiError);
impl Context {
    pub const BFFI_V2: bffi::dts::v2::Declaration = LookupError::BFFI_V2;
}
impl From<Context> for bffi::BffiError {
    fn from(e: Context) -> Self {
        e.0
    }
}

#[cfg(not(feature = "typed"))]
fn find(id: u64) -> Result<u32, Context> {
    lookup(id).map_err(|e| {
        let mut e: bffi::BffiError = e.into();
        if id == 3 {
            e.message = "missing\0item".into();
            e.source = Some("fixture cause".into())
        }
        if id == 4 {
            e.message = "x".repeat(1 << 20)
        }
        Context(e)
    })
}
#[cfg(not(feature = "typed"))]
async fn later(id: u64) -> Result<u32, Context> {
    if id == 6 {
        POLLING.store(true, std::sync::atomic::Ordering::Release);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while fixture_polling() != 0 && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        fixture_release();
        return Ok(42);
    }
    if id == 2 {
        return std::future::pending().await;
    }
    if id == 5 {
        bffi::sleep(std::time::Duration::from_millis(1)).await;
        return Err(Context(bffi::BffiError::new(
            bffi::ErrorCode::Timeout,
            "deadline",
        )));
    }
    find(id)
}
#[cfg(not(feature = "typed"))]
fn rows(id: u64) -> impl Iterator<Item = Result<Result<u32, Context>, Context>> {
    (0..4).filter_map(move |i| match i {
        0 => Some(Ok(Ok(7))),
        1 => Some(Ok(find(id))),
        2 => Some(Ok(Ok(42))),
        _ => find(id).err().map(Err),
    })
}
fn digest(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

#[cfg(not(feature = "typed"))]
bffi::bffi_runtime_v2!(
    module = "lookup",
    family = "fixture.lookup",
    error = Context,
    sha256 = digest,
    sync = [find],
    task = [later],
    stream = [rows]
);

// A controlled poll window for proving that delivering cancellation and
// the final native access can happen at different times.
static POLLING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
#[unsafe(no_mangle)]
pub extern "C" fn fixture_polling() -> u32 {
    u32::from(POLLING.load(std::sync::atomic::Ordering::Acquire))
}
#[unsafe(no_mangle)]
pub extern "C" fn fixture_release() {
    POLLING.store(false, std::sync::atomic::Ordering::Release);
}

bffi::bffi_callback_abi!();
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

#[cfg(feature = "typed")]
pub mod typed;

#[cfg(feature = "classes")]
#[unsafe(no_mangle)]
pub extern "C" fn fixture_wire_callback() -> u64 {
    bffi::boundary::run_extern_body_or(
        || {
            bffi::register(
                bffi::CallbackSig::new(bffi::ValueType::Wire, &[bffi::ValueType::Wire]),
                std::sync::Arc::new(|args| args[0].clone()),
            )
            .map_or(0, bffi::Handle::as_u64)
        },
        0,
    )
}

bffi::bffi_registry_v1!();
