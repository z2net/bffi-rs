// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { dlopen, JSCallback, toArrayBuffer } from "bun:ffi";

const [library, profile] = Bun.argv.slice(2);
const schema = await Bun.file("module.json").json();
const native = dlopen(library, {
  bffi_runtime_abi_version: { args: [], returns: "u32" },
  bffi_module_exports_hash: { args: [], returns: "u64" },
  bffi_counter_new: { args: ["u32", "ptr"], returns: "u32" },
  bffi_counter_doubled: { args: ["u64", "ptr"], returns: "u32" },
  bffi_counter_release: { args: ["u64"], returns: "u32" },
  bffi_callback_set_thread: { args: [], returns: "u32" },
  bffi_callback_unset_thread: { args: [], returns: "u32" },
  bffi_callback_bind: { args: ["u8", "ptr", "u64", "u64", "ptr"], returns: "u32" },
  bffi_callback_revoke: { args: ["u64"], returns: "u32" },
  bffi_answer: { args: ["ptr"], returns: "u32" },
  bffi_async_attach: { args: ["u64", "u64", "u64", "ptr"], returns: "u32" },
  bffi_items: { args: ["ptr"], returns: "u32" },
  bffi_stream_next: { args: ["u64", "u32", "ptr"], returns: "u32" },
  bffi_buffer: { args: ["u64"], returns: "ptr" },
  bffi_buffer_length: { args: ["u64"], returns: "u64" },
  bffi_types_free: { args: ["u64"], returns: "u32" },
  probe_callback: { args: ["u64"], returns: "i32" },
  probe_reading: { args: ["i32"], returns: "i32" },
  probe_pump: { args: [], returns: "u64" },
  probe_executor: { args: [], returns: "u32" },
});
const lib = native.symbols;
const ok = (status) => assert.equal(status, 0);
const invalidHandle = 4;
const out = new BigUint64Array(1);
const bytes = (handle) => {
  assert.notEqual(handle, 0n);
  try {
    return Array.from(new Uint8Array(toArrayBuffer(lib.bffi_buffer(handle), 0, Number(lib.bffi_buffer_length(handle)))));
  } finally {
    ok(lib.bffi_types_free(handle));
  }
};

assert.equal(schema.bffi, 1);
assert.equal(schema.abiVersion, 1);
assert.equal(lib.bffi_runtime_abi_version(), schema.abiVersion);
assert.equal(lib.bffi_module_exports_hash().toString(), schema.exportsHash);
assert.equal(schema.classes.length, 1);
const [counterClass] = schema.classes;
assert.equal(counterClass.name, "counter");
assert.equal(counterClass.constructor.export, "bffi_counter_new");
assert.deepEqual(counterClass.methods.map(({ name, export: symbol }) => [name, symbol]), [
  ["doubled", "bffi_counter_doubled"],
]);
assert.equal(counterClass.release, "bffi_counter_release");
assert.equal(schema.records.length, 1);
const [reading] = schema.records;
assert.equal(reading.name, "Reading");
assert.deepEqual(reading.fields.map(({ name, ts }) => [name, ts]), [
  ["axis", "Axis"],
  ["value", "number"],
]);
assert.equal(schema.enums.length, 1);
const [axis] = schema.enums;
assert.equal(axis.name, "Axis");
assert.deepEqual(axis.variants.map(({ name }) => name), ["Horizontal", "Vertical"]);
assert.equal(lib.probe_reading(42), 42);
ok(lib.bffi_counter_new(21, out));
const counter = out[0];
const result = new Uint32Array(1);
ok(lib.bffi_counter_doubled(counter, result));
assert.equal(result[0], 42);
ok(lib.bffi_counter_release(counter));
assert.equal(lib.bffi_counter_release(counter), invalidHandle);

ok(lib.bffi_callback_set_thread());
const callback = new JSCallback((value) => value * 2, { args: ["i32"], returns: "i32" });
// Wire tag 1 is I32 for both the argument and return.
ok(lib.bffi_callback_bind(1, Uint8Array.of(1), 1n, BigInt(callback.ptr), out));
const handle = out[0];
assert.equal(lib.probe_callback(handle), 42);
ok(lib.bffi_callback_revoke(handle));
assert.equal(lib.probe_callback(handle), -1);
callback.close();

assert.equal(lib.probe_executor(), profile === "all" ? 1 : 0);
let taskValue;
let taskError;
const resolve = new JSCallback((buffer) => { taskValue = buffer; }, { args: ["u64"], returns: "void" });
const reject = new JSCallback((message) => { taskError = String(message); }, { args: ["cstring"], returns: "void" });
ok(lib.bffi_answer(out));
ok(lib.bffi_async_attach(out[0], BigInt(resolve.ptr), BigInt(reject.ptr), result));
const deadline = performance.now() + 5000;
// probe_pump delivers the resolve/reject callbacks on this thread.
const pending = () => taskValue === undefined && taskError === undefined;
while (pending() && performance.now() < deadline) {
  lib.probe_pump();
  await Bun.sleep(2);
}
assert.equal(taskError, undefined);
assert.notEqual(taskValue, undefined, "task completed before the deadline");
assert.deepEqual(bytes(taskValue), [1, 42, 0, 0, 0]);
resolve.close();
reject.close();

ok(lib.bffi_items(out));
const stream = out[0];
ok(lib.bffi_stream_next(stream, 3, out));
assert.deepEqual(bytes(out[0]), [8, 3, 0, 0, 0, 1, 20, 0, 0, 0, 1, 21, 0, 0, 0, 1, 22, 0, 0, 0]);
ok(lib.bffi_stream_next(stream, 3, out));
assert.equal(out[0], 0n);
assert.equal(lib.bffi_stream_next(stream, 3, out), invalidHandle);
ok(lib.bffi_callback_unset_thread());
// bffi's background executors live until process exit. Keep the cdylib loaded.
process.stdout.write(`PASS ${profile} cdylib, emitter, derives, class, callback, task and stream\n`);
