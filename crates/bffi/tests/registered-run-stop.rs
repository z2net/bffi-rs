//! A registered `run` (a JS thread stand-in) drains its slot queue
//! AND the global queue, and exits cleanly on the process-wide stop.
//!
//! ISOLATION NOTE: `stop` is process-global and STICKY - once called,
//! every later `enqueue` in this process fails. That is why this test
//! lives in its own binary (the established isolation pattern of this
//! crate's test suite) instead of `multi-js-threads.rs`.

#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::mpsc::channel;
use std::thread;
use std::time::Duration;

#[test]
fn registered_run_drains_the_global_queue_and_exits_on_stop() {
    const WAIT: Duration = Duration::from_secs(10);
    const JOBS: u64 = 1024;
    let (ready_tx, ready_rx) = channel();
    let (exit_tx, exit_rx) = channel();
    let handle = thread::spawn(move || {
        bffi::set_js_thread().expect("register");
        ready_tx.send(()).expect("send");
        let executed = bffi::run();
        exit_tx.send(executed).expect("report exit");
    });
    ready_rx.recv_timeout(WAIT).expect("runner registered");

    // Keep only one job outstanding. A later enqueue must not mask
    // a missed wake while the registered runner goes back to sleep.
    let (tx, rx) = channel();
    for seq in 0..JOBS {
        let done = tx.clone();
        bffi::enqueue(Box::new(move || done.send(seq).expect("report delivery")))
            .expect("the loop is running");
        assert_eq!(rx.recv_timeout(WAIT), Ok(seq), "global delivery {seq}");
    }

    bffi::stop();
    let executed = exit_rx
        .recv_timeout(WAIT)
        .expect("runner exited after stop");
    handle.join().expect("runner joins");
    assert_eq!(executed, JOBS);
    assert!(bffi::enqueue(Box::new(|| {})).is_err(), "stop is sticky");
    assert_eq!(bffi::run(), 0, "stop prevents restart");
}
