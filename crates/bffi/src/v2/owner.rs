//! Optional owner-v1 companion. No implicit "current session" during reentry.
//! The TLS map owns shutdown. Workers only hold credits on the shared ledger.
use super::{Failure, Handle, STREAMS, TASKS, framework};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet, VecDeque},
    pin::Pin,
    sync::{
        Arc, Mutex, MutexGuard, OnceLock, PoisonError,
        atomic::{AtomicU64, Ordering},
    },
    task::{Context, Poll},
};

#[derive(Default)]
struct Ledger {
    limit: u64,
    closing: bool,
    outstanding: u64,
    admitted: u64,
    refused: u64,
    queued: u64,
    peak: u64,
    delivered: u64,
    wait_ns: u64,
    max_wait_ns: u64,
    cancelled: u64,
    undelivered: u64,
    handles: HashSet<u64>,
    lost: VecDeque<u64>,
    ready: VecDeque<u64>,
}
struct SharedState {
    generation: u64,
    ledger: Mutex<Ledger>,
    polls: OnceLock<AtomicU64>,
}
type Shared = Arc<SharedState>;
fn lock(state: &Shared) -> MutexGuard<'_, Ledger> {
    state.ledger.lock().unwrap_or_else(PoisonError::into_inner)
}
struct RuntimeContext(Shared);
thread_local! {
    static OWNERS: RefCell<HashMap<u64,RuntimeContext>> = RefCell::new(HashMap::new());
}
// A generation is never reused, even after thread teardown.
static GENERATION: AtomicU64 = AtomicU64::new(1);

fn state(id: u64) -> Result<Shared, Failure> {
    OWNERS
        .with(|map| map.borrow().get(&id).map(|c| c.0.clone()))
        .ok_or_else(|| framework(4, "async.attach"))
}

#[doc(hidden)]
pub fn open(limit: u32) -> Result<u64, Failure> {
    if limit == 0 {
        return Err(framework(11, "async.attach"));
    }
    crate::bffi_callback::set_js_thread().map_err(|_| framework(12, "async.attach"))?;
    #[allow(deprecated, reason = "Atomic try_update is unstable on Rust 1.88")]
    let id = GENERATION
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
        .map_err(|_| framework(5, "async.attach"))?;
    let ledger = Ledger {
        limit: u64::from(limit),
        ..Ledger::default()
    };
    OWNERS.with(|map| {
        map.borrow_mut().insert(
            id,
            RuntimeContext(Arc::new(SharedState {
                generation: id,
                ledger: Mutex::new(ledger),
                polls: OnceLock::new(),
            })),
        )
    });
    Ok(id)
}

// Snapshot first. Cancellation can enqueue synchronously and dropping
// iterators may invoke user code. Neither runs under the accounting lock.
fn shutdown(shared: &Shared) {
    let live = {
        let mut s = lock(shared);
        if s.closing {
            return;
        }
        s.closing = true;
        s.handles.iter().copied().collect::<Vec<_>>()
    };
    for raw in live {
        let h = Handle::from_raw(raw);
        if let Some(t) = TASKS.get(h) {
            if crate::bffi_async::discard_owned(t.inner) {
                TASKS.remove(h);
            } else {
                crate::bffi_async::cancel_owned(t.inner);
            }
        } else {
            STREAMS.remove(h);
        }
    }
}
impl Drop for RuntimeContext {
    fn drop(&mut self) {
        shutdown(&self.0)
    }
}

#[doc(hidden)]
pub fn inspect(id: u64, close: u32) -> Result<[u64; 14], Failure> {
    let shared = state(id)?;
    if close != 0 {
        shutdown(&shared);
    }
    let mut row = {
        let s = lock(&shared);
        [
            u64::from(s.closing),
            s.limit,
            s.outstanding,
            s.queued,
            s.peak,
            s.admitted,
            s.refused,
            s.delivered,
            s.cancelled,
            s.undelivered,
            s.lost.len() as u64,
            id,
            s.wait_ns,
            s.max_wait_ns,
        ]
    };
    if row[0] == 1 && row[2] == 0 && row[10] == 0 {
        row[0] = 2;
        let retired = OWNERS.with(|map| map.borrow_mut().remove(&id));
        drop(retired);
    }
    Ok(row)
}
/// Experimental registry-v1. Only live generation-checked slots count.
/// A credit may outlive its handle while a cancelled producer winds down.
#[doc(hidden)]
pub fn registries(id: u64) -> Result<[u64; 5], Failure> {
    let shared = state(id)?;
    // Producer signalling takes queue then ledger. Release the ledger
    // before consulting any table or wake slot.
    let handles = lock(&shared).handles.iter().copied().collect::<Vec<_>>();
    let mut row = [id, super::instance::registered(id), 0, 0, 0];
    for raw in handles {
        let handle = Handle::from_raw(raw);
        if TASKS.contains(handle) {
            row[2] += 1;
        } else if let Some(stream) = STREAMS.get(handle) {
            row[3] += 1;
            row[4] += u64::from(super::delivery::has_wake(&stream));
        }
    }
    Ok(row)
}

#[doc(hidden)]
pub fn pump(id: u64) -> Result<u64, Failure> {
    let shared = state(id)?;
    // Keep the established 32-job bound. A continuously ready stream
    // mailbox cannot starve task deliveries, or vice versa.
    let mut n = 0;
    // Only stream handles travel through this per-owner mailbox. The
    // revocable pointer stays in its stream slot until dispatch.
    for _ in 0..16 {
        let Some(raw) = lock(&shared).ready.pop_front() else {
            break;
        };
        if super::delivery::dispatch(raw) {
            n += 1
        }
    }
    Ok(n + crate::bffi_event_loop::pump_targeted(32 - n))
}
#[doc(hidden)]
pub fn lost(id: u64) -> Result<u64, Failure> {
    let shared = state(id)?;
    Ok(lock(&shared).lost.pop_front().unwrap_or(0))
}

/// One reservation shared by the native future and the delivery slot.
#[doc(hidden)]
pub struct Credit {
    shared: Shared,
    raw: AtomicU64,
}
#[doc(hidden)]
pub fn admit(id: u64, stage: &str) -> Result<Arc<Credit>, Failure> {
    let shared = state(id)?;
    {
        let mut s = lock(&shared);
        if s.closing {
            return Err(framework(4, stage));
        }
        if s.outstanding + s.lost.len() as u64 >= s.limit {
            s.refused += 1;
            drop(s);
            return Err(framework(5, stage));
        }
        s.outstanding += 1;
        s.admitted += 1;
    }
    Ok(Arc::new(Credit {
        shared,
        raw: AtomicU64::new(0),
    }))
}
impl Credit {
    pub(super) fn generation(&self) -> u64 {
        self.shared.generation
    }

    pub(super) fn notify(&self) {
        let mut s = lock(&self.shared);
        if !s.closing {
            s.ready.push_back(self.raw.load(Ordering::Relaxed))
        }
    }
    pub(super) fn revoke(&self) {
        lock(&self.shared)
            .ready
            .retain(|h| *h != self.raw.load(Ordering::Relaxed))
    }
    pub(super) fn closing(&self) -> bool {
        lock(&self.shared).closing
    }
    pub(super) fn register(&self, h: Handle) {
        self.raw.store(h.as_u64(), Ordering::Relaxed);
        lock(&self.shared).handles.insert(h.as_u64());
    }
    pub(super) fn queue(&self) {
        let mut s = lock(&self.shared);
        s.queued += 1;
        s.peak = s.peak.max(s.queued);
    }
    pub(super) fn finish(&self, status: Option<u32>, wait_ns: u64) {
        let mut s = lock(&self.shared);
        s.queued -= 1;
        if status.is_some() {
            s.wait_ns = s.wait_ns.saturating_add(wait_ns);
            s.max_wait_ns = s.max_wait_ns.max(wait_ns);
        }
        match status {
            None => {
                s.undelivered += 1;
                s.lost.push_back(self.raw.load(Ordering::Relaxed));
            }
            Some(17) => s.cancelled += 1,
            Some(_) => s.delivered += 1,
        }
    }
}
impl Drop for Credit {
    fn drop(&mut self) {
        let mut s = lock(&self.shared);
        s.handles.remove(&self.raw.load(Ordering::Relaxed));
        s.outstanding -= 1;
    }
}

// Field order matters on cancellation, including a future still being
// polled on another thread. The user future drops before the last credit.
pub(super) struct Tracked<F> {
    pub(super) future: Pin<Box<F>>,
    pub(super) _credit: Arc<Credit>,
}
/// Optional activity-v1 probe. Enable before admission so a poll already
/// in progress can never be mistaken for an idle owner.
#[doc(hidden)]
pub fn activity(id: u64) -> Result<[u64; 2], Failure> {
    let shared = state(id)?;
    if shared.polls.get().is_none() && lock(&shared).admitted != 0 {
        return Err(framework(4, "async.attach"));
    }
    let polls = shared.polls.get_or_init(|| AtomicU64::new(0));
    Ok([id, polls.load(Ordering::Relaxed)])
}

struct PollGuard<'a>(&'a AtomicU64);
impl Drop for PollGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}
impl<F: Future> Future for Tracked<F> {
    type Output = F::Output;
    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<F::Output> {
        let this = self.as_mut().get_mut();
        let _guard = this._credit.shared.polls.get().map(|count| {
            count.fetch_add(1, Ordering::Relaxed);
            PollGuard(count)
        });
        this.future.as_mut().poll(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        BffiError,
        dts::{ErrorDef, v2::Declaration},
    };
    const EMPTY: Declaration = Declaration::Error(
        ErrorDef {
            js_name: "E",
            docs: &[],
            variants: &[],
        },
        &[],
    );

    #[test]
    fn generations_are_thread_local_and_retired_once() {
        let _guard = crate::bffi_callback::process_state_lock();
        let id = open(1).ok().unwrap();
        assert!(
            std::thread::spawn(move || state(id).is_err() && registries(id).is_err())
                .join()
                .unwrap()
        );
        let work = admit(id, "sync.call").ok().unwrap();
        assert!(admit(id, "sync.call").is_err());
        assert_eq!(inspect(id, 1).ok().unwrap()[0], 1);
        assert!(admit(id, "sync.call").is_err());
        drop(work);
        assert_eq!(inspect(id, 1).ok().unwrap()[0], 2);
        assert!(state(id).is_err());
        assert!(registries(id).is_err());
        let next = open(1).ok().unwrap();
        assert_ne!(id, next);
        assert!(inspect(next, 1).is_ok());
    }

    extern "C" fn unused(_: u32, _: u64) {}

    #[test]
    fn lost_slot_releases_ticket_and_requires_reap() {
        let _guard = crate::bffi_callback::process_state_lock();
        let id = open(1).ok().unwrap();
        let credit = admit(id, "async.attach").ok().unwrap();
        let task = super::super::tracked_task(
            std::future::pending::<Result<u32, BffiError>>(),
            EMPTY,
            Some(credit),
        )
        .ok()
        .unwrap();
        // SAFETY: static trampoline, current registered owner.
        unsafe { super::super::control(task, "attach", unused as *const () as usize as u64) }
            .ok()
            .unwrap();
        // SAFETY: cancelling uses no callback.
        unsafe { super::super::control(task, "cancel", 0) }
            .ok()
            .unwrap();
        assert_eq!(inspect(id, 0).ok().unwrap()[3], 1);
        crate::bffi_callback::unset_js_thread().unwrap();
        let row = inspect(id, 1).ok().unwrap();
        assert_eq!((row[0], row[3], row[9], row[10]), (1, 0, 1, 1));
        assert_eq!(lost(id).ok(), Some(task));
        assert_eq!(lost(id).ok(), Some(0));
        assert!(!TASKS.contains(Handle::from_raw(task)));
        let until = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while inspect(id, 1).ok().unwrap()[0] != 2 {
            assert!(std::time::Instant::now() < until);
            std::thread::yield_now();
        }
    }

    #[test]
    fn departing_thread_reclaims_open_registration_and_stream() {
        let _guard = crate::bffi_callback::process_state_lock();
        let (shared, task, stream) = std::thread::spawn(|| {
            let id = open(2).ok().unwrap();
            let task = super::super::tracked_task(
                std::future::pending::<Result<u32, BffiError>>(),
                EMPTY,
                Some(admit(id, "async.attach").ok().unwrap()),
            )
            .ok()
            .unwrap();
            // SAFETY: lifetime is static. This thread exits without pumping.
            unsafe { super::super::control(task, "attach", unused as *const () as usize as u64) }
                .ok()
                .unwrap();
            let stream = super::super::tracked_stream::<BffiError, _>(
                std::iter::empty(),
                EMPTY,
                Some(admit(id, "sync.call").ok().unwrap()),
            )
            .ok()
            .unwrap();
            (state(id).ok().unwrap(), task, stream)
        })
        .join()
        .unwrap();
        let until = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while lock(&shared).outstanding != 0 {
            assert!(std::time::Instant::now() < until);
            std::thread::yield_now();
        }
        assert_eq!(lock(&shared).undelivered, 1);
        assert!(!TASKS.contains(Handle::from_raw(task)));
        assert!(!STREAMS.contains(Handle::from_raw(stream)));
    }
}
