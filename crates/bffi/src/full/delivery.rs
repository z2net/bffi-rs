//! Full-1 delivery uses the shared executor and owner-thread event-loop lanes.
use std::{
    cell::RefCell,
    collections::{HashMap, VecDeque},
    future::{Future, poll_fn},
    marker::PhantomData,
    pin::Pin,
    sync::{Arc, Mutex, MutexGuard},
    task::{Poll, Waker},
};

use super::{
    contract::{Artifact, WIRE_BYTES},
    error::{self, Failure, Families},
    hooks::{StreamNotify, TaskNotify},
    owner::{self, Credit, Participant, Participation, Shared},
    shape::Shape,
    sync::{reason, safe},
    value::{self, Wire, Writer},
};

pub const TASK: &str = "async.reject";
pub const NEXT: &str = "stream.next";
pub const ITEM: &str = "stream.item";
const CHUNK_BYTES: usize = WIRE_BYTES;
const QUEUE_ITEMS: usize = 256;

type Outcome = Result<Option<Vec<u8>>, Failure>;
type TaskFuture = Pin<Box<dyn Future<Output = Outcome> + Send>>;
type Producer = Pin<Box<dyn Future<Output = Result<(), Failure>> + Send>>;
type LocalSource = Box<dyn Iterator<Item = Result<Item, Failure>>>;

pub enum Start {
    Task(TaskFuture),
    Pull { iter: bool, source: LocalSource },
    Push(Box<dyn FnOnce(Arc<Stream>) -> Producer>),
}

pub struct Codec {
    pub(super) artifact: Arc<Artifact>,
    pub(super) index: usize,
    pub families: Arc<Families>,
    pub stack: bool,
    pub(super) task_result: Option<Writer>,
}

impl Codec {
    pub fn items(&self) -> Self {
        Self {
            artifact: Arc::clone(&self.artifact),
            index: self.index,
            families: Arc::clone(&self.families),
            stack: self.stack,
            task_result: None,
        }
    }

    pub fn task<T: Wire>(self, value: T, unit: bool) -> Outcome {
        if unit {
            return Ok(None);
        }
        let mut writer = self
            .task_result
            .ok_or_else(|| reason(19, TASK, "$.result"))?;
        value
            .write(&mut writer, "$.result")
            .map_err(|error| error::encoding(&error, TASK, None))?;
        let bytes = writer.finish();
        let row = &self.artifact.projection().rows[self.index].row;
        Shape::new(&self.artifact)
            .result(row, &bytes)
            .map_err(|error| error::encoding(&error, TASK, None))?;
        Ok(Some(bytes))
    }

    pub fn item<T: crate::BffiStreamItem<value::StreamItem>>(
        &self,
        item: &T,
        maximum: usize,
    ) -> Result<Item, Failure> {
        let mut writer = Writer::new(maximum.min(CHUNK_BYTES - 10));
        value::write_item(item, &mut writer)
            .map_err(|error| error::encoding(&error, NEXT, None))?;
        let row = &self.artifact.projection().rows[self.index].row;
        let nodes = Shape::new(&self.artifact)
            .result_nodes(row, writer.bytes(), true)
            .map_err(|error| error::encoding(&error, NEXT, None))?;
        Ok(Item {
            kind: 0,
            nodes,
            bytes: writer.finish(),
        })
    }

    pub fn item_error<E: Into<crate::BffiError> + 'static>(
        &self,
        error: E,
    ) -> Result<Item, Failure> {
        let failure = self.families.encode(error, ITEM, None, self.stack);
        let row = &self.artifact.projection().rows[self.index].row;
        if failure.stops_batch || failure.bytes.is_empty() {
            return Err(reason(failure.code, NEXT, "$.item"));
        }
        Shape::new(&self.artifact)
            .item_failure(row, &failure)
            .map_err(|error| error::encoding(&error, NEXT, None))?;
        // E2 is independently bounded. Count its structural nodes including
        // the outer RECORD, fields, payload and diagnostic.
        let nodes = value::error_nodes(&failure.bytes)
            .map_err(|error| error::encoding(&error, NEXT, None))?;
        Ok(Item {
            kind: 1,
            nodes,
            bytes: failure.bytes,
        })
    }

    pub fn stream_error<E: Into<crate::BffiError> + 'static>(
        &self,
        error: E,
        stage: &str,
    ) -> Failure {
        let failure = self.families.encode(error, stage, None, self.stack);
        let row = &self.artifact.projection().rows[self.index].row;
        match Shape::new(&self.artifact).failure(row, &failure) {
            Ok(()) => failure,
            Err(error) => error::encoding(&error, stage, None),
        }
    }

    pub fn task_error<E: Into<crate::BffiError> + 'static>(&self, error: E) -> Failure {
        let failure = self.families.encode(error, TASK, None, self.stack);
        let row = &self.artifact.projection().rows[self.index].row;
        match Shape::new(&self.artifact).failure(row, &failure) {
            Ok(()) => failure,
            Err(error) => error::encoding(&error, TASK, None),
        }
    }
}

#[cfg(feature = "async")]
pub fn require_async_feature() {}
#[cfg(feature = "stream")]
pub fn require_stream_feature() {}
#[cfg(all(feature = "async", feature = "stream"))]
pub fn require_push_feature() {}

pub(super) fn register_thread() -> Result<u64, u32> {
    #[cfg(feature = "event-loop")]
    {
        crate::bffi_callback::set_js_thread().map_err(|_| 12u32)?;
        Ok(crate::bffi_callback::current_thread_id())
    }
    #[cfg(not(feature = "event-loop"))]
    {
        Ok(0)
    }
}

pub(super) fn pump(owner: u64) -> u64 {
    #[cfg(feature = "event-loop")]
    {
        crate::bffi_event_loop::pump_lane(owner, 32)
    }
    #[cfg(not(feature = "event-loop"))]
    {
        let _ = owner;
        0
    }
}

fn enqueue(thread: u64, owner: u64, job: impl FnOnce() + Send + 'static) -> bool {
    #[cfg(feature = "event-loop")]
    {
        crate::bffi_event_loop::enqueue_full(thread, owner, Box::new(job)).is_ok()
    }
    #[cfg(not(feature = "event-loop"))]
    {
        let _ = (thread, owner, job);
        false
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

struct Ticket {
    raw: u64,
    owner: u64,
    lane: u64,
    ledger: std::sync::Weak<Mutex<owner::Ledger>>,
}

impl Ticket {
    fn new(ledger: &Shared, owner: u64, raw: u64, lane: u64) -> Self {
        Self {
            raw,
            owner,
            lane,
            ledger: Arc::downgrade(ledger),
        }
    }

    fn hold(&self) -> Option<Participation> {
        owner::participate(
            &self.ledger.upgrade()?,
            self.owner,
            Participant::Cleanup,
            true,
        )
        .ok()
    }

    fn post(&self, job: impl FnOnce() + Send + 'static) -> bool {
        enqueue(self.lane, self.owner, job)
    }
}

struct TaskState {
    credit: Option<Credit>,
    terminal: Option<Outcome>,
    worker_done: bool,
    notify: Option<TaskNotify>,
    discarded: bool,
    queued: bool,
    waker: Option<Waker>,
}

pub(super) struct Task {
    ticket: Ticket,
    state: Mutex<TaskState>,
}

impl Task {
    // Launch failure must return the original credit to the error boundary.
    // Keep it inline so executor rejection needs no extra allocation.
    #[allow(clippy::result_large_err)]
    pub fn start(
        ledger: &Shared,
        owner: u64,
        raw: u64,
        lane: u64,
        credit: Credit,
        future: TaskFuture,
    ) -> Result<(), (Failure, Option<Credit>)> {
        let task = Arc::new(Self {
            ticket: Ticket::new(ledger, owner, raw, lane),
            state: Mutex::new(TaskState {
                credit: Some(credit),
                terminal: None,
                worker_done: false,
                notify: None,
                discarded: false,
                queued: false,
                waker: None,
            }),
        });
        if let Ok(state) = owner::lock(ledger).state(owner) {
            state.tasks.insert(raw, Arc::clone(&task));
        }
        #[cfg(feature = "async")]
        let launched = {
            let worker = TaskWorker {
                future: Some(future),
                task: Arc::clone(&task),
            };
            crate::bffi_async::spawn_delivery(worker).is_ok()
        };
        #[cfg(not(feature = "async"))]
        let launched = {
            drop(future);
            false
        };
        if !launched {
            task.remove();
            return Err((
                reason(5, "async.attach", "$.task"),
                lock(&task.state).credit.take(),
            ));
        }
        Ok(())
    }

    fn remove(&self) {
        let Some(ledger) = self.ticket.ledger.upgrade() else {
            return;
        };
        let removed = owner::lock(&ledger)
            .owners
            .get_mut(&self.ticket.owner)
            .and_then(|state| state.tasks.remove(&self.ticket.raw));
        drop(removed);
    }

    pub fn attach(self: &Arc<Self>, notify: TaskNotify) -> Result<(), u32> {
        {
            let mut state = lock(&self.state);
            if state.notify.is_some() || state.discarded {
                return Err(4);
            }
            state.notify = Some(notify);
        }
        self.schedule();
        Ok(())
    }

    pub fn cancel(self: &Arc<Self>) -> bool {
        let failure = reason(17, TASK, "$.task");
        let waker = {
            let mut state = lock(&self.state);
            if state.terminal.is_some() || state.discarded || state.worker_done {
                return false;
            }
            state.terminal = Some(Err(failure));
            state.waker.take()
        };
        if let Some(waker) = waker {
            waker.wake();
        }
        true
    }

    pub fn discard(self: &Arc<Self>) -> Result<(), u32> {
        let waker = {
            let mut state = lock(&self.state);
            if state.notify.is_some() || state.discarded {
                return Err(4);
            }
            state.discarded = true;
            state.waker.take()
        };
        self.remove();
        if let Some(waker) = waker {
            waker.wake();
        }
        Ok(())
    }

    pub(super) fn abandon(&self) {
        let waker = {
            let mut state = lock(&self.state);
            state.discarded = true;
            state.notify = None;
            state.waker.take()
        };
        if let Some(waker) = waker {
            waker.wake();
        }
    }

    pub fn close(self: &Arc<Self>) {
        if self.discard().is_err() {
            self.cancel();
        }
    }

    fn schedule(self: &Arc<Self>) {
        {
            let mut state = lock(&self.state);
            if !state.worker_done || state.discarded || state.queued || state.notify.is_none() {
                return;
            }
            state.queued = true;
        }
        let job = TaskJob(Some(Arc::clone(self)));
        let _posted = self.ticket.post(move || job.run());
    }

    fn lost(&self) {
        if let Some(ledger) = self.ticket.ledger.upgrade()
            && let Some(state) = owner::lock(&ledger).owners.get_mut(&self.ticket.owner)
        {
            state.lost.push_back(self.ticket.raw);
        }
        self.remove();
    }

    fn deliver(&self) {
        let _in_delivery = self.ticket.hold();
        let (terminal, notify, mut credit) = {
            let mut state = lock(&self.state);
            let Some(terminal) = state.terminal.take() else {
                return;
            };
            let Some(notify) = state.notify.take() else {
                return;
            };
            let Some(credit) = state.credit.take() else {
                return;
            };
            (terminal, notify, credit)
        };
        self.remove();
        let (status, value, error) = match terminal {
            Ok(None) => (0, 0, 0),
            Ok(Some(bytes)) => match credit.publish(bytes) {
                Ok(ticket) => (0, ticket.raw(), 0),
                Err(code) => (code, 0, 0),
            },
            Err(error) => {
                let detail = if error.bytes.is_empty() {
                    0
                } else {
                    credit.publish(error.bytes).map_or(0, |ticket| ticket.raw())
                };
                (error.code, 0, detail)
            }
        };
        // SAFETY: only the registered native owner lane invokes this
        // trampoline. Successful attach retained it until acknowledgement.
        unsafe {
            notify(self.ticket.raw, status, value, error);
        }
    }
}

struct TaskJob(Option<Arc<Task>>);
impl TaskJob {
    fn run(mut self) {
        if let Some(task) = self.0.take() {
            task.deliver();
        }
    }
}
impl Drop for TaskJob {
    fn drop(&mut self) {
        if let Some(task) = self.0.take() {
            task.lost();
        }
    }
}

#[cfg(feature = "async")]
struct TaskWorker {
    // Rust drops fields after Drop; explicitly drop the future first.
    future: Option<TaskFuture>,
    task: Arc<Task>,
}

#[cfg(feature = "async")]
impl Future for TaskWorker {
    type Output = ();
    fn poll(mut self: Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> Poll<()> {
        {
            let mut state = lock(&self.task.state);
            if state.terminal.is_some() || state.discarded {
                return Poll::Ready(());
            }
            state.waker = Some(cx.waker().clone());
        }
        let _poll = self
            .task
            .ticket
            .ledger
            .upgrade()
            .and_then(|ledger| owner::track_poll(&ledger, self.task.ticket.owner));
        let result = super::sync::safe_with_message(
            TASK,
            "$.task",
            crate::core::boundary::panic_text,
            || {
                // Only Drop takes the future, after polling has ended.
                let Some(future) = self.future.as_mut() else {
                    return Err(reason(19, TASK, "$.task"));
                };
                Ok(future.as_mut().poll(cx))
            },
        );
        let outcome = match result {
            Ok(Poll::Pending) => return Poll::Pending,
            Ok(Poll::Ready(outcome)) => outcome,
            Err(failure) => Err(failure),
        };
        let mut state = lock(&self.task.state);
        if state.terminal.is_none() && !state.discarded {
            state.terminal = Some(outcome);
        }
        Poll::Ready(())
    }
}

#[cfg(feature = "async")]
impl Drop for TaskWorker {
    fn drop(&mut self) {
        let future = self.future.take();
        let _ = safe(TASK, "$.task", || {
            drop(future);
            Ok(())
        });
        {
            let mut state = lock(&self.task.state);
            state.worker_done = true;
            state.waker = None;
        }
        self.task.schedule();
    }
}

pub struct Item {
    kind: u8,
    nodes: usize,
    bytes: Vec<u8>,
}

impl Item {
    fn cost(&self) -> usize {
        5 + self.bytes.len()
    }
}

#[derive(Default)]
struct StreamState {
    dropped: bool,
    active: bool,
    terminal: Option<Result<(), Failure>>,
    ready: VecDeque<Item>,
    bytes: usize,
    producer: Option<Waker>,
    wake: Option<StreamNotify>,
    queued: bool,
}

pub struct Stream {
    ticket: Ticket,
    mode: Mode,
    _credit: Credit,
    state: Mutex<StreamState>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Iter,
    Pull,
    Push,
}

struct Local {
    source: LocalSource,
    lookahead: Option<Item>,
    terminal: Option<Result<(), Failure>>,
}

thread_local! {
    static LOCAL: RefCell<HashMap<u64, Local>> = RefCell::default();
}

impl Stream {
    pub(super) fn reserve_local() -> Result<(), Failure> {
        LOCAL
            .with(|local| local.borrow_mut().try_reserve(1))
            .map_err(|_| reason(5, "sync.call", "$.stream"))
    }

    pub(super) fn start(
        ledger: &Shared,
        owner: u64,
        raw: u64,
        lane: u64,
        credit: Credit,
        start: Start,
    ) -> Result<(), Failure> {
        let (mode, producer) = match start {
            Start::Pull { iter, source } => {
                LOCAL.with(|local| {
                    local.borrow_mut().insert(
                        raw,
                        Local {
                            source,
                            lookahead: None,
                            terminal: None,
                        },
                    )
                });
                (if iter { Mode::Iter } else { Mode::Pull }, None)
            }
            Start::Push(producer) => (Mode::Push, Some(producer)),
            Start::Task(_) => return Err(reason(19, "sync.call", "$.stream")),
        };
        let stream = Arc::new(Self {
            ticket: Ticket::new(ledger, owner, raw, lane),
            mode,
            _credit: credit,
            state: Mutex::default(),
        });
        if let Ok(state) = owner::lock(ledger).state(owner) {
            state.streams.insert(raw, Arc::clone(&stream));
        }
        if let Some(producer) = producer {
            #[cfg(feature = "async")]
            {
                let future = producer(Arc::clone(&stream));
                let worker = PushWorker {
                    future,
                    stream: Arc::clone(&stream),
                };
                if crate::bffi_async::spawn_delivery(worker).is_err() {
                    stream.drop_stream();
                    return Err(reason(5, "sync.call", "$.stream"));
                }
            }
            #[cfg(not(feature = "async"))]
            {
                drop(producer);
                stream.drop_stream();
                return Err(reason(11, "sync.call", "$.stream"));
            }
        }
        Ok(())
    }

    pub(super) fn is_iter(&self) -> bool {
        self.mode == Mode::Iter
    }

    pub(super) fn has_wake(&self) -> bool {
        lock(&self.state).wake.is_some()
    }

    pub(super) fn drop_stream(&self) {
        let (waker, ready) = {
            let mut state = lock(&self.state);
            state.dropped = true;
            state.wake = None;
            (state.producer.take(), std::mem::take(&mut state.ready))
        };
        let local = LOCAL.try_with(|local| local.borrow_mut().remove(&self.ticket.raw));
        let _ = safe(NEXT, "$.stream", || {
            drop(local);
            Ok(())
        });
        drop(ready);
        if let Some(waker) = waker {
            waker.wake();
        }
        if let Some(ledger) = self.ticket.ledger.upgrade() {
            let removed = owner::lock(&ledger)
                .owners
                .get_mut(&self.ticket.owner)
                .and_then(|state| state.streams.remove(&self.ticket.raw));
            drop(removed);
        }
    }

    pub(super) fn wake(self: &Arc<Self>, target: Option<StreamNotify>) -> Result<(), u32> {
        {
            let mut state = lock(&self.state);
            if state.dropped {
                return Err(4);
            }
            if self.mode == Mode::Iter && target.is_some() {
                return Err(11);
            }
            state.wake = target;
        }
        self.signal();
        Ok(())
    }

    fn signal(self: &Arc<Self>) {
        {
            let mut state = lock(&self.state);
            if state.queued
                || state.dropped
                || state.wake.is_none()
                || (state.terminal.is_none() && state.ready.is_empty())
            {
                return;
            }
            state.queued = true;
        }
        let stream = Arc::clone(self);
        if !self.ticket.post(move || {
            let _in_delivery = stream.ticket.hold();
            let notify = {
                let mut state = lock(&stream.state);
                state.queued = false;
                state.wake.take()
            };
            if let Some(notify) = notify {
                // SAFETY: ownership is rechecked on the owner lane, after
                // any replacements and revocations of the original target.
                unsafe {
                    notify(stream.ticket.raw);
                }
            }
        }) {
            lock(&self.state).queued = false;
        }
    }

    pub(super) fn next(self: &Arc<Self>, max: u32) -> Result<Step, Failure> {
        if !(1..=1024).contains(&max) || (self.mode == Mode::Iter && max != 1) {
            return Err(reason(8, NEXT, "$.max"));
        }
        if self.mode == Mode::Push {
            return self.next_push(max);
        }
        {
            let mut state = lock(&self.state);
            if state.active {
                return Err(reason(16, NEXT, "$.stream"));
            }
            state.active = true;
        }
        let Some(mut local) = LOCAL.with(|local| local.borrow_mut().remove(&self.ticket.raw))
        else {
            lock(&self.state).active = false;
            return Err(reason(4, NEXT, "$.stream"));
        };
        let mut chunk = Chunk::new();
        while chunk.count < max && local.terminal.is_none() {
            let next = if let Some(item) = local.lookahead.take() {
                Ok(Some(Ok(item)))
            } else {
                safe(NEXT, "$.stream", || Ok(local.source.next()))
            };
            match next {
                Ok(Some(Ok(item))) => match chunk.fits(&item) {
                    Ok(true) => chunk.append(item),
                    Ok(false) => {
                        local.lookahead = Some(item);
                        break;
                    }
                    Err(failure) => local.terminal = Some(Err(failure)),
                },
                Ok(Some(Err(error))) | Err(error) => local.terminal = Some(Err(error)),
                Ok(None) => local.terminal = Some(Ok(())),
            }
            if lock(&self.state).dropped {
                break;
            }
        }
        let dropped = {
            let mut state = lock(&self.state);
            state.active = false;
            state.dropped
        };
        if dropped {
            return Err(reason(4, NEXT, "$.stream"));
        }
        if chunk.count == 0
            && let Some(terminal) = local.terminal.take()
        {
            self.drop_stream();
            return terminal.map(|()| Step::Eof);
        }
        LOCAL.with(|sources| sources.borrow_mut().insert(self.ticket.raw, local));
        Ok(Step::Chunk(chunk.finish()))
    }

    fn next_push(self: &Arc<Self>, max: u32) -> Result<Step, Failure> {
        let mut chunk = Chunk::new();
        let mut state = lock(&self.state);
        while chunk.count < max {
            let Some(item) = state.ready.front() else {
                break;
            };
            if !chunk.fits(item)? {
                break;
            }
            // The same guard protects both the fit check and removal.
            let Some(item) = state.ready.pop_front() else {
                return Err(reason(19, NEXT, "$.stream"));
            };
            state.bytes -= item.cost();
            chunk.append(item);
        }
        let waker = (chunk.count != 0).then(|| state.producer.take()).flatten();
        let terminal = if chunk.count == 0 {
            state.terminal.take()
        } else {
            None
        };
        drop(state);
        if let Some(waker) = waker {
            waker.wake();
        }
        if let Some(terminal) = terminal {
            self.drop_stream();
            terminal.map(|()| Step::Eof)
        } else if chunk.count == 0 {
            Ok(Step::Pending)
        } else {
            Ok(Step::Chunk(chunk.finish()))
        }
    }
}

pub(super) enum Step {
    Chunk(Vec<u8>),
    Eof,
    Pending,
}

struct Chunk {
    count: u32,
    nodes: usize,
    bytes: Vec<u8>,
}
impl Chunk {
    fn new() -> Self {
        Self {
            count: 0,
            nodes: 1,
            bytes: vec![8, 0, 0, 0, 0],
        }
    }
    fn fits(&mut self, item: &Item) -> Result<bool, Failure> {
        if item.cost() > CHUNK_BYTES - self.bytes.len()
            || item.nodes > super::contract::WIRE_NODES - self.nodes
        {
            return if self.count == 0 {
                Err(reason(18, NEXT, "$.item"))
            } else {
                Ok(false)
            };
        }
        let before = self.bytes.capacity();
        self.bytes
            .try_reserve(item.cost())
            .map_err(|_| reason(18, NEXT, "$.chunk"))?;
        super::allocations::growth(
            super::allocations::Kind::Frame,
            before,
            self.bytes.capacity(),
        );
        Ok(true)
    }
    fn append(&mut self, item: Item) {
        self.count += 1;
        self.nodes += item.nodes;
        self.bytes.push(item.kind);
        self.bytes
            .extend_from_slice(&(item.bytes.len() as u32).to_le_bytes());
        self.bytes.extend_from_slice(&item.bytes);
    }
    fn finish(mut self) -> Vec<u8> {
        self.bytes[1..5].copy_from_slice(&self.count.to_le_bytes());
        self.bytes
    }
}

#[cfg(feature = "async")]
struct PushWorker {
    future: Producer,
    stream: Arc<Stream>,
}

#[cfg(feature = "async")]
impl Future for PushWorker {
    type Output = ();
    fn poll(mut self: Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> Poll<()> {
        {
            let mut state = lock(&self.stream.state);
            if state.dropped {
                return Poll::Ready(());
            }
            state.producer = Some(cx.waker().clone());
        }
        let _poll = self
            .stream
            .ticket
            .ledger
            .upgrade()
            .and_then(|ledger| owner::track_poll(&ledger, self.stream.ticket.owner));
        let outcome = match safe(NEXT, "$.stream", || Ok(self.future.as_mut().poll(cx))) {
            Ok(Poll::Pending) => return Poll::Pending,
            Ok(Poll::Ready(outcome)) => outcome,
            Err(failure) => Err(failure),
        };
        lock(&self.stream.state).terminal = Some(outcome);
        self.stream.signal();
        Poll::Ready(())
    }
}

/// A producer may hold one unencoded item while waiting for the queue.
/// The mutable borrow serializes pushes, including across await.
pub struct Ctx<T> {
    stream: Arc<Stream>,
    encode: Box<dyn Fn(T) -> Result<Item, Failure> + Send>,
    maximum: usize,
    _item: PhantomData<fn(T)>,
}
impl<T> Ctx<T> {
    #[doc(hidden)]
    pub fn new(
        stream: Arc<Stream>,
        frame_maximum: usize,
        encode: impl Fn(T) -> Result<Item, Failure> + Send + 'static,
    ) -> Self {
        Self {
            stream,
            encode: Box::new(encode),
            maximum: frame_maximum.min(CHUNK_BYTES - 10) + 5,
            _item: PhantomData,
        }
    }

    pub async fn push(&mut self, item: T) -> Result<(), crate::BffiError> {
        let mut item = Some(item);
        // Move the exclusive Ctx borrow into the poller. The encoder is Send but need not be Sync.
        poll_fn(move |_| {
            {
                let mut state = lock(&self.stream.state);
                if state.dropped {
                    return Poll::Ready(Err(17));
                }
                if state.ready.len() == QUEUE_ITEMS || self.maximum > CHUNK_BYTES - 5 - state.bytes
                {
                    return Poll::Pending;
                }
                let before = state.ready.capacity();
                if state.ready.try_reserve(1).is_err() {
                    return Poll::Ready(Err(18));
                }
                super::allocations::growth(
                    super::allocations::Kind::Native,
                    before * size_of::<Item>(),
                    state.ready.capacity() * size_of::<Item>(),
                );
            }
            // One producer owns the slot. Demand can only increase free
            // space while the codec runs outside the queue lock.
            // Every Pending path precedes take, and admission completes this poll.
            let Some(item) = item.take() else {
                return Poll::Ready(Err(19));
            };
            let encoded = match (self.encode)(item) {
                Ok(item) => item,
                Err(failure) => return Poll::Ready(Err(failure.code)),
            };
            if encoded.cost() > self.maximum {
                return Poll::Ready(Err(18));
            }
            let mut state = lock(&self.stream.state);
            if state.dropped {
                return Poll::Ready(Err(17));
            }
            state.bytes += encoded.cost();
            state.ready.push_back(encoded);
            drop(state);
            self.stream.signal();
            Poll::Ready(Ok(()))
        })
        .await
        .map_err(|status| {
            crate::BffiError::new(crate::ErrorCode::Error, "full-1 producer push failed")
                .with_user_code(status)
        })
    }
}

#[cfg(feature = "event-loop")]
pub(super) fn wait_on_owner<T: Send + 'static>(
    ledger: &Shared,
    raw: u64,
    timeout: std::time::Duration,
    work: impl FnOnce() -> Result<T, u32> + Send + 'static,
) -> Result<T, u32> {
    use crate::bffi_callback::thread::{end_wait, try_begin_wait};
    use std::sync::mpsc;
    use std::time::Instant;

    let deadline = Instant::now().checked_add(timeout).ok_or(8u32)?;
    let (lane, credit) = owner::reserve_targeted(ledger, raw)?;
    let current = crate::bffi_callback::current_thread_id();
    if current == lane || try_begin_wait().is_err() {
        return Err(16);
    }
    struct Wait;
    impl Drop for Wait {
        fn drop(&mut self) {
            end_wait();
        }
    }
    let _waiting = Wait;

    let (send, receive) = mpsc::sync_channel(1);
    let active = Arc::new(Mutex::new(true));
    let admission = Arc::clone(&active);
    let posted = enqueue(lane, raw, move || {
        let _credit = credit;
        let may_start = {
            let mut admission = lock(&admission);
            std::mem::take(&mut *admission) && Instant::now() < deadline
        };
        if may_start {
            let result = safe("callback.invoke", "$.callback", || Ok(work()))
                .map_err(|failure| failure.code)
                .and_then(|outcome| outcome);
            let _ = send.send(result);
        } else {
            let _ = send.send(Err(15));
        }
    });
    if !posted {
        return Err(19);
    }
    match receive.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
        Ok(result) => result,
        Err(mpsc::RecvTimeoutError::Timeout) => {
            *lock(&active) = false;
            Err(15)
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => Err(19),
    }
}
