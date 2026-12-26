//! Integration tests for the stream runtime through the `bffi`
//! facade: pull chunks (`spawn_stream` + `next_chunk`), the push
//! protocol (`spawn_push` + `Ctx`), the JS-facing ABI helpers
//! (`bffi_stream::abi`), and the exact wire shape of a pulled chunk
//! (one `TAG_SEQ` transient buffer).

#![allow(clippy::expect_used, clippy::unwrap_used)]

use bffi::bffi_core::{ErrorCode, Handle};
use bffi::bffi_stream::abi;
use bffi::bffi_types::wire;
use bffi::{Chunk, Ctx, StreamError, is_live, next_chunk, spawn_push, spawn_stream};

/// One i32 item as its `[tag][payload]` record.
fn i32_item(value: i32) -> Vec<u8> {
    let mut out = Vec::new();
    wire::encode_i32(&mut out, value);
    out
}

/// Polls a future once (no executor): `Some(output)` when ready.
fn futures_poll<F: std::future::Future + Unpin>(fut: &mut F) -> Option<F::Output> {
    use std::task::Poll;
    let waker = std::task::Waker::noop();
    let mut cx = std::task::Context::from_waker(waker);
    match std::pin::Pin::new(fut).poll(&mut cx) {
        Poll::Ready(output) => Some(output),
        Poll::Pending => None,
    }
}

#[test]
fn pull_yields_the_items_in_order_across_chunks() {
    let handle = spawn_stream(Box::new((0..5).map(|n| Ok(i32_item(n))))).expect("spawned");
    assert!(is_live(handle));

    let mut seen = Vec::new();
    while let Chunk::Items(items) = next_chunk(handle, 2).expect("chunk") {
        seen.extend(items);
    }
    let decoded: Vec<i32> = seen
        .iter()
        .map(|record| wire::decode_i32(record, 0).expect("i32 record").0)
        .collect();
    assert_eq!(decoded, vec![0, 1, 2, 3, 4]);
    assert!(!is_live(handle), "an exhausted stream is not live");
}

#[test]
fn push_delivers_strings_and_completes() {
    let (handle, ctx): (Handle, Ctx<String>) = spawn_push().expect("spawned");
    assert!(
        futures_poll(&mut ctx.push("alpha".to_owned())).is_some(),
        "a push below capacity resolves immediately"
    );
    assert!(futures_poll(&mut ctx.push("beta".to_owned())).is_some());
    ctx.complete().expect("completed");

    let mut seen = Vec::new();
    while let Chunk::Items(items) = next_chunk(handle, 8).expect("chunk") {
        seen.extend(items);
    }
    let decoded: Vec<String> = seen
        .iter()
        .map(|record| {
            wire::decode_str(record, 0)
                .expect("str record")
                .0
                .to_owned()
        })
        .collect();
    assert_eq!(decoded, vec!["alpha", "beta"]);
}

#[test]
fn a_failed_producer_surfaces_the_message() {
    let (handle, ctx) = spawn_push::<u64>().expect("spawned");
    ctx.fail("producer broke").expect("failed");
    let error = next_chunk(handle, 4).expect_err("errored");
    assert!(
        matches!(&error, StreamError::Errored(message) if message.contains("producer broke")),
        "unexpected error: {error:?}"
    );
}

#[test]
fn the_abi_helpers_drive_a_pull_stream() {
    let handle = spawn_stream(Box::new((0..3).map(|n| Ok(i32_item(n))))).expect("spawned");

    // First chunk through the C shape: one TAG_SEQ transient buffer.
    let mut slot: u64 = 0;
    let status = abi::next_as_code(handle.as_u64(), 2, &mut slot);
    assert_eq!(status, ErrorCode::Ok.as_u32());
    assert_ne!(slot, 0, "a non-empty chunk writes its buffer handle");

    let buffer = Handle::from_raw(slot);
    let len = bffi::bffi_build::runtime::buffer_len(buffer);
    // SAFETY: the pointer is valid until the free below and covers
    // exactly `len` bytes (CALLING-CONVENTION.md §5).
    let bytes = unsafe {
        std::slice::from_raw_parts(bffi::bffi_build::runtime::buffer_ptr(buffer), len as usize)
    };
    assert_eq!(bytes[0], wire::TAG_SEQ, "the chunk crosses as one sequence");
    let (count, mut at) = wire::decode_seq_header(bytes, 0).expect("seq header");
    assert_eq!(count, 2);
    let mut seen = Vec::new();
    for _ in 0..count {
        let (value, next) = wire::decode_i32(bytes, at).expect("item record");
        seen.push(value);
        at = next;
    }
    assert_eq!(seen, vec![0, 1]);
    assert!(bffi::bffi_build::runtime::free_buffer(buffer));

    // The remainder, then exhaustion (the 0 handle = done).
    let status = abi::next_as_code(handle.as_u64(), 2, &mut slot);
    assert_eq!(status, ErrorCode::Ok.as_u32());
    assert_ne!(slot, 0, "one item remains");
    assert!(bffi::bffi_build::runtime::free_buffer(Handle::from_raw(
        slot
    )));

    let status = abi::next_as_code(handle.as_u64(), 2, &mut slot);
    assert_eq!(status, ErrorCode::Ok.as_u32());
    assert_eq!(
        slot, 0,
        "an exhausted stream signals done with the 0 handle"
    );
    // Observing exhaustion retires the generational slot.
    let status = abi::next_as_code(handle.as_u64(), 2, &mut slot);
    assert_eq!(status, ErrorCode::InvalidHandle.as_u32());
    assert_eq!(
        abi::drop_as_code(handle.as_u64()),
        ErrorCode::InvalidHandle.as_u32()
    );

    // An EARLY drop on a live stream still reports Ok exactly once.
    let early =
        spawn_stream(Box::new(std::iter::repeat_with(|| Ok(i32_item(0))))).expect("spawned");
    assert_eq!(abi::drop_as_code(early.as_u64()), ErrorCode::Ok.as_u32());
    assert_eq!(
        abi::drop_as_code(early.as_u64()),
        ErrorCode::InvalidHandle.as_u32()
    );
}

#[test]
#[cfg(feature = "event-loop")]
fn queued_wakes_are_revoked_on_replacement_drop_exhaustion_and_error() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    static FIRST: AtomicUsize = AtomicUsize::new(0);
    static SECOND: AtomicUsize = AtomicUsize::new(0);
    extern "C" fn first(_: u64) {
        FIRST.fetch_add(1, Ordering::SeqCst);
    }
    extern "C" fn second(_: u64) {
        SECOND.fetch_add(1, Ordering::SeqCst);
    }
    let register = |handle: Handle, f: extern "C" fn(u64)| {
        // SAFETY: both static test functions are valid for the test,
        // are registered and executed on this thread, and never close.
        let status = unsafe { abi::set_wake_as_code(handle.as_u64(), f as usize as u64) };
        assert_eq!(status, ErrorCode::Ok.as_u32());
    };
    let (handle, ctx) = spawn_push::<i32>().expect("stream");
    register(handle, first);
    assert_eq!(futures_poll(&mut ctx.push(1)), Some(Ok(())));
    let _ = bffi::bffi_event_loop::pump();
    assert_eq!(FIRST.load(Ordering::SeqCst), 1, "live wake delivers");
    assert!(matches!(next_chunk(handle, 4), Ok(Chunk::Items(_))));
    assert_eq!(futures_poll(&mut ctx.push(2)), Some(Ok(())));
    register(handle, second);
    let _ = bffi::bffi_event_loop::pump();
    assert_eq!(FIRST.load(Ordering::SeqCst), 1, "old queued wake revoked");
    ctx.complete().expect("queue a completion wake");
    assert!(bffi::drop_stream(handle));
    let _ = bffi::bffi_event_loop::pump();
    assert_eq!(SECOND.load(Ordering::SeqCst), 0, "queued wake after drop");
    assert!(!bffi::drop_stream(handle));
    assert!(matches!(
        next_chunk(handle, 4),
        Err(StreamError::InvalidHandle)
    ));

    let (exhausted, ctx) = spawn_push::<i32>().expect("stream");
    register(exhausted, second);
    ctx.complete().expect("queue a completion wake");
    assert_eq!(next_chunk(exhausted, 4), Ok(Chunk::Done));
    let _ = bffi::bffi_event_loop::pump();
    assert_eq!(
        SECOND.load(Ordering::SeqCst),
        0,
        "queued wake after exhaustion"
    );
    assert!(matches!(
        next_chunk(exhausted, 4),
        Err(StreamError::InvalidHandle)
    ));

    let (failed, ctx) = spawn_push::<i32>().expect("stream");
    register(failed, second);
    ctx.fail("boom").expect("queue an error wake");
    assert!(matches!(
        next_chunk(failed, 4),
        Err(StreamError::Errored(_))
    ));
    let _ = bffi::bffi_event_loop::pump();
    assert_eq!(
        SECOND.load(Ordering::SeqCst),
        0,
        "queued wake after failure"
    );
    assert!(matches!(
        next_chunk(failed, 4),
        Err(StreamError::InvalidHandle)
    ));
    let _ = bffi::bffi_callback::unset_js_thread();
}

#[test]
fn terminal_and_explicit_drop_release_registry_entries() {
    for i in 0..1024 {
        let handle = spawn_stream(Box::new(std::iter::once(Ok(i32_item(i))))).expect("spawn");
        assert!(matches!(next_chunk(handle, 4), Ok(Chunk::Items(_))));
        if i % 2 == 0 {
            assert_eq!(next_chunk(handle, 4), Ok(Chunk::Done));
        } else {
            // The final buffered chunk was delivered, but the consumer
            // can still release the terminal entry instead of pulling.
            assert!(bffi::drop_stream(handle));
        }
        assert!(matches!(
            next_chunk(handle, 4),
            Err(StreamError::InvalidHandle)
        ));
    }
}
