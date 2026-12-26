//! Contract tests for the transient-buffer registry table.

#![cfg(feature = "types")]
#![allow(clippy::expect_used)]

use bffi::bffi_core::{Registry, RegistryError, TypeTag};
use bffi::bffi_types::CopiedBuf;
use std::sync::{Arc, Barrier};
use std::thread;

const BUFFER_TAG: TypeTag = TypeTag(0x0401);
const ERROR_TAG: TypeTag = TypeTag(0x0400);
const OTHER_TAG: TypeTag = TypeTag(0x8F03);

#[test]
fn transient_buffer_table_preserves_registry_contract() {
    let registry = Registry::global();
    assert!(!registry.is_declared(BUFFER_TAG));
    registry
        .declare::<CopiedBuf>(BUFFER_TAG)
        .expect("buffer tag");
    registry.declare::<u32>(ERROR_TAG).expect("error tag");
    registry.declare::<CopiedBuf>(OTHER_TAG).expect("other tag");
    for tag in [BUFFER_TAG, ERROR_TAG, OTHER_TAG] {
        assert!(registry.is_declared(tag));
        assert!(registry.declared_tags().contains(&tag));
    }
    assert_eq!(
        registry.declare::<u32>(BUFFER_TAG),
        Err(RegistryError::TagAlreadyRegistered(BUFFER_TAG))
    );
    assert_eq!(
        registry.insert(BUFFER_TAG, Arc::new(7_u32)),
        Err(RegistryError::NotRegistered(BUFFER_TAG))
    );

    let payload = Arc::new(CopiedBuf::from_slice(b"buffer"));
    let weak_payload = Arc::downgrade(&payload);
    let first = registry.insert(BUFFER_TAG, payload).expect("first buffer");
    let other = registry
        .insert(OTHER_TAG, Arc::new(CopiedBuf::from_slice(b"other")))
        .expect("same type, different tag");
    let error = registry.insert(ERROR_TAG, Arc::new(7_u32)).expect("error");
    assert_eq!(first.index(), other.index());
    assert_eq!(first.generation(), other.generation());
    assert!(registry.get_typed::<u32>(first).is_none());
    assert!(registry.remove_typed::<u32>(first).is_none());
    assert!(registry.get_typed::<CopiedBuf>(error).is_none());

    let read = registry.get_typed::<CopiedBuf>(first).expect("live buffer");
    let removed = registry
        .remove_typed::<CopiedBuf>(first)
        .expect("typed remove");
    assert!(Arc::ptr_eq(&read, &removed));
    assert_eq!(read.as_slice(), b"buffer");
    assert!(!registry.remove(first));
    drop(read);
    drop(removed);
    assert!(weak_payload.upgrade().is_none());

    let payload = Arc::new(CopiedBuf::from_slice(b"replacement"));
    let weak_payload = Arc::downgrade(&payload);
    let replacement = registry.insert(BUFFER_TAG, payload).expect("slot reused");
    assert_eq!(first.index(), replacement.index());
    assert_eq!(first.generation() + 1, replacement.generation());
    assert!(registry.get_typed::<CopiedBuf>(first).is_none());
    assert!(!registry.remove(first));
    assert!(registry.remove(replacement));
    assert!(registry.remove_typed::<CopiedBuf>(replacement).is_none());
    assert!(weak_payload.upgrade().is_none());

    let other = registry
        .remove_typed::<CopiedBuf>(other)
        .expect("other buffer survived");
    assert_eq!(other.as_slice(), b"other");
    assert_eq!(
        *registry.remove_typed::<u32>(error).expect("error survived"),
        7
    );

    const WORKERS: u8 = 4;
    let start = Barrier::new(usize::from(WORKERS));
    thread::scope(|scope| {
        for worker in 0..WORKERS {
            let start = &start;
            scope.spawn(move || {
                start.wait();
                for iteration in 0..128_u8 {
                    let bytes = [worker, iteration];
                    let hot = registry
                        .insert(BUFFER_TAG, Arc::new(CopiedBuf::from_slice(&bytes)))
                        .expect("insert buffer");
                    let cold = registry
                        .insert(ERROR_TAG, Arc::new(u32::from(iteration)))
                        .expect("insert error");
                    assert_eq!(
                        registry
                            .get_typed::<CopiedBuf>(hot)
                            .expect("live buffer")
                            .as_slice(),
                        bytes
                    );
                    if iteration % 2 == 0 {
                        assert!(registry.remove(hot));
                    } else {
                        assert!(registry.remove_typed::<CopiedBuf>(hot).is_some());
                    }
                    assert!(registry.get_typed::<CopiedBuf>(hot).is_none());
                    assert_eq!(
                        *registry.remove_typed::<u32>(cold).expect("live error"),
                        u32::from(iteration)
                    );
                }
            });
        }
    });
}
