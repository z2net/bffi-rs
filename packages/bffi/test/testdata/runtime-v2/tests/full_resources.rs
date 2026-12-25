#[path = "support/full_resources.rs"]
mod fixture;

use bffi::full::{
    allocations, callbacks::Structural, contract::{Descriptor, WIRE_BYTES}, error::Failure, hooks::{Callback, Owner},
    value::{self, Wire, Writer},
};
use fixture::module_def as abi;
use std::cell::Cell;
use std::rc::Rc;
use std::sync::atomic::Ordering::Relaxed;
use std::time::{Duration, Instant};

fn slot(work: impl FnOnce(*mut u64, *mut u64) -> u32) -> (u32, u64, u64) {
    let (mut out, mut err) = (0, 0);
    let status = work(&mut out, &mut err);
    (status, out, err)
}

fn take(owner: u64, call: (u32, u64, u64)) -> u64 {
    if call.2 != 0 { assert_eq!(abi::bffi_full1_buffer_free(owner, call.2), 0); }
    assert_eq!(call.0, 0);
    call.1
}

fn status(owner: u64, call: (u32, u64, u64), expected: u32) {
    if call.2 != 0 { assert_eq!(abi::bffi_full1_buffer_free(owner, call.2), 0); }
    assert_eq!((call.0, call.1), (expected, 0));
}

fn row(name: &str, class: Option<u32>) -> u32 {
    fixture::runtime().artifact().projection().rows.iter().find(|row| {
        row.class_index == class && matches!(&row.row, Descriptor::Object(fields)
            if fields.get("id") == Some(&Descriptor::Text(name.into())))
    }).expect("row").index
}

fn class(name: &str) -> u32 {
    let Descriptor::Object(body) = fixture::runtime().artifact().body() else { panic!("contract"); };
    let Some(Descriptor::Array(classes)) = body.get("classes") else { panic!("classes"); };
    classes.iter().position(|descriptor| matches!(descriptor, Descriptor::Object(fields)
        if fields.get("id") == Some(&Descriptor::Text(name.into())))).expect("class") as u32
}

fn call(owner: u64, class: u32, method: &str, this: u64, frame: &[u8]) -> (u32, u64, u64) {
    slot(|out, err| unsafe {
        abi::bffi_full1_call(owner, row(method, Some(class)), this, frame.as_ptr(), frame.len() as u64, out, err)
    })
}

fn exclusive(owner: u64, class: u32, method: &str, this: u64, frame: &[u8]) -> ((u32, u64, u64), u32) {
    let mut admitted = 0;
    let result = slot(|out, err| unsafe {
        abi::bffi_full1_exclusive_call(owner, row(method, Some(class)), this, frame.as_ptr(),
            frame.len() as u64, &mut admitted, out, err)
    });
    (result, admitted)
}

fn buffer(owner: u64, ticket: u64) -> Vec<u8> {
    let mut length = 0;
    assert_eq!(unsafe { abi::bffi_full1_buffer_length(owner, ticket, &mut length) }, 0);
    let mut bytes = vec![0; length as usize];
    assert_eq!(unsafe { abi::bffi_full1_buffer_copy_release(owner, ticket, bytes.as_mut_ptr(), length) }, 0);
    bytes
}

fn value<T: Wire>(owner: u64, ticket: u64) -> T {
    let bytes = buffer(owner, ticket);
    value::decode(&bytes, bytes.len(), "$.result").unwrap()
}

fn no_args() -> Vec<u8> {
    let mut writer = Writer::new(5);
    writer.record(0, "$.args").unwrap();
    writer.leave();
    writer.finish()
}

fn class_lifetimes_and_commit_boundary() {
    let owner = take(0, slot(|out, err| unsafe { abi::bffi_full1_open(8, out, err) }));
    let draft = class("Draft");
    let before = fixture::DRAFT_DROPS.load(Relaxed);
    let ticket = take(owner, call(owner, draft, "constructor", 0, &fixture::args(vec![1u8, 2])));
    let data: Vec<u8> = value(owner, take(owner, call(owner, draft, "contents", ticket, &no_args())));
    assert_eq!(data, [1, 2]);
    status(owner, slot(|out, err| unsafe { abi::bffi_full1_instance_clone(owner, ticket, out, err) }), 11);
    let (result, admitted) = exclusive(owner, draft, "finish", ticket, &fixture::args(12i32));
    assert_ne!(result.0, 0);
    status(owner, result, result.0);
    assert_eq!(admitted, 0);
    let (result, admitted) = exclusive(owner, draft, "append", ticket, &fixture::args(b"err".to_vec()));
    assert_eq!(admitted, 1);
    status(owner, result, 13);
    let size: u32 = value(owner, take(owner, call(owner, draft, "count", ticket, &no_args())));
    assert_eq!(size, 5);
    let (result, admitted) = exclusive(owner, draft, "finish", ticket, &fixture::args(true));
    assert_eq!(admitted, 1);
    status(owner, result, 13);
    status(owner, call(owner, draft, "count", ticket, &no_args()), 4);

    let ticket = take(owner, call(owner, draft, "constructor", 0, &fixture::args(vec![19u8])));
    let (result, admitted) = exclusive(owner, draft, "boxed", ticket, &fixture::args(false));
    status(owner, result, 11);
    assert_eq!(admitted, 0);
    let (result, admitted) = exclusive(owner, draft, "boxed", ticket, &no_args());
    assert_eq!(admitted, 1);
    assert_eq!(value::<Vec<u8>>(owner, take(owner, result)), [19]);
    status(owner, call(owner, draft, "count", ticket, &no_args()), 4);

    let ticket = take(owner, call(owner, draft, "constructor", 0, &fixture::args(Vec::<u8>::new())));
    let (result, admitted) = exclusive(owner, draft, "append", ticket, &fixture::args(b"panic".to_vec()));
    assert_eq!(admitted, 1);
    status(owner, result, 2);
    status(owner, call(owner, draft, "count", ticket, &no_args()), 4);
    assert_eq!(take(owner, slot(|out, err| unsafe { abi::bffi_full1_close(owner, out, err) })), 1);
    assert_eq!(fixture::DRAFT_DROPS.load(Relaxed) - before, 3);
}

fn clone_retain_weak_handoff_and_pool() {
    let owner = take(0, slot(|out, err| unsafe { abi::bffi_full1_open(8, out, err) }));
    let local = class("CopyLocal");
    let ticket = take(owner, call(owner, local, "constructor", 0, &fixture::args("copy".to_string())));
    let copied = take(owner, slot(|out, err| unsafe { abi::bffi_full1_instance_clone(owner, ticket, out, err) }));
    assert_ne!(ticket, copied);
    status(owner, slot(|out, err| unsafe { abi::bffi_full1_instance_retain(owner, ticket, out, err) }), 11);
    status(owner, slot(|_, err| unsafe { abi::bffi_full1_release(owner, ticket, err) }), 0);
    assert_eq!(value::<String>(owner, take(owner, call(owner, local, "text", copied, &no_args()))), "copy");

    let shared = class("SharedCounter");
    let ticket = take(owner, call(owner, shared, "constructor", 0, &fixture::args(40u32)));
    let retained = take(owner, slot(|out, err| unsafe { abi::bffi_full1_instance_retain(owner, ticket, out, err) }));
    let weak = take(owner, slot(|out, err| unsafe { abi::bffi_full1_instance_downgrade(owner, ticket, out, err) }));
    let upgraded = take(owner, slot(|out, err| unsafe { abi::bffi_full1_weak_upgrade(owner, weak, out, err) }));
    assert_ne!(upgraded, ticket);
    status(owner, slot(|_, err| unsafe { abi::bffi_full1_release(owner, upgraded, err) }), 0);

    let (to_child, from_owner) = std::sync::mpsc::sync_channel(1);
    let (to_owner, from_child) = std::sync::mpsc::sync_channel(1);
    let child = std::thread::spawn(move || {
        let target = take(0, slot(|out, err| unsafe { abi::bffi_full1_open(8, out, err) }));
        to_owner.send(target).unwrap();
        let token = from_owner.recv().unwrap();
        let received = take(target, slot(|out, err| unsafe { abi::bffi_full1_instance_import(target, token, out, err) }));
        status(target, slot(|out, err| unsafe { abi::bffi_full1_instance_import(target, token, out, err) }), 4);
        let counter: u32 = value(target, take(target, call(target, shared, "next", received, &no_args())));
        to_owner.send(u64::from(counter)).unwrap();
        assert_eq!(take(target, slot(|out, err| unsafe { abi::bffi_full1_close(target, out, err) })), 1);
    });
    let target = from_child.recv().unwrap();
    let token = take(owner, slot(|out, err| unsafe { abi::bffi_full1_instance_export(owner, ticket, target, 1, out, err) }));
    status(owner, call(owner, shared, "next", ticket, &no_args()), 4);
    to_child.send(token).unwrap();
    assert_eq!(from_child.recv().unwrap(), 40);
    child.join().unwrap();
    assert_eq!(value::<u32>(owner, take(owner, call(owner, shared, "next", retained, &no_args()))), 41);
    status(owner, slot(|_, err| unsafe { abi::bffi_full1_release(owner, retained, err) }), 0);
    assert_eq!(take(owner, slot(|out, err| unsafe { abi::bffi_full1_weak_upgrade(owner, weak, out, err) })), 0);

    let decoder = class("Decoder");
    let counters = &fixture::runtime().pool_counters;
    let pool_counts = || (
        counters.factory.load(Relaxed), counters.reset.load(Relaxed), counters.drop.load(Relaxed),
    );
    let before = pool_counts();
    let actual_drops = fixture::DECODER_DROPS.load(Relaxed);
    let acquire = || take(owner, slot(|out, err| unsafe { abi::bffi_full1_pool_acquire(owner, decoder, out, err) }));
    let first = acquire();
    value::<()>(owner, take(owner, call(owner, decoder, "set", first, &fixture::args(71u32))));
    assert_eq!(value::<u32>(owner, take(owner, call(owner, decoder, "value", first, &no_args()))), 71);
    status(owner, slot(|_, err| unsafe { abi::bffi_full1_pool_return(owner, first, err) }), 0);

    let no_growth = allocations::snapshot();
    for _ in 0..4 {
        let reused = acquire();
        status(owner, slot(|_, err| unsafe { abi::bffi_full1_pool_return(owner, reused, err) }), 0);
    }
    assert_eq!(allocations::snapshot(), no_growth);
    assert_eq!(pool_counts(), (before.0 + 1, before.1 + 5, before.2));

    let second = acquire();
    assert_ne!(first, second);
    assert_eq!(value::<u32>(owner, take(owner, call(owner, decoder, "value", second, &no_args()))), 0);
    status(owner, call(owner, decoder, "value", first, &no_args()), 4);
    value::<()>(owner, take(owner, call(owner, decoder, "set", second, &fixture::args(u32::MAX))));
    let failed = slot(|_, err| unsafe { abi::bffi_full1_pool_return(owner, second, err) });
    assert_eq!((failed.0, failed.1), (13, 0));
    let detail = buffer(owner, failed.2);
    assert!(detail.windows(b"pool.reset".len()).any(|part| part == b"pool.reset"));
    status(owner, call(owner, decoder, "value", second, &no_args()), 4);
    assert_eq!(pool_counts(), (before.0 + 1, before.1 + 6, before.2 + 1));
    assert_eq!(fixture::DECODER_DROPS.load(Relaxed), actual_drops + 1);

    let third = acquire();
    assert_eq!(value::<u32>(owner, take(owner, call(owner, decoder, "value", third, &no_args()))), 0);
    let _fourth = acquire();
    status(owner, slot(|out, err| unsafe { abi::bffi_full1_pool_acquire(owner, decoder, out, err) }), 5);
    assert_eq!(take(owner, slot(|out, err| unsafe { abi::bffi_full1_close(owner, out, err) })), 1);
    status(owner, slot(|out, err| unsafe { abi::bffi_full1_weak_upgrade(owner, weak, out, err) }), 4);
    assert_eq!(pool_counts(), (before.0 + 3, before.1 + 6, before.2 + 3));
    assert_eq!(fixture::DECODER_DROPS.load(Relaxed), actual_drops + 3);
}

fn open_callbacks() -> (u64, Owner) {
    // Busy and stale callbacks retain their status even at the transient limit.
    let owner = take(0, slot(|out, err| unsafe { abi::bffi_full1_open(1, out, err) }));
    (owner, Owner::from_parts(owner.try_into().unwrap()))
}

fn invoke(owner: u64, ticket: Callback, bytes: &[u8]) -> (u32, u64, u64) {
    slot(|out, err| unsafe {
        abi::bffi_full1_callback_invoke(owner, ticket.raw(), bytes.as_ptr(), bytes.len() as u64, out, err)
    })
}

fn callback_status(result: Result<Vec<u8>, Failure>) -> u32 {
    result.map_or_else(|failure| failure.code, |_| 0)
}

fn wait_for_queued(previous: u64) {
    let deadline = Instant::now() + Duration::from_secs(3);
    while bffi::bffi_event_loop::pending() == previous {
        assert!(Instant::now() < deadline, "callback was never queued");
        std::thread::yield_now();
    }
}

fn typed_callbacks() {
    let (raw, owner) = open_callbacks();
    let calls = Rc::new(Cell::new(0));
    let entries = calls.clone();
    let runtime = fixture::runtime();
    assert_eq!(runtime.register_native_fn::<(u64,), u64>(owner, "wire", |n: u64| n), Err(11));
    assert_eq!(runtime.register_native_once::<(Structural,), Structural>(owner, "wire", |value| value), Err(11));
    assert_eq!(runtime.register_native_fn::<(i32,), i32>(owner, "number", |n| n), Err(11));
    let wire = runtime.register_native_fn::<(Structural,), Structural>(owner, "wire", move |value: Structural| {
        entries.set(entries.get() + 1);
        assert_eq!(value.decode::<Vec<i32>>().unwrap(), [1, -2]);
        value
    }).unwrap();
    let mut frame = fixture::args(vec![1i32, -2]);
    let payload: Structural = value(raw, take(raw, invoke(raw, wire, &frame)));
    assert_eq!(payload.decode::<Vec<i32>>().unwrap(), [1, -2]);
    let before = allocations::snapshot();
    let result = invoke(raw, wire, &frame);
    let after = allocations::snapshot();
    assert_eq!(after.frame.events - before.frame.events, 1);
    assert_eq!(after.frame.capacity_growth_bytes - before.frame.capacity_growth_bytes, WIRE_BYTES as u64);
    assert_eq!(after.decoded_value.events - before.decoded_value.events, 2);
    assert_eq!(after.decoded_value.capacity_growth_bytes - before.decoded_value.capacity_growth_bytes,
        (frame.len() - 5 + 2 * size_of::<i32>()) as u64);
    assert_eq!(after.native, before.native);
    assert_eq!(after.error_frame, before.error_frame);
    let payload: Structural = value(raw, take(raw, result));
    assert_eq!(payload.decode::<Vec<i32>>().unwrap(), [1, -2]);
    frame.push(0);
    status(raw, invoke(raw, wire, &frame), 11);
    assert_eq!(calls.get(), 2);
    runtime.revoke_callback(owner, wire).unwrap();
    status(raw, invoke(raw, wire, &frame), 4);

    let ticket_cell = Rc::new(Cell::new(None));
    let ticket_slot = ticket_cell.clone();
    let once = runtime.register_native_once::<(i32,), Result<i32, bffi::BffiError>>(owner, "native_once", move |n: i32| {
        assert_eq!(n, 7);
        let ticket = ticket_slot.get().unwrap();
        assert_eq!(callback_status(runtime.invoke_callback(owner, ticket, &fixture::args(n))), 4);
        Err(bffi::BffiError::new(bffi::ErrorCode::DomainError, "once entered"))
    }).unwrap();
    ticket_cell.set(Some(once));
    let previous = bffi::bffi_event_loop::pending();
    let timed = std::thread::spawn(move || {
        callback_status(runtime.invoke_callback_wait(owner, once, "native_once", fixture::args(2i32), Duration::ZERO))
    });
    assert_eq!(timed.join().unwrap(), 15);
    assert_eq!(bffi::bffi_event_loop::pending(), previous + 1);
    assert_eq!(take(raw, slot(|out, err| unsafe { abi::bffi_full1_pump(raw, out, err) })), 1);
    status(raw, invoke(raw, once, &fixture::args(true)), 11);
    let first = invoke(raw, once, &fixture::args(7i32));
    assert_eq!((first.0, first.1), (13, 0));
    let detail = buffer(raw, first.2);
    assert!(detail.windows(b"once entered".len()).any(|part| part == b"once entered"));
    status(raw, invoke(raw, once, &fixture::args(7i32)), 4);

    let ticket_cell = Rc::new(Cell::new(None));
    let ticket_slot = ticket_cell.clone();
    let mut total = 0;
    let mutable = runtime.register_native_mut::<(i32,), i32>(owner, "native_mut", move |n: i32| {
        let ticket = ticket_slot.get().unwrap();
        assert_eq!(callback_status(runtime.invoke_callback(owner, ticket, &fixture::args(0i32))), 16);
        assert_eq!(callback_status(runtime.invoke_callback_wait(owner, ticket, "native_mut",
            fixture::args(0i32), Duration::from_secs(1))), 16);
        total += n;
        if n == 2 { runtime.revoke_callback(owner, ticket).unwrap(); }
        total
    }).unwrap();
    ticket_cell.set(Some(mutable));
    assert_eq!(value::<i32>(raw, take(raw, invoke(raw, mutable, &fixture::args(1i32)))), 1);
    assert_eq!(value::<i32>(raw, take(raw, invoke(raw, mutable, &fixture::args(2i32)))), 3);
    status(raw, invoke(raw, mutable, &fixture::args(1i32)), 4);

    let panicking = runtime.register_native_mut::<(i32,), i32>(owner, "native_mut", |_: i32| -> i32 {
        panic!("native mutable callback fixture")
    }).unwrap();
    status(raw, invoke(raw, panicking, &fixture::args(0i32)), 2);
    status(raw, invoke(raw, panicking, &fixture::args(0i32)), 4);

    let queued = runtime.register_native_once::<(i32,), i32>(owner, "native_once", |_: i32| -> i32 {
        panic!("revoked callback body ran")
    }).unwrap();
    let previous = bffi::bffi_event_loop::pending();
    let waiter = std::thread::spawn(move || {
        callback_status(runtime.invoke_callback_wait(owner, queued, "native_once", fixture::args(8i32),
            Duration::from_secs(5)))
    });
    wait_for_queued(previous);
    runtime.revoke_callback(owner, queued).unwrap();
    assert_eq!(take(raw, slot(|out, err| unsafe { abi::bffi_full1_pump(raw, out, err) })), 1);
    assert_eq!(waiter.join().unwrap(), 4);

    let original_thread = std::thread::current().id();
    let deliver = runtime.register_native_once::<(i32,), i32>(owner, "native_once", move |n: i32| {
        assert_eq!(std::thread::current().id(), original_thread);
        n + 1
    }).unwrap();
    let previous = bffi::bffi_event_loop::pending();
    let waiter = std::thread::spawn(move || {
        runtime.invoke_callback_wait(owner, deliver, "native_once", fixture::args(8i32), Duration::from_secs(5))
    });
    wait_for_queued(previous);
    assert_eq!(take(raw, slot(|out, err| unsafe { abi::bffi_full1_pump(raw, out, err) })), 1);
    let result = waiter.join().unwrap().unwrap_or_else(|failure| panic!("delivery status {}", failure.code));
    assert_eq!(value::decode::<i32>(&result, result.len(), "$.result").unwrap(), 9);
    assert_eq!(bffi::bffi_event_loop::pending(), previous);
    let report = take(raw, slot(|out, err| unsafe { abi::bffi_full1_activity(raw, out, err) }));
    let bytes = buffer(raw, report);
    let mut reader = bffi::full::sync::arguments(&bytes, 7).unwrap();
    assert_eq!(u64::read(&mut reader, "$.owner").unwrap(), raw);
    for _ in 0..6 { assert_eq!(u64::read(&mut reader, "$.activity").unwrap(), 0); }
    reader.leave();
    reader.finish("$.activity").unwrap();
    assert_eq!(take(raw, slot(|out, err| unsafe { abi::bffi_full1_close(raw, out, err) })), 1);
}

#[test]
fn native_resources() {
    // Allocation and queue probes are process-wide. Keep these scenarios
    // serial within the fixture binary so their deltas are attributable.
    allocations::set_enabled(true);
    class_lifetimes_and_commit_boundary();
    clone_retain_weak_handoff_and_pool();
    typed_callbacks();
    allocations::set_enabled(false);
}
