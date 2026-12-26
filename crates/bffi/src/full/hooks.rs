//! Contract boundaries for E (codec), F (delivery) and G (instances/callbacks).
//! Native dispatch implementations supply these traits in the dependent phases.
use std::num::NonZeroU64;

use super::contract::IndexedRow;

macro_rules! ticket {
    ($($name:ident),+ $(,)?) => {$(
        #[derive(Clone, Copy, Debug, Eq, PartialEq, Hash)]
        pub struct $name(NonZeroU64);

        impl $name {
            /// Attach a role to a slot after checking its native provenance.
            pub const fn from_parts(raw: NonZeroU64) -> Self { Self(raw) }
            pub const fn raw(self) -> u64 { self.0.get() }
        }
    )+};
}

ticket!(Owner, Transient, Task, Stream, Instance, Weak, ExportToken);

#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash)]
pub struct Callback {
    raw: NonZeroU64,
    owner: Option<Owner>,
}

impl Callback {
    pub const fn from_parts(raw: NonZeroU64) -> Self {
        Self { raw, owner: None }
    }
    pub(super) const fn bound(owner: Owner, raw: NonZeroU64) -> Self {
        Self {
            raw,
            owner: Some(owner),
        }
    }
    pub const fn raw(self) -> u64 {
        self.raw.get()
    }
    pub const fn owner(self) -> Option<Owner> {
        self.owner
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HandoffMode {
    Share = 0,
    Move = 1,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FrameRole {
    Arguments,
    SyncResult,
    TaskResult,
    StreamItem,
    BatchInput,
    CallbackArguments,
    CallbackResult,
    Error,
}

/// One direction's budget is shared by every child, including temporary keys.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Budget {
    pub bytes: usize,
    pub nodes: usize,
    pub depth: usize,
    pub children: usize,
}

impl Budget {
    pub const WIRE: Self = Self {
        bytes: super::contract::WIRE_BYTES,
        nodes: super::contract::WIRE_NODES,
        depth: super::contract::DEPTH,
        children: super::contract::WIRE_CHILDREN,
    };
}

#[derive(Debug)]
pub struct Fault {
    pub status: u32,
    pub detail: Option<Transient>,
}

pub type Outcome<T> = Result<T, Fault>;

/// Bound a batch or call before admitting it and reserve its out and error
/// storage through the same owner ledger.
pub trait Admission {
    type Credit;
    fn reserve(&self, owner: Owner, row: &IndexedRow, role: FrameRole) -> Outcome<Self::Credit>;
}

/// The codec owns validation and type conversion. Decoded arguments can
/// borrow from the frame only for a scoped synchronous call.
pub trait Adapter {
    type Decoded<'frame>;
    type Owned;
    type Value;

    fn decode<'frame>(
        &self,
        row: &IndexedRow,
        role: FrameRole,
        frame: &'frame [u8],
        budget: Budget,
    ) -> Outcome<Self::Decoded<'frame>>;

    // The public hook consumes the decoded input and borrows the reusable adapter.
    #[allow(clippy::wrong_self_convention)]
    fn into_owned(&self, input: Self::Decoded<'_>) -> Outcome<Self::Owned>;

    fn encode(
        &self,
        row: &IndexedRow,
        role: FrameRole,
        value: &Self::Value,
        budget: Budget,
    ) -> Outcome<Vec<u8>>;
}

/// Native callback provenance and lifetime check used by sync call inputs.
pub trait CallbackLease {
    fn ticket(&self) -> Callback;
}

pub trait CallbackInputs: Send + Sync {
    /// Validate image, owner, current thread, target id, generation and
    /// availability. Keep registration alive until the returned lease drops.
    /// This neither runs the trampoline nor consumes its once permission.
    fn lease(
        &self,
        owner: Owner,
        target: &str,
        raw: NonZeroU64,
    ) -> Result<Box<dyn CallbackLease + '_>, u32>;
}

pub type TaskNotify = unsafe extern "C" fn(ticket: u64, status: u32, value: u64, error: u64);
pub type StreamNotify = unsafe extern "C" fn(ticket: u64);

pub trait TaskDelivery: Admission {
    /// Register a trampoline with an already verified ABI, thread and lifetime.
    ///
    /// # Safety
    /// The trampoline must remain valid through native retirement of its
    /// registration and after the last invocation has returned.
    unsafe fn attach(&self, owner: Owner, task: Task, notify: TaskNotify) -> Outcome<()>;
    fn cancel(&self, owner: Owner, task: Task) -> Outcome<bool>;
    fn discard(&self, owner: Owner, task: Task) -> Outcome<()>;
}

#[derive(Debug)]
pub enum StreamStep {
    Chunk(Transient),
    Eof,
    Pending,
}
#[derive(Debug)]
pub enum IterStep {
    Item(Transient),
    Eof,
}

pub trait StreamDelivery: Admission {
    fn next(&self, owner: Owner, stream: Stream, max: u32) -> Outcome<StreamStep>;
    /// The synchronous iterator hook cannot return Pending.
    fn next_iter(&self, owner: Owner, stream: Stream) -> Outcome<IterStep>;

    /// Replace a wake target or revoke it with None.
    ///
    /// # Safety
    /// A registered target must have the owner's thread affinity and stay
    /// live until revocation and return from its last invocation.
    unsafe fn wake(
        &self,
        owner: Owner,
        stream: Stream,
        notify: Option<StreamNotify>,
    ) -> Outcome<()>;
    fn drop_stream(&self, owner: Owner, stream: Stream) -> Outcome<()>;
}

pub trait Instances: Admission {
    fn release(&self, owner: Owner, instance: Instance) -> Outcome<()>;
    fn clone_instance(&self, owner: Owner, instance: Instance) -> Outcome<Instance>;
    fn retain(&self, owner: Owner, instance: Instance) -> Outcome<Instance>;
    fn export(
        &self,
        owner: Owner,
        instance: Instance,
        target: Owner,
        mode: HandoffMode,
    ) -> Outcome<ExportToken>;
    fn import(&self, owner: Owner, token: ExportToken) -> Outcome<Instance>;
    fn revoke_export(&self, owner: Owner, token: ExportToken) -> Outcome<()>;
    fn downgrade(&self, owner: Owner, instance: Instance) -> Outcome<Weak>;
    fn upgrade(&self, owner: Owner, weak: Weak) -> Outcome<Option<Instance>>;
    fn release_weak(&self, owner: Owner, weak: Weak) -> Outcome<()>;
    fn acquire(&self, owner: Owner, class_index: u32) -> Outcome<Instance>;
    fn return_to_pool(&self, owner: Owner, instance: Instance) -> Outcome<()>;
}

pub trait Callbacks: Admission {
    /// Register a target using the verified ABI of the indexed signature.
    ///
    /// # Safety
    /// The pointer must have the declared ABI and remain valid through
    /// revocation and return from the last active invocation.
    unsafe fn bind(
        &self,
        owner: Owner,
        callback_index: u32,
        trampoline: NonZeroU64,
    ) -> Outcome<Callback>;
    fn invoke(&self, owner: Owner, callback: Callback, frame: &[u8]) -> Outcome<Transient>;
    fn fail(&self, owner: Owner, callback: Callback, message: &str) -> Outcome<()>;
    fn revoke(&self, owner: Owner, callback: Callback) -> Outcome<()>;
}
