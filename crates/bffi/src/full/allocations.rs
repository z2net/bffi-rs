//! Opt-in accounting of explicit runtime-owned storage reservations.
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};

#[derive(Clone, Copy)]
pub(crate) enum Kind {
    Frame,
    CanonicalKey,
    ErrorFrame,
    ErrorPayload,
    ErrorText,
    DecodedValue,
    Native,
}

const KINDS: usize = 7;
static ENABLED: AtomicBool = AtomicBool::new(false);
static EVENTS: [AtomicU64; KINDS] = [const { AtomicU64::new(0) }; KINDS];
static BYTES: [AtomicU64; KINDS] = [const { AtomicU64::new(0) }; KINDS];

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Storage {
    pub events: u64,
    pub capacity_growth_bytes: u64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Snapshot {
    pub frame: Storage,
    pub canonical_key: Storage,
    pub error_frame: Storage,
    pub error_payload: Storage,
    pub error_text: Storage,
    pub decoded_value: Storage,
    pub native: Storage,
}

pub fn set_enabled(enabled: bool) {
    ENABLED.store(enabled, Relaxed);
}

pub fn snapshot() -> Snapshot {
    let read = |kind: Kind| Storage {
        events: EVENTS[kind as usize].load(Relaxed),
        capacity_growth_bytes: BYTES[kind as usize].load(Relaxed),
    };
    Snapshot {
        frame: read(Kind::Frame),
        canonical_key: read(Kind::CanonicalKey),
        error_frame: read(Kind::ErrorFrame),
        error_payload: read(Kind::ErrorPayload),
        error_text: read(Kind::ErrorText),
        decoded_value: read(Kind::DecodedValue),
        native: read(Kind::Native),
    }
}

pub(crate) fn growth(kind: Kind, before: usize, after: usize) {
    if after > before && ENABLED.load(Relaxed) {
        EVENTS[kind as usize].fetch_add(1, Relaxed);
        BYTES[kind as usize].fetch_add((after - before) as u64, Relaxed);
    }
}
