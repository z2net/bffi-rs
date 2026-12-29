//! Full-1 synchronous admission and ABI. F/G can use the same owner, credit,
//! ticket and buffer operations while supplying their own row adapters.
use std::cell::RefCell;
use std::num::NonZeroU64;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, MutexGuard};

use super::contract::{Artifact, Descriptor, Entry, WIRE_BYTES};
use super::error::{self, Failure};
use super::hooks::{
    Admission, Callback, CallbackInputs, CallbackLease, Fault, FrameRole, IterStep, Outcome, Owner,
    Stream, StreamDelivery, StreamNotify, StreamStep, Task, TaskDelivery, TaskNotify, Transient,
};
use super::shape::Shape;
use super::value::{self, Checked, Invalid, Reader, Wire, Writer};
use crate::build::runtime;
use crate::core::Handle;
use crate::types::wire::{TAG_RECORD, TAG_SEQ};

const BATCH_IN: usize = 1 << 20;
const BATCH_OUT: usize = 34 << 20;
use super::owner::{self, Credit, Ledger, Participant, Participation};
use super::{delivery, instance};

pub type Run = fn(
    &[u8],
    &str,
    Option<&str>,
    bool,
    &error::Families,
    &CallContext<'_>,
    &mut Writer,
) -> Result<(), Failure>;
pub type Start = fn(&[u8], delivery::Codec) -> Result<delivery::Start, Failure>;
pub type Preflight = fn(&mut Reader<'_>, &str) -> Checked<()>;

thread_local! {
    static CURRENT_OWNER: std::cell::Cell<Option<Owner>> = const { std::cell::Cell::new(None) };
}

/// The owner of the innermost synchronous Rust application entry.
pub fn current_owner() -> Option<Owner> {
    CURRENT_OWNER.with(std::cell::Cell::get)
}

struct OwnerScope(Option<Owner>);
impl OwnerScope {
    fn enter(owner: Owner) -> Self {
        Self(CURRENT_OWNER.with(|current| current.replace(Some(owner))))
    }
}
impl Drop for OwnerScope {
    fn drop(&mut self) {
        CURRENT_OWNER.with(|current| current.set(self.0));
    }
}

pub struct CallContext<'a> {
    owner: Owner,
    adapter: Option<&'a dyn CallbackInputs>,
    callbacks: RefCell<Vec<Box<dyn CallbackLease + 'a>>>,
}

impl<'a> CallContext<'a> {
    /// Create a per-call scope after the owner admission check.
    pub fn new(owner: Owner, adapter: Option<&'a dyn CallbackInputs>) -> Self {
        Self {
            owner,
            adapter,
            callbacks: RefCell::default(),
        }
    }

    pub fn callback(&self, target: &str, raw: NonZeroU64, path: &str) -> Checked<Callback> {
        let adapter = self
            .adapter
            .ok_or_else(|| Invalid::status(4, path, "callback owner adapter unavailable"))?;
        let mut held = self.callbacks.borrow_mut();
        held.try_reserve(1)
            .map_err(|_| Invalid::status(18, path, "callback leases"))?;
        let lease = adapter
            .lease(self.owner, target, raw)
            .map_err(|code| Invalid::status(code, path, "invalid callback ticket"))?;
        let ticket = lease.ticket();
        if ticket.raw() != raw.get() {
            return Err(Invalid::status(
                19,
                path,
                "callback adapter returned a different ticket",
            ));
        }
        held.push(lease);
        Ok(ticket)
    }
}

pub struct Binding {
    pub descriptor: fn(&error::Families) -> Descriptor,
    pub run: Run,
    pub start: Option<Start>,
    pub preflight: Preflight,
    pub batch_result_bytes: Option<usize>,
    pub result_bytes: usize,
}

#[derive(Default)]
pub struct Counters {
    pub entries: AtomicU64,
    pub frames: AtomicU64,
    pub frame_bytes: AtomicU64,
    pub copies: AtomicU64,
    pub copy_bytes: AtomicU64,
    pub releases: AtomicU64,
    pub peak_credits: AtomicU64,
    pub live_credits: AtomicU64,
    pub reservations: AtomicU64,
    pub published: AtomicU64,
    pub reserve_bytes: AtomicU64,
    pub storage_allocations: AtomicU64,
    pub buffer_headers: AtomicU64,
    pub buffer_cache_hits: AtomicU64,
}

type CloseParticipant = fn(&Runtime, Owner) -> Result<(), u32>;

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReceiverKind {
    None,
    Read,
    Write,
    Consume,
}

mod fast;
pub use fast::{Getter, GetterTable, guard_export, scalar_export};

struct ClassRoute {
    getter: Option<fast::BoundGetter>,
    class: u32,
    offset: usize,
    receiver: ReceiverKind,
    sync: bool,
    empty: bool,
    u32_result: bool,
}

struct ClassTarget {
    index: u32,
    this: u64,
}

fn owner_ticket(raw: u64, stage: &str) -> Result<Owner, Failure> {
    let id = NonZeroU64::new(raw).ok_or_else(|| reason(3, stage, "$.owner"))?;
    Ok(Owner::from_parts(id))
}

pub struct Runtime {
    artifact: Arc<Artifact>,
    direct_routes: Box<[bool]>,
    scalar_directs: Box<[u32]>,
    class_routes: Box<[ClassRoute]>,
    task_routes: Box<[bool]>,
    batch_paths: [String; 32],
    bindings: &'static [Binding],
    pub(super) classes: &'static [instance::Class],
    pub(super) handoffs: instance::Handoffs,
    pub pool_counters: Arc<instance::PoolCounters>,
    pub(super) ledger: owner::Shared,
    families: Arc<error::Families>,
    callback_inputs: Option<&'static dyn CallbackInputs>,
    close_participant: Option<CloseParticipant>,
    pub counters: Arc<Counters>,
}

pub(super) fn safe<T>(
    stage: &str,
    path: &str,
    work: impl FnOnce() -> Result<T, Failure>,
) -> Result<T, Failure> {
    safe_with_message(stage, path, |_| None, work)
}

pub(super) fn safe_with_message<T>(
    stage: &str,
    path: &str,
    message: fn(&(dyn std::any::Any + Send)) -> Option<&str>,
    work: impl FnOnce() -> Result<T, Failure>,
) -> Result<T, Failure> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(work)).unwrap_or_else(|panic| {
        // A user panic payload can itself panic when dropped.
        let panic = std::mem::ManuallyDrop::new(panic);
        if let Some(text) = message(panic.as_ref()) {
            let failure = error::framework(2, stage, text, path, 0);
            if !failure.bytes.is_empty() {
                return Err(failure);
            }
        }
        Err(error::framework(
            2,
            stage,
            "panic caught at the FFI boundary",
            path,
            0,
        ))
    })
}

pub(super) fn reason(code: u32, stage: &str, path: &str) -> Failure {
    error::framework(code, stage, "native operation failed", path, 0)
}

impl Admission for Runtime {
    type Credit = Credit;

    fn reserve(
        &self,
        owner: Owner,
        row: &super::contract::IndexedRow,
        role: FrameRole,
    ) -> super::hooks::Outcome<Credit> {
        let stage = match role {
            FrameRole::TaskResult => "async.attach",
            FrameRole::StreamItem => "stream.next",
            FrameRole::CallbackArguments | FrameRole::CallbackResult => "callback.invoke",
            _ => "sync.call",
        };
        if self.artifact.projection().rows.get(row.index as usize) != Some(row) {
            return Err(Fault {
                status: 11,
                detail: None,
            });
        }
        owner::reserve(
            &self.ledger,
            &self.counters,
            owner,
            role == FrameRole::BatchInput,
            false,
            stage,
        )
        .map_err(|failure| Fault {
            status: failure.code,
            detail: None,
        })
    }
}

fn control_outcome(status: u32, error: u64) -> Outcome<()> {
    if status == 0 {
        return Ok(());
    }
    Err(Fault {
        status,
        detail: NonZeroU64::new(error).map(Transient::from_parts),
    })
}

impl TaskDelivery for Runtime {
    unsafe fn attach(&self, owner: Owner, task: Task, notify: TaskNotify) -> Outcome<()> {
        let mut err = 0;
        // SAFETY: the trait's trampoline contract and the local error slot
        // provide the exact prerequisites of task_control.
        let status = unsafe {
            self.task_control(
                "attach",
                owner.raw(),
                task.raw(),
                notify as usize as u64,
                std::ptr::null_mut(),
                &mut err,
            )
        };
        control_outcome(status, err)
    }

    fn cancel(&self, owner: Owner, task: Task) -> Outcome<bool> {
        let (mut out, mut err) = (0, 0);
        // SAFETY: both local slots are writable and disjoint.
        let status =
            unsafe { self.task_control("cancel", owner.raw(), task.raw(), 0, &mut out, &mut err) };
        control_outcome(status, err).map(|()| out == 1)
    }

    fn discard(&self, owner: Owner, task: Task) -> Outcome<()> {
        let mut err = 0;
        // SAFETY: discard only writes the supplied error slot.
        let status = unsafe {
            self.task_control(
                "discard",
                owner.raw(),
                task.raw(),
                0,
                std::ptr::null_mut(),
                &mut err,
            )
        };
        control_outcome(status, err)
    }
}

impl StreamDelivery for Runtime {
    fn next(&self, owner: Owner, stream: Stream, max: u32) -> Outcome<StreamStep> {
        let (mut out, mut err) = (0, 0);
        // SAFETY: both local slots are writable and disjoint.
        let status = unsafe {
            self.stream_control(
                "next",
                owner.raw(),
                stream.raw(),
                u64::from(max),
                &mut out,
                &mut err,
            )
        };
        if status == 14 {
            return Ok(StreamStep::Pending);
        }
        control_outcome(status, err)?;
        Ok(NonZeroU64::new(out).map_or(StreamStep::Eof, |ticket| {
            StreamStep::Chunk(Transient::from_parts(ticket))
        }))
    }

    fn next_iter(&self, owner: Owner, stream: Stream) -> Outcome<IterStep> {
        let is_iter = self
            .ledger()
            .state(owner.raw())
            .map_err(|status| Fault {
                status,
                detail: None,
            })?
            .streams
            .get(&stream.raw())
            .is_some_and(|stream| stream.is_iter());
        if !is_iter {
            return Err(Fault {
                status: 11,
                detail: None,
            });
        }
        match self.next(owner, stream, 1)? {
            StreamStep::Chunk(chunk) => Ok(IterStep::Item(chunk)),
            StreamStep::Eof => Ok(IterStep::Eof),
            StreamStep::Pending => Err(Fault {
                status: 19,
                detail: None,
            }),
        }
    }

    unsafe fn wake(
        &self,
        owner: Owner,
        stream: Stream,
        notify: Option<StreamNotify>,
    ) -> Outcome<()> {
        let mut err = 0;
        let target = notify.map_or(0, |notify| notify as usize as u64);
        // SAFETY: the trait supplies trampoline provenance; the error slot
        // is writable and no output slot is used by this control.
        let status = unsafe {
            self.stream_control(
                "wake",
                owner.raw(),
                stream.raw(),
                target,
                std::ptr::null_mut(),
                &mut err,
            )
        };
        control_outcome(status, err)
    }

    fn drop_stream(&self, owner: Owner, stream: Stream) -> Outcome<()> {
        let mut err = 0;
        // SAFETY: drop only writes the supplied error slot.
        let status = unsafe {
            self.stream_control(
                "drop",
                owner.raw(),
                stream.raw(),
                0,
                std::ptr::null_mut(),
                &mut err,
            )
        };
        control_outcome(status, err)
    }
}

impl Runtime {
    pub fn new(
        artifact: Artifact,
        bindings: &'static [Binding],
        families: error::Families,
    ) -> Result<Self, &'static str> {
        Self::with_callback_inputs(artifact, bindings, families, None)
    }

    pub fn with_callback_inputs(
        artifact: Artifact,
        bindings: &'static [Binding],
        families: error::Families,
        callback_inputs: Option<&'static dyn CallbackInputs>,
    ) -> Result<Self, &'static str> {
        Self::aggregate(artifact, bindings, &[], families, callback_inputs)
    }

    pub fn aggregate(
        artifact: Artifact,
        bindings: &'static [Binding],
        classes: &'static [instance::Class],
        families: error::Families,
        callback_inputs: Option<&'static dyn CallbackInputs>,
    ) -> Result<Self, &'static str> {
        Self::aggregate_profile(artifact, bindings, classes, families, callback_inputs, &[])
    }
    pub fn aggregate_profile(
        artifact: Artifact,
        bindings: &'static [Binding],
        classes: &'static [instance::Class],
        families: error::Families,
        callback_inputs: Option<&'static dyn CallbackInputs>,
        tables: &[GetterTable],
    ) -> Result<Self, &'static str> {
        let fast = super::shape::word(artifact.body(), "profile") == "fast-1";
        if tables.len() != if fast { classes.len() } else { 0 } {
            return Err("getter tables mismatch");
        }
        let rows = &artifact.projection().rows;
        if rows.len()
            != bindings.len() + classes.iter().map(|class| class.rows.len()).sum::<usize>()
        {
            return Err("full-1 binding table length mismatch");
        }
        for (row, binding) in rows.iter().zip(bindings) {
            if row.entry != Entry::Call
                || row.class_index.is_some()
                || row.row != (binding.descriptor)(&families)
            {
                return Err("full-1 binding and sealed projection disagree");
            }
        }
        use super::shape::{list, member, word};
        let task_routes = rows
            .iter()
            .map(|row| word(&row.row, "mode") == "task")
            .collect();
        let scalar_directs = if fast {
            rows.iter()
                .take(bindings.len())
                .map(|r| {
                    if word(&r.row, "route") != "direct" {
                        return Ok(0);
                    }
                    let result = member(&r.row, "result");
                    if word(result, "kind") == "unit" {
                        Ok(16)
                    } else {
                        fast::kind(word(result, "repr"))
                    }
                })
                .collect::<Result<Box<[_]>, _>>()?
        } else {
            Box::default()
        };
        let sealed_classes = list(member(artifact.body(), "classes"));
        if sealed_classes.len() != classes.len() {
            return Err("class count mismatch");
        }
        let mut class_routes = Vec::with_capacity(rows.len() - bindings.len());
        let mut rows = rows[bindings.len()..].iter();
        for (index, class) in classes.iter().enumerate() {
            let sealed = &sealed_classes[index];
            let getters = list(member(sealed, "getters"));
            if fast
                && (tables[index].class != word(sealed, "id")
                    || tables[index].rows.len() != getters.len()
                    || class.rows.len()
                        != 1 + getters.len() + list(member(sealed, "methods")).len())
            {
                return Err("getter class mismatch");
            }
            for (offset, binding) in class.rows.iter().enumerate() {
                let row = rows.next().ok_or("missing class row")?;
                if row.class_index != Some(index as u32)
                    || row.row != (binding.descriptor)(&families)
                {
                    return Err("full-1 class binding and sealed projection disagree");
                }
                let result = member(&row.row, "result");
                let receiver = match word(&row.row, "receiver") {
                    "none" => ReceiverKind::None,
                    "read" => ReceiverKind::Read,
                    "write" => ReceiverKind::Write,
                    "take" | "box" => ReceiverKind::Consume,
                    _ => return Err("unknown sealed receiver"),
                };
                let getter = if fast && offset > 0 && offset <= getters.len() {
                    let g = tables[index].rows[offset - 1];
                    if getters[offset - 1] != row.row
                        || row.entry != Entry::Call
                        || g.id != word(&row.row, "id")
                        || g.repr != word(result, "repr")
                        || row.index as usize != bindings.len() + class_routes.len()
                        || word(&row.row, "receiver") != "read"
                    {
                        return Err("getter projection mismatch");
                    }
                    Some(fast::BoundGetter {
                        kind: fast::kind(g.repr)?,
                        read: g.read,
                    })
                } else {
                    None
                };
                class_routes.push(ClassRoute {
                    getter,
                    class: index as u32,
                    offset,
                    receiver,
                    sync: word(&row.row, "mode") == "sync",
                    empty: list(member(&row.row, "params")).is_empty(),
                    u32_result: word(result, "kind") == "scalar" && word(result, "repr") == "u32",
                });
            }
        }
        Ok(Self {
            scalar_directs,
            task_routes,
            class_routes: class_routes.into_boxed_slice(),
            direct_routes: artifact.projection().rows.iter().take(bindings.len()).map(|row| {
                let Descriptor::Object(fields) = &row.row else { return false; };
                matches!(fields.get("route"), Some(Descriptor::Text(route)) if route == "direct")
            }).collect(),
            batch_paths: std::array::from_fn(|i| value::at("$.batch", i)),
            artifact: Arc::new(artifact),
            bindings,
            classes,
            handoffs: Default::default(),
            pool_counters: Arc::default(),
            ledger: Arc::default(),
            families: Arc::new(families),
            callback_inputs,
            close_participant: None,
            counters: Arc::default(),
        })
    }

    pub fn with_close_participant(
        mut self,
        participant: fn(&Runtime, Owner) -> Result<(), u32>,
    ) -> Self {
        self.close_participant = Some(participant);
        self
    }

    pub fn artifact(&self) -> &Artifact {
        &self.artifact
    }

    fn ledger(&self) -> MutexGuard<'_, Ledger> {
        owner::lock(&self.ledger)
    }

    pub(super) fn reserve_transient(
        &self,
        raw: u64,
        batch: bool,
        stage: &str,
    ) -> Result<Credit, Failure> {
        owner::reserve(
            &self.ledger,
            &self.counters,
            owner_ticket(raw, stage)?,
            batch,
            false,
            stage,
        )
    }

    fn open_owner(&self, limit: u32) -> Result<u64, Failure> {
        if limit == 0 {
            return Err(reason(8, "sync.call", "$.limit"));
        }
        let compact = self.result_writer(error::COMPACT_ERROR, "sync.call", "$.error")?;
        let owner = owner::image_generation()
            .map(|raw| raw | (0x0712 << 48))
            .map_err(|code| reason(code, "sync.call", "$.owner"))?;
        let lane =
            delivery::register_thread().map_err(|code| reason(code, "sync.call", "$.owner"))?;
        let mut ledger = self.ledger();
        ledger
            .owners
            .try_reserve(1)
            .map_err(|_| reason(5, "sync.call", "$.owner"))?;
        owner::track_owner(&self.ledger, &self.counters, owner, &self.handoffs)
            .map_err(|code| reason(code, "sync.call", "$.owner"))?;
        ledger
            .owners
            .insert(owner, owner::State::new(limit, lane, compact));
        Ok(owner)
    }

    /// Close participants hold these guards until their last destructor or
    /// registration cleanup has completed. New participation stops at seal.
    pub fn participate(&self, owner: Owner, kind: Participant) -> Result<Participation, u32> {
        owner::participate(&self.ledger, owner.raw(), kind, false)
    }

    /// The supplied closure performs the fresh, generation-checked lookup
    /// before entering a G callback body on the owner lane.
    #[cfg(feature = "event-loop")]
    pub fn wait_on_owner<T: Send + 'static>(
        &self,
        owner: Owner,
        timeout: std::time::Duration,
        work: impl FnOnce() -> Result<T, u32> + Send + 'static,
    ) -> Result<T, u32> {
        delivery::wait_on_owner(&self.ledger, owner.raw(), timeout, work)
    }

    /// Reserve sender and receiver budget together before G exposes a
    /// handoff token. Holds may be released from either thread.
    pub fn participate_handoff(
        &self,
        source: Owner,
        target: Owner,
    ) -> Result<(Participation, Participation), u32> {
        owner::reserve_handoff(&self.ledger, source.raw(), target.raw())
    }

    pub(super) fn check_handoff(&self, source: Owner, target: Owner) -> Result<(), u32> {
        let mut ledger = self.ledger();
        if ledger.state(target.raw())?.closing
            || ledger
                .owners
                .get(&source.raw())
                .is_none_or(|owner| owner.closing)
        {
            return Err(4);
        }
        Ok(())
    }

    pub fn reserve_pool(&self, owner: Owner, bytes: usize) -> Result<owner::PoolBudget, u32> {
        owner::reserve_pool(&self.ledger, owner.raw(), bytes)
    }

    pub fn is_closing(&self, owner: Owner) -> Result<bool, u32> {
        Ok(self.ledger().state(owner.raw())?.closing)
    }

    fn store(&self, owner: u64, bytes: Vec<u8>, stage: &str) -> Result<u64, Failure> {
        let mut ledger = self.ledger();
        if owner == 0 {
            let thread = std::thread::current().id();
            if ledger.bootstrap.contains_key(&thread) {
                return Err(reason(5, stage, "$.owner"));
            }
            ledger
                .bootstrap
                .try_reserve(1)
                .map_err(|_| reason(5, stage, "$.owner"))?;
            let ticket =
                runtime::store_bytes(bytes.into()).map_err(|_| reason(5, stage, "$.buffer"))?;
            ledger.bootstrap.insert(thread, ticket.as_u64());
            return Ok(ticket.as_u64());
        }
        let state = ledger
            .state(owner)
            .map_err(|code| reason(code, stage, "$.owner"))?;
        if state.buffers.len() + state.active >= state.limit {
            return Err(reason(5, stage, "$.buffer"));
        }
        state
            .buffers
            .try_reserve(state.active + 1)
            .map_err(|_| reason(5, stage, "$.buffer"))?;
        let handle =
            runtime::store_bytes(bytes.into()).map_err(|_| reason(5, stage, "$.buffer"))?;
        state.buffers.insert(handle.as_u64());
        self.counters.buffer_headers.fetch_add(1, Relaxed);
        self.counters.buffer_cache_hits.fetch_add(1, Relaxed);
        self.counters.published.fetch_add(1, Relaxed);
        self.counters.live_credits.fetch_add(1, Relaxed);
        self.counters
            .peak_credits
            .fetch_max((state.buffers.len() + state.active) as u64, Relaxed);
        Ok(handle.as_u64())
    }

    fn store_report(&self, owner: u64, bytes: Vec<u8>, stage: &str) -> Result<u64, Failure> {
        let mut ledger = self.ledger();
        let state = ledger
            .state(owner)
            .map_err(|code| reason(code, stage, "$.owner"))?;
        if state.report != 0 {
            return Err(reason(5, stage, "$.report"));
        }
        let handle =
            runtime::store_bytes(bytes.into()).map_err(|_| reason(5, stage, "$.report"))?;
        state.report = handle.as_u64();
        self.counters.buffer_headers.fetch_add(1, Relaxed);
        self.counters.buffer_cache_hits.fetch_add(1, Relaxed);
        self.counters.published.fetch_add(1, Relaxed);
        self.counters.live_credits.fetch_add(1, Relaxed);
        Ok(state.report)
    }

    fn owns_buffer(&self, owner: u64, ticket: u64, take: bool) -> Result<Handle, u32> {
        if ticket == 0 {
            return Err(3);
        }
        let mut ledger = self.ledger();
        let owns = if owner == 0 {
            let thread = std::thread::current().id();
            let contains = ledger.bootstrap.get(&thread) == Some(&ticket);
            if contains && take {
                ledger.bootstrap.remove(&thread);
            }
            contains
        } else {
            let state = ledger.state(owner)?;
            if state.report == ticket {
                if take {
                    state.report = 0;
                    self.counters.live_credits.fetch_sub(1, Relaxed);
                }
                true
            } else if take && state.buffers.remove(&ticket) {
                self.counters.live_credits.fetch_sub(1, Relaxed);
                true
            } else {
                !take && state.buffers.contains(&ticket)
            }
        };
        if !owns {
            return Err(4);
        }
        Ok(Handle::from_raw(ticket))
    }

    pub(super) unsafe fn boundary<'a>(
        &self,
        owner: u64,
        out: *mut u64,
        err: *mut u64,
        stage: &str,
        work: impl FnOnce(&mut Option<owner::Reservation<'a>>) -> Result<u64, Failure>,
    ) -> u32 {
        self.counters.entries.fetch_add(1, Relaxed);
        if out.is_null() || err.is_null() || out == err {
            return 9;
        }
        let mut credit = None;
        match safe(stage, "$", || work(&mut credit)) {
            Ok(result) => {
                // SAFETY: the ABI caller supplies two disjoint writable slots.
                unsafe {
                    out.write(result);
                }
                0
            }
            Err(failure) if failure.code == 14 => 14,
            Err(failure) => {
                let ticket = match credit.as_mut() {
                    Some(credit) if credit.slot.is_some() => {
                        let bytes = if failure.bytes.is_empty() {
                            let Some(mut writer) = credit.compact.take() else {
                                // Preserve the status without publishing an empty detail.
                                return failure.code;
                            };
                            error::compact(
                                &mut writer,
                                failure.code,
                                stage,
                                "error detail unavailable",
                                "$.error",
                            );
                            writer.finish()
                        } else {
                            failure.bytes
                        };
                        credit.publish(bytes).ok().map(|ticket| ticket.raw())
                    }
                    Some(_) => None,
                    None if !failure.bytes.is_empty() => {
                        self.store(owner, failure.bytes, stage).ok()
                    }
                    None => None,
                };
                if let Some(ticket) = ticket {
                    // SAFETY: the ABI caller supplied an error slot.
                    unsafe {
                        err.write(ticket);
                    }
                }
                failure.code
            }
        }
    }

    /// # Safety
    /// The caller supplies disjoint writable ABI slots throughout the call.
    pub unsafe fn open(&self, limit: u32, out: *mut u64, err: *mut u64) -> u32 {
        // SAFETY: The caller lends disjoint writable result and error slots to boundary.
        unsafe { self.boundary(0, out, err, "sync.call", |_| self.open_owner(limit)) }
    }

    /// # Safety
    /// The frame is immutable for this call. Slots are writable and disjoint
    /// from the frame and each other.
    // Keep the frame and both ABI slots in the generated call order.
    #[allow(clippy::too_many_arguments)]
    pub unsafe fn call(
        &self,
        owner: u64,
        index: u32,
        this: u64,
        p: *const u8,
        len: u64,
        out: *mut u64,
        err: *mut u64,
    ) -> u32 {
        let stage = if self.task_routes.get(index as usize) == Some(&true) {
            "async.attach"
        } else {
            "sync.call"
        };
        // SAFETY: The caller keeps both slots disjoint and writable and the frame
        // readable and immutable. input checks length and null before borrowing.
        unsafe {
            self.boundary(owner, out, err, stage, |credit| {
                *credit = Some(self.reserve_transient(owner, false, stage)?);
                if (self.bindings.len()..self.task_routes.len()).contains(&(index as usize)) {
                    let frame = input(p, len, WIRE_BYTES, stage)?;
                    let target = ClassTarget { index, this };
                    return self.class_call(owner, target, frame, None, credit, stage);
                }
                if this != 0 {
                    return Err(reason(11, stage, "$.self"));
                }
                let binding = self
                    .bindings
                    .get(index as usize)
                    .ok_or_else(|| reason(11, stage, "$.index"))?;
                let frame = input(p, len, WIRE_BYTES, stage)?;
                let token = owner_ticket(owner, stage)?;
                let _owner = OwnerScope::enter(token);
                self.count_frame(frame.len());
                let row = &self.artifact.projection().rows[index as usize].row;
                let shape = Shape::new(&self.artifact);
                shape
                    .args(row, frame)
                    .map_err(|e| error::invalid(&e, stage, None))?;
                if let Some(start) = binding.start {
                    return self.start_delivery(
                        owner,
                        index as usize,
                        binding.result_bytes,
                        |codec| start(frame, codec),
                        credit,
                    );
                }
                let mut writer = match self.spare_frame(binding.result_bytes) {
                    Some(frame) => Writer::from_reserved(frame, binding.result_bytes),
                    None => self.result_writer(binding.result_bytes, stage, "$.result")?,
                };
                let context = self.context(token);
                if let Err(failure) = (binding.run)(
                    frame,
                    stage,
                    None,
                    self.has_stack(),
                    &self.families,
                    &context,
                    &mut writer,
                ) {
                    shape
                        .failure(row, &failure)
                        .map_err(|e| error::encoding(&e, stage, None))?;
                    return Err(failure);
                }
                shape
                    .result(row, writer.bytes())
                    .map_err(|e| error::encoding(&e, stage, None))?;
                Ok(credit
                    .as_mut()
                    .ok_or_else(|| reason(19, stage, "$.result"))?
                    .publish(writer.finish())
                    .map_err(|code| reason(code, stage, "$.buffer"))?
                    .raw())
            })
        }
    }

    fn class_call(
        &self,
        owner: u64,
        target: ClassTarget,
        frame: &[u8],
        admitted: Option<&mut u32>,
        credit: &mut Option<Credit>,
        stage: &str,
    ) -> Result<u64, Failure> {
        let ClassTarget { index, this } = target;
        let projection = self.artifact.projection();
        let row = projection
            .rows
            .get(index as usize)
            .ok_or_else(|| reason(11, stage, "$.index"))?;
        let route = (index as usize)
            .checked_sub(self.bindings.len())
            .and_then(|i| self.class_routes.get(i))
            .ok_or_else(|| reason(11, stage, "$.index"))?;
        let class = route.class;
        let binding = &self.classes[class as usize].rows[route.offset];
        let receiver = route.receiver;
        if row.entry == Entry::PoolAcquire
            || (row.entry == Entry::Exclusive) != admitted.is_some()
            || (receiver == ReceiverKind::None) != (this == 0)
        {
            return Err(reason(11, stage, "$.self"));
        }
        self.count_frame(frame.len());
        let shape = Shape::new(&self.artifact);
        if route.empty {
            Shape::empty_args(frame)
        } else {
            shape.args(&row.row, frame)
        }
        .map_err(|invalid| error::invalid(&invalid, stage, None))?;
        let context = self.context(owner_ticket(owner, stage)?);
        let codec = delivery::Codec {
            artifact: Arc::clone(&self.artifact),
            index: index as usize,
            families: Arc::clone(&self.families),
            stack: self.has_stack(),
            task_result: None,
        };
        let prepared = (binding.prepare)(frame, &context, &codec)?;
        let fail = |code| reason(code, stage, "$.self");
        let token = context.owner;
        let _owner = OwnerScope::enter(token);
        if !route.sync {
            return self.start_delivery(
                owner,
                index as usize,
                binding.result_bytes,
                |codec| {
                    let mut unused = Writer::new(0);
                    match self
                        .instance_read(token, class, this, |value| {
                            prepared(instance::Receiver::Read(value), codec, &mut unused)
                        })
                        .map_err(fail)??
                    {
                        instance::Output::Delivery(start) => Ok(start),
                        _ => Err(reason(19, stage, "$.index")),
                    }
                },
                credit,
            );
        }
        let mut writer = self.result_writer(binding.result_bytes, stage, "$.result")?;
        let instance_credit = if receiver == ReceiverKind::None {
            Some(
                self.participate(token, Participant::Instance)
                    .map_err(fail)?,
            )
        } else {
            None
        };
        let result = match (receiver, admitted) {
            (ReceiverKind::None, None) => prepared(instance::Receiver::None, codec, &mut writer),
            (ReceiverKind::Read, None) => self
                .instance_read(token, class, this, |value| {
                    prepared(instance::Receiver::Read(value), codec, &mut writer)
                })
                .map_err(fail)?,
            (ReceiverKind::Write | ReceiverKind::Consume, Some(admitted)) => self
                .instance_exclusive(
                    token,
                    class,
                    this,
                    receiver != ReceiverKind::Write,
                    admitted,
                    |value| prepared(value, codec, &mut writer),
                )
                .map_err(fail)?,
            _ => return Err(reason(11, stage, "$.self")),
        };
        match result {
            Ok(instance::Output::Instance(value)) if receiver == ReceiverKind::None => {
                if self.is_closing(token).map_err(fail)? {
                    return Err(fail(4));
                }
                self.publish_instance(
                    token,
                    class,
                    value,
                    instance_credit.ok_or_else(|| fail(19))?,
                )
                .map_err(fail)
            }
            Ok(instance::Output::Frame) if receiver != ReceiverKind::None => {
                if route.u32_result {
                    Shape::u32_result(writer.bytes())
                } else {
                    shape.result(&row.row, writer.bytes())
                }
                .map_err(|e| error::encoding(&e, stage, None))?;
                Ok(credit
                    .as_mut()
                    .ok_or_else(|| reason(19, stage, "$.result"))?
                    .publish(writer.finish())
                    .map_err(|code| reason(code, stage, "$.buffer"))?
                    .raw())
            }
            Err(failure) => {
                shape
                    .failure(&row.row, &failure)
                    .map_err(|e| error::encoding(&e, stage, None))?;
                Err(failure)
            }
            _ => Err(reason(19, stage, "$.index")),
        }
    }

    /// # Safety
    /// Same frame and slot requirements as call. The admitted slot is writable,
    /// initially zero and disjoint from both ABI result slots and the frame.
    // The exclusive route also requires a separate admission slot.
    #[allow(clippy::too_many_arguments)]
    pub unsafe fn exclusive_call(
        &self,
        owner: u64,
        index: u32,
        this: u64,
        p: *const u8,
        len: u64,
        admitted: *mut u32,
        out: *mut u64,
        err: *mut u64,
    ) -> u32 {
        if admitted.is_null() || admitted.addr() == out.addr() || admitted.addr() == err.addr() {
            return 9;
        }
        let stage = "sync.call";
        // SAFETY: The caller provides a readable immutable frame and disjoint writable
        // slots, including exclusive access to the initialized admission flag above.
        unsafe {
            self.boundary(owner, out, err, stage, |credit| {
                *credit = Some(self.reserve_transient(owner, false, stage)?);
                let frame = input(p, len, WIRE_BYTES, stage)?;
                self.class_call(
                    owner,
                    ClassTarget { index, this },
                    frame,
                    Some(&mut *admitted),
                    credit,
                    stage,
                )
            })
        }
    }

    /// # Safety
    /// The declared result and error slots are writable and disjoint.
    // Generated instance routes pass operation, handles, mode and slots separately.
    #[allow(clippy::too_many_arguments)]
    pub unsafe fn instance_control(
        &self,
        op: &str,
        raw_owner: u64,
        ticket: u64,
        target: u64,
        mode: u32,
        out: *mut u64,
        err: *mut u64,
    ) -> u32 {
        let mut ignored = 0u64;
        let out = if matches!(
            op,
            "release" | "weak_release" | "instance_revoke_export" | "pool_return"
        ) {
            &mut ignored as *mut u64
        } else {
            out
        };
        let stage = if matches!(op, "pool_acquire" | "pool_return") {
            "pool.admit"
        } else {
            "sync.call"
        };
        // SAFETY: The caller provides disjoint writable slots. Operations without
        // a result use a separate local slot that lives through boundary.
        unsafe {
            self.boundary(raw_owner, out, err, stage, |credit| {
                let fail = |code| reason(code, stage, "$.instance");
                let owner = Owner::from_parts(NonZeroU64::new(raw_owner).ok_or_else(|| fail(3))?);
                if matches!(op, "pool_acquire" | "pool_return") {
                    *credit = owner::pool(&self.ledger, &self.counters, owner, stage)?;
                    let closing = credit.is_none();
                    if op == "pool_acquire" {
                        if closing {
                            return Err(reason(4, stage, "$.pool"));
                        }
                        return self.acquire_pool(owner, mode);
                    }
                    if ticket == 0 {
                        return Err(fail(3));
                    }
                    return self.return_pool(owner, ticket, closing).map(|()| 0);
                }
                let closing = self.is_closing(owner).map_err(fail)?;
                if !closing && !matches!(op, "release" | "weak_release" | "instance_revoke_export")
                {
                    *credit = Some(self.reserve_transient(raw_owner, false, stage)?);
                }
                if ticket == 0 {
                    return Err(fail(3));
                }
                match op {
                    "release" => self.release_instance(owner, ticket).map(|()| 0),
                    "instance_clone" => self.clone_instance(owner, ticket),
                    "instance_retain" => self.retain_instance(owner, ticket),
                    "instance_downgrade" => self.downgrade_instance(owner, ticket),
                    "weak_upgrade" => self.upgrade_instance(owner, ticket),
                    "weak_release" => self.release_weak(owner, ticket).map(|()| 0),
                    "instance_export" => self.export_instance(
                        owner,
                        ticket,
                        Owner::from_parts(NonZeroU64::new(target).ok_or_else(|| fail(3))?),
                        mode,
                    ),
                    "instance_import" => self.import_instance(owner, ticket),
                    "instance_revoke_export" => self.revoke_export(owner, ticket).map(|()| 0),
                    _ => Err(11),
                }
                .map_err(fail)
            })
        }
    }

    /// # Safety
    /// The caller supplies disjoint writable ABI slots throughout the call.
    pub unsafe fn direct(
        &self,
        owner: u64,
        index: u32,
        out: *mut u64,
        err: *mut u64,
        body: impl FnOnce() -> Checked<u64>,
    ) -> u32 {
        let stage = "sync.call";
        // SAFETY: The caller keeps the disjoint ABI slots writable across body execution.
        unsafe {
            self.boundary(owner, out, err, stage, |credit| {
                let token = owner_ticket(owner, stage)?;
                *credit = Some(owner::direct::<false>(
                    &self.ledger,
                    &self.counters,
                    token,
                    stage,
                )?);
                if self.direct_routes.get(index as usize) != Some(&true) {
                    return Err(reason(11, stage, "$.index"));
                }
                let _owner = OwnerScope::enter(token);
                body().map_err(|e| error::invalid(&e, stage, None))
            })
        }
    }

    /// # Safety
    /// See call. The frame must remain immutable across preflight and execution.
    pub unsafe fn batch(
        &self,
        owner: u64,
        index: u32,
        p: *const u8,
        len: u64,
        out: *mut u64,
        err: *mut u64,
    ) -> u32 {
        let stage = "sync.call";
        // SAFETY: The caller keeps the frame readable and immutable through both passes
        // and supplies disjoint writable slots. input bounds the borrowed slice.
        unsafe {
            self.boundary(owner, out, err, stage, |credit| {
                let credit = credit.insert(self.reserve_transient(owner, true, stage)?);
                let binding = self
                    .bindings
                    .get(index as usize)
                    .ok_or_else(|| reason(11, stage, "$.index"))?;
                let width = binding
                    .batch_result_bytes
                    .ok_or_else(|| reason(11, stage, "$.index"))?;
                let frame = input(p, len, BATCH_IN, stage)?;
                self.count_frame(frame.len());
                let row = &self.artifact.projection().rows[index as usize].row;
                let context = self.context(owner_ticket(owner, stage)?);
                let _owner = OwnerScope::enter(context.owner);
                let bytes = self.run_batch(row, binding, frame, width, &context)?;
                Ok(credit
                    .publish(bytes)
                    .map_err(|code| reason(code, stage, "$.buffer"))?
                    .raw())
            })
        }
    }

    fn context(&self, owner: Owner) -> CallContext<'_> {
        CallContext::new(
            owner,
            self.callback_inputs.or(Some(self as &dyn CallbackInputs)),
        )
    }

    pub(super) fn result_writer(
        &self,
        max: usize,
        stage: &str,
        path: &str,
    ) -> Result<Writer, Failure> {
        result_writer(&self.counters, max, stage, path)
    }

    fn spare_frame(&self, size: usize) -> Option<Vec<u8>> {
        if size <= BATCH_IN {
            return None;
        }
        let frame = self
            .ledger()
            .spare_frame
            .take_if(|v| v.capacity() >= size)?;
        // Logical reservation remains observable even when no storage grows.
        self.counters.reserve_bytes.fetch_add(size as u64, Relaxed);
        Some(frame)
    }

    fn run_batch(
        &self,
        row: &Descriptor,
        binding: &Binding,
        frame: &[u8],
        width: usize,
        context: &CallContext<'_>,
    ) -> Result<Vec<u8>, Failure> {
        let stage = "sync.call";
        let path = "$.batch";
        let invalid = |e: Invalid| error::invalid(&e, stage, None);
        let mut reader = Reader::new(frame, BATCH_IN, path).map_err(invalid)?;
        let count = reader.container(TAG_SEQ, 1, path).map_err(invalid)?;
        if !(1..=32).contains(&count) {
            return Err(error::framework(8, stage, "batch length", path, 32));
        }
        let mut ranges = [(0, 0); 32];
        for (i, (start, end)) in ranges[..count].iter_mut().enumerate() {
            *start = frame.len() - reader.remaining().len();
            (binding.preflight)(&mut reader, &self.batch_paths[i]).map_err(invalid)?;
            *end = frame.len() - reader.remaining().len();
        }
        reader.leave();
        reader.finish(path).map_err(invalid)?;
        let compact = error::COMPACT_ERROR;
        let reserve = 5 + if width == error::MAX_ERROR {
            count * (5 + width)
        } else {
            count * (5 + width) + compact + (count - 1) * compact
        };
        if reserve > BATCH_OUT {
            return Err(reason(18, stage, path));
        }
        let mut output = if let Some(frame) = self.spare_frame(reserve) {
            frame
        } else {
            let mut output = Vec::new();
            output
                .try_reserve_exact(reserve)
                .map_err(|_| reason(18, stage, path))?;
            super::allocations::growth(super::allocations::Kind::Frame, 0, output.capacity());
            self.counters.storage_allocations.fetch_add(1, Relaxed);
            self.counters
                .reserve_bytes
                .fetch_add(reserve as u64, Relaxed);
            output
        };
        let mut writer = self.result_writer(binding.result_bytes, stage, path)?;
        let mut short = self.result_writer(compact, stage, path)?;
        output.push(TAG_SEQ);
        output.extend_from_slice(&(count as u32).to_le_bytes());
        let mut stopped = false;
        let shape = Shape::new(&self.artifact);
        for (i, &(start, end)) in ranges[..count].iter().enumerate() {
            let path = self.batch_paths[i].as_str();
            let failure;
            let (kind, bytes) = if stopped {
                (
                    1,
                    error::compact(&mut short, 17, "batch.skipped", "skipped", path),
                )
            } else {
                writer.reset();
                let result = safe("batch.item", path, || {
                    (binding.run)(
                        &frame[start..end],
                        "batch.item",
                        Some(path),
                        self.has_stack(),
                        &self.families,
                        context,
                        &mut writer,
                    )
                })
                .map_err(|failure| match shape.failure(row, &failure) {
                    Ok(()) => failure,
                    Err(invalid) => error::encoding(&invalid, "batch.item", Some(path)),
                });
                match result {
                    Ok(()) if writer.bytes().len() <= width => (0, writer.bytes()),
                    Err(error)
                        if !error.bytes.is_empty()
                            && error.bytes.len()
                                <= (if error.stops_batch { compact } else { width }) =>
                    {
                        failure = error;
                        stopped = failure.stops_batch;
                        (1, failure.bytes.as_slice())
                    }
                    _ => {
                        stopped = true;
                        (
                            1,
                            error::compact(&mut short, 18, "batch.item", "result storage", path),
                        )
                    }
                }
            };
            output.push(kind);
            output.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
            output.extend_from_slice(bytes);
        }
        Ok(output)
    }

    fn count_frame(&self, len: usize) {
        self.counters.frames.fetch_add(1, Relaxed);
        self.counters.frame_bytes.fetch_add(len as u64, Relaxed);
    }

    pub(super) fn has_stack(&self) -> bool {
        self.artifact.projection().mask & (1 << 13) != 0
    }

    fn start_delivery(
        &self,
        owner: u64,
        index: usize,
        result_bytes: usize,
        start: impl FnOnce(delivery::Codec) -> Result<delivery::Start, Failure>,
        credit: &mut Option<Credit>,
    ) -> Result<u64, Failure> {
        let Descriptor::Object(row) = &self.artifact.projection().rows[index].row else {
            return Err(reason(19, "sync.call", "$.index"));
        };
        let Some(Descriptor::Text(mode)) = row.get("mode") else {
            return Err(reason(19, "sync.call", "$.index"));
        };
        let task = mode == "task";
        let stage = if task { "async.attach" } else { "sync.call" };
        let generation = owner::generation().map_err(|code| reason(code, stage, "$.ticket"))?;
        let tag = if task { 0x0710 } else { 0x0711 };
        let raw = (tag << 48) | generation;
        let lane = {
            let mut ledger = self.ledger();
            let state = ledger
                .state(owner)
                .map_err(|code| reason(code, stage, "$.owner"))?;
            if task {
                let before = state.tasks.capacity();
                state
                    .tasks
                    .try_reserve(state.active)
                    .map_err(|_| reason(5, stage, "$.task"))?;
                state
                    .lost
                    .try_reserve(state.active)
                    .map_err(|_| reason(5, stage, "$.lost"))?;
                super::allocations::growth(
                    super::allocations::Kind::Native,
                    before * size_of::<(u64, Arc<delivery::Task>)>(),
                    state.tasks.capacity() * size_of::<(u64, Arc<delivery::Task>)>(),
                );
            } else {
                state
                    .streams
                    .try_reserve(state.active)
                    .map_err(|_| reason(5, stage, "$.stream"))?;
            }
            state.lane
        };
        if matches!(mode.as_str(), "iter" | "pull") {
            delivery::Stream::reserve_local()?;
        }
        let task_result = if task && result_bytes != 0 {
            Some(self.result_writer(result_bytes, stage, "$.result")?)
        } else {
            None
        };
        let codec = delivery::Codec {
            artifact: Arc::clone(&self.artifact),
            index,
            families: Arc::clone(&self.families),
            stack: self.has_stack(),
            task_result,
        };
        let started = start(codec)?;
        let Some(slot) = credit.take() else {
            return Err(reason(19, stage, "$.ticket"));
        };
        match started {
            delivery::Start::Task(future) => {
                if let Err((failure, restored)) =
                    delivery::Task::start(&self.ledger, owner, raw, lane, slot, future)
                {
                    *credit = restored;
                    return Err(failure);
                }
            }
            started => delivery::Stream::start(&self.ledger, owner, raw, lane, slot, started)?,
        }
        // A nested start can request close while its local iterator factory
        // runs. Leave the newly published ticket for the next close pass.
        Ok(raw)
    }

    /// # Safety
    /// The error and (for cancel) result slots are writable and disjoint.
    /// A nonzero notify is an owner-thread TaskNotify valid through retirement.
    pub unsafe fn task_control(
        &self,
        operation: &str,
        owner: u64,
        raw: u64,
        notify: u64,
        out: *mut u64,
        err: *mut u64,
    ) -> u32 {
        let mut ignored = 0;
        let out = if operation == "cancel" {
            out
        } else {
            &mut ignored
        };
        let stage = "async.attach";
        // SAFETY: The error and cancel slots are disjoint and writable. Other results
        // use ignored. Only a nonzero, pointer-sized caller-guaranteed TaskNotify
        // address is converted on attach, valid through callback retirement.
        unsafe {
            self.boundary(owner, out, err, stage, |_| {
                let task = {
                    let mut ledger = self.ledger();
                    let state = ledger
                        .state(owner)
                        .map_err(|code| reason(code, stage, "$.owner"))?;
                    if operation == "attach" && state.closing {
                        return Err(reason(4, stage, "$.owner"));
                    }
                    if raw == 0 {
                        return Err(reason(3, stage, "$.task"));
                    }
                    state.tasks.get(&raw).cloned()
                };
                let Some(task) = task else {
                    return Err(reason(4, stage, "$.task"));
                };
                match operation {
                    "attach" if notify != 0 => {
                        let address =
                            usize::try_from(notify).map_err(|_| reason(9, stage, "$.notify"))?;
                        let notify =
                            std::mem::transmute::<usize, super::hooks::TaskNotify>(address);
                        task.attach(notify)
                            .map_err(|code| reason(code, stage, "$.task"))?;
                        Ok(0)
                    }
                    "cancel" => Ok(u64::from(task.cancel())),
                    "discard" => task
                        .discard()
                        .map(|()| 0)
                        .map_err(|code| reason(code, stage, "$.task")),
                    _ => Err(reason(9, stage, "$.notify")),
                }
            })
        }
    }

    /// # Safety
    /// The error and (for next) result slots are writable and disjoint.
    /// A nonzero wake argument is an owner-thread StreamNotify valid through retirement.
    pub unsafe fn stream_control(
        &self,
        operation: &str,
        owner: u64,
        raw: u64,
        arg: u64,
        out: *mut u64,
        err: *mut u64,
    ) -> u32 {
        let mut ignored = 0;
        let out = if operation == "next" {
            out
        } else {
            &mut ignored
        };
        let stage = delivery::NEXT;
        // SAFETY: The error and next slots are disjoint and writable. Other results
        // use ignored. Only wake converts a nonzero, pointer-sized address that
        // the caller guarantees is a live StreamNotify through retirement.
        unsafe {
            self.boundary(owner, out, err, stage, |credit| {
                let (stream, closing) = {
                    let mut ledger = self.ledger();
                    let state = ledger
                        .state(owner)
                        .map_err(|code| reason(code, stage, "$.owner"))?;
                    if raw == 0 {
                        return Err(reason(3, stage, "$.stream"));
                    }
                    (state.streams.get(&raw).cloned(), state.closing)
                };
                let Some(stream) = stream else {
                    return Err(reason(4, stage, "$.stream"));
                };
                match operation {
                    "next" => {
                        let owner_id = owner_ticket(owner, stage)?;
                        let credit = credit.insert(owner::reserve(
                            &self.ledger,
                            &self.counters,
                            owner_id,
                            false,
                            true,
                            stage,
                        )?);
                        match stream.next(arg as u32)? {
                            delivery::Step::Chunk(bytes) => Ok(credit
                                .publish(bytes)
                                .map_err(|code| reason(code, stage, "$.buffer"))?
                                .raw()),
                            delivery::Step::Eof => Ok(0),
                            delivery::Step::Pending => Err(Failure {
                                code: 14,
                                bytes: Vec::new(),
                                stops_batch: false,
                            }),
                        }
                    }
                    "wake" if !closing || arg == 0 => {
                        let notify = if arg == 0 {
                            None
                        } else {
                            let address =
                                usize::try_from(arg).map_err(|_| reason(9, stage, "$.notify"))?;
                            Some(std::mem::transmute::<usize, super::hooks::StreamNotify>(
                                address,
                            ))
                        };
                        stream
                            .wake(notify)
                            .map(|()| 0)
                            .map_err(|code| reason(code, stage, "$.stream"))
                    }
                    "drop" => {
                        stream.drop_stream();
                        Ok(0)
                    }
                    _ => Err(reason(4, stage, "$.stream")),
                }
            })
        }
    }

    /// # Safety
    /// The caller supplies disjoint writable ABI slots throughout the call.
    pub unsafe fn owner_control(
        &self,
        operation: &str,
        owner: u64,
        out: *mut u64,
        err: *mut u64,
    ) -> u32 {
        let stage = if operation == "close" {
            "owner.close"
        } else {
            "sync.call"
        };
        // SAFETY: The caller keeps both disjoint slots writable through owner cleanup.
        unsafe {
            self.boundary(owner, out, err, stage, |_| {
                if operation == "close" {
                    let Some(_closing) = owner::begin_close(&self.ledger, owner)
                        .map_err(|code| reason(code, stage, "$.owner"))?
                    else {
                        return Ok(0);
                    };
                    let (tasks, streams) = {
                        let mut ledger = self.ledger();
                        let state = ledger
                            .state(owner)
                            .map_err(|code| reason(code, stage, "$.owner"))?;
                        (
                            state.tasks.values().cloned().collect::<Vec<_>>(),
                            state.streams.values().cloned().collect::<Vec<_>>(),
                        )
                    };
                    for task in tasks {
                        task.close();
                    }
                    for stream in streams {
                        stream.drop_stream();
                    }
                    let closing_owner = owner_ticket(owner, stage)?;
                    self.close_callbacks(closing_owner);
                    self.close_instances(closing_owner);
                    if let Some(participant) = self.close_participant {
                        participant(self, closing_owner)
                            .map_err(|code| reason(code, stage, "$.owner"))?;
                    }
                    let mut ledger = self.ledger();
                    let state = ledger
                        .state(owner)
                        .map_err(|code| reason(code, stage, "$.owner"))?;
                    let ready = state.outstanding() == 0 && state.batches == 0;
                    if ready {
                        ledger.owners.remove(&owner);
                        if ledger.owners.is_empty() {
                            let spare = ledger.spare_frame.take();
                            drop(ledger);
                            drop(spare);
                        }
                        owner::untrack_owner(owner);
                    }
                    return Ok(u64::from(ready));
                }
                let mut ledger = self.ledger();
                let state = ledger
                    .state(owner)
                    .map_err(|code| reason(code, stage, "$.owner"))?;
                match operation {
                    "pump" => {
                        drop(ledger);
                        Ok(delivery::pump(owner))
                    }
                    "lost" => Ok(state.lost.pop_front().unwrap_or(0)),
                    "snapshot" | "registry" | "activity" => {
                        let closing = state.closing;
                        let streams: Vec<_> = if operation == "registry" {
                            state.streams.values().cloned().collect()
                        } else {
                            Vec::new()
                        };
                        let mut row = match operation {
                            "snapshot" => vec![state.outstanding() as u64, state.lost.len() as u64],
                            "registry" => vec![
                                owner,
                                state.count(Participant::Instance),
                                state.tasks.len() as u64,
                                streams.len() as u64,
                                0,
                                state.count(Participant::Callback),
                                (state.buffers.len() + usize::from(state.report != 0)) as u64,
                                state.count(Participant::Weak),
                                state.count(Participant::Export),
                                state.count(Participant::Import),
                                state.count(Participant::PoolIdle),
                                state.pool_leased as u64,
                                state.pool_bytes as u64,
                            ],
                            _ => vec![
                                owner,
                                state.count(Participant::Poll),
                                state.count(Participant::ReadLoan),
                                state.count(Participant::WriteLoan),
                                state.count(Participant::Reset),
                                state.count(Participant::ActiveCallback),
                                state.batches as u64,
                            ],
                        };
                        drop(ledger);
                        if operation == "registry" {
                            row[4] =
                                streams.iter().filter(|stream| stream.has_wake()).count() as u64;
                        }
                        let p = "$.report";
                        let mut w = Writer::new(1024);
                        (|| -> Checked<()> {
                            w.record(row.len() + usize::from(operation == "snapshot"), p)?;
                            for count in row {
                                count.write(&mut w, p)?;
                            }
                            if operation == "snapshot" {
                                closing.write(&mut w, p)?;
                            }
                            w.leave();
                            Ok(())
                        })()
                        .map_err(|e| error::invalid(&e, stage, None))?;
                        self.store_report(owner, w.finish(), stage)
                    }
                    _ => Err(reason(11, stage, "$.control")),
                }
            })
        }
    }

    /// # Safety
    /// out is a writable ABI slot.
    pub unsafe fn buffer_length(&self, owner: u64, ticket: u64, out: *mut u64) -> u32 {
        self.counters.entries.fetch_add(1, Relaxed);
        if out.is_null() {
            return 9;
        }
        match self.owns_buffer(owner, ticket, false) {
            Ok(handle) => {
                self.counters.buffer_cache_hits.fetch_add(1, Relaxed);
                // SAFETY: The caller supplies a writable u64 slot, checked above for null.
                unsafe {
                    out.write(runtime::buffer_len(handle));
                }
                0
            }
            Err(code) => code,
        }
    }

    pub fn buffer_free(&self, owner: u64, ticket: u64) -> u32 {
        self.counters.entries.fetch_add(1, Relaxed);
        match self.owns_buffer(owner, ticket, true) {
            Ok(handle) if runtime::free_buffer(handle) => {
                self.counters.buffer_cache_hits.fetch_add(1, Relaxed);
                self.counters.releases.fetch_add(1, Relaxed);
                0
            }
            Ok(_) => 4,
            Err(code) => code,
        }
    }

    /// # Safety
    /// A fitting nonempty destination is writable and disjoint from the buffer.
    pub unsafe fn buffer_copy_release(
        &self,
        owner: u64,
        ticket: u64,
        p: *mut u8,
        capacity: u64,
    ) -> u32 {
        self.counters.entries.fetch_add(1, Relaxed);
        let handle = match self.owns_buffer(owner, ticket, true) {
            Ok(handle) => handle,
            Err(code) => return code,
        };
        self.counters.buffer_cache_hits.fetch_add(1, Relaxed);
        let Some(bytes) = runtime::take_buffer(handle) else {
            return 4;
        };
        self.counters.releases.fetch_add(1, Relaxed);
        // SAFETY: We own the removed bytes. The caller guarantees a writable,
        // disjoint destination when nonempty bytes fit the supplied capacity.
        let code = unsafe { runtime::copy_taken_buffer(bytes.as_slice(), p, capacity) };
        if code == crate::core::ErrorCode::Ok {
            self.counters.copies.fetch_add(1, Relaxed);
            self.counters
                .copy_bytes
                .fetch_add(bytes.as_slice().len() as u64, Relaxed);
            // Never retain an alias, a live ticket or a large used payload.
            if bytes.len() <= 16 * 1024
                && let Ok(unique) = Arc::try_unwrap(bytes)
            {
                let mut frame = unique.into_vec();
                if (BATCH_IN + 1..=WIRE_BYTES).contains(&frame.capacity()) {
                    frame.clear();
                    let mut ledger = self.ledger();
                    if !ledger.owners.is_empty()
                        && ledger
                            .spare_frame
                            .as_ref()
                            .is_none_or(|old| old.capacity() < frame.capacity())
                    {
                        let old = ledger.spare_frame.replace(frame);
                        drop(ledger);
                        drop(old);
                    }
                }
            }
        }
        code.as_u32()
    }
}

pub(super) fn result_writer(
    counters: &Counters,
    max: usize,
    stage: &str,
    path: &str,
) -> Result<Writer, Failure> {
    let writer = Writer::reserve(max, path).map_err(|e| error::invalid(&e, stage, None))?;
    counters.storage_allocations.fetch_add(1, Relaxed);
    counters.reserve_bytes.fetch_add(max as u64, Relaxed);
    Ok(writer)
}

pub(super) unsafe fn input<'a>(
    p: *const u8,
    len: u64,
    max: usize,
    stage: &str,
) -> Result<&'a [u8], Failure> {
    if len > max as u64 {
        return Err(error::framework(8, stage, "bytes", "$.args", max as u64));
    }
    if len == 0 {
        return Ok(&[]);
    }
    if p.is_null() {
        return Err(reason(9, stage, "$.args"));
    }
    // SAFETY: the ABI caller guarantees this bounded, immutable frame.
    Ok(unsafe { std::slice::from_raw_parts(p, len as usize) })
}

pub fn arguments(frame: &[u8], count: usize) -> Checked<Reader<'_>> {
    let mut reader = Reader::new(frame, WIRE_BYTES, "$.args")?;
    reader.record(count, "$.args")?;
    Ok(reader)
}

pub fn validate_batch_record(reader: &mut Reader<'_>, count: usize, path: &str) -> Checked<()> {
    let found = reader.container(TAG_RECORD, 1, path)?;
    value::exact(found, count, path)
}

/// Compare module ordering evidence against the originating export at compile time.
pub const fn same_id(left: &str, right: &str) -> bool {
    let (left, right) = (left.as_bytes(), right.as_bytes());
    if left.len() != right.len() {
        return false;
    }
    let mut index = 0;
    while index < left.len() {
        if left[index] != right[index] {
            return false;
        }
        index += 1;
    }
    true
}
