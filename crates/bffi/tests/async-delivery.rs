//! Real C-ABI resolver callbacks; no JavaScript is needed for this
//! standalone process's regression tests of delivery ownership.
#![allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
use bffi::bffi_async::{AsyncError, AsyncValue, attach, cancel, discard, pending_tasks, spawn};
use bffi::bffi_core::{BffiError, ErrorCode, Handle, Registry};
use std::ffi::{CStr, c_char};
use std::sync::Mutex;
use std::time::{Duration, Instant};

static REJECTIONS: Mutex<Vec<String>> = Mutex::new(Vec::new());
extern "C" fn resolved(_: u64) {}
extern "C" fn rejected(message: *const c_char) {
    // SAFETY: the rejection ABI guarantees a live nul-terminated cstring.
    let text = unsafe { CStr::from_ptr(message) }
        .to_string_lossy()
        .into_owned();
    REJECTIONS.lock().expect("lock").push(text);
}

fn wait_for(check: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !check() {
        assert!(Instant::now() < deadline, "task did not settle");
        std::thread::sleep(Duration::from_millis(1));
    }
}

fn attach_pair(handle: Handle) -> Result<(), AsyncError> {
    // SAFETY: the callbacks have static lifetime and the declared ABI.
    // The test attaches and pumps its own registered thread.
    unsafe {
        attach(
            handle,
            resolved as *const () as usize,
            rejected as *const () as usize,
        )
    }
}

#[test]
fn late_attach_nul_rejection_and_handle_retirement() {
    bffi::set_js_thread().expect("bind");
    let handle =
        spawn(async { Err(BffiError::new(ErrorCode::Error, "before\0after")) }).expect("spawn");
    wait_for(|| pending_tasks() == 0);
    attach_pair(handle).expect("late attach works");
    assert_eq!(attach_pair(handle), Err(AsyncError::InvalidHandle));
    assert!(!cancel(handle));
    assert!(!discard(handle));
    wait_for(|| {
        let _ = bffi::pump();
        !REJECTIONS.lock().expect("lock").is_empty()
    });
    assert_eq!(&*REJECTIONS.lock().expect("lock"), &["before\\0after"]);

    let unattached = spawn(async { Ok(AsyncValue::Unit) }).expect("spawn");
    wait_for(|| pending_tasks() == 0);
    assert!(discard(unattached));
    assert_eq!(attach_pair(unattached), Err(AsyncError::InvalidHandle));

    let held = spawn(std::future::pending()).expect("spawn");
    assert!(discard(held));
    assert!(!discard(held));
    assert_eq!(pending_tasks(), 0);
    // A discarded handle must not remove any other record.
    assert!(!Registry::global().remove(held));
}
