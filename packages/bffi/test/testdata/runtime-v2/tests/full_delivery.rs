//! Focused full-1 ABI lifecycle fixture. Channels mark user poll and Drop.
use std::{
    num::NonZeroU64,
    sync::{Mutex, atomic::{AtomicU32, Ordering::Relaxed}, mpsc},
    time::{Duration, Instant},
};

use bffi::{BffiError, BffiRecord, bffi_export, bffi_module};
use bffi::full::{delivery::Ctx, hooks::Owner, owner::Participant, value::{Wire, Writer}};
use sha2::{Digest, Sha256};

static GATE: Mutex<Option<Gate>> = Mutex::new(None);
struct PushGate {
    entered: mpsc::Sender<()>,
    unblock: mpsc::Receiver<()>,
    full: mpsc::Sender<()>,
    dropped: mpsc::Sender<()>,
}
static PUSH: Mutex<Option<PushGate>> = Mutex::new(None);
static COMPLETION: Mutex<Option<(u64, u32, u64, u64)>> = Mutex::new(None);
static OLD_WAKE: AtomicU32 = AtomicU32::new(0);
static NEW_WAKE: AtomicU32 = AtomicU32::new(0);

struct Gate {
    entered: mpsc::Sender<()>,
    unblock: mpsc::Receiver<()>,
    dropped: mpsc::Sender<()>,
}

struct DropNotice(mpsc::Sender<()>);
impl Drop for DropNotice {
    fn drop(&mut self) { let _ = self.0.send(()); }
}

#[derive(BffiRecord)]
#[bffi_full]
struct NamedPayload {
    widths: [u32; 2],
}

#[derive(BffiError)]
#[bffi_full]
enum ItemError {
    #[bffi(code = 4097)]
    Failed { detail: NamedPayload },
}

#[bffi_export]
async fn copy(input: &[u8]) -> Vec<u8> {
    let gate = GATE.lock().unwrap().take().unwrap();
    let _drop = DropNotice(gate.dropped);
    gate.entered.send(()).unwrap();
    gate.unblock.recv_timeout(Duration::from_secs(3)).unwrap();
    input.to_vec()
}

#[bffi_export(stream, mode = "iter")]
fn immediate() -> impl Iterator<Item = Result<u32, ItemError>> {
    [Ok(7), Err(ItemError::Failed { detail: NamedPayload { widths: [4, 8] } })].into_iter()
}

#[bffi_export(stream, mode = "pull")]
fn pull() -> Result<impl Iterator<Item = u32>, bffi::BffiError> {
    Ok([8, 9].into_iter())
}

#[bffi_export(stream)]
async fn push(mut ctx: Ctx<u32>) -> Result<(), bffi::BffiError> {
    let gate = PUSH.lock().unwrap().take().unwrap();
    let _drop = DropNotice(gate.dropped);
    gate.entered.send(()).unwrap();
    gate.unblock.recv_timeout(Duration::from_secs(3)).unwrap();
    ctx.push(1).await?;
    for item in 2..=256 { ctx.push(item).await?; }
    gate.full.send(()).unwrap();
    ctx.push(257).await
}

#[bffi_export(batch)]
fn one(value: u32) -> u32 { value }

fn hash(bytes: &[u8]) -> [u8; 32] { Sha256::digest(bytes).into() }

bffi_module!(
    module = "Delivery", id = "fixture.delivery", sha256 = hash,
    functions = [copy, immediate, one, pull, push], types = [NamedPayload, ItemError],
    registry = true, activity = true,
);

use module_def::*;

extern "C" fn completion(ticket: u64, status: u32, value: u64, error: u64) {
    *COMPLETION.lock().unwrap() = Some((ticket, status, value, error));
}
extern "C" fn old_wake(_: u64) { OLD_WAKE.fetch_add(1, Relaxed); }
extern "C" fn new_wake(_: u64) { NEW_WAKE.fetch_add(1, Relaxed); }

fn open(limit: u32) -> u64 {
    let mut out = 0;
    let mut err = 0;
    assert_eq!(unsafe { bffi_full1_open(limit, &mut out, &mut err) }, 0);
    assert_eq!(err, 0);
    out
}

fn buffer(owner: u64, ticket: u64) -> Vec<u8> {
    let mut size = 0;
    assert_eq!(unsafe { bffi_full1_buffer_length(owner, ticket, &mut size) }, 0);
    let mut bytes = vec![0; size as usize];
    assert_eq!(unsafe { bffi_full1_buffer_copy_release(owner, ticket, bytes.as_mut_ptr(), size) }, 0);
    bytes
}

fn call(owner: u64, index: u32, frame: &[u8]) -> (u32, u64, u64) {
    let mut out = 0;
    let mut err = 0;
    let status = unsafe { bffi_full1_call(owner, index, 0, frame.as_ptr(), frame.len() as u64, &mut out, &mut err) };
    (status, out, err)
}

fn control(owner: u64, operation: unsafe extern "C" fn(u64, *mut u64, *mut u64) -> u32) -> u64 {
    let mut out = 0;
    let mut err = 0;
    assert_eq!(unsafe { operation(owner, &mut out, &mut err) }, 0);
    assert_eq!(err, 0);
    out
}

fn next(owner: u64, ticket: u64, max: u32) -> (u32, u64, u64) {
    let mut out = 0;
    let mut err = 0;
    let status = unsafe { bffi_full1_stream_next(owner, ticket, max, &mut out, &mut err) };
    (status, out, err)
}

fn until<T>(mut check: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if let Some(value) = check() { return value; }
        assert!(Instant::now() < deadline, "barrier deadline");
        std::thread::yield_now();
    }
}

fn gate() -> (mpsc::Receiver<()>, mpsc::Sender<()>, mpsc::Receiver<()>) {
    let (entered, observe) = mpsc::channel();
    let (resume, unblock) = mpsc::channel();
    let (dropped, cleanup) = mpsc::channel();
    *GATE.lock().unwrap() = Some(Gate { entered, unblock, dropped });
    (observe, resume, cleanup)
}

const EMPTY: &[u8] = &[7, 0, 0, 0, 0];
fn args() -> Vec<u8> {
    let mut writer = Writer::new(64);
    writer.record(1, "$").unwrap();
    vec![1u8, 2, 3].write(&mut writer, "$").unwrap();
    writer.leave();
    writer.finish()
}

fn lifecycle() {
    let owner = open(1);
    let (entered, resume, cleanup) = gate();
    let mut frame = args();
    let (0, ticket, 0) = call(owner, 0, &frame) else { panic!("task start"); };
    entered.recv_timeout(Duration::from_secs(3)).unwrap();
    frame.fill(0);
    let (status, out, err) = call(owner, 1, EMPTY);
    assert_eq!((status, out, err), (5, 0, 0));
    resume.send(()).unwrap();
    cleanup.recv_timeout(Duration::from_secs(3)).unwrap();
    let mut error = 0;
    assert_eq!(unsafe { bffi_full1_task_attach(owner, ticket, completion as *const () as u64, &mut error) }, 0);
    let done = until(|| {
        control(owner, bffi_full1_pump);
        COMPLETION.lock().unwrap().take()
    });
    assert_eq!((done.0, done.1, done.3), (ticket, 0, 0));
    assert_eq!(bffi::full::value::decode::<Vec<u8>>(&buffer(owner, done.2), 64, "$").unwrap(), [1, 2, 3]);

    let (entered, resume, cleanup) = gate();
    let (_, ticket, _) = call(owner, 0, &args());
    entered.recv_timeout(Duration::from_secs(3)).unwrap();
    assert_eq!(unsafe { bffi_full1_task_attach(owner, ticket, completion as *const () as u64, &mut error) }, 0);
    let mut won = 0;
    assert_eq!(unsafe { bffi_full1_task_cancel(owner, ticket, &mut won, &mut error) }, 0);
    assert_eq!(won, 1);
    assert_eq!(unsafe { bffi_full1_task_cancel(owner, ticket, &mut won, &mut error) }, 0);
    assert_eq!(won, 0);
    assert_eq!(control(owner, bffi_full1_pump), 0);
    assert_eq!(control(owner, bffi_full1_close), 0);
    resume.send(()).unwrap();
    cleanup.recv_timeout(Duration::from_secs(3)).unwrap();
    let done = until(|| {
        control(owner, bffi_full1_pump);
        COMPLETION.lock().unwrap().take()
    });
    assert_eq!((done.0, done.1, done.2), (ticket, 17, 0));
    assert_eq!(bffi_full1_buffer_free(owner, done.3), 0);
    assert_eq!(control(owner, bffi_full1_close), 1);

    let owner = open(1);
    let (_, iter, _) = call(owner, 1, EMPTY);
    let (0, chunk, 0) = next(owner, iter, 1) else { panic!("iter immediate"); };
    assert_eq!(buffer(owner, chunk)[5], 0);
    let (0, chunk, 0) = next(owner, iter, 1) else { panic!("iter item error"); };
    assert_eq!(buffer(owner, chunk)[5], 1);
    assert_eq!(next(owner, iter, 1), (0, 0, 0));

    let (entered, started) = mpsc::channel();
    let (resume, unblock) = mpsc::channel();
    let (full, ready) = mpsc::channel();
    let (dropped, cleanup) = mpsc::channel();
    *PUSH.lock().unwrap() = Some(PushGate { entered, unblock, full, dropped });
    let (_, push, _) = call(owner, 4, EMPTY);
    started.recv_timeout(Duration::from_secs(3)).unwrap();
    assert_eq!(next(owner, push, 1), (14, 0, 0));
    assert_eq!(unsafe { bffi_full1_stream_wake(owner, push, old_wake as *const () as u64, &mut error) }, 0);
    resume.send(()).unwrap();
    ready.recv_timeout(Duration::from_secs(3)).unwrap();
    assert_eq!(unsafe { bffi_full1_stream_wake(owner, push, new_wake as *const () as u64, &mut error) }, 0);
    assert_eq!(control(owner, bffi_full1_pump), 1);
    assert_eq!((OLD_WAKE.load(Relaxed), NEW_WAKE.load(Relaxed)), (0, 1));
    assert_eq!(unsafe { bffi_full1_stream_drop(owner, push, &mut error) }, 0);
    cleanup.recv_timeout(Duration::from_secs(3)).unwrap();

    let rt = runtime().unwrap();
    let owner_id = Owner::from_parts(NonZeroU64::new(owner).unwrap());
    let loan = rt.participate(owner_id, Participant::ReadLoan).unwrap();
    let hit = AtomicU32::new(0);
    let hit_ref = std::sync::Arc::new(hit);
    std::thread::scope(|scope| {
        let worker_hit = hit_ref.clone();
        let expired = scope.spawn(move || rt.wait_on_owner(owner_id, Duration::ZERO, move || {
            worker_hit.fetch_add(1, Relaxed);
            Ok(())
        })).join().unwrap();
        assert_eq!(expired, Err(15));
        control(owner, bffi_full1_pump);
        assert_eq!(hit_ref.load(Relaxed), 0);
        let worker_hit = hit_ref.clone();
        let retry = scope.spawn(move || rt.wait_on_owner(owner_id, Duration::from_secs(3), move || {
            worker_hit.fetch_add(1, Relaxed);
            Ok(())
        }));
        until(|| {
            control(owner, bffi_full1_pump);
            retry.is_finished().then_some(())
        });
        assert_eq!(retry.join().unwrap(), Ok(()));
        assert_eq!(hit_ref.load(Relaxed), 1);
    });
    assert_eq!(control(owner, bffi_full1_close), 0);
    drop(loan);
    until(|| (control(owner, bffi_full1_close) == 1).then_some(()));
}

#[test]
fn native_delivery() {
    use bffi::full::{allocations, value};
    use std::collections::HashMap;
    allocations::set_enabled(true);
    let before = allocations::snapshot();
    value::encode(&HashMap::from([(String::from("k"), 1u64)]), 256, "$.map").unwrap();
    lifecycle();
    let after = allocations::snapshot();
    assert!(after.canonical_key.events > before.canonical_key.events);
    assert!(after.error_payload.events > before.error_payload.events);
    assert!(after.error_frame.events > before.error_frame.events);
    assert!(after.native.events > before.native.events);
    allocations::set_enabled(false);
    #[cfg(feature = "tokio")]
    {
        bffi::bffi_async::set_executor_kind(bffi::bffi_async::ExecutorKind::Tokio);
        OLD_WAKE.store(0, Relaxed);
        NEW_WAKE.store(0, Relaxed);
        lifecycle();
    }
}
