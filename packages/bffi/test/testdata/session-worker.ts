import { dlopen } from "bun:ffi";
import assert from "node:assert/strict";
import {
  bindJsCallback,
  createApiFromLib,
  initializeLib,
  pumpUntil,
  unsetJsThread,
  wrapTask,
  type ModuleJson,
} from "#bffi";
import { manageSession } from "#bffi/runtime/dispose.ts";

interface Mixed extends Disposable {
  signed(x: bigint): bigint;
  answer(): Promise<number>;
  items(): AsyncIterableIterator<number>;
}

async function start({ path, json, marker }: { path: string; json: ModuleJson; marker: number }) {
  const lib = initializeLib(json, path, { callbacks: true });
  const session = manageSession(createApiFromLib(json, lib) as unknown as Mixed);
  const {
    fixture_marker: probe,
    fixture_spawn: spawn,
    fixture_pump: pump,
  } = dlopen(path, {
    fixture_marker: { args: ["u64"], returns: "i32" },
    fixture_spawn: { args: ["u32"], returns: "u64" },
    fixture_pump: { args: [], returns: "u64" },
  }).symbols;
  const bound = session.run(() =>
    bindJsCallback(lib, { ret: "i32", params: ["i32"] }, (x) => marker + Number(x)),
  );
  assert.equal(probe(bound.handle), marker + 1);
  assert.equal(
    session.run((api) => api.signed(9n)),
    9n,
  );
  const stream = session.run((api) => api.items());
  assert.equal((await stream.next()).value, 1);
  // B keeps a successful resolution outstanding throughout A's drain.
  const task =
    marker === 1
      ? session.run(() => wrapTask(lib, spawn(2))).catch((error: Error) => error.message)
      : session.run((api) => api.answer());
  const resume = Promise.withResolvers<void>();
  addEventListener("message", () => resume.resolve(), { once: true });
  postMessage("ready");
  await resume.promise;
  Bun.gc(true);
  assert.equal(probe(bound.handle), marker + 1);
  if (marker === 1) {
    assert.equal(await session.close({ timeoutMs: 0 }), "pending");
    assert.equal(await session.close({ pump: () => 0, timeoutMs: 5 }), "timeout");
    assert.equal(session.state, "closing");
    assert.throws(() => session.run((api) => api.answer()), /closing/);
    Bun.gc(true);
  } else {
    assert.equal(await pumpUntil(task, pump), 42);
    assert.equal((await stream.next()).value, 2);
    await assert.rejects(
      pumpUntil(
        session.run(() => wrapTask(lib, spawn(1))),
        pump,
      ),
      /before/,
    );
  }
  assert.equal(await session.close({ pump, timeoutMs: 2000 }), "closed");
  if (marker === 1) assert.match(String(await task), /task cancelled/);
  assert.equal(probe(bound.handle), -1);
  assert.equal((await stream.next()).done, true);
  unsetJsThread(lib);
  postMessage("closed");
}

addEventListener(
  "message",
  (event: MessageEvent) => {
    void start(event.data).catch((error: unknown) => postMessage(String(error)));
  },
  { once: true },
);
