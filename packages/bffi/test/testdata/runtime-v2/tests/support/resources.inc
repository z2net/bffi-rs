use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::num::NonZeroU64;
use std::sync::{Arc, atomic::{AtomicU32, Ordering}};
use std::time::Duration;

use bffi::{
    BffiError, ErrorCode, bffi_export, bffi_export_class, bffi_module,
    full::{
        callbacks::{self, CallKind, Direction, Structural, Type},
        contract::Descriptor,
        hooks::Callback,
        instance::Poolable,
        sync,
        value::{self, Wire, Writer},
    },
};
use sha2::{Digest, Sha256};

fn sha256(bytes: &[u8]) -> [u8; 32] { Sha256::digest(bytes).into() }

pub static DRAFT_DROPS: AtomicU32 = AtomicU32::new(0);

pub struct Draft {
    bytes: Vec<u8>,
    _local: std::rc::Rc<()>,
}
impl Drop for Draft {
    fn drop(&mut self) { DRAFT_DROPS.fetch_add(1, Ordering::Relaxed); }
}

#[bffi_export_class]
impl Draft {
    #[bffi_constructor]
    pub fn new(bytes: Vec<u8>) -> Self { Self { bytes, _local: std::rc::Rc::new(()) } }

    #[bffi_getter]
    pub fn count(&self) -> u32 { self.bytes.len() as u32 }

    pub fn contents(&self) -> Vec<u8> { self.bytes.clone() }

    pub fn reenter(&self, #[bffi_callback("number")] cb: Callback) -> Result<i32, BffiError> {
        number(cb, self.count() as i32)
    }

    #[bffi_export(receiver = "write")]
    pub fn append(&mut self, data: &[u8]) -> Result<u32, BffiError> {
        self.bytes.extend_from_slice(data);
        if data == b"err" { return Err(BffiError::new(ErrorCode::DomainError, "retained mutation")); }
        if data == b"panic" { panic!("write panic fixture"); }
        Ok(self.count())
    }

    #[bffi_export(receiver = "take")]
    pub fn finish(self, reject: bool) -> Result<Vec<u8>, BffiError> {
        if reject { return Err(BffiError::new(ErrorCode::DomainError, "consumed")); }
        Ok(self.bytes.clone())
    }

    #[bffi_export(receiver = "box")]
    pub fn boxed(self: Box<Self>) -> Vec<u8> { self.bytes.clone() }
}

#[derive(Clone)]
pub struct CopyLocal(std::rc::Rc<String>);
#[bffi_export_class(clone)]
impl CopyLocal {
    #[bffi_constructor]
    pub fn new(value: String) -> Self { Self(std::rc::Rc::new(value)) }
    pub fn text(&self) -> String { self.0.as_str().to_owned() }
}

pub struct SharedCounter(AtomicU32);
#[bffi_export_class(shared)]
impl SharedCounter {
    #[bffi_constructor]
    pub fn new(value: u32) -> Self { Self(AtomicU32::new(value)) }
    pub fn next(&self) -> u32 { self.0.fetch_add(1, Ordering::Relaxed) }
}

pub struct OwnedCounter(AtomicU32);
impl Clone for OwnedCounter {
    fn clone(&self) -> Self { Self(AtomicU32::new(self.0.load(Ordering::Relaxed))) }
}
#[bffi_export_class(shared, clone, flavor = "async_owned")]
impl OwnedCounter {
    #[bffi_constructor]
    pub fn new(value: u32) -> Self { Self(AtomicU32::new(value)) }
    pub fn bump(&self) -> u32 { self.0.fetch_add(1, Ordering::Relaxed) }
    pub async fn read(self: Arc<Self>) -> u32 { self.0.load(Ordering::Relaxed) }
}

pub static DECODER_DROPS: AtomicU32 = AtomicU32::new(0);
pub struct Decoder(Cell<u32>);
impl Drop for Decoder {
    fn drop(&mut self) { DECODER_DROPS.fetch_add(1, Ordering::Relaxed); }
}
impl Poolable for Decoder {
    fn reset(&mut self) -> Result<(), BffiError> {
        if self.0.replace(0) == u32::MAX {
            return Err(BffiError::new(ErrorCode::DomainError, "decoder reset fixture"));
        }
        Ok(())
    }
    fn retained_bytes(&self) -> u64 { size_of::<Self>() as u64 }
}
#[bffi_export_class(tag = 42, pool(capacity = 2, max_bytes = 64))]
impl Decoder {
    #[bffi_constructor]
    pub fn new() -> Self { Self(Cell::new(0)) }
    pub fn value(&self) -> u32 { self.0.get() }
    pub fn set(&self, value: u32) { self.0.set(value); }
}

pub struct Filter(i32);
#[bffi_export_class(flavor = "callable")]
impl Filter {
    #[bffi_constructor]
    pub fn new(offset: i32) -> Self { Self(offset) }
    pub fn invoke(&self, value: i32) -> i32 { value + self.0 }
}

fn js_number() -> Descriptor {
    callbacks::declaration("number", "number", Direction::Js, CallKind::Fn, &[Type::I32], Type::I32)
}
fn js_once() -> Descriptor {
    callbacks::declaration("once", "once", Direction::Js, CallKind::Once, &[Type::I32], Type::I32)
}
fn js_mut() -> Descriptor {
    callbacks::declaration("mutable", "mutable", Direction::Js, CallKind::Mut, &[Type::I32], Type::I32)
}
fn js_text() -> Descriptor {
    callbacks::declaration("text", "text", Direction::Js, CallKind::Fn, &[Type::String, Type::U64], Type::String)
}
fn native_wire() -> Descriptor {
    callbacks::native_declaration::<(Structural,), Structural>("wire", "wire", CallKind::Fn)
}
fn native_once() -> Descriptor {
    callbacks::native_declaration::<(i32,), i32>("native_once", "nativeOnce", CallKind::Once)
}
fn native_mut() -> Descriptor {
    callbacks::native_declaration::<(i32,), i32>("native_mut", "nativeMut", CallKind::Mut)
}

fn callback_error(error: bffi::full::error::Failure) -> BffiError {
    let code = ErrorCode::from_u32(error.code).unwrap_or(ErrorCode::DomainError);
    BffiError::new(code, format!("callback status {}", error.code))
}

pub fn args(input: impl Wire) -> Vec<u8> {
    let mut writer = Writer::new(4096);
    writer.record(1, "$.args").unwrap();
    input.write(&mut writer, "$.args[0]").unwrap();
    writer.leave();
    writer.finish()
}

fn number(ticket: Callback, value: i32) -> Result<i32, BffiError> {
    let runtime = module_def::runtime().expect("fixture contract");
    let owner = ticket.owner().expect("leased callback");
    let result = runtime.invoke_callback(owner, ticket, &args(value)).map_err(callback_error)?;
    value::decode(&result, 4096, "$.result")
        .map_err(|_| BffiError::new(ErrorCode::InvalidArgument, "callback result"))
}

#[bffi_export]
fn invoke_number(#[bffi_callback("number")] ticket: Callback, value: i32) -> Result<i32, BffiError> {
    number(ticket, value)
}

#[bffi_export]
fn invoke_once(#[bffi_callback("once")] ticket: Callback, value: i32) -> Result<i32, BffiError> {
    number(ticket, value)
}

#[bffi_export]
fn invoke_mut(#[bffi_callback("mutable")] ticket: Callback, value: i32) -> Result<i32, BffiError> {
    number(ticket, value)
}

#[bffi_export]
fn invoke_text(#[bffi_callback("text")] ticket: Callback, text: String, value: u64) -> Result<String, BffiError> {
    let mut writer = Writer::new(4096);
    writer.record(2, "$.args").unwrap();
    text.write(&mut writer, "$.args[0]").unwrap();
    value.write(&mut writer, "$.args[1]").unwrap();
    writer.leave();
    let runtime = module_def::runtime().expect("fixture contract");
    let result = runtime.invoke_callback(ticket.owner().unwrap(), ticket, &writer.finish()).map_err(callback_error)?;
    value::decode(&result, 4096, "$.result")
        .map_err(|_| BffiError::new(ErrorCode::InvalidArgument, "callback result"))
}

#[bffi_export]
fn register_wire() -> u64 {
    let runtime = module_def::runtime().expect("fixture contract");
    runtime.register_native_fn::<(Structural,), Structural>(sync::current_owner().expect("owner entry"), "wire",
        |value: Structural| value).expect("native registration").raw()
}

#[bffi_export]
fn register_once() -> u64 {
    let runtime = module_def::runtime().expect("fixture contract");
    runtime.register_native_once::<(i32,), Result<i32, BffiError>>(sync::current_owner().expect("owner entry"), "native_once",
        |_: i32| -> Result<i32, BffiError> {
            Err(BffiError::new(ErrorCode::DomainError, "native once entered"))
        }).expect("native once registration").raw()
}

#[bffi_export]
fn start_wait(#[bffi_callback("once")] ticket: Callback, input: i32, timeout_ms: u64) {
    let runtime = module_def::runtime().expect("fixture contract");
    WAIT.store(u32::MAX, Ordering::Release);
    std::thread::spawn(move || {
        let result = runtime.invoke_callback_wait(ticket.owner().unwrap(), ticket, "once", args(input),
            Duration::from_millis(timeout_ms));
        WAIT.store(result.map_or_else(|failure| failure.code, |_| 0), Ordering::Release);
    });
}

static WAIT: AtomicU32 = AtomicU32::new(u32::MAX);
#[bffi_export]
fn wait_status() -> u32 { WAIT.load(Ordering::Acquire) }

#[bffi_export]
fn wait_pending() -> u64 { bffi::bffi_event_loop::pending() }

#[bffi_export]
fn add(a: u32, b: u32) -> u32 { a.wrapping_add(b) }

#[bffi_export(batch)]
fn add_frame(a: u32, b: u32) -> Result<u32, BffiError> { Ok(add(a, b)) }

#[bffi_export]
fn echo_values(
    fixed: [u32; 2],
    map: HashMap<String, (NonZeroU64, Duration)>,
    set: HashSet<u32>,
) -> ([u32; 2], HashMap<String, (NonZeroU64, Duration)>, HashSet<u32>) {
    (fixed, map, set)
}

#[bffi_export_class]
impl FreshDecoder {
    #[bffi_constructor]
    pub fn new() -> Self { Self(Decoder::new()) }
    pub fn value(&self) -> u32 { self.0.value() }
}

pub struct FreshDecoder(Decoder);

pub struct Scalar {
    count: u32,
}

#[bffi_export_class]
impl Scalar {
    #[bffi_constructor]
    pub fn new(count: u32) -> Self { Self { count } }
    #[bffi_getter]
    pub fn count(&self) -> u32 { self.count }
}

#[bffi_export]
fn echo(input: &[u8]) -> Vec<u8> { input.to_vec() }

#[bffi_export]
fn echo_bigint(input: u64) -> u64 { input }

fn js_empty() -> Descriptor {
    callbacks::declaration("empty", "empty", Direction::Js, CallKind::Fn, &[], Type::I32)
}

#[bffi_export]
fn bounce(#[bffi_callback("empty")] ticket: Callback) -> Result<i32, BffiError> {
    let mut writer = Writer::new(64);
    writer.record(0, "$.args").unwrap();
    writer.leave();
    let result = runtime().invoke_callback(ticket.owner().unwrap(), ticket, &writer.finish())
        .map_err(callback_error)?;
    value::decode(&result, 64, "$.result").map_err(|_| BffiError::new(ErrorCode::InvalidArgument, "callback result"))
}

fn native_bytes() -> Descriptor {
    callbacks::native_declaration::<(Vec<u8>,), i32>("native_bytes", "nativeBytes", CallKind::Fn)
}

#[bffi_export]
fn register_bytes_callback() -> u64 {
    runtime().register_native_fn::<(Vec<u8>,), i32>(sync::current_owner().unwrap(), "native_bytes",
        |bytes: Vec<u8>| bytes.len() as i32).unwrap().raw()
}

macro_rules! resources { ($($profile:tt)*) => { bffi_module!(
    $($profile)* module = "fullResources", id = "fixture.full-resources", sha256 = sha256,
    functions = [invoke_number, invoke_once, invoke_mut, invoke_text, register_wire, register_once,
        start_wait, wait_status, wait_pending, add, add_frame, echo_values, echo, echo_bigint, bounce, register_bytes_callback],
    classes = [Draft, CopyLocal, SharedCounter, OwnedCounter, Decoder, FreshDecoder, Filter, Scalar],
    callbacks = [js js_number, js js_once, js js_mut, js js_text, js js_empty, native native_bytes, native native_wire, native native_once, native native_mut],
    registry = true, activity = true
); }; }


pub fn runtime() -> &'static sync::Runtime { module_def::runtime().expect("fixture contract") }
