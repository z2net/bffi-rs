//! Criterion benches for the object ownership path: the
//! [`ObjectWrap::wrap`] / `get` / `release` cycle over the global
//! generational-handle registry, and the transient-buffer table under load.

#![allow(missing_docs)] // the criterion_group! expansion is undocumented
#![allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]

use bffi::bffi_core::{Handle, HandleTable, Registry};
use bffi::bffi_types::CopiedBuf;
use bffi::{ObjectWrap, TypeTag};
use criterion::{BenchmarkId, Criterion, Throughput, criterion_group, criterion_main};
use std::hint::black_box;
use std::sync::{Arc, Barrier};
use std::thread;
use std::time::{Duration, Instant};

/// The object type stored behind the wrap.
struct BenchObject {
    payload: [u64; 4],
}

/// Builds one fresh stored value.
fn make() -> BenchObject {
    BenchObject {
        payload: [1, 2, 3, 4],
    }
}

/// The unique tag this bench claims for `BenchObject` (inside the
/// `bffi-object` range `0x0100..=0x01FF`).
const TAG: TypeTag = TypeTag(0x0180);

fn bench_handles(c: &mut Criterion) {
    // One wrap per process: `new` declares the tag, a second claim
    // with the same tag would fail with `TagInUse`.
    let wrap = ObjectWrap::<BenchObject>::new(TAG).expect("a unique tag in the object range");

    // Steady-state read path: resolve an existing handle.
    let pinned = wrap.wrap(make()).expect("room");
    c.bench_function("handles/get", |b| {
        b.iter(|| {
            let got: Arc<BenchObject> = wrap.get(black_box(pinned)).expect("live handle");
            black_box(got.payload[0])
        })
    });

    // The full ownership cycle: insert, resolve, remove.
    c.bench_function("handles/wrap_get_release", |b| {
        b.iter(|| {
            let handle = wrap.wrap(make()).expect("room");
            let got: Arc<BenchObject> = wrap.get(handle).expect("live handle");
            black_box(got.payload[0]);
            wrap.release(handle).expect("live handle");
        })
    });

    wrap.release(pinned).expect("cleanup");
}

const BUFFER_TAG: TypeTag = TypeTag(0x0401);

fn buffer_cycle<const READ_POINTER: bool>(
    insert: impl FnOnce(Arc<CopiedBuf>) -> Handle,
    get: impl Fn(Handle) -> Arc<CopiedBuf>,
    remove: impl FnOnce(Handle) -> Arc<CopiedBuf>,
) {
    let handle = insert(Arc::new(CopiedBuf::from_slice(black_box(&[1; 64]))));
    black_box(get(handle).len());
    if READ_POINTER {
        black_box(get(handle).as_ptr());
    }
    black_box(remove(handle));
}

// Each worker completes iters lifecycles. Barriers exclude thread creation
// and teardown from the elapsed interval.
fn parallel_cycles(workers: usize, iters: u64, cycle: impl Fn() + Sync) -> Duration {
    let barrier = Barrier::new(workers + 1);
    thread::scope(|scope| {
        for _ in 0..workers {
            let (cycle, barrier) = (&cycle, &barrier);
            scope.spawn(move || {
                barrier.wait(); // Ready
                barrier.wait(); // Start
                for _ in 0..iters {
                    cycle();
                }
                barrier.wait(); // Finish
            });
        }
        barrier.wait();
        let start = Instant::now();
        barrier.wait();
        barrier.wait();
        start.elapsed()
    })
}

fn bench_buffer_lifecycle<const READ_POINTER: bool>(
    c: &mut Criterion,
    name: &str,
    registry: &Registry,
    direct: &HandleTable<CopiedBuf>,
) {
    let mut group = c.benchmark_group(name);
    for workers in [1, 2, 4, 8] {
        group.throughput(Throughput::Elements(workers as u64));
        group.bench_with_input(BenchmarkId::new("registry", workers), &workers, |b, &n| {
            b.iter_custom(|iters| {
                parallel_cycles(n, iters, || {
                    buffer_cycle::<READ_POINTER>(
                        |bytes| registry.insert(BUFFER_TAG, bytes).expect("room"),
                        |handle| registry.get_typed(handle).expect("live buffer"),
                        |handle| registry.remove_typed(handle).expect("live buffer"),
                    );
                })
            });
        });
        group.bench_with_input(BenchmarkId::new("direct", workers), &workers, |b, &n| {
            b.iter_custom(|iters| {
                parallel_cycles(n, iters, || {
                    buffer_cycle::<READ_POINTER>(
                        |bytes| direct.insert(bytes).expect("room"),
                        |handle| direct.get(handle).expect("live buffer"),
                        |handle| direct.remove(handle).expect("live buffer"),
                    );
                })
            });
        });
    }
    group.finish();
}

fn bench_transient_buffers(c: &mut Criterion) {
    let registry = Registry::global();
    registry
        .declare::<CopiedBuf>(BUFFER_TAG)
        .expect("buffer tag");
    let direct = HandleTable::new(BUFFER_TAG);
    bench_buffer_lifecycle::<true>(
        c,
        "buffers/length_pointer_remove",
        registry,
        &direct,
    );
    bench_buffer_lifecycle::<false>(c, "buffers/length_remove", registry, &direct);
}

criterion_group!(benches, bench_handles, bench_transient_buffers);
criterion_main!(benches);
