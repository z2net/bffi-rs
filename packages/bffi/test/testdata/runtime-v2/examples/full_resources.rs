// The cdylib and the Rust ABI fixture use the same author declarations.
#[path = "../tests/support/full_resources.rs"]
mod fixture;

use bffi::full::allocations;
use std::sync::atomic::Ordering;

#[unsafe(no_mangle)]
pub extern "C" fn bffi_fixture_accounting(enabled: u8) {
    allocations::set_enabled(enabled != 0);
}

#[unsafe(no_mangle)]
pub extern "C" fn bffi_fixture_counter(index: u32) -> u64 {
    let runtime = fixture::runtime();
    let counters = &runtime.counters;
    let pool = &runtime.pool_counters;
    let storage = allocations::snapshot();
    match index {
        0 => counters.entries.load(Ordering::Relaxed),
        1 => counters.frames.load(Ordering::Relaxed),
        2 => counters.frame_bytes.load(Ordering::Relaxed),
        3 => counters.copies.load(Ordering::Relaxed),
        4 => counters.copy_bytes.load(Ordering::Relaxed),
        5 => counters.releases.load(Ordering::Relaxed),
        6 => counters.live_credits.load(Ordering::Relaxed),
        7 => counters.peak_credits.load(Ordering::Relaxed),
        8 => counters.reservations.load(Ordering::Relaxed),
        9 => counters.published.load(Ordering::Relaxed),
        10 => counters.reserve_bytes.load(Ordering::Relaxed),
        11 => counters.storage_allocations.load(Ordering::Relaxed),
        12 => counters.buffer_headers.load(Ordering::Relaxed),
        13 => counters.buffer_cache_hits.load(Ordering::Relaxed),
        14 => pool.factory.load(Ordering::Relaxed),
        15 => pool.reset.load(Ordering::Relaxed),
        16 => pool.drop.load(Ordering::Relaxed),
        17 => storage.frame.events,
        18 => storage.frame.capacity_growth_bytes,
        19 => storage.canonical_key.events,
        20 => storage.canonical_key.capacity_growth_bytes,
        21 => storage.error_frame.events,
        22 => storage.error_frame.capacity_growth_bytes,
        23 => storage.error_payload.events,
        24 => storage.error_payload.capacity_growth_bytes,
        25 => storage.error_text.events,
        26 => storage.error_text.capacity_growth_bytes,
        27 => storage.decoded_value.events,
        28 => storage.decoded_value.capacity_growth_bytes,
        29 => storage.native.events,
        30 => storage.native.capacity_growth_bytes,
        _ => 0,
    }
}
