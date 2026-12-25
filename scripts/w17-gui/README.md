# W17 G5 on an interactive Windows desktop

G5 requires an independently authorized and unlocked Windows desktop with
WebView2 Evergreen, native MSVC and Windows SDK, Rust 1.98.0, Bun 1.5.0,
Git and tar. Use the same architecture for Windows, Bun and Rust. The
coordinator selects the desktop and the final candidate SHA. This harness
runs locally, without publishing, uploading or dispatching a workflow.

## Source and build inputs

Obtain the [ADR §8 pinned examples archive](https://codeload.github.com/z2net/bffi-examples/tar.gz/b85cb214d787a5a5f322cfa4106092e23727870f).
Expected SHA-256 is
`d98b813ccf55dadf5eca39fe66b3550ff62787ed0acb83dab115c9bf3dab9fb6`.
The runner verifies it before extracting `wry/` and the workspace lockfile.
Source identifiers from that exact archive are below.

| Input | SHA-256 |
|---|---|
| `wry/src/lib.rs` | `fb2d59f655c51059e63beea03e5f58715c761fb4d0f69ff73f39e57045a51bf1` |
| `wry/Cargo.toml` | `9284b83c201d47922e866410baa6351f46be968c8dd14db9054f9b277dd93f99` |
| `wry/src/module_def.rs` | `4cf70a9fd64b54cd4c2c42c7a11773e4116c665178b059990c95bfab1c193878` |
| `wry/src/bin/emit_json.rs` | `7f570789a5595f9c62a24fe823ded2f8e02f0ea7c0b47e76bc11078a1a96f278` |
| `wry/.bffi/bffi.api.json` | `3053047c7564a2eb30d2386b2bce7dcd9fcba8ef6fb98ef078c6cb17117dbfdf` |
| `wry/.bffi/api.gen.ts` | `c0526731fbb90d4e309ed30fb37e38985db68c234a51f4095e7a8a239db6fe76` |
| Archive `Cargo.lock` | `5388a840eb923a0e6f11ed999c86223c5397024fdb0e20861d323abb8e0f2a89` |

The legacy run builds the archived Wry example against its locked published
bffi and bffi-macros 0.2.0 with its archived descriptor. The legacy
handshake checks that descriptor against the compiled DLL before binding
through the candidate's explicit ABI 1 entry point. The shared Windows
observation diff adds native trace points and makes the archived bffi
dependency exact. The legacy Wry DLL is a source build with that diff.
The separate ADR §6 published native-package pairing has its own acceptance
criterion and requires its original release tarball.

The full-1 registration diff applies on top of the observation diff. It
retains the Wry/winit loop, proxy commands, window creation, page bootstrap
and reply mailbox. It adds a declared callback slot, full-1
`invoke_callback_wait`, and the full-1 descriptor emitter. Cargo resolves
bffi and bffi-macros from the final candidate tree in the temporary fixture.
Both builds record their derived Cargo.lock and depend on Wry 0.57.0,
winit 0.30.13 and the locked WebView2 COM bindings. Use an authorized Cargo
registry/cache and a clean MSVC Developer PowerShell.

## Run and retain evidence

From the root of the clean candidate checkout, with the archive outside it:

```powershell
$env:W17_GUI_INTERACTIVE = '1'
bun --no-install scripts/w17-gui/run.ts <final-sha> ..\examples.tar.gz ..\w17-g5-evidence
Remove-Item Env:W17_GUI_INTERACTIVE
```

Use a fresh output directory and leave the desktop unlocked through all
cycles. Confirm visible windows titled `W17 G5 legacy 1`, `W17 G5 legacy 2`,
`W17 G5 full-1 1` and `W17 G5 full-1 2`. Each measured Bun loads and
calls its own DLL in-process. The Wry DLL queries the live WebView2 COM
instance for its browser PID and records the available runtime version.
The test page runs from a loopback HTTP origin. After navigation, the
runner drives IPC with `evaluate_script`. The page writes the response
into its output element and reports the element's actual `textContent`
through the local evidence endpoint.

After the first response, Bun revokes the callback while native still
holds the original ticket. The runner drives a second real page IPC and
requires native status 4, a rejection read back from the DOM, and an
unchanged callback count. Each cycle waits for window drop and loop exit,
then confirms session close on the same isolate. The trace records the
Windows thread IDs, and full-1 records the native owner identity at
registration and reply. Winit 0.30.13 allows one event loop per process.
The runner starts a new Bun process after each successful close to prove
reopening without changing that host constraint.

Keep `legacy.json` and `full-1.json` separately, together with each
mode's `build.log`, cycle logs, lockfile, schema and DLL. The two JSON
reports contain the exact checked-out commit and tree, input hashes,
resolved bffi sources, output hashes and ordered traces. A visible window
and both report statuses are required for G5. Record `NOT RUN` when the
required interactive desktop or host tooling was unavailable. If a
previously proven GUI configuration is in scope, rerun that gate on its
own authorized UI host and retain separate evidence.

## macOS host route

AppKit window creation, the winit/AppKit event loop, WKWebView,
`evaluate_script`, and window destruction belong on the process main
thread. A macOS host would enter the native UI loop via an in-process
Bun main-thread call, guarded by `pthread_main_np()`. A dedicated Bun
Worker would start first and load the same cdylib in the same process.
It would own the bffi session, bind its callback, and keep an explicit
pump running while the main thread is in AppKit. The boot handshake
would complete before entering the blocking UI call. The Worker would
send window commands via the event-loop proxy and own callback
revocation. Shutdown would close the window on main, acknowledge loop
exit, retire the session on the Worker and only then release the Worker
and return from the host. While the AppKit loop is running, the Worker
must have no dependency on a turn of the Bun main isolate. macOS support
requires its own implementation and real desktop run, including checking
the blocking call against Bun Worker startup and teardown behavior.
