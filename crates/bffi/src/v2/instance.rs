//! Owner-local instances are separate from v1's Send + Sync ObjectWrap.
//! A process-unique (per loaded image), never recycled ticket plus dynamic
//! type and owner generation are checked on the thread of construction.
use super::{Failure, framework};
use std::{
    any::Any,
    cell::RefCell,
    collections::HashMap,
    rc::Rc,
    sync::Arc,
    sync::atomic::{AtomicU64, Ordering},
};
struct Entry {
    owner: u64,
    value: Rc<dyn Any>,
}
thread_local! {static LIVE:RefCell<HashMap<u64,Entry>>=RefCell::default();}
fn invalid() -> Failure {
    framework(4, "sync.call")
}

pub(super) fn registered(owner: u64) -> u64 {
    LIVE.with(|live| {
        live.borrow()
            .values()
            .filter(|entry| entry.owner == owner)
            .count() as u64
    })
}

pub fn insert<T: 'static>(owner: u64, value: T) -> Result<u64, Failure> {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    #[allow(deprecated, reason = "Atomic try_update is unstable on Rust 1.88")]
    let ticket = NEXT
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |x| x.checked_add(1))
        .map_err(|_| invalid())?;
    LIVE.with(|live| {
        live.borrow_mut().insert(
            ticket,
            Entry {
                owner,
                value: Rc::new(value),
            },
        )
    });
    Ok(ticket)
}
fn lookup(owner: u64, ticket: u64) -> Result<Rc<dyn Any>, Failure> {
    LIVE.with(|live| {
        live.borrow()
            .get(&ticket)
            .filter(|e| e.owner == owner)
            .map(|e| e.value.clone())
    })
    .ok_or_else(invalid)
}
pub fn borrow<T: 'static>(owner: u64, ticket: u64) -> Result<Rc<T>, Failure> {
    lookup(owner, ticket)?.downcast().map_err(|_| invalid())
}

// Only opt-in async classes carry an executor-safe reference. Retain the
// local Rc for all others, including classes with thread-affine fields.
struct Shared<T>(Arc<T>);
pub fn insert_shared<T: Send + Sync + 'static>(owner: u64, value: T) -> Result<u64, Failure> {
    insert(owner, Shared(Arc::new(value)))
}
pub fn for_task<T: Send + Sync + 'static>(owner: u64, ticket: u64) -> Result<Arc<T>, Failure> {
    let entry = borrow::<Shared<T>>(owner, ticket).map_err(|_| framework(4, "async.attach"))?;
    Ok(Arc::clone(&entry.0))
}

// Getters and release are emitted with the struct, before the impl chooses
// storage. Drop the table borrow before entering any user method.
pub fn with<T: 'static, R>(
    owner: u64,
    ticket: u64,
    read: impl FnOnce(&T) -> R,
) -> Result<R, Failure> {
    let held = lookup(owner, ticket)?;
    let value = held
        .downcast_ref::<T>()
        .or_else(|| held.downcast_ref::<Shared<T>>().map(|s| s.0.as_ref()))
        .ok_or_else(invalid)?;
    Ok(read(value))
}
// Removal consumes the caller's ownership even after owner shutdown.
// No table borrow survives into user code (including Drop). In-flight
// calls retain their own strong reference until the call returns.
pub fn release<T: 'static>(owner: u64, ticket: u64) -> Result<(), Failure> {
    with::<T, _>(owner, ticket, |_| {
        LIVE.with(|live| live.borrow_mut().remove(&ticket));
    })
}
#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    #[test]
    fn task_retains_only_the_accepted_instance() {
        let id = insert_shared(1, 7u32).ok().unwrap();
        assert!(for_task::<u32>(2, id).is_err());
        let task = for_task::<u32>(1, id).ok().unwrap();
        let weak = Arc::downgrade(&task);
        assert!(release::<u32>(1, id).is_ok());
        assert!(for_task::<u32>(1, id).is_err());
        assert_eq!(*task, 7);
        drop(task);
        assert!(weak.upgrade().is_none());
    }
    #[test]
    fn scoped_release() {
        let id = insert(1, 7u32).ok().unwrap();
        assert!(release::<u32>(2, id).is_err());
        assert!(release::<i32>(1, id).is_err());
        let held = borrow::<u32>(1, id).ok().unwrap();
        assert!(release::<u32>(1, id).is_ok());
        assert!(borrow::<u32>(1, id).is_err());
        assert!(release::<u32>(1, id).is_err());
        assert_eq!(*held, 7);
        let weak = Rc::downgrade(&held);
        drop(held);
        assert!(weak.upgrade().is_none());
    }
}
