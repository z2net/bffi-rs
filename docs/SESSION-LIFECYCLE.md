# Closing a Bun session

The package root and `@z2net/bffi/runtime` export the same `manageSession`
function and the types `SessionCloseOptions` and `SessionCloseResult`.
The example assumes a synchronous API factory and a pump supplied by the host.

For the optional bounded-1 native acknowledgement see [owner-v1](RUNTIME-V2.md#experimental-owner-v1).
The following contract describes legacy sessions.

Use one owner per symbol table in one JS isolate. Both API factories
carry a disposer tied to that table. Import the helper from the same
runtime instance as the factory. For hand-written bindings, pass
`makeLibDisposer(lib)` as the API and start operations on that lib
inside `run`.

```ts
import { manageSession } from "@z2net/bffi/runtime";

const session = manageSession(loadApi());
const outcome = session.run(api => api.answer()).then(
  value => ({ value }),
  error => ({ error }),
);
// During shutdown, on the same thread, with the module's nonblocking pump
const result = await session.close({ pump, timeoutMs: 500 });
if (result === "closed") console.log(await outcome);
```

- **open** admits synchronous starts through `run`. Return the task
  promise immediately. Observe its rejection before requesting close.
  A callback requesting close inside a start seals admission immediately.
  Retirement waits a turn for the enclosing call to register its handle.
- **closing** rejects further starts. The existing disposer requests
  cancellation once per attachment, drops streams and revokes callbacks.
  A queued resolution can win. The supplied synchronous pump runs between
  deadline checks with a macrotask yield after each drain. Use short
  nonblocking pumps. The budget cannot interrupt synchronous native code.
  No interval or worker is installed.
- **pending** means unfinished work with no pump, an aborted wait, or
  another active drain. **timeout** means the budget ran out with work
  still tracked. Both leave admission sealed. Keep the owner alive and
  call close again to observe completion. A throwing pump or failed
  disposer rejects the close and allows retry. A stopped loop or lost
  owner can make completion impossible.
- **closed** confirms retirement of tracked JS-facing resources. Async
  trampolines stay rooted until one-shot delivery returns and deferred
  cleanup closes both. Self-revocation similarly waits for callback return.
  Queued callback jobs look up the handle again. Stream drop revokes v2
  wakes, and older libraries keep polling. Acknowledging revocation does
  not require executing stale jobs. This result cannot certify executor
  idleness, producer termination, or a globally empty native queue.
  A stronger contract needs a native owner-scoped quiescence acknowledgement.

Transfer ownership exclusively. Wrappers over the same symbol table share
state. Retained raw aliases, later starts after an await inside a run
callback, and independently owned class instances bypass the gate.
Release instances separately. Legacy Symbol.dispose remains request-only.
The mapping stays loaded.

If releasing a v1 stream fails, `return()` rejects its promise. A
subsequent `return()` can retry the release. After successful release,
repeated `return()`, `next()` and disposal preserve the terminal state.
Synchronous disposal still reports failure synchronously.

## Worker and UI boundaries

Workers share a loaded cdylib's Rust statics and registries. Bind each
owner before attaching any JS pointer (for a mixed generic module select
`{ callbacks: true }` or call `setJsThread` on a callback-capable table).
An unbound global delivery is unsuitable for multiple isolates. A pump can
also advance other work on that thread and untargeted jobs. Only unregister
the thread after all its sessions finish. Never use process-wide stop as
session cleanup. Terminate a Worker after its close acknowledgement.

Use a Mutex or RwLock for shared Rust data as needed. Snapshot under the
guard, drop it, then enqueue to the owner. Never retain the guard across
JS calls, waits or await. A mutex cannot transfer a trampoline or confer
UI thread affinity. Keep AppKit/Wry objects and their event loop on the
designated UI thread, routing requests to it via the host. A future host
scheduler can drive the same explicit drain there. Workers share process
memory and provide no OS sandbox.

### Replacing a Worker while another owner stays active

The [mixed Worker churn measurement](RUNTIME-V2.md#repeating-the-mixed-worker-measurement)
keeps one owner issuing bounded batches while successive Workers open and
close their own owners on the same cdylib. Each departing Worker finishes
its last batch, revokes its callback, drains its session with its own
explicit pump and unregisters its JS thread. Removing the Worker-side
message listener lets the isolate exit when its event loop runs out of
work. The parent requires the drained snapshot and a zero-code Bun
`close` event before it creates the next Worker.

Progress checkpoints count completed batches in the surviving Worker.
They bracket the replacement, including an observation between the two
halves of the departing Worker's measured work. This covers the owner
lifecycle and the Worker event boundary. Bun documents that final thread
teardown can continue after the event. [Bun Worker lifecycle](https://bun.com/docs/runtime/workers#terminating-a-worker)
