//! The N-worker executor: polls spawned futures on background
//! threads, never touching JavaScript.
//!
//! Threading contract (the Bun-support invariant): workers only poll
//! futures and record outcomes; delivering an outcome to JS happens
//! through an event-loop job, which the JS thread executes while
//! draining (`pump()` / `run()`).

// Internal module aliases (the pre-merge crate names).
use crate::bffi_build;
use crate::bffi_core;
use crate::bffi_event_loop;
use crate::bffi_types;
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::task::{Context, Poll, Wake, Waker};

use bffi_core::{ErrorCode, Handle, panic_message};

use super::task::{self, Outcome, TaskRecord};
use super::value::AsyncValue;

/// A spawned future as the executor stores it: the unified output
/// keeps every codegen path identical (`Result` errors and caught
/// panics both become `Err`).
pub(crate) type BoxFuture =
    Pin<Box<dyn Future<Output = Result<AsyncValue, bffi_core::BffiError>> + Send + 'static>>;

/// Hard cap on worker threads; the default is the machine parallelism
/// clamped into `1..=MAX_WORKERS`.
const MAX_WORKERS: usize = 4;

struct Executor {
    state: Mutex<Scheduler>,
    signal: Condvar,
    live_tasks: AtomicUsize,
}

// A task remains in this map while a worker polls outside the lock.
// Its notification bit records any wake during that poll; a pending
// return publishes its future and queues another poll atomically.
#[derive(Default)]
struct Scheduler {
    ready: VecDeque<Handle>,
    tasks: HashMap<Handle, Scheduled>,
}

struct Scheduled {
    future: Option<BoxFuture>,
    notified: bool,
    retired: bool,
}

impl Scheduler {
    fn notify(&mut self, handle: Handle) -> bool {
        let Some(task) = self.tasks.get_mut(&handle) else {
            return false; // a stale wake is harmless
        };
        if task.notified {
            return false; // coalesce repeated wakes
        }
        task.notified = true;
        if task.future.is_some() {
            self.ready.push_back(handle);
            true
        } else {
            false // worker will requeue on Pending
        }
    }

    fn take_ready(&mut self) -> Option<(Handle, BoxFuture)> {
        while let Some(handle) = self.ready.pop_front() {
            if let Some(task) = self.tasks.get_mut(&handle)
                && let Some(future) = task.future.take()
            {
                task.notified = false;
                if task.retired {
                    self.tasks.remove(&handle);
                }
                return Some((handle, future));
            }
        }
        None
    }

    // Returns a rejected future to be dropped OUTSIDE the lock.
    fn park(&mut self, handle: Handle, future: BoxFuture) -> (bool, Option<BoxFuture>) {
        let Some(task) = self.tasks.get_mut(&handle) else {
            return (false, Some(future)); // cancel removed the entry
        };
        task.future = Some(future);
        if task.notified {
            self.ready.push_back(handle);
        }
        (task.notified, None)
    }
}

fn executor() -> &'static Executor {
    static EXECUTOR: OnceLock<Executor> = OnceLock::new();
    EXECUTOR.get_or_init(|| {
        let executor = Executor {
            state: Mutex::new(Scheduler::default()),
            signal: Condvar::new(),
            live_tasks: AtomicUsize::new(0),
        };
        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
            .clamp(1, MAX_WORKERS);
        for index in 0..workers {
            let _unused = std::thread::Builder::new()
                .name(format!("bffi-async-worker-{index}"))
                .spawn(worker_loop);
        }
        executor
    })
}

/// Wakes the executor when the future's own machinery (a channel, a
/// timer, a socket) decides the task is ready to poll again.
struct TaskWake(Handle);

impl Wake for TaskWake {
    fn wake(self: Arc<Self>) {
        schedule(self.0);
    }

    fn wake_by_ref(self: &Arc<Self>) {
        schedule(self.0);
    }
}

fn schedule(handle: Handle) {
    let executor = executor();
    let queued = executor
        .state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .notify(handle);
    if queued {
        executor.signal.notify_one();
    }
}

/// Remove the task under the scheduler lock, dropping any parked
/// future after releasing it (a future's Drop can itself wake tasks).
fn drop_parked(handle: Handle) {
    let _dropped = executor()
        .state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .tasks
        .remove(&handle);
}

pub(crate) fn live_tasks() -> u64 {
    executor().live_tasks.load(Ordering::Acquire) as u64
}

/// Registers and schedules a task; returns its handle.
pub(crate) fn launch(
    future: BoxFuture,
    detached: bool,
) -> Result<Handle, bffi_core::RegistryError> {
    let handle = task::register_mode(detached)?;
    let executor = executor();
    executor.live_tasks.fetch_add(1, Ordering::AcqRel);
    {
        let mut state = executor
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.tasks.insert(
            handle,
            Scheduled {
                future: Some(future),
                notified: false,
                retired: false,
            },
        );
        state.notify(handle);
    }
    executor.signal.notify_one();
    Ok(handle)
}

fn worker_loop() {
    loop {
        let (handle, future) = {
            let executor = executor();
            let mut state = executor
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            loop {
                if let Some(job) = state.take_ready() {
                    break job;
                }
                state = executor
                    .signal
                    .wait(state)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
            }
        };
        poll_task(handle, future);
    }
}

fn poll_task(handle: Handle, mut future: BoxFuture) {
    let Some(record) = task::record(handle) else {
        return;
    };
    if record.cancel_requested() {
        return;
    }

    let waker = Waker::from(Arc::new(TaskWake(handle)));
    let mut context = Context::from_waker(&waker);
    // SAFETY: the future is never moved after this pin; only polled
    // in place or dropped.
    let poll = catch_unwind(AssertUnwindSafe(|| future.as_mut().poll(&mut context)));

    match poll {
        Err(payload) => {
            // SAFETY: the Box payload must be dereferenced explicitly
            // so `panic_message` sees the payload object.
            let error = bffi_core::BffiError::new(ErrorCode::Panic, panic_message(&*payload));
            if record.mark_failed(error) {
                task_finished(handle);
                try_deliver(handle, &record);
            }
        }
        Ok(Poll::Ready(Ok(value))) => {
            if record.mark_completed(value) {
                task_finished(handle);
                try_deliver(handle, &record);
            }
        }
        Ok(Poll::Ready(Err(error))) => {
            if record.mark_failed(error) {
                task_finished(handle);
                try_deliver(handle, &record);
            }
        }
        Ok(Poll::Pending) => {
            // Cancellation removes the scheduler entry under the same
            // lock. It either drops a parked future or prevents this
            // worker from publishing the pending future again.
            let (queued, _dropped) = executor()
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .park(handle, future);
            if queued {
                executor().signal.notify_one();
            }
        }
    }
}

// A parked user future may have an expensive destructor. Reuse its
// existing ready slot to drop it on a worker. A racing poll already
// owns the future and cannot park it after removal.
pub(crate) fn retire_owned(handle: Handle) {
    let pool = executor();
    pool.live_tasks.fetch_sub(1, Ordering::AcqRel);
    let mut state = pool
        .state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(task) = state.tasks.get_mut(&handle) {
        if task.future.is_some() {
            task.retired = true;
            if state.notify(handle) {
                pool.signal.notify_one();
            }
        } else {
            state.tasks.remove(&handle);
        }
    }
}

/// Terminal bookkeeping for the transition winner: the live count
/// drops, any parked future is dropped and any registered aborter is
/// discarded. Callers that lose the transition must NOT call this
/// (the winner already did).
pub(crate) fn task_finished(handle: Handle) {
    executor().live_tasks.fetch_sub(1, Ordering::AcqRel);
    drop_parked(handle);
    take_aborter(handle);
}
/// The registered aborters of tasks running on foreign executors
/// (feature `tokio`): `cancel` runs the closure to abort the tokio
/// task immediately.
type Aborter = Box<dyn FnOnce() + Send>;
type Aborters = Mutex<HashMap<Handle, Aborter>>;

static ABORTERS: OnceLock<Aborters> = OnceLock::new();

fn aborters() -> &'static Aborters {
    ABORTERS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Registers an aborter closure for `handle` (foreign-executor tasks).
// Used only by the gated runtime module; dead in a default build.
#[cfg_attr(not(feature = "tokio"), allow(dead_code))]
pub(crate) fn register_aborter(handle: Handle, abort: Aborter) {
    aborters()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .insert(handle, abort);
}

/// Takes the aborter out (without running it).
fn take_aborter(handle: Handle) -> Option<Aborter> {
    aborters()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .remove(&handle)
}

/// Runs and removes the aborter for `handle`, if any.
#[cfg_attr(not(feature = "tokio"), allow(dead_code))]
pub(crate) fn run_aborter(handle: Handle) {
    if let Some(abort) = take_aborter(handle) {
        abort();
    }
}

/// The live-count increment for a freshly spawned task.
#[cfg_attr(not(feature = "tokio"), allow(dead_code))]
pub(crate) fn task_started() {
    executor().live_tasks.fetch_add(1, Ordering::AcqRel);
}

/// Enqueues the resolve/reject delivery when the task has an attached
/// resolver pair and its outcome was not delivered yet.
///
/// TARGETED delivery: the resolvers belong to the isolate that
/// attached them, so the job is queued on that thread's slot queue
/// (a departed worker leaves the delivery undeliverable - the
/// documented "do not stop a worker with live tasks" contract).
/// Pairs attached while the process was unbound keep the legacy
/// untargeted delivery.
pub(crate) fn try_deliver(handle: Handle, record: &TaskRecord) {
    if record.detached {
        task::release(handle);
        return;
    }
    // Order matters: the delivery slot is taken ONLY when there is a
    // terminal outcome - an attach-time attempt on a running task
    // must not consume it.
    let Some(resolvers) = record.resolver_pair() else {
        return;
    };
    let Some(outcome) = record.outcome_snapshot() else {
        return;
    };
    if !record.take_delivery_slot() {
        return;
    }
    task::release(handle);
    // The queued job owns retirement even if the owner slot disappears.
    let ticket = resolvers.completion.map(crate::v2::Ticket::new);
    let lane = ticket.as_ref().map_or(0, crate::v2::Ticket::generation);
    let job = Box::new(move || {
        if let Some(ticket) = ticket {
            let result = match outcome {
                Outcome::Done(AsyncValue::Unit) => Ok(()),
                Outcome::Failed { code, .. } => Err(code.as_u32()),
                Outcome::Cancelled => Err(17),
                _ => Err(19),
            };
            // SAFETY: bind_v2 accepts a live owner-thread completion only.
            unsafe { ticket.deliver(resolvers.resolve, result) };
        } else {
            deliver_on_js_thread(resolvers.resolve, resolvers.reject, outcome);
        }
    });
    let queued = if resolvers.thread == 0 {
        bffi_event_loop::enqueue(job)
    } else {
        bffi_event_loop::enqueue_lane(resolvers.thread, lane, job)
    };
    if queued.is_err() {
        // The event loop was stopped, or the owning isolate is gone:
        // the delivery is undeliverable (documented contract - do not
        // stop the loop or a worker with live tasks).
    }
}

/// Runs on the JS thread (event-loop drain): materializes the value
/// into the transient-buffer table and invokes the attached resolver
/// trampolines.
fn deliver_on_js_thread(resolve: usize, reject: usize, outcome: Outcome) {
    match outcome {
        Outcome::Done(value) => {
            let payload = value.encode();
            let Ok(buffer) =
                bffi_build::runtime::store_bytes(bffi_types::CopiedBuf::from_vec(payload))
            else {
                // The buffer table is full: nothing to resolve with.
                reject_with(reject, "task result storage is full");
                return;
            };
            // SAFETY: `resolve` is a bun:ffi JSCallback trampoline
            // declared as `(u64) -> void`; this job runs on the JS
            // thread, so calling it is legal.
            unsafe { resolve_by_ptr(resolve, buffer.as_u64()) };
        }
        Outcome::Failed { message, .. } => reject_with(reject, &message),
        Outcome::Cancelled => reject_with(reject, "task cancelled"),
    }
}

fn reject_with(reject: usize, message: &str) {
    // A cstring cannot represent an embedded NUL. Escape it rather
    // than truncate the message or silently leave the promise pending.
    let Ok(cstring) = std::ffi::CString::new(message.replace('\0', "\\0")) else {
        return; // replacement above has removed every interior NUL
    };
    // SAFETY: `reject` is a bun:ffi JSCallback trampoline declared as
    // `(cstring) -> void`; this job runs on the JS thread and the
    // CString outlives the call.
    unsafe { reject_by_ptr(reject, cstring.as_ptr()) };
}

// SAFETY: the caller guarantees `ptr` is a bun:ffi JSCallback
// trampoline with the declared `(u64) -> void` signature and that the
// call happens on the JS thread.
unsafe fn resolve_by_ptr(ptr: usize, value_handle: u64) {
    // SAFETY: any usize is a valid u64; the pointer validity contract
    // is documented above.
    let resolve: extern "C" fn(u64) = unsafe { std::mem::transmute(ptr) };
    resolve(value_handle);
}

// SAFETY: the caller guarantees `ptr` is a bun:ffi JSCallback
// trampoline with the declared `(cstring) -> void` signature, that the
// call happens on the JS thread, and that the cstring outlives the
// call.
unsafe fn reject_by_ptr(ptr: usize, message: *const std::os::raw::c_char) {
    // SAFETY: any usize is a valid usize; the pointer validity
    // contract is documented above.
    let reject: extern "C" fn(*const std::os::raw::c_char) = unsafe { std::mem::transmute(ptr) };
    reject(message);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task_handle() -> Handle {
        Handle::new(bffi_core::TypeTag(0x0500), 1, 0)
    }

    fn future() -> BoxFuture {
        Box::pin(std::future::pending())
    }

    #[test]
    fn wake_during_poll_is_requeued_after_pending() {
        let handle = task_handle();
        let mut state = Scheduler::default();
        state.tasks.insert(
            handle,
            Scheduled {
                future: Some(future()),
                notified: false,
                retired: false,
            },
        );
        assert!(state.notify(handle));
        let (_, future) = state.take_ready().expect("first poll");
        // Another worker cannot consume this wake while the first
        // worker owns the future, and repeated notifications coalesce.
        assert!(!state.notify(handle));
        assert!(!state.notify(handle));
        assert!(state.take_ready().is_none());
        let (queued, rejected) = state.park(handle, future);
        assert!(queued);
        assert!(rejected.is_none());
        assert_eq!(state.take_ready().expect("second poll").0, handle);
        assert!(state.take_ready().is_none());
    }

    #[test]
    fn pending_return_cannot_resurrect_cancelled_task() {
        let handle = task_handle();
        let mut state = Scheduler::default();
        state.tasks.insert(
            handle,
            Scheduled {
                future: Some(future()),
                notified: false,
                retired: false,
            },
        );
        assert!(state.notify(handle));
        let (_, future) = state.take_ready().expect("first poll");
        state.notify(handle);
        state.tasks.remove(&handle);
        let (queued, rejected) = state.park(handle, future);
        assert!(!queued);
        assert!(rejected.is_some());
        assert!(!state.notify(handle));
        assert!(state.take_ready().is_none());
    }
}
