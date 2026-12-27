# Closing a Bun session

## Full-1 owners

Each load creates one owner. Keep every Worker alive on its own JS thread
and pump explicitly. The default limit is 64. An admitted task has one
terminal result and a cooperative `cancel()`. A sync `iter` returns an
IterableIterator with one step per next, no Pending or wake. Pull and
backpressured push return AsyncIterableIterator with wake/recheck. End
early with `return()`. An item error is a value when declared. A terminal
failure throws or rejects once. Never hold a borrowed view across await.

In the following sketch, both Workers use the same image and contract.
Exchange destination and handoff records via Worker messages, never a raw
handle. The sender owns a declared cloneable shared instance `a`.

```ts
// Receiver sends receiverApi.destination() to the sender as dest.
// Sender
const alias = a;
using copy = a.clone();
using other = a.retain();
using weak = a.downgrade();
using held = weak.upgrade(); // independent strong ticket or null
const offered = a.shareTo(dest);
const moved = a.transferTo(dest); // also closes alias on successful export
// Send moved to the receiver. Withdraw the unclaimed offer.
senderApi.revokeExport(offered);
// Receiver, after message delivery
// using received = receiverApi.claim(moved);
```

Assignment shares a wrapper. Explicit clone invokes Rust Clone and owns a
separate ticket with type-defined copy depth. Retain shares the same Arc.
Share keeps the source live. Transfer closes it at export, before claim.
A confirmed export refusal preserves it. Claim is destination-bound and
single-use. Revoking an unclaimed export or closing either side releases
the reservation. A claimed ticket belongs to the receiver until release or
its own close. A live weak ticket upgrades to null after the last strong
reference expires. A stale or foreign native ticket fails with status 4.
Release the weak ticket separately.

A local write such as `draft.append(bytes)` takes exclusive access for
the call. Conflict returns 16 without waiting. A take or box method such
as `draft.finish()` consumes the object and all aliases upon admission,
even on body error. It sends nothing to another owner. A confirmed
pre-admission failure leaves the object live. Quarantine uncertain outcomes.

Bind JS callbacks by declared name. Revoke in finally, as in the
[reference example](../README.md#generated-typescript-api). Once spends
its right at start even on throw, mut serializes calls and rejects reentry,
and fn permits repeated calls. Other threads enqueue owned data for the
owner. Never block on reentrant wait.

Transfer API control to `const session = manageSession(api)`. Start work in
`session.run`. Disposal requests shutdown. Await
`session.close({ pump: api.pump, timeoutMs: 500 })` on that owner. A pending
or timeout result requires another drain with admission sealed. Only
closed confirms native retirement and deferred JS cleanup. This includes
loans, instances, weak tickets, pending transfers, batches and pools.
Do not unload the image or terminate the Worker while draining.

## Legacy sessions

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

## Optional fast-1 profile

Select `profile = "fast-1"` in the Rust aggregate and `profile: "fast-1"` in the ABI 2 client or project. The CLI accepts `--profile fast-1`. Keep full-1 as the default. See [binding, shutdown and rollback](FAST-1.md).
