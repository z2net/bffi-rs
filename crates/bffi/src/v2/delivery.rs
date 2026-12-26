//! Typed streams share item encoding, cumulative budgets and terminal ordering.
//! Each push has one producer and one owner. Only the owner invokes JS.
use super::{
    AsyncValue, Failure, Family, Handle, STREAMS, catch_panic,
    codec::{self, BYTES, Checked, NODES, Typed},
    error, framework, get,
    owner::Credit,
    register, register_pull,
};
use std::{
    collections::VecDeque,
    future::poll_fn,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    task::{Poll, Waker},
};

const SLOTS: usize = 256;
const NEXT: &str = "stream.next";
const PRODUCER: &str = "stream.producer";

struct Item {
    kind: u8,
    bytes: Vec<u8>,
    nodes: usize,
}
impl Item {
    fn cost(&self) -> usize {
        5 + self.bytes.len()
    }
}
fn encode<T: Typed, I: Family>(value: Result<T, I>, capacity: usize) -> Checked<Item> {
    match value {
        Ok(v) => {
            let (bytes, nodes, _) = codec::item(&v, Some(capacity))?;
            Ok(Item {
                kind: 0,
                bytes,
                nodes,
            })
        }
        Err(e) => {
            let mut nodes = 0;
            let Failure(code, bytes) = error::counted(e, "stream.item", &mut nodes);
            if code < 4096 || bytes.is_empty() {
                return Err(framework(if code >= 4096 { 5 } else { code }, NEXT));
            }
            Ok(Item {
                kind: 1,
                bytes,
                nodes,
            })
        }
    }
}

struct Batch {
    bytes: Vec<u8>,
    count: u32,
    nodes: usize,
}
impl Batch {
    fn new() -> Self {
        Self {
            bytes: vec![crate::types::wire::TAG_SEQ, 0, 0, 0, 0],
            count: 0,
            nodes: 1,
        }
    }
    fn fits(&self, item: &Item, limit: usize) -> bool {
        item.cost() <= limit - self.bytes.len() && item.nodes <= NODES - self.nodes
    }
    fn append(&mut self, item: Item) -> Checked<()> {
        self.bytes
            .try_reserve(item.cost())
            .map_err(|_| framework(5, NEXT))?;
        self.bytes.push(item.kind);
        self.bytes
            .extend_from_slice(&(item.bytes.len() as u32).to_le_bytes());
        self.bytes.extend(item.bytes);
        self.count += 1;
        self.nodes += item.nodes;
        Ok(())
    }
    fn finish(mut self) -> Vec<u8> {
        self.bytes[1..5].copy_from_slice(&self.count.to_le_bytes());
        self.bytes
    }
}
type Output = Option<Checked<Vec<u8>>>;
enum End {
    Open,
    Eof,
    Error(Failure),
}
impl End {
    fn take(&mut self) -> Output {
        match std::mem::replace(self, Self::Eof) {
            Self::Error(e) => Some(Err(e)),
            Self::Eof => None,
            Self::Open => {
                *self = Self::Open;
                Some(Err(Failure(14, Vec::new())))
            }
        }
    }
}
fn batches(
    mut next: impl FnMut() -> Option<Checked<Item>> + Send + 'static,
    limit: usize,
) -> super::Pull {
    let mut saved = None;
    let mut end = End::Open;
    Box::new(move |max| {
        let mut batch = Batch::new();
        while batch.count < max && matches!(end, End::Open) {
            let entry = saved.take().map(Ok).or_else(|| {
                catch_panic(&mut next).unwrap_or_else(|_| Some(Err(framework(2, PRODUCER))))
            });
            match entry {
                None => end = End::Eof,
                Some(Err(e)) => end = End::Error(e),
                Some(Ok(v)) if !batch.fits(&v, limit) => {
                    if batch.count == 0 {
                        return Some(Err(error::limit_at("bytes", "$.result", limit, NEXT)));
                    }
                    saved = Some(v);
                    break;
                }
                Some(Ok(v)) => {
                    if let Err(e) = batch.append(v) {
                        return Some(Err(e));
                    }
                }
            }
        }
        if batch.count == 0 {
            end.take()
        } else {
            Some(Ok(batch.finish()))
        }
    })
}
#[doc(hidden)]
pub fn typed_pull<T: Typed, I: Family, P: Family>(
    mut iter: impl Iterator<Item = Result<Result<T, I>, P>> + Send + 'static,
    credit: Option<Arc<Credit>>,
) -> Checked<u64> {
    register_pull(
        batches(
            move || {
                Some(match iter.next()? {
                    Ok(v) => encode(v, BYTES - 10),
                    Err(e) => Err(super::application(e, PRODUCER)),
                })
            },
            BYTES,
        ),
        credit,
    )
}

// Reserve one slot and a byte upper bound before serialization. There is one
// producer, so a parked future holds at most one unencoded application value.
struct State {
    items: VecDeque<Item>,
    bytes: usize,
    reserved: usize,
    terminal: End,
    closed: bool,
    producer: Option<Waker>,
    wake: usize,
    queued: bool,
}
impl State {
    fn new() -> Self {
        Self {
            items: VecDeque::with_capacity(SLOTS),
            bytes: 0,
            reserved: 0,
            closed: false,
            producer: None,
            terminal: End::Open,
            wake: 0,
            queued: false,
        }
    }
    fn dequeue(&mut self) -> Option<Item> {
        let v = self.items.pop_front()?;
        self.bytes -= v.cost();
        Some(v)
    }
    fn reserve(&mut self, n: usize, limit: usize) -> bool {
        if self.items.len() == SLOTS || self.reserved != 0 || n.max(6) > limit - self.bytes {
            return false;
        }
        self.reserved = n;
        true
    }
    fn publish(&mut self, item: Item) {
        debug_assert!(item.cost() <= self.reserved);
        self.reserved = 0;
        self.bytes += item.cost();
        self.items.push_back(item)
    }
}
struct Queue {
    state: Mutex<State>,
    credit: Arc<Credit>,
}
impl Queue {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
    fn signal(&self, s: &mut State) {
        if !s.closed
            && s.wake != 0
            && !s.queued
            && (!s.items.is_empty() || !matches!(s.terminal, End::Open))
        {
            s.queued = true;
            self.credit.notify()
        }
    }
    fn complete(&self, outcome: End) {
        let mut s = self.lock();
        s.reserved = 0;
        if !s.closed && matches!(s.terminal, End::Open) {
            s.terminal = outcome;
            self.signal(&mut s)
        }
    }
    fn drain(&self, max: u32) -> Output {
        let mut s = self.lock();
        if s.items.is_empty() {
            return s.terminal.take();
        }
        let mut batch = Batch::new();
        while batch.count < max && s.items.front().is_some_and(|v| batch.fits(v, BYTES)) {
            let Some(v) = s.dequeue() else { break };
            if let Err(e) = batch.append(v) {
                return Some(Err(e));
            }
        }
        let w = s.producer.take();
        drop(s);
        if let Some(w) = w {
            w.wake()
        }
        Some(Ok(batch.finish()))
    }
}
pub(super) struct Endpoint {
    queue: Arc<Queue>,
    worker: Mutex<Option<Handle>>,
}
impl Drop for Endpoint {
    fn drop(&mut self) {
        let mut s = self.queue.lock();
        s.closed = true;
        s.wake = 0;
        s.items.clear();
        s.bytes = 0;
        s.reserved = 0;
        self.queue.credit.revoke();
        let w = s.producer.take();
        drop(s);
        if let Some(h) = self
            .worker
            .get_mut()
            .unwrap_or_else(PoisonError::into_inner)
            .take()
        {
            crate::bffi_async::discard_owned(h);
        }
        if let Some(w) = w {
            w.wake()
        }
    }
}
// If the executor abandons a producer, a live reader still gets a terminal.
struct Producer(Arc<Queue>);
impl Drop for Producer {
    fn drop(&mut self) {
        let abandoned = {
            let s = self.0.lock();
            !s.closed && matches!(s.terminal, End::Open)
        };
        if abandoned {
            self.0.complete(End::Error(framework(
                if std::thread::panicking() { 2 } else { 19 },
                PRODUCER,
            )))
        }
    }
}
impl Producer {
    async fn room(&self, cost: usize) -> bool {
        poll_fn(|cx| {
            let mut s = self.0.lock();
            if s.closed {
                return Poll::Ready(false);
            }
            if s.reserve(cost, BYTES) {
                return Poll::Ready(true);
            }
            s.producer = Some(cx.waker().clone());
            Poll::Pending
        })
        .await
    }
    async fn run<T: Typed + Send, I: Family + Send, P: Family>(
        &self,
        mut iter: impl Iterator<Item = Result<Result<T, I>, P>>,
    ) -> Checked<()> {
        let mut burst = 0;
        while self.room(0).await {
            // Even a consumer on another thread that keeps the queue
            // permanently writable must leave other futures a turn.
            if burst == 32 {
                let mut yielded = false;
                poll_fn(|cx| {
                    if yielded {
                        return Poll::Ready(());
                    }
                    yielded = true;
                    cx.waker().wake_by_ref();
                    Poll::Pending
                })
                .await;
                burst = 0;
                if self.0.lock().closed {
                    break;
                }
            }
            burst += 1;
            let Some(entry) = catch_panic(|| iter.next()).map_err(|_| framework(2, PRODUCER))?
            else {
                break;
            };
            let value = entry.map_err(|e| super::application(e, PRODUCER))?;
            let n = match &value {
                Ok(v) => codec::item(v, None)?.2,
                Err(_) => error::MAX_ERROR,
            };
            if !self.room(n + 5).await {
                break;
            }
            let item = encode(value, n)?;
            let mut s = self.0.lock();
            if s.closed {
                break;
            }
            s.publish(item);
            self.0.signal(&mut s);
        }
        Ok(())
    }
}
#[doc(hidden)]
pub fn typed_push<
    T: Typed + Send + 'static,
    I: Family + Send + 'static,
    P: Family + Send + 'static,
>(
    iter: impl Iterator<Item = Result<Result<T, I>, P>> + Send + 'static,
    credit: Option<Arc<Credit>>,
) -> Checked<u64> {
    let credit = credit.ok_or_else(|| framework(11, "sync.call"))?;
    let queue = Arc::new(Queue {
        credit: credit.clone(),
        state: Mutex::new(State::new()),
    });
    let read = queue.clone();
    let raw = register(
        Box::new(move |max| read.drain(max)),
        Some(credit.clone()),
        Some(Endpoint {
            queue: queue.clone(),
            worker: Mutex::new(None),
        }),
    )?;
    let producer = Producer(queue);
    let work = async move {
        let result = producer.run(iter).await;
        producer
            .0
            .complete(result.map_or_else(End::Error, |()| End::Eof));
        Ok(AsyncValue::Unit)
    };
    let worker = crate::spawn(super::owner::Tracked {
        future: Box::pin(work),
        _credit: credit,
    })
    .map_err(|_| {
        STREAMS.remove(Handle::from_raw(raw));
        framework(5, "sync.call")
    })?;
    let (_, stream) = get(raw)?;
    if let Some(ep) = &stream.push {
        *ep.worker.lock().unwrap_or_else(PoisonError::into_inner) = Some(worker)
    }
    Ok(raw)
}
/// # Safety
/// The callback must remain live until replaced, revoked, or delivered on this owner.
pub unsafe fn set_wake(raw: u64, ptr: u64) -> Checked<()> {
    let (_, s) = get(raw)?;
    if let Some(ep) = &s.push {
        let mut state = ep.queue.lock();
        state.wake = usize::try_from(ptr).map_err(|_| framework(11, NEXT))?;
        if state.queued {
            ep.queue.credit.revoke();
            state.queued = false
        }
        ep.queue.signal(&mut state)
    }
    Ok(())
}
// The owner alone installs, consumes or revokes the callback slot.
pub(super) fn has_wake(stream: &super::Stream) -> bool {
    stream
        .push
        .as_ref()
        .is_some_and(|ep| ep.queue.lock().wake != 0)
}

pub(super) fn dispatch(raw: u64) -> bool {
    let Ok((_, stream)) = get(raw) else {
        return false;
    };
    let Some(ep) = &stream.push else { return false };
    let ptr = {
        let mut s = ep.queue.lock();
        s.queued = false;
        std::mem::take(&mut s.wake)
    };
    if ptr == 0 {
        return false;
    }
    // SAFETY: set_wake retains a live owner callback. Dispatch consumes
    // the token on that owner before calling JS, with no ledger or queue lock.
    let callback: extern "C" fn(u64) = unsafe { std::mem::transmute(ptr) };
    callback(0);
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    fn one(byte: u8) -> Item {
        Item {
            kind: 0,
            bytes: vec![byte],
            nodes: 1,
        }
    }
    #[test]
    fn byte_boundary_and_deferred_failure() {
        // SEQ(5) + two (kind + length + one byte) = 17.
        let mut src = [
            Ok(one(1)),
            Ok(one(2)),
            Ok(one(3)),
            Err(framework(2, PRODUCER)),
        ]
        .into_iter();
        let mut pull = batches(move || src.next(), 17);
        let first = pull(1024).and_then(Result::ok).unwrap();
        assert_eq!((first.len(), first[1], first[10], first[16]), (17, 2, 1, 2));
        let second = pull(1024).and_then(Result::ok).unwrap();
        assert_eq!((second.len(), second[1], second[10]), (11, 1, 3));
        assert!(matches!(pull(1024), Some(Err(Failure(2, _)))));
        assert!(pull(1024).is_none());
    }
    #[test]
    fn count_and_node_boundaries() {
        let mut pull = batches(|| Some(Ok(one(0))), BYTES);
        let bytes = pull(1024).and_then(Result::ok).unwrap();
        assert_eq!(&bytes[1..5], &1024u32.to_le_bytes());
        let mut b = Batch::new();
        let mut v = one(0);
        v.nodes = NODES - 1;
        assert!(b.fits(&v, BYTES));
        assert!(b.append(v).is_ok());
        assert!(!b.fits(&one(1), BYTES));
    }
    #[test]
    fn queue_spends_framed_bytes_and_releases_once() {
        let mut q = State::new();
        for _ in 0..2 {
            assert!(q.reserve(6, 12));
            q.publish(one(0))
        }
        assert!(!q.reserve(1, 12));
        assert!(q.dequeue().is_some());
        assert!(q.reserve(6, 12));
        q.publish(one(0));
        for _ in 2..SLOTS {
            assert!(q.reserve(6, BYTES));
            q.publish(one(0))
        }
        assert!(!q.reserve(6, BYTES));
        for _ in 0..SLOTS {
            assert!(q.dequeue().is_some())
        }
        assert_eq!(q.bytes, 0);
        assert!(q.dequeue().is_none());
    }
}
