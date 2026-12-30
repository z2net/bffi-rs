//! Explicit bounded-1 runtime. See docs/RUNTIME-V2.md.
#[doc(hidden)]
pub mod codec;
mod delivery;
mod error;
mod exports;
#[doc(hidden)]
pub mod instance;
mod metadata;
#[doc(hidden)]
pub use delivery::{set_wake, typed_pull, typed_push};
#[doc(hidden)]
pub use metadata::{ClassBinding, SyncProfile};
#[doc(hidden)]
pub mod owner;
use crate::{
    AsyncValue, BffiError,
    core::{Handle, HandleTable, TypeTag, catch_panic},
    dts::v2::Declaration,
    types::wire,
};
#[doc(hidden)]
pub use error::{Failure, Family, FamilyDef, ImmediateCause, WithContext, application};
use error::{framework, typed};
pub use metadata::Binding;
pub use metadata::{Mode, Profile};
use std::sync::{Arc, LazyLock, Mutex};

fn store(bytes: Vec<u8>) -> Option<u64> {
    if bytes.is_empty() {
        return None;
    }
    crate::build::runtime::store_bytes(bytes.into())
        .ok()
        .map(Handle::as_u64)
}

/// Common ABI boundary. Validate slots before evaluating any operation.
///
/// # Safety
/// Both non-null slots must be writable, aligned and disjoint.
#[doc(hidden)]
pub unsafe fn call<T>(
    out: *mut T,
    err: *mut u64,
    stage: &str,
    op: impl FnOnce() -> Result<T, Failure>,
) -> u32 {
    if err.is_null() {
        return 9;
    }
    // SAFETY: caller supplied a writable error slot.
    unsafe { err.write(0) };
    catch_panic(|| {
        let result = if out.is_null() {
            Err(framework(9, stage))
        } else {
            catch_panic(op).unwrap_or_else(|_| Err(framework(2, stage)))
        };
        match result {
            Ok(value) => {
                // SAFETY: non-null result slot checked before op.
                unsafe { out.write(value) };
                0
            }
            Err(Failure(code, bytes)) => {
                // SAFETY: the caller owns this slot and any published buffer.
                unsafe { err.write(store(bytes).unwrap_or(0)) };
                code
            }
        }
    })
    .unwrap_or(2)
}

/// # Safety
/// A non-null out must be writable for capacity bytes.
#[doc(hidden)]
pub unsafe fn probe(profile: &Profile, out: *mut u8, capacity: u32) -> u32 {
    if out.is_null() {
        return 9;
    }
    if capacity < 64 {
        return 10;
    }
    catch_panic(|| {
        let Ok(artifact) = profile.artifact() else {
            return 11;
        };
        // SAFETY: 64 writable bytes from the caller, distinct from the stack.
        unsafe { out.copy_from_nonoverlapping(artifact.probe.as_ptr(), 64) };
        0
    })
    .unwrap_or(2)
}

#[doc(hidden)]
pub fn manifest(profile: &Profile) -> Result<String, &'static str> {
    Ok(profile.artifact()?.json)
}

#[doc(hidden)]
pub fn sync<E: Into<BffiError>>(
    result: Result<u32, E>,
    error: Declaration,
) -> Result<u32, Failure> {
    result.map_err(|e| typed(e.into(), error, "sync.call"))
}

fn value(n: u32) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(9);
    wire::encode_f64(&mut bytes, f64::from(n));
    bytes
}

struct Task {
    outcome: Arc<Mutex<Option<Failure>>>,
    inner: Handle,
    owner: u64,
    // Transfer to Ticket before removal. A table reader may keep a
    // retired Arc<Task> alive beyond the last access to this resource.
    credit: Mutex<Option<Arc<owner::Credit>>>,
}
static TASKS: LazyLock<HandleTable<Task>> = LazyLock::new(|| HandleTable::new(TypeTag(0x0501)));

#[doc(hidden)]
pub fn task<E: Into<BffiError>, F: Future<Output = Result<u32, E>> + Send + 'static>(
    future: F,
    error: Declaration,
) -> Result<u64, Failure> {
    tracked_task(future, error, None)
}
#[doc(hidden)]
pub fn tracked_task<E: Into<BffiError>, F: Future<Output = Result<u32, E>> + Send + 'static>(
    future: F,
    error: Declaration,
    credit: Option<Arc<owner::Credit>>,
) -> Result<u64, Failure> {
    submit(
        async move {
            match future.await {
                Ok(v) => Failure(0, value(v)),
                Err(e) => typed(e.into(), error, "async.reject"),
            }
        },
        credit,
    )
}
#[doc(hidden)]
pub fn typed_task<T: codec::Typed, E: Family>(
    future: impl Future<Output = Result<T, E>> + Send + 'static,
    credit: Option<Arc<owner::Credit>>,
) -> Result<u64, Failure> {
    submit(
        async move {
            match future.await {
                Ok(v) => codec::frame(v).map_or_else(|f| f, |bytes| Failure(0, bytes)),
                Err(e) => application(e, "async.reject"),
            }
        },
        credit,
    )
}
fn submit(
    future: impl Future<Output = Failure> + Send + 'static,
    credit: Option<Arc<owner::Credit>>,
) -> Result<u64, Failure> {
    let stage = "async.attach";
    if credit.as_ref().is_some_and(|c| c.closing()) {
        return Err(framework(4, stage));
    }
    crate::bffi_callback::set_js_thread().map_err(|_| framework(12, stage))?;
    let owner = crate::bffi_callback::binding_thread();
    // Keep the typed outcome intact. Only the executor's winning Done
    // transition permits taking it. A losing future never publishes a buffer.
    let outcome = Arc::new(Mutex::new(None));
    let producer = Arc::clone(&outcome);
    let work = async move {
        let result = future.await;
        *producer
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(result);
        Ok(AsyncValue::Unit)
    };
    let inner = match &credit {
        None => crate::spawn(work),
        Some(c) => crate::spawn(owner::Tracked {
            future: Box::pin(work),
            _credit: c.clone(),
        }),
    }
    .map_err(|_| framework(5, stage))?;
    TASKS
        .insert(Arc::new(Task {
            inner,
            owner,
            outcome,
            credit: Mutex::new(credit.clone()),
        }))
        .inspect(|h| {
            if let Some(c) = &credit {
                c.register(*h)
            }
        })
        .map(Handle::as_u64)
        .map_err(|_| {
            if credit.is_some() {
                crate::bffi_async::discard_owned(inner);
            } else {
                crate::bffi_async::discard(inner);
            }
            framework(5, stage)
        })
}

use std::sync::atomic::{AtomicU64, Ordering};
static UNDELIVERED: AtomicU64 = AtomicU64::new(0);

/// Process-local count of v2 completion jobs dropped before delivery.
/// This is diagnostic only and cannot acknowledge native shutdown.
pub fn undelivered() -> u64 {
    UNDELIVERED.load(Ordering::Relaxed)
}

pub(crate) struct Ticket {
    handle: Handle,
    status: Option<u32>,
    queued_at: Option<std::time::Instant>,
    wait_ns: u64,
    credit: Option<Arc<owner::Credit>>,
}
impl Drop for Ticket {
    fn drop(&mut self) {
        TASKS.remove(self.handle);
        if let Some(c) = &self.credit {
            c.finish(self.status, self.wait_ns);
        }
        if self.status.is_none() {
            UNDELIVERED.fetch_add(1, Ordering::Relaxed);
        }
    }
}
impl Ticket {
    pub(crate) fn generation(&self) -> u64 {
        self.credit.as_deref().map_or(0, owner::Credit::generation)
    }

    pub(crate) fn new(handle: Handle) -> Self {
        let credit = TASKS.get(handle).and_then(|t| {
            t.credit
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take()
        });
        if let Some(c) = &credit {
            c.queue();
        }
        Self {
            handle,
            status: None,
            queued_at: credit.as_ref().map(|_| std::time::Instant::now()),
            wait_ns: 0,
            credit,
        }
    }
    pub(crate) unsafe fn deliver(mut self, ptr: usize, result: Result<(), u32>) {
        if let Some(start) = self.queued_at {
            self.wait_ns = start.elapsed().as_nanos().min(u128::from(u64::MAX)) as u64;
        }
        let Failure(code, bytes) = match result {
            Ok(()) => TASKS
                .get(self.handle)
                .and_then(|task| {
                    task.outcome
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .take()
                })
                .unwrap_or_else(|| framework(19, "async.reject")),
            Err(code) => framework(code, "async.reject"),
        };
        let buffer = store(bytes).unwrap_or(0);
        let status = if code == 0 && buffer == 0 { 5 } else { code };
        // SAFETY: bind_v2 requires a live owner-thread trampoline of this ABI.
        let complete: extern "C" fn(u32, u64) = unsafe { std::mem::transmute(ptr) };
        complete(status, buffer);
        self.status = Some(status);
    }
}

/// # Safety
/// For attach, complete must be an owner-thread (u32,u64) JS callback
/// retained through delivery. Other operations never invoke this argument.
#[doc(hidden)]
pub unsafe fn control(raw: u64, op: &str, complete: u64) -> Result<(), Failure> {
    let h = Handle::from_raw(raw);
    let bad = || framework(4, "async.attach");
    let t = TASKS.get(h).ok_or_else(bad)?;
    if t.owner != crate::bffi_callback::binding_thread() {
        return Err(framework(12, "async.attach"));
    }
    // A transferred credit means the inner record has already been
    // retired, so neither discard nor cancel can win that race.
    let owned = t
        .credit
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .is_some();
    match op {
        // SAFETY: callback lifetime and ABI are the caller's obligation.
        "attach" => unsafe { crate::bffi_async::bind_v2(t.inner, h, complete as usize) }
            .map_err(|c| framework(c, "async.attach")),
        "discard" => {
            let discard = if owned {
                crate::bffi_async::discard_owned
            } else {
                crate::bffi_async::discard
            };
            if !discard(t.inner) {
                return Err(bad());
            }
            TASKS.remove(h);
            Ok(())
        }
        "cancel" => {
            let cancel = if owned {
                crate::bffi_async::cancel_owned
            } else {
                crate::bffi_async::cancel
            };
            cancel(t.inner).then_some(()).ok_or_else(bad)
        }
        _ => Err(bad()),
    }
}

// Fixed bindings keep returning one item. Typed bindings honor the batch limit.
type Pull = Box<dyn FnMut(u32) -> Option<Result<Vec<u8>, Failure>> + Send>;
struct Stream {
    owner: u64,
    pull: Mutex<Option<Pull>>,
    push: Option<delivery::Endpoint>,
    _credit: Option<Arc<owner::Credit>>,
}
static STREAMS: LazyLock<HandleTable<Stream>> = LazyLock::new(|| HandleTable::new(TypeTag(0x0601)));

#[doc(hidden)]
pub fn stream<
    E: Into<BffiError>,
    I: Iterator<Item = Result<Result<u32, E>, E>> + Send + 'static,
>(
    iter: I,
    error: Declaration,
) -> Result<u64, Failure> {
    tracked_stream(iter, error, None)
}
#[doc(hidden)]
pub fn tracked_stream<
    E: Into<BffiError>,
    I: Iterator<Item = Result<Result<u32, E>, E>> + Send + 'static,
>(
    mut iter: I,
    error: Declaration,
    credit: Option<Arc<owner::Credit>>,
) -> Result<u64, Failure> {
    let pull = Box::new(move |_| {
        let item = iter.next()?;
        Some((|| {
            let (kind, bytes) = match item {
                Ok(Ok(v)) => (0, value(v)),
                Ok(Err(e)) => {
                    let failure = typed(e.into(), error, "stream.item");
                    if failure.0 < 4096 || failure.1.is_empty() {
                        return Err(framework(
                            if failure.0 >= 4096 { 5 } else { failure.0 },
                            "stream.next",
                        ));
                    }
                    (1, failure.1)
                }
                Err(e) => return Err(typed(e.into(), error, "stream.producer")),
            };
            chunk(kind, bytes)
        })())
    });
    register_pull(pull, credit)
}
fn chunk(kind: u8, bytes: Vec<u8>) -> Result<Vec<u8>, Failure> {
    let mut chunk = Vec::new();
    chunk
        .try_reserve_exact(10 + bytes.len())
        .map_err(|_| framework(5, "stream.next"))?;
    wire::encode_seq_header(&mut chunk, 1);
    chunk.push(kind);
    chunk.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    chunk.extend(bytes);
    Ok(chunk)
}
fn register_pull(pull: Pull, credit: Option<Arc<owner::Credit>>) -> Result<u64, Failure> {
    register(pull, credit, None)
}
fn register(
    pull: Pull,
    credit: Option<Arc<owner::Credit>>,
    push: Option<delivery::Endpoint>,
) -> Result<u64, Failure> {
    if credit.as_ref().is_some_and(|c| c.closing()) {
        return Err(framework(4, "sync.call"));
    }
    let owner = crate::bffi_callback::current_thread_id();
    STREAMS
        .insert(Arc::new(Stream {
            owner,
            pull: Mutex::new(Some(pull)),
            push,
            _credit: credit.clone(),
        }))
        .inspect(|h| {
            if let Some(c) = &credit {
                c.register(*h)
            }
        })
        .map(Handle::as_u64)
        .map_err(|_| framework(5, "sync.call"))
}

fn get(raw: u64) -> Result<(Handle, Arc<Stream>), Failure> {
    let h = Handle::from_raw(raw);
    let s = STREAMS.get(h).ok_or_else(|| framework(4, "stream.next"))?;
    if s.owner != crate::bffi_callback::current_thread_id() {
        return Err(framework(12, "stream.next"));
    }
    Ok((h, s))
}
#[doc(hidden)]
pub fn next(raw: u64, max: u32) -> Result<u64, Failure> {
    let stage = "stream.next";
    if !(1..=1024).contains(&max) {
        return Err(framework(11, stage));
    }
    let (h, s) = get(raw)?;
    // A nested pull sees None. Never hold a guard across user iteration.
    let mut pull = s
        .pull
        .try_lock()
        .map_err(|_| framework(16, stage))?
        .take()
        .ok_or_else(|| framework(16, stage))?;
    let result = match catch_panic(|| pull(max)) {
        Ok(Some(Ok(bytes))) => store(bytes).ok_or_else(|| framework(5, stage)),
        Ok(Some(Err(e))) => Err(e),
        Ok(None) => Ok(0),
        Err(_) => Err(framework(2, "stream.producer")),
    };
    if !matches!(result,Ok(v) if v!=0) && !matches!(result, Err(Failure(14, _))) {
        STREAMS.remove(h);
    } else {
        *s.pull
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(pull);
    }
    result
}

#[doc(hidden)]
pub fn stream_control(raw: u64, drop_slot: bool) -> Result<(), Failure> {
    let (h, _) = get(raw)?;
    // Removing the entry revokes any armed wake before cancelling work.
    if drop_slot {
        STREAMS.remove(h);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dts::ErrorDef;
    const EMPTY: Declaration = Declaration::Error(
        ErrorDef {
            js_name: "Empty",
            docs: &[],
            variants: &[],
        },
        &[],
    );

    #[test]
    fn failed_attach_leaves_the_task_discardable() {
        let task = task(std::future::pending::<Result<u32, BffiError>>(), EMPTY)
            .unwrap_or_else(|_| panic!("spawn"));
        assert!(matches!(
            // SAFETY: null is explicitly rejected before the address can be used.
            unsafe { control(task, "attach", 0) },
            Err(Failure(9, _))
        ));
        // SAFETY: discard takes no callback.
        assert!(unsafe { control(task, "discard", 0) }.is_ok());
        assert!(!TASKS.contains(Handle::from_raw(task)));
    }

    #[test]
    fn invalid_pull_does_not_advance_and_drop_retires() {
        let h = stream::<BffiError, _>(std::iter::once(Ok(Ok(1))), EMPTY)
            .unwrap_or_else(|_| panic!("stream"));
        assert!(matches!(next(h, 0), Err(Failure(11, _))));
        assert!(matches!(next(h, 1025), Err(Failure(11, _))));
        let chunk = next(h, 1024).unwrap_or_else(|_| panic!("chunk"));
        let buf = Handle::from_raw(chunk);
        assert_eq!(crate::build::runtime::buffer_len(buf), 19);
        assert!(crate::build::runtime::free_buffer(buf));
        assert!(stream_control(h, true).is_ok());
        assert!(!STREAMS.contains(Handle::from_raw(h)));
    }
}
