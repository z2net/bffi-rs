use bffi::full::contract::{Descriptor, ModuleDescriptor};
use bffi::full::hooks::{Callback, CallbackInputs, CallbackLease, Owner};
use bffi::full::value::{self, Checked, Reader, Wire, Writer};
use bffi::full::{error, schema, sync};
use bffi::{BffiError, BffiRecord, bffi_export, bffi_impl_wire, bffi_module};
use sha2::{Digest, Sha256};
use std::num::NonZeroU64;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

fn sha256(input: &[u8]) -> [u8; 32] { Sha256::digest(input).into() }

struct Pair<T> {
    first: T,
    second: T,
}

bffi_impl_wire! {
    Pair<u32> as PairU32 { first: u32, second: u32 }
}

#[derive(BffiRecord)]
#[bffi_full]
struct Extended {
    fixed: [u64; 0],
    data: (NonZeroU64, Duration),
}

#[derive(BffiError)]
#[bffi_full]
#[bffi_family("SyncFailure")]
enum Failure {
    #[bffi(code = 4096)]
    Rejected { input: i32 },
}

#[bffi_export]
fn add(a: i32, b: i32) -> i32 { a + b }

#[bffi_export]
fn borrowed(s: Option<&str>, b: &[u8]) -> Option<String> {
    s.map(|s| format!("{s}:{}", b.len()))
}

static BODIES: AtomicU32 = AtomicU32::new(0);
#[bffi_export(batch)]
fn checked(a: i32) -> Result<i32, Failure> {
    BODIES.fetch_add(1, Ordering::Relaxed);
    match a {
        99 => panic!("test unwind"),
        a if a < 0 => Err(Failure::Rejected { input: a }),
        a => Ok(a),
    }
}

#[bffi_export(id = "A.flags", name = "invert")]
fn flags(value: bool) -> bool { !value }

#[bffi_export]
fn wide(
    a: i32, b: i32, c: i32, d: i32, e: i32, f: i32, g: i32, h: i32, i: i32,
    j: i32, k: i32, l: i32, m: i32, n: i32, o: i32, p: i32, q: PairU32,
) -> u64 {
    (a + b + c + d + e + f + g + h + i + j + k + l + m + n + o + p) as u64
        + u64::from(q.first) + u64::from(q.second)
}

mod scalars {
    use super::*;

    #[bffi_export]
    pub fn unsigned(value: u64) -> u64 { value }
}

struct Custom(u64);

impl schema::Named for Custom {
    const ID: &'static str = "custom";
    fn declaration() -> Descriptor {
        schema::object([
            ("id", schema::text(Self::ID)), ("name", schema::text("Custom")),
            ("kind", schema::text("record")),
            ("fields", schema::array(vec![schema::field("value", schema::repr("scalar", "u64"))])),
        ])
    }
}

impl Wire for Custom {
    fn read(reader: &mut Reader<'_>, path: &str) -> Checked<Self> {
        reader.record(1, path)?;
        let value = u64::read(reader, path)?;
        reader.leave();
        Ok(Self(value))
    }
    fn write(&self, writer: &mut Writer, path: &str) -> Checked<()> {
        writer.record(1, path)?;
        if self.0 == 0 {
            // Intentional contract mismatch to exercise native output validation.
            0i64.write(writer, path)?;
        } else {
            self.0.write(writer, path)?;
        }
        writer.leave();
        Ok(())
    }
}

#[bffi_export]
fn custom(value: Custom) -> Custom { value }

#[bffi_export(batch)]
fn overflow(value: i32) -> Result<i32, bffi::BffiError> {
    if value == 0 {
        Err(bffi::BffiError::new(bffi::ErrorCode::DomainError, "x".repeat(error::MAX_ERROR)))
    } else {
        Ok(value)
    }
}

bffi_module!(
    module="runtimeSync", id="fixture.full-sync", sha256=sha256,
    functions=[scalars::unsigned, wide, overflow, add, borrowed, checked, custom, flags => "A.flags"],
    types=[PairU32, Extended, Failure, Custom],
    classes=[], callbacks=[]
);

use module_def::*;

const _: unsafe extern "C" fn(u64, i32, i32, *mut u64, *mut u64) -> u32 = bffi_full1_direct_1;
const _: unsafe extern "C" fn(u64, u8, *mut u64, *mut u64) -> u32 = bffi_full1_direct_0;
const _: unsafe extern "C" fn(u64, u64, *mut u64, *mut u64) -> u32 = bffi_full1_direct_6;
const _: unsafe extern "C" fn(u64, u32, *const u8, u64, *mut u64, *mut u64) -> u32 = bffi_full1_batch;

fn open() -> u64 {
    let (mut owner, mut error) = (0, 0);
    assert_eq!(unsafe { bffi_full1_open(8, &mut owner, &mut error) }, 0);
    assert_ne!(owner, 0);
    owner
}

fn buffer(owner: u64, ticket: u64) -> Vec<u8> {
    let mut len = 0;
    assert_eq!(unsafe { bffi_full1_buffer_length(owner, ticket, &mut len) }, 0);
    let mut output = vec![0; len as usize];
    assert_eq!(unsafe { bffi_full1_buffer_copy_release(owner, ticket, output.as_mut_ptr(), len) }, 0);
    assert_eq!(bffi_full1_buffer_free(owner, ticket), 4);
    output
}

fn record(values: &[i32]) -> Vec<u8> {
    let mut writer = Writer::new(1024);
    writer.record(values.len(), "$").unwrap();
    for value in values { value.write(&mut writer, "$").unwrap(); }
    writer.finish()
}

fn batch(values: &[i32]) -> Vec<u8> {
    let mut frame = vec![8];
    frame.extend_from_slice(&(values.len() as u32).to_le_bytes());
    for &value in values { frame.extend_from_slice(&record(&[value])); }
    frame
}

#[test]
fn direct_frame_and_consume_on_failure() {
    let owner = open();
    let (mut out, mut err) = (0, 0);
    assert_eq!(unsafe { bffi_full1_direct_1(owner, -12, 5, &mut out, &mut err) }, 0);
    assert_eq!(out as i64, -7);
    let frame = record(&[-12, 5]);
    out = 0;
    assert_eq!(unsafe {
        bffi_full1_call(owner, 1, 0, frame.as_ptr(), frame.len() as u64, &mut out, &mut err)
    }, 0);
    assert_eq!(value::decode::<i32>(&buffer(owner, out), 1024, "$").unwrap(), -7);
    out = 0;
    assert_eq!(unsafe {
        bffi_full1_call(owner, 1, 0, frame.as_ptr(), frame.len() as u64, &mut out, &mut err)
    }, 0);
    assert_eq!(unsafe { bffi_full1_buffer_copy_release(owner, out, std::ptr::null_mut(), 0) }, 10);
    assert_eq!(bffi_full1_buffer_free(owner, out), 4);
    out = 0;
    assert_eq!(unsafe { bffi_full1_close(owner, &mut out, &mut err) }, 0);
    assert_eq!(out, 1);
}

#[test]
fn batch_preflight_and_error_continue() {
    let (mut owner, mut err) = (0, 0);
    assert_eq!(unsafe { bffi_full1_open(1, &mut owner, &mut err) }, 0);
    let (mut out, mut ignored_error) = (0, 0);
    let existing = record(&[1, 2]);
    assert_eq!(unsafe {
        bffi_full1_call(owner, 1, 0, existing.as_ptr(), existing.len() as u64, &mut out, &mut err)
    }, 0);
    let first = batch(&[1]);
    let mut denied = 0;
    assert_eq!(unsafe {
        bffi_full1_batch(owner, 3, first.as_ptr(), first.len() as u64, &mut denied, &mut ignored_error)
    }, 5);
    assert_eq!(BODIES.load(Ordering::Relaxed), 0);
    assert_eq!((denied, ignored_error), (0, 0));
    assert_eq!(bffi_full1_buffer_free(owner, out), 0);
    out = 0;
    let mut invalid = batch(&[1, 2]);
    *invalid.get_mut(16).unwrap() = 10;
    assert_ne!(unsafe {
        bffi_full1_batch(owner, 3, invalid.as_ptr(), invalid.len() as u64, &mut out, &mut err)
    }, 0);
    assert_eq!(BODIES.load(Ordering::Relaxed), 0);
    if err != 0 { let _ = buffer(owner, err); }
    for count in [0, 33] {
        err = 0;
        let invalid = batch(&vec![1; count]);
        assert_eq!(unsafe {
            bffi_full1_batch(owner, 3, invalid.as_ptr(), invalid.len() as u64, &mut out, &mut err)
        }, 8);
        let _ = buffer(owner, err);
    }
    assert_eq!(BODIES.load(Ordering::Relaxed), 0);
    err = 0;
    let frame = batch(&[8, -1, 99, 42]);
    assert_eq!(unsafe {
        bffi_full1_batch(owner, 3, frame.as_ptr(), frame.len() as u64, &mut out, &mut err)
    }, 0);
    let bytes = buffer(owner, out);
    assert_eq!(bytes[..5], [8, 4, 0, 0, 0]);
    assert_eq!(BODIES.load(Ordering::Relaxed), 3);
    let mut offset = 5;
    for (i, code) in [0u64, 4096, 2, 17].into_iter().enumerate() {
        let kind = bytes[offset];
        let size = u32::from_le_bytes(bytes[offset + 1..offset + 5].try_into().unwrap()) as usize;
        let frame = &bytes[offset + 5..offset + 5 + size];
        if i == 0 {
            assert_eq!(kind, 0);
            assert_eq!(value::decode::<i32>(frame, 1024, "$").unwrap(), 8);
        } else {
            assert_eq!(kind, 1);
            assert_eq!(&frame[..8], b"BFER\x02\0\0\0");
            assert_eq!(u64::from_le_bytes(frame[18..26].try_into().unwrap()), code);
        }
        offset += 5 + size;
    }
    assert_eq!(offset, bytes.len());
    out = 0;
    assert_eq!(unsafe { bffi_full1_close(owner, &mut out, &mut err) }, 0);
    assert_eq!(out, 1);
}

#[test]
fn renamed_and_qualified_direct_symbols_use_sealed_indices() {
    let owner = open();
    let (mut out, mut err) = (0, 0);
    assert_eq!(unsafe { bffi_full1_direct_0(owner, 0, &mut out, &mut err) }, 0);
    assert_eq!(out, 1);
    out = 0;
    assert_eq!(unsafe { bffi_full1_direct_0(owner, 2, &mut out, &mut err) }, 11);
    assert_ne!(err, 0);
    let _ = buffer(owner, err);
    err = 0;
    assert_eq!(unsafe { bffi_full1_direct_6(owner, u64::MAX, &mut out, &mut err) }, 0);
    assert_eq!(out, u64::MAX);

    let mut frame = Writer::new(64);
    frame.record(1, "$").unwrap();
    u64::MAX.write(&mut frame, "$").unwrap();
    let frame = frame.finish();
    out = 0;
    assert_eq!(unsafe {
        bffi_full1_call(owner, 6, 0, frame.as_ptr(), frame.len() as u64, &mut out, &mut err)
    }, 0);
    assert_eq!(value::decode::<u64>(&buffer(owner, out), 64, "$").unwrap(), u64::MAX);

    out = 0;
    assert_eq!(unsafe { bffi_full1_close(owner, &mut out, &mut err) }, 0);
    assert_eq!(out, 1);
}

#[test]
fn custom_codec_checks_both_wire_boundaries() {
    let owner = open();
    let mut args = Writer::new(64);
    args.record(1, "$").unwrap();
    args.record(1, "$").unwrap();
    0u64.write(&mut args, "$").unwrap();
    let mut frame = args.finish();
    let (mut out, mut err) = (0, 0);
    assert_eq!(unsafe {
        bffi_full1_call(owner, 4, 0, frame.as_ptr(), frame.len() as u64, &mut out, &mut err)
    }, 19);
    assert_ne!(err, 0);
    let _ = buffer(owner, err);
    err = 0;
    frame[10] = 2; // Signed tag violates the declared u64 field.
    assert_eq!(unsafe {
        bffi_full1_call(owner, 4, 0, frame.as_ptr(), frame.len() as u64, &mut out, &mut err)
    }, 11);
    let _ = buffer(owner, err);
    err = 0;
    frame[10] = 10;
    frame[11] = 7;
    assert_eq!(unsafe {
        bffi_full1_call(owner, 4, 0, frame.as_ptr(), frame.len() as u64, &mut out, &mut err)
    }, 0);
    assert_eq!(value::decode::<Custom>(&buffer(owner, out), 64, "$").unwrap().0, 7);
    out = 0;
    assert_eq!(unsafe { bffi_full1_close(owner, &mut out, &mut err) }, 0);
}

#[test]
fn oversized_converted_error_has_a_compact_batch_row() {
    let owner = open();
    let frame = batch(&[0, 1]);
    let (mut out, mut err) = (0, 0);
    assert_eq!(unsafe {
        bffi_full1_batch(owner, 5, frame.as_ptr(), frame.len() as u64, &mut out, &mut err)
    }, 0);
    let bytes = buffer(owner, out);
    let mut offset = 5;
    for code in [18, 17] {
        assert_eq!(bytes[offset], 1);
        let size = u32::from_le_bytes(bytes[offset + 1..offset + 5].try_into().unwrap()) as usize;
        assert!(size <= error::COMPACT_ERROR);
        let row = &bytes[offset + 5..offset + 5 + size];
        assert_eq!(u64::from_le_bytes(row[18..26].try_into().unwrap()), code);
        offset += 5 + size;
    }
    assert_eq!(offset, bytes.len());
    out = 0;
    assert_eq!(unsafe { bffi_full1_close(owner, &mut out, &mut err) }, 0);
    assert_eq!(out, 1);
}

static CALLBACK_BODIES: AtomicU32 = AtomicU32::new(0);
static CALLBACK_LEASES: AtomicU32 = AtomicU32::new(0);
struct Inputs;
struct Lease(Callback);
impl CallbackLease for Lease {
    fn ticket(&self) -> Callback { self.0 }
}
impl Drop for Lease {
    fn drop(&mut self) { CALLBACK_LEASES.fetch_sub(1, Ordering::Relaxed); }
}
impl CallbackInputs for Inputs {
    fn lease(&self, owner: Owner, target: &str, raw: NonZeroU64) -> Result<Box<dyn CallbackLease + '_>, u32> {
        if target != "notify" || raw.get() != owner.raw() {
            return Err(4);
        }
        CALLBACK_LEASES.fetch_add(1, Ordering::Relaxed);
        Ok(Box::new(Lease(Callback::from_parts(raw))))
    }
}

#[bffi_export]
fn callback_input(#[bffi_callback("notify")] raw: u64) -> u64 {
    assert_eq!(CALLBACK_LEASES.load(Ordering::Relaxed), 1);
    CALLBACK_BODIES.fetch_add(1, Ordering::Relaxed);
    raw
}

#[test]
fn native_callback_slot_requires_owner_adapter_before_body() {
    static BINDINGS: &[sync::Binding] = &[bffi_full_callback_input::BINDING];
    static INPUTS: Inputs = Inputs;
    for (adapter, foreign, expected) in [
        (None, false, 4),
        (Some(&INPUTS as &dyn CallbackInputs), true, 4),
        (Some(&INPUTS as &dyn CallbackInputs), false, 0),
    ] {
        let families = error::Families::default();
        let artifact = ModuleDescriptor {
            module: "callbacks".into(), module_id: "fixture.callback-input".into(),
            functions: vec![(BINDINGS[0].descriptor)(&families)],
            callbacks: vec![schema::object([
                ("id", schema::text("notify")), ("name", schema::text("notify")),
                ("direction", schema::text("native")), ("callKind", schema::text("fn")),
                ("params", schema::array(vec![])), ("result", schema::kind("unit")),
            ])],
            ..Default::default()
        }.artifact(sha256).unwrap();
        let runtime = sync::Runtime::with_callback_inputs(artifact, BINDINGS, families, adapter).unwrap();
        let (mut owner, mut err, mut out) = (0, 0, 0);
        assert_eq!(unsafe { runtime.open(1, &mut owner, &mut err) }, 0);
        let mut args = Writer::new(32);
        args.record(1, "$").unwrap();
        args.tag(value::HANDLE, "$").unwrap();
        args.put(&(if foreign { owner + 1 } else { owner }).to_le_bytes(), "$").unwrap();
        let args = args.finish();
        assert_eq!(unsafe {
            runtime.call(owner, 0, 0, args.as_ptr(), args.len() as u64, &mut out, &mut err)
        }, expected);
        assert_eq!(CALLBACK_LEASES.load(Ordering::Relaxed), 0);
        assert_eq!(CALLBACK_BODIES.load(Ordering::Relaxed), u32::from(expected == 0));
        assert_eq!(runtime.buffer_free(owner, if expected == 0 { out } else { err }), 0);
        (out, err) = (0, 0);
        assert_eq!(unsafe { runtime.owner_control("close", owner, &mut out, &mut err) }, 0);
        assert_eq!(out, 1);
    }
}

#[test]
fn wire_three_matches_shared_value_golden() {
    use std::collections::HashSet;
    let fixture = include_str!("../../full-1/value-golden.txt");
    let golden = |name: &str| {
        let bytes = fixture.lines().find_map(|line| {
            let (key, bytes) = line.split_once(' ')?;
            (key == name).then_some(bytes)
        }).unwrap();
        (0..bytes.len()).step_by(2)
            .map(|i| u8::from_str_radix(&bytes[i..i + 2], 16).unwrap())
            .collect::<Vec<_>>()
    };
    fn encoded<T: Wire>(value: T) -> Vec<u8> {
        value::encode(&value, 64, "$").unwrap()
    }
    assert_eq!(encoded(i64::MIN), golden("i64_min"));
    assert_eq!(encoded(u64::MAX), golden("u64_max"));
    assert_eq!(encoded(f32::NAN), golden("f32_nan"));
    assert_eq!(encoded(None::<Vec<u8>>), golden("none"));
    assert_eq!(encoded(Some(Vec::<u8>::new())), golden("empty_bytes"));
    assert_eq!(encoded([0u64; 0]), golden("fixed_empty"));
    assert_eq!(encoded(Vec::<u64>::new()), golden("sequence_empty"));
    assert_eq!(encoded(Duration::new(9007199254740993, 999999999)), golden("duration"));
    assert_eq!(encoded(HashSet::from([true, false])), golden("set_sorted"));
    assert_eq!(encoded(NonZeroU64::MAX), golden("nonzero_u64_max"));
    assert!(value::decode::<[u64; 1]>(&golden("fixed_empty"), 64, "$").is_err());
    assert!(value::decode::<Duration>(&golden("duration_excess"), 64, "$").is_err());
    assert!(value::decode::<HashSet<bool>>(&golden("set_duplicate"), 64, "$").is_err());
    assert!(value::decode::<NonZeroU64>(&golden("nonzero_u64_zero"), 64, "$").is_err());
}

#[test]
fn direct_reserves_even_when_reusing_an_unpublished_header() {
    let (mut owner, mut out, mut err) = (0, 0, 0);
    let rt = module_def::runtime().unwrap();
    let mut calls = 0;
    // SAFETY: all slots are separate and remain writable through reentry.
    unsafe {
        assert_eq!(bffi_full1_open(1, &mut owner, &mut err), 0);
        for _ in 0..2 {
            assert_eq!(rt.direct(owner, 1, &mut out, &mut err, || {
                calls += 1;
                let (mut nested, mut detail) = (0, 0);
                assert_eq!(rt.direct(owner, 1, &mut nested, &mut detail, || {
                    calls += 100;
                    Ok(0)
                }), 5);
                assert_eq!(detail, 0);
                Ok(42)
            }), 0);
            assert_eq!(out, 42);
        }
        assert_eq!(calls, 2);
        let mut previous = 0;
        for _ in 0..2 {
            out = 0;
            err = 0;
            assert_eq!(bffi_full1_direct_0(owner, 2, &mut out, &mut err), 11);
            assert_ne!(err, previous);
            assert!(buffer(owner, err).starts_with(b"BFER"));
            previous = err;
        }
        err = 0;
        assert_eq!(bffi_full1_direct_1(owner, 20, 22, &mut out, &mut err), 0);
        assert_eq!(out, 42);
        assert_eq!(bffi_full1_close(owner, &mut out, &mut err), 0);
        assert_eq!(bffi_full1_direct_1(owner, 20, 22, &mut out, &mut err), 4);
    }
}
