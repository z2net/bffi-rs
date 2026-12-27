//! Image-local full-1 owner ledger. User code and destructors run outside it.
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet, VecDeque},
    num::NonZeroU64,
    sync::{
        Arc, Mutex, MutexGuard, Weak,
        atomic::{AtomicU64, Ordering::Relaxed},
    },
    thread::ThreadId,
};

use super::{
    allocations::{self, Kind},
    delivery,
    hooks::Owner,
    sync::{Counters, reason},
    value::Writer,
};
use crate::build::runtime;

static GENERATION: AtomicU64 = AtomicU64::new(1);

#[cfg(test)]
thread_local! {
 pub(super) static FAIL_SCALAR:std::cell::Cell<u8>=const{std::cell::Cell::new(0)};
}
pub(super) fn generation() -> Result<u64, u32> {
    #[allow(deprecated, reason = "Atomic try_update is unstable on Rust 1.88")]
    let previous = GENERATION.fetch_update(Relaxed, Relaxed, |id| {
        (id < (1 << 48) - 1).then_some(id + 1)
    });
    previous.map_err(|_| 5)
}

/// Salt opaque owner and handoff identifiers once per native image.
pub(super) fn image_generation() -> Result<u64, u32> {
    use std::hash::{BuildHasher, RandomState};
    use std::sync::OnceLock;
    static OFFSET: OnceLock<u64> = OnceLock::new();
    let offset = *OFFSET.get_or_init(|| RandomState::new().hash_one(()) & ((1u64 << 48) - 1));
    Ok(generation()? ^ offset)
}

pub(super) type Shared = Arc<Mutex<Ledger>>;

pub(super) fn lock(ledger: &Shared) -> MutexGuard<'_, Ledger> {
    ledger
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

type ThreadOwners = HashMap<
    u64,
    (
        Weak<Mutex<Ledger>>,
        Weak<Counters>,
        super::instance::Handoffs,
    ),
>;

thread_local! {
    static THREAD_OWNERS: RefCell<ThreadCleanup> = RefCell::default();
}

#[derive(Default)]
struct ThreadCleanup(ThreadOwners);
impl Drop for ThreadCleanup {
    fn drop(&mut self) {
        for (raw, (ledger, counters, handoffs)) in self.0.drain() {
            let _ = super::sync::safe("owner.close", "$.handoff", || {
                handoffs.close(raw);
                Ok(())
            });
            let Some(ledger) = ledger.upgrade() else {
                continue;
            };
            let removed = {
                let mut records = lock(&ledger);
                let removed = records.owners.remove(&raw);
                if records.owners.is_empty() {
                    let spare = records.spare_frame.take();
                    drop(records);
                    drop(spare);
                }
                removed
            };
            let Some(state) = removed else {
                continue;
            };
            for task in state.tasks.into_values() {
                task.abandon();
            }
            for stream in state.streams.into_values() {
                stream.drop_stream();
            }
            let handle_count = state.buffers.len() + usize::from(state.report != 0);
            for raw in state
                .buffers
                .into_iter()
                .chain((state.report != 0).then_some(state.report))
            {
                let _ = runtime::free_buffer(crate::core::Handle::from_raw(raw));
            }
            if let Some(counters) = counters.upgrade() {
                counters.live_credits.fetch_sub(
                    (state.active + handle_count + state.extra_outputs) as u64,
                    Relaxed,
                );
                counters.releases.fetch_add(handle_count as u64, Relaxed);
            }
        }
    }
}

pub(super) fn track_owner(
    ledger: &Shared,
    counters: &Arc<Counters>,
    raw: u64,
    handoffs: &super::instance::Handoffs,
) -> Result<(), u32> {
    THREAD_OWNERS.with(|owners| {
        let mut owners = owners.borrow_mut();
        owners.0.try_reserve(1).map_err(|_| 5u32)?;
        owners.0.insert(
            raw,
            (
                Arc::downgrade(ledger),
                Arc::downgrade(counters),
                handoffs.clone(),
            ),
        );
        Ok(())
    })
}

/// The host can deregister its JS thread after this and all legacy
/// session lifecycles on the thread have acknowledged retirement.
pub fn thread_idle() -> bool {
    THREAD_OWNERS
        .try_with(|owners| owners.borrow().0.is_empty())
        .unwrap_or(false)
}

pub(super) fn untrack_owner(raw: u64) {
    let _ = THREAD_OWNERS.try_with(|owners| owners.borrow_mut().0.remove(&raw));
}

#[derive(Default)]
pub(super) struct Ledger {
    pub owners: HashMap<u64, State>,
    // One large, empty frame per image, shared by bytes and batch.
    pub spare_frame: Option<Vec<u8>>,
    pub bootstrap: HashMap<ThreadId, u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(usize)]
pub enum Participant {
    Instance,
    Callback,
    Weak,
    Export,
    Import,
    PoolIdle,
    ReadLoan,
    WriteLoan,
    Reset,
    Factory,
    ActiveCallback,
    TargetedJob,
    Poll,
    Cleanup,
}

const PARTICIPANTS: usize = Participant::Cleanup as usize + 1;

/// Keep a G resource or active operation live through its final cleanup.
pub struct Participation {
    ledger: Weak<Mutex<Ledger>>,
    owner: u64,
    kind: Participant,
}
impl Drop for Participation {
    fn drop(&mut self) {
        if let Some(ledger) = self.ledger.upgrade()
            && let Some(state) = lock(&ledger).owners.get_mut(&self.owner)
        {
            state.participants[self.kind as usize] -= 1;
        }
    }
}

pub(super) struct State {
    pub thread: ThreadId,
    pub lane: u64,
    pub limit: usize,
    pub active: usize,
    pub batches: usize,
    pub closing: bool,
    close_active: bool,
    pub buffers: HashSet<u64>,
    pub extra_outputs: usize,
    pub report: u64,
    pub compact: Option<Writer>,
    header: Option<Arc<crate::types::CopiedBuf>>,
    pub tasks: HashMap<u64, Arc<delivery::Task>>,
    pub streams: HashMap<u64, Arc<delivery::Stream>>,
    pub lost: VecDeque<u64>,
    pub pool_leased: usize,
    pub pool_bytes: usize,
    participants: [usize; PARTICIPANTS],
}

impl State {
    pub fn new(limit: u32, lane: u64, compact: Writer) -> Self {
        Self {
            thread: std::thread::current().id(),
            lane,
            limit: limit as usize,
            active: 0,
            batches: 0,
            closing: false,
            close_active: false,
            buffers: HashSet::new(),
            extra_outputs: 0,
            report: 0,
            compact: Some(compact),
            header: None,
            tasks: HashMap::new(),
            streams: HashMap::new(),
            lost: VecDeque::new(),
            pool_leased: 0,
            pool_bytes: 0,
            participants: [0; PARTICIPANTS],
        }
    }

    pub fn outstanding(&self) -> usize {
        self.active
            + self.buffers.len()
            + self.extra_outputs
            + self.lost.len()
            + usize::from(self.report != 0)
            + self.participants.iter().sum::<usize>()
    }

    pub fn count(&self, kind: Participant) -> u64 {
        self.participants[kind as usize] as u64
    }
}

impl Ledger {
    pub fn state(&mut self, owner: u64) -> Result<&mut State, u32> {
        if owner == 0 {
            return Err(3);
        }
        let state = self.owners.get_mut(&owner).ok_or(4u32)?;
        if state.thread != std::thread::current().id() {
            return Err(12);
        }
        Ok(state)
    }
}

pub(super) struct Closing<'a> {
    ledger: &'a Shared,
    owner: u64,
}
impl Drop for Closing<'_> {
    fn drop(&mut self) {
        if let Some(state) = lock(self.ledger).owners.get_mut(&self.owner) {
            state.close_active = false;
        }
    }
}

pub(super) fn begin_close(ledger: &Shared, raw: u64) -> Result<Option<Closing<'_>>, u32> {
    let mut records = lock(ledger);
    let state = records.state(raw)?;
    state.closing = true;
    if state.close_active {
        return Ok(None);
    }
    state.close_active = true;
    Ok(Some(Closing { ledger, owner: raw }))
}

pub(super) fn participate(
    ledger: &Shared,
    owner: u64,
    kind: Participant,
    during_close: bool,
) -> Result<Participation, u32> {
    let mut records = lock(ledger);
    let state = records.state(owner)?;
    if state.closing && !during_close {
        return Err(4);
    }
    if (kind == Participant::Instance
        && state.participants[Participant::PoolIdle as usize]
            .saturating_add(state.participants[kind as usize])
            >= state.limit)
        || state.participants[kind as usize] >= state.limit
    {
        return Err(5);
    }
    state.participants[kind as usize] += 1;
    Ok(Participation {
        ledger: Arc::downgrade(ledger),
        owner,
        kind,
    })
}

/// Reserve both sides of a Worker handoff in one ledger transaction.
pub(super) fn reserve_handoff(
    ledger: &Shared,
    source: u64,
    target: u64,
) -> Result<(Participation, Participation), u32> {
    if source == target {
        return Err(11);
    }
    let mut records = lock(ledger);
    let origin = records.state(source)?;
    if origin.closing {
        return Err(4);
    }
    let export = Participant::Export as usize;
    let import = Participant::Import as usize;
    if origin.participants[export] >= origin.limit {
        return Err(5);
    }
    // The keys differ and the ledger stays locked across both checks.
    let [origin, destination] = records.owners.get_disjoint_mut([&source, &target]);
    let origin = origin.ok_or(4u32)?;
    let destination = destination.ok_or(4u32)?;
    if destination.closing {
        return Err(4);
    }
    if destination.participants[import] >= destination.limit {
        return Err(5);
    }
    destination.participants[import] += 1;
    origin.participants[export] += 1;
    let participation = |owner, kind| Participation {
        ledger: Arc::downgrade(ledger),
        owner,
        kind,
    };
    Ok((
        participation(source, Participant::Export),
        participation(target, Participant::Import),
    ))
}

#[cfg(feature = "async")]
pub(super) fn track_poll(ledger: &Shared, raw: u64) -> Option<Participation> {
    lock(ledger).owners.get_mut(&raw)?.participants[Participant::Poll as usize] += 1;
    Some(Participation {
        ledger: Arc::downgrade(ledger),
        owner: raw,
        kind: Participant::Poll,
    })
}

/// Transferable credits own their accounting references. A synchronous
/// reservation can borrow them because it cannot escape the ABI boundary.
pub type Credit = Reservation<'static>;

enum Accounting<'a> {
    Owned(Weak<Mutex<Ledger>>, Arc<Counters>),
    Local(&'a Shared, &'a Counters),
}
impl Accounting<'_> {
    fn with<T>(&self, work: impl FnOnce(&Shared, &Counters) -> T) -> Option<T> {
        match self {
            Self::Owned(ledger, counters) => Some(work(&ledger.upgrade()?, counters)),
            Self::Local(ledger, counters) => Some(work(ledger, counters)),
        }
    }
}

pub struct Reservation<'a> {
    accounting: Accounting<'a>,
    pub(super) owner: u64,
    pub(super) batch: bool,
    pub(super) slot: Option<runtime::ReservedBuffer>,
    pub(super) compact: Option<Writer>,
    pub(super) extra: bool,
}

impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        // The physical reservation may recycle the Registry slot.
        let reserved = self.slot.take();
        let unspent = reserved.is_some();
        let header = reserved.map(runtime::ReservedBuffer::cancel);
        self.accounting.with(|ledger, counters| {
            let mut records = lock(ledger);
            let Some(state) = records.owners.get_mut(&self.owner) else {
                return;
            };
            if unspent {
                if state.header.is_none() {
                    state.header = header;
                }
                if self.extra {
                    state.extra_outputs -= 1;
                } else {
                    state.active -= 1;
                }
                counters.live_credits.fetch_sub(1, Relaxed);
            }
            if self.batch {
                state.batches -= 1;
            }
            if state.compact.is_none() {
                state.compact = self.compact.take();
            }
        });
    }
}

impl Reservation<'_> {
    /// Publish once while the owner is live. A spent credit has no slot to return.
    pub fn publish(&mut self, bytes: Vec<u8>) -> Result<super::hooks::Transient, u32> {
        #[cfg(test)]
        if FAIL_SCALAR.get() == 3 {
            return Err(5);
        }
        self.accounting
            .with(|ledger, counters| {
                let mut ledger = lock(ledger);
                let state = ledger.owners.get_mut(&self.owner).ok_or(4u32)?;
                let slot = self.slot.take().ok_or(11u32)?;
                let ticket = slot.publish(bytes).as_u64();
                if self.extra {
                    state.extra_outputs -= 1;
                } else {
                    state.active -= 1;
                }
                // A cancelled reservation consumes the slot without creating a buffer.
                // Drop only retires unspent credits, so balance this one here.
                let Some(ticket) = NonZeroU64::new(ticket) else {
                    counters.live_credits.fetch_sub(1, Relaxed);
                    return Err(5);
                };
                state.buffers.insert(ticket.get());
                counters.published.fetch_add(1, Relaxed);
                Ok(super::hooks::Transient::from_parts(ticket))
            })
            .ok_or(4u32)?
    }
}

pub(super) fn reserve(
    ledger: &Shared,
    counters: &Arc<Counters>,
    owner: Owner,
    batch: bool,
    extra: bool,
    stage: &str,
) -> Result<Credit, super::error::Failure> {
    let mut records = lock(ledger);
    let state = records
        .state(owner.raw())
        .map_err(|code| reason(code, stage, "$.owner"))?;
    admit::<false>(state, counters, owner.raw(), batch, extra, stage, || {
        Accounting::Owned(Arc::downgrade(ledger), Arc::clone(counters))
    })
}

pub(super) fn direct<'a, const SCALAR: bool>(
    ledger: &'a Shared,
    counters: &'a Counters,
    owner: Owner,
    stage: &str,
) -> Result<Reservation<'a>, super::error::Failure> {
    let mut records = lock(ledger);
    let state = records
        .state(owner.raw())
        .map_err(|code| reason(code, stage, "$.owner"))?;
    admit::<SCALAR>(state, counters, owner.raw(), false, false, stage, || {
        Accounting::Local(ledger, counters)
    })
}

pub(super) fn pool(
    ledger: &Shared,
    counters: &Arc<Counters>,
    owner: Owner,
    stage: &str,
) -> Result<Option<Credit>, super::error::Failure> {
    let mut records = lock(ledger);
    let state = records
        .state(owner.raw())
        .map_err(|code| reason(code, stage, "$.instance"))?;
    if state.closing {
        return Ok(None);
    }
    admit::<false>(state, counters, owner.raw(), false, false, stage, || {
        Accounting::Owned(Arc::downgrade(ledger), Arc::clone(counters))
    })
    .map(Some)
}

// Caller holds the ledger only through admission, never across user code.
fn admit<'a, const SCALAR: bool>(
    state: &mut State,
    counters: &Counters,
    owner: u64,
    batch: bool,
    extra: bool,
    stage: &str,
    accounting: impl FnOnce() -> Accounting<'a>,
) -> Result<Reservation<'a>, super::error::Failure> {
    if state.closing {
        return Err(reason(4, stage, "$.owner"));
    }
    let used = state.active + state.buffers.len() + state.lost.len();
    let pressure = if extra {
        state.extra_outputs + state.buffers.len()
    } else {
        used
    };
    if pressure >= state.limit {
        if SCALAR {
            return Err(super::error::Failure {
                code: 5,
                bytes: Vec::new(),
                stops_batch: false,
            });
        }
        return Err(reason(5, stage, "$.owner"));
    }
    let buffer_capacity = state.buffers.capacity();
    if buffer_capacity < state.buffers.len() + state.active + state.extra_outputs + 1 {
        state
            .buffers
            .try_reserve(state.active + state.extra_outputs + 1)
            .map_err(|_| reason(5, stage, "$.owner"))?;
        allocations::growth(
            Kind::Native,
            buffer_capacity * size_of::<u64>(),
            state.buffers.capacity() * size_of::<u64>(),
        );
    }
    #[cfg(test)]
    if SCALAR && FAIL_SCALAR.get() == 1 {
        return Err(reason(5, stage, "$.buffer"));
    }
    let slot = runtime::reserve_with_header(&mut state.header)
        .map_err(|_| reason(5, stage, "$.buffer"))?;
    #[cfg(test)]
    if SCALAR && FAIL_SCALAR.get() == 2 {
        state.header = Some(slot.cancel());
        return Err(reason(18, stage, "$.error"));
    }
    let compact = match state.compact.take() {
        Some(writer) => writer,
        None => {
            match super::sync::result_writer(
                counters,
                super::error::COMPACT_ERROR,
                stage,
                "$.error",
            ) {
                Ok(writer) => writer,
                Err(error) => {
                    state.header = Some(slot.cancel());
                    return Err(error);
                }
            }
        }
    };
    if extra {
        state.extra_outputs += 1;
    } else {
        state.active += 1;
    }
    counters.live_credits.fetch_add(1, Relaxed);
    counters.reservations.fetch_add(1, Relaxed);
    counters.buffer_headers.fetch_add(1, Relaxed);
    counters.buffer_cache_hits.fetch_add(1, Relaxed);
    counters.peak_credits.fetch_max(
        (used + state.extra_outputs + usize::from(!extra)) as u64,
        Relaxed,
    );
    if batch {
        state.batches += 1;
    }
    Ok(Reservation {
        accounting: accounting(),
        owner,
        batch,
        slot: Some(slot),
        compact: Some(compact),
        extra,
    })
}

#[cfg(feature = "event-loop")]
pub(super) fn reserve_targeted(ledger: &Shared, raw: u64) -> Result<(u64, Participation), u32> {
    let mut records = lock(ledger);
    let state = records.owners.get_mut(&raw).ok_or(4u32)?;
    if state.closing {
        return Err(4);
    }
    let count = &mut state.participants[Participant::TargetedJob as usize];
    if *count == state.limit {
        return Err(5);
    }
    *count += 1;
    Ok((
        state.lane,
        Participation {
            ledger: Arc::downgrade(ledger),
            owner: raw,
            kind: Participant::TargetedJob,
        },
    ))
}

/// One pooled object's reserved owner capacity, from factory through Drop.
pub struct PoolBudget {
    ledger: Weak<Mutex<Ledger>>,
    owner: u64,
    bytes: usize,
    leased: bool,
}

impl PoolBudget {
    pub fn set_leased(&mut self, leased: bool) -> Result<(), u32> {
        self.transition(leased, false).map(drop)
    }
    pub(super) fn return_if_open(&mut self) -> Result<bool, u32> {
        self.transition(false, true)
    }
    fn transition(&mut self, leased: bool, require_open: bool) -> Result<bool, u32> {
        if self.leased == leased {
            return Ok(true);
        }
        let ledger = self.ledger.upgrade().ok_or(4u32)?;
        let mut records = lock(&ledger);
        let state = records.state(self.owner)?;
        if require_open && state.closing {
            return Ok(false);
        }
        if leased && state.closing {
            return Err(4);
        }
        let instances = &mut state.participants[Participant::Instance as usize];
        if leased {
            *instances += 1;
            state.pool_leased += 1;
            state.participants[Participant::PoolIdle as usize] -= 1;
        } else {
            *instances -= 1;
            state.pool_leased -= 1;
            state.participants[Participant::PoolIdle as usize] += 1;
        }
        self.leased = leased;
        Ok(true)
    }
}

impl Drop for PoolBudget {
    fn drop(&mut self) {
        if let Some(ledger) = self.ledger.upgrade()
            && let Some(state) = lock(&ledger).owners.get_mut(&self.owner)
        {
            let kind = if self.leased {
                Participant::Instance
            } else {
                Participant::PoolIdle
            };
            state.participants[kind as usize] -= 1;
            state.pool_leased -= usize::from(self.leased);
            state.pool_bytes -= self.bytes;
        }
    }
}

pub(super) fn reserve_pool(ledger: &Shared, owner: u64, bytes: usize) -> Result<PoolBudget, u32> {
    let mut records = lock(ledger);
    let state = records.state(owner)?;
    if state.closing {
        return Err(4);
    }
    let instances = state.participants[Participant::Instance as usize];
    let idle = &mut state.participants[Participant::PoolIdle as usize];
    if instances + *idle >= state.limit || bytes == 0 || bytes > (64 << 20) - state.pool_bytes {
        return Err(5);
    }
    state.pool_bytes += bytes;
    *idle += 1;
    Ok(PoolBudget {
        ledger: Arc::downgrade(ledger),
        owner,
        bytes,
        leased: false,
    })
}
