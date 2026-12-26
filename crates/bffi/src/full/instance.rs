//! Owner-affine instance storage. Only shared state enters the handoff table.
use std::any::Any;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::{Arc, Mutex, Weak};

use super::hooks::Owner;
use super::owner::{self, Participant, Participation, PoolBudget};
use super::sync::Runtime;

type Shared = dyn Any + Send + Sync;

pub enum Value {
    Local(Box<dyn Any>),
    Shared(Arc<Shared>),
}

impl Value {
    pub fn local<T: 'static>(value: T) -> Self {
        Self::Local(Box::new(value))
    }
    pub fn shared<T: Send + Sync + 'static>(value: T) -> Self {
        Self::Shared(Arc::new(value))
    }

    pub fn arc<T: Send + Sync + 'static>(&self) -> Option<Arc<T>> {
        match self {
            Self::Shared(value) => Arc::clone(value).downcast::<T>().ok(),
            Self::Local(_) => None,
        }
    }

    pub fn get<T: 'static>(&self) -> Option<&T> {
        match self {
            Self::Local(value) => value.downcast_ref(),
            Self::Shared(value) => value.downcast_ref(),
        }
    }
}

pub trait Poolable: 'static {
    fn reset(&mut self) -> Result<(), crate::BffiError>;
    fn retained_bytes(&self) -> u64;
}

pub struct Pool {
    pub capacity: usize,
    pub max_bytes: usize,
    pub factory: fn() -> Value,
    pub reset: fn(&mut Value) -> Result<(), crate::BffiError>,
    pub weight: fn(&Value) -> u64,
}

/// Generated class binding. Trait bounds apply where ownership is declared.
///
/// Declaring clone support requires the concrete class to implement `Clone`.
///
/// ```compile_fail,E0277
/// use bffi::bffi_export_class;
///
/// struct NonClone(u32);
///
/// #[bffi_export_class(clone)]
/// impl NonClone {
///     #[bffi_constructor]
///     pub fn new() -> Self { Self(0) }
///     pub fn value(&self) -> u32 { self.0 }
/// }
/// ```
///
/// An owner-local class cannot opt into sharing with `Rc` state.
///
/// ```compile_fail,E0277
/// use bffi::bffi_export_class;
/// use std::rc::Rc;
///
/// struct OwnerLocal(Rc<String>);
///
/// #[bffi_export_class(shared)]
/// impl OwnerLocal {
///     #[bffi_constructor]
///     pub fn new() -> Self { Self(Rc::new(String::new())) }
///     pub fn value(&self) -> String { self.0.as_ref().clone() }
/// }
/// ```
pub struct Class {
    pub descriptor: fn(&super::error::Families) -> super::contract::Descriptor,
    pub rows: &'static [Row],
    pub shared: bool,
    pub clone_value: Option<fn(&Value) -> Option<Value>>,
    pub pool: Option<Pool>,
}

pub type Prepared<'a> = Box<
    dyn FnOnce(
            Receiver<'_>,
            super::delivery::Codec,
            &mut super::value::Writer,
        ) -> Result<Output, super::error::Failure>
        + 'a,
>;
pub type Prepare = for<'a> fn(
    &'a [u8],
    &super::sync::CallContext<'_>,
    &super::delivery::Codec,
) -> Result<Prepared<'a>, super::error::Failure>;

pub struct Row {
    pub descriptor: fn(&super::error::Families) -> super::contract::Descriptor,
    pub prepare: Prepare,
    pub result_bytes: usize,
}

pub enum Receiver<'a> {
    None,
    Read(&'a Value),
    Write(&'a mut Value),
    Take(Value),
}

pub enum Output {
    Frame,
    Instance(Value),
    Delivery(super::delivery::Start),
}

struct Entry {
    owner: Owner,
    class: u32,
    value: RefCell<Value>,
    poisoned: Cell<bool>,
    credit: Option<Participation>,
    pool: Option<PoolBudget>,
    _pool_drop: Option<PoolDrop>,
}

impl Drop for Entry {
    fn drop(&mut self) {
        if self.pool.is_some() {
            let _work = PoolWork::begin_existing(self.owner, self.class);
            let value = std::mem::replace(self.value.get_mut(), Value::local(()));
            let _ = super::sync::safe("pool.reset", "$.pool", || {
                drop(value);
                Ok(())
            });
        }
        // The ledger guards drop after the object.
    }
}

struct WeakEntry {
    class: u32,
    value: Weak<Shared>,
    _credit: Participation,
}

#[derive(Default)]
struct Local {
    instances: HashMap<u64, Rc<Entry>>,
    weak: HashMap<u64, WeakEntry>,
    idle: HashMap<u32, Vec<Rc<Entry>>>,
    busy_pools: Vec<u32>,
}

thread_local! {
    static OWNERS: RefCell<HashMap<u64, Local>> = RefCell::default();
}

struct Pending {
    source: Owner,
    target: Owner,
    class: u32,
    value: Arc<Shared>,
    _holds: (Participation, Participation),
}

#[derive(Clone, Default)]
pub(super) struct Handoffs(Arc<Mutex<HashMap<u64, Pending>>>);

impl Handoffs {
    pub(super) fn close(&self, raw: u64) {
        let pending = {
            let mut handoffs = self
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            handoffs
                .extract_if(|_, entry| entry.source.raw() == raw || entry.target.raw() == raw)
                .map(|(_, value)| value)
                .collect::<Vec<_>>()
        };
        drop(pending);
    }
}

#[derive(Default)]
pub struct PoolCounters {
    pub factory: std::sync::atomic::AtomicU64,
    pub reset: std::sync::atomic::AtomicU64,
    pub drop: std::sync::atomic::AtomicU64,
}

fn access<R>(owner: Owner, work: impl FnOnce(&mut Local) -> R) -> R {
    OWNERS.with(|owners| work(owners.borrow_mut().entry(owner.raw()).or_default()))
}

fn remove(owner: Owner, raw: u64) -> Option<Rc<Entry>> {
    access(owner, |state| state.instances.remove(&raw))
}

fn get(owner: Owner, class: Option<u32>, raw: u64) -> Result<Rc<Entry>, u32> {
    OWNERS
        .with(|owners| {
            owners
                .borrow()
                .get(&owner.raw())
                .and_then(|state| state.instances.get(&raw))
                .cloned()
        })
        .filter(|entry| class.is_none_or(|class| entry.class == class))
        .ok_or(4)
}

fn require_open(runtime: &Runtime, owner: Owner) -> Result<(), u32> {
    if runtime.is_closing(owner)? {
        return Err(4);
    }
    Ok(())
}

impl Runtime {
    pub(super) fn insert_instance(
        &self,
        owner: Owner,
        class: u32,
        value: Value,
    ) -> Result<u64, u32> {
        let credit = self.participate(owner, Participant::Instance)?;
        self.publish_instance(owner, class, value, credit)
    }

    pub(super) fn publish_instance(
        &self,
        owner: Owner,
        class: u32,
        value: Value,
        credit: Participation,
    ) -> Result<u64, u32> {
        self.insert_fresh(
            owner,
            Entry {
                owner,
                class,
                value: RefCell::new(value),
                poisoned: Cell::new(false),
                credit: Some(credit),
                pool: None,
                _pool_drop: None,
            },
        )
    }

    fn insert_fresh(&self, owner: Owner, entry: Entry) -> Result<u64, u32> {
        self.insert_unique(owner, Rc::new(entry))
    }

    fn insert_unique(&self, owner: Owner, entry: Rc<Entry>) -> Result<u64, u32> {
        let raw = owner::generation()?;
        access(owner, |state| state.instances.insert(raw, entry));
        Ok(raw)
    }

    pub(super) fn instance_read<R>(
        &self,
        owner: Owner,
        class: u32,
        raw: u64,
        work: impl FnOnce(&Value) -> R,
    ) -> Result<R, u32> {
        let _loan = self.participate(owner, Participant::ReadLoan)?;
        let entry = get(owner, Some(class), raw)?;
        if entry.poisoned.get() {
            return Err(4);
        }
        let value = entry.value.try_borrow().map_err(|_| 16u32)?;
        struct Poison {
            owner: Owner,
            raw: u64,
            pooled: bool,
        }
        impl Drop for Poison {
            fn drop(&mut self) {
                if self.pooled && std::thread::panicking() {
                    drop(remove(self.owner, self.raw));
                }
            }
        }
        let _poison = Poison {
            owner,
            raw,
            pooled: entry.pool.is_some(),
        };
        let result = work(&value);
        if let Some(pool) = self.classes[class as usize].pool.as_ref()
            && (pool.weight)(&value) > (pool.max_bytes / pool.capacity) as u64
        {
            drop(remove(owner, raw));
            return Err(8);
        }
        Ok(result)
    }

    pub(super) fn instance_exclusive<R>(
        &self,
        owner: Owner,
        class: u32,
        raw: u64,
        consume: bool,
        admitted: &mut u32,
        work: impl FnOnce(Receiver<'_>) -> R,
    ) -> Result<R, u32> {
        let _loan = self.participate(owner, Participant::WriteLoan)?;
        let entry = get(owner, Some(class), raw)?;
        if entry.pool.is_some() || entry.poisoned.get() {
            return Err(4);
        }
        let mut value = entry.value.try_borrow_mut().map_err(|_| 16u32)?;
        if !matches!(&*value, Value::Local(_)) {
            return Err(11);
        }
        if consume {
            drop(value);
            drop(entry);
            let entry = remove(owner, raw).ok_or(4u32)?;
            let mut entry = Rc::try_unwrap(entry).map_err(|entry| {
                access(owner, |state| state.instances.insert(raw, entry));
                16u32
            })?;
            *admitted = 1;
            let _credit = entry.credit.take();
            let owned = std::mem::replace(entry.value.get_mut(), Value::local(()));
            return Ok(work(Receiver::Take(owned)));
        }
        *admitted = 1;
        struct Poison<'a>(&'a Cell<bool>);
        impl Drop for Poison<'_> {
            fn drop(&mut self) {
                if std::thread::panicking() {
                    self.0.set(true);
                }
            }
        }
        let _poison = Poison(&entry.poisoned);
        Ok(work(Receiver::Write(&mut value)))
    }

    pub(super) fn release_instance(&self, owner: Owner, raw: u64) -> Result<(), u32> {
        self.is_closing(owner)?;
        let entry = get(owner, None, raw)?;
        if entry.pool.is_some() {
            return Err(11);
        }
        drop(entry.value.try_borrow().map_err(|_| 16u32)?);
        drop(remove(owner, raw));
        Ok(())
    }

    pub(super) fn clone_instance(&self, owner: Owner, raw: u64) -> Result<u64, u32> {
        require_open(self, owner)?;
        let entry = get(owner, None, raw)?;
        let clone = self.classes[entry.class as usize]
            .clone_value
            .ok_or(11u32)?;
        let credit = self.participate(owner, Participant::Instance)?;
        let value = self
            .instance_read(owner, entry.class, raw, clone)?
            .ok_or(19u32)?;
        require_open(self, owner)?;
        self.insert_fresh(
            owner,
            Entry {
                owner,
                class: entry.class,
                value: RefCell::new(value),
                poisoned: Cell::new(false),
                credit: Some(credit),
                pool: None,
                _pool_drop: None,
            },
        )
    }

    fn shared_instance(&self, owner: Owner, raw: u64) -> Result<(u32, Arc<Shared>), u32> {
        require_open(self, owner)?;
        let entry = get(owner, None, raw)?;
        let value = entry.value.try_borrow().map_err(|_| 16u32)?;
        if !self.classes[entry.class as usize].shared {
            return Err(11);
        }
        let Value::Shared(value) = &*value else {
            return Err(11);
        };
        Ok((entry.class, Arc::clone(value)))
    }

    pub(super) fn retain_instance(&self, owner: Owner, raw: u64) -> Result<u64, u32> {
        let (class, value) = self.shared_instance(owner, raw)?;
        self.insert_instance(owner, class, Value::Shared(value))
    }

    pub(super) fn downgrade_instance(&self, owner: Owner, raw: u64) -> Result<u64, u32> {
        let (class, value) = self.shared_instance(owner, raw)?;
        let credit = self.participate(owner, Participant::Weak)?;
        let raw = owner::generation()?;
        let entry = WeakEntry {
            class,
            value: Arc::downgrade(&value),
            _credit: credit,
        };
        access(owner, |state| state.weak.insert(raw, entry));
        Ok(raw)
    }

    pub(super) fn upgrade_instance(&self, owner: Owner, raw: u64) -> Result<u64, u32> {
        require_open(self, owner)?;
        let (class, value) = access(owner, |state| {
            state
                .weak
                .get(&raw)
                .map(|entry| (entry.class, entry.value.upgrade()))
        })
        .ok_or(4u32)?;
        value.map_or(Ok(0), |value| {
            self.insert_instance(owner, class, Value::Shared(value))
        })
    }

    pub(super) fn release_weak(&self, owner: Owner, raw: u64) -> Result<(), u32> {
        self.is_closing(owner)?;
        access(owner, |state| state.weak.remove(&raw))
            .ok_or(4u32)
            .map(drop)
    }

    pub(super) fn export_instance(
        &self,
        source: Owner,
        raw: u64,
        target: Owner,
        mode: u32,
    ) -> Result<u64, u32> {
        if mode > 1 {
            return Err(11);
        }
        let (class, value) = self.shared_instance(source, raw)?;
        let token = (u64::from(class + 1) << 48) | owner::image_generation()?;
        {
            let mut handoffs = self
                .handoffs
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let holds = self.participate_handoff(source, target)?;
            handoffs.insert(
                token,
                Pending {
                    source,
                    target,
                    class,
                    value,
                    _holds: holds,
                },
            );
            if mode == 1 {
                // The pending entry holds the same Arc through this removal.
                drop(remove(source, raw));
            }
        }
        Ok(token)
    }

    pub(super) fn import_instance(&self, target: Owner, token: u64) -> Result<u64, u32> {
        require_open(self, target)?;
        let mut handoffs = self
            .handoffs
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let pending = handoffs
            .get(&token)
            .filter(|entry| entry.target == target)
            .ok_or(4u32)?;
        self.check_handoff(pending.source, target)?;
        let raw = self.insert_instance(
            target,
            pending.class,
            Value::Shared(Arc::clone(&pending.value)),
        )?;
        let pending = handoffs.remove(&token);
        drop(handoffs);
        drop(pending);
        Ok(raw)
    }

    pub(super) fn revoke_export(&self, source: Owner, token: u64) -> Result<(), u32> {
        self.is_closing(source)?;
        let mut handoffs = self
            .handoffs
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !handoffs
            .get(&token)
            .is_some_and(|entry| entry.source == source)
        {
            return Err(4);
        }
        let pending = handoffs.remove(&token);
        drop(handoffs);
        drop(pending);
        Ok(())
    }

    pub(super) fn close_instances(&self, owner: Owner) {
        self.handoffs.close(owner.raw());
        let state = OWNERS.with(|owners| owners.borrow_mut().remove(&owner.raw()));
        drop(state);
    }
}

struct PoolDrop(Arc<PoolCounters>);
impl Drop for PoolDrop {
    fn drop(&mut self) {
        self.0
            .drop
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }
}

struct PoolWork {
    owner: Owner,
    class: u32,
}
impl PoolWork {
    fn begin_existing(owner: Owner, class: u32) -> Option<Self> {
        OWNERS
            .try_with(|owners| {
                let mut owners = owners.borrow_mut();
                let state = owners.get_mut(&owner.raw())?;
                if state.busy_pools.contains(&class) {
                    return None;
                }
                state.busy_pools.push(class);
                Some(Self { owner, class })
            })
            .ok()
            .flatten()
    }
}
impl Drop for PoolWork {
    fn drop(&mut self) {
        let _ = OWNERS.try_with(|owners| {
            if let Some(state) = owners.borrow_mut().get_mut(&self.owner.raw()) {
                state.busy_pools.retain(|class| *class != self.class);
            }
        });
    }
}

impl Runtime {
    pub(super) fn acquire_pool(
        &self,
        owner: Owner,
        class: u32,
    ) -> Result<u64, super::error::Failure> {
        use super::sync::reason;
        const STAGE: &str = "pool.admit";
        let failure = |code| reason(code, STAGE, "$.pool");
        let pool = self
            .classes
            .get(class as usize)
            .and_then(|class| class.pool.as_ref())
            .ok_or_else(|| failure(11))?;
        let idle = access(owner, |state| {
            if state.busy_pools.contains(&class) {
                return Err(16u32);
            }
            let idle = state.idle.get_mut(&class).and_then(Vec::pop);
            if idle.is_none()
                && state
                    .instances
                    .values()
                    .filter(|entry| entry.class == class)
                    .count()
                    >= pool.capacity
            {
                return Err(5);
            }
            state.busy_pools.push(class);
            Ok(idle)
        })
        .map_err(failure)?;
        let _work = PoolWork { owner, class };
        let weight = pool.max_bytes / pool.capacity;
        let mut unique = if let Some(idle) = idle {
            idle
        } else {
            let _factory = self
                .participate(owner, Participant::Factory)
                .map_err(failure)?;
            let budget = self.reserve_pool(owner, weight).map_err(failure)?;
            self.pool_counters
                .factory
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let value = (pool.factory)();
            Rc::new(Entry {
                owner,
                class,
                value: RefCell::new(value),
                poisoned: Cell::new(false),
                credit: None,
                pool: Some(budget),
                _pool_drop: Some(PoolDrop(Arc::clone(&self.pool_counters))),
            })
        };
        let entry = Rc::get_mut(&mut unique).ok_or_else(|| failure(16))?;
        if (pool.weight)(entry.value.get_mut()) > weight as u64 {
            return Err(failure(8));
        }
        // set_leased checks the owner thread and closing flag under the same ledger lock.
        entry
            .pool
            .as_mut()
            .ok_or_else(|| failure(19))?
            .set_leased(true)
            .map_err(failure)?;
        self.insert_unique(owner, unique).map_err(failure)
    }

    pub(super) fn return_pool(
        &self,
        owner: Owner,
        raw: u64,
        closing: bool,
    ) -> Result<(), super::error::Failure> {
        use super::sync::{reason, safe};
        let failure = |code| reason(code, "pool.admit", "$.pool");
        // A refused return keeps the ticket live. No user code or Entry drop
        // while TLS is borrowed. Removing the key commits the return.
        let (class, reset, mut unique) = access(owner, |state| {
            let std::collections::hash_map::Entry::Occupied(mut slot) = state.instances.entry(raw)
            else {
                return Err(4u32);
            };
            let entry = slot.get();
            if entry.pool.is_none() {
                return Err(11);
            }
            drop(entry.value.try_borrow_mut().map_err(|_| 16u32)?);
            let class = entry.class;
            if state.busy_pools.contains(&class) {
                return Err(16);
            }
            let reset = if closing || entry.poisoned.get() {
                None
            } else {
                Some(self.participate(owner, Participant::Reset)?)
            };
            Rc::get_mut(slot.get_mut()).ok_or(16u32)?;
            state.busy_pools.push(class);
            Ok((class, reset, slot.remove()))
        })
        .map_err(failure)?;
        let _work = PoolWork { owner, class };
        let entry = Rc::get_mut(&mut unique).ok_or_else(|| failure(16))?;
        let Some(_reset) = reset else {
            return Ok(());
        };
        let pool = self.classes[class as usize]
            .pool
            .as_ref()
            .ok_or_else(|| failure(19))?;
        safe("pool.reset", "$.pool", || {
            self.pool_counters
                .reset
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            (pool.reset)(entry.value.get_mut()).map_err(|error| {
                super::error::converted(&error, "pool.reset", None, self.has_stack())
            })?;
            if (pool.weight)(entry.value.get_mut()) > (pool.max_bytes / pool.capacity) as u64 {
                return Err(reason(8, "pool.reset", "$.pool"));
            }
            Ok(())
        })?;
        if entry
            .pool
            .as_mut()
            .ok_or_else(|| failure(19))?
            .return_if_open()
            .map_err(failure)?
        {
            access(owner, |state| {
                state.idle.entry(class).or_default().push(unique)
            });
        }
        Ok(())
    }
}

#[cfg(feature = "class")]
pub fn require_class_feature() {}
