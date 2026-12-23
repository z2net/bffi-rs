import assert from "node:assert/strict";
import { dlopen } from "bun:ffi";
import {
  bindJsCallback,
  initializeLib,
  loadRuntimeV2,
  manageSession,
  pumpUntil,
  unsetJsThread,
  type TaskV2,
} from "#bffi";

type Input = {
  source: string;
  legacy: string;
  library: string;
  marker: number;
  owned: boolean;
  slow: boolean;
  rounds: number;
};
async function run({ source, legacy, library, marker, owned, slow, rounds }: Input) {
  const lib = initializeLib(JSON.parse(legacy), library, { callbacks: true });
  const probe = dlopen(library, { fixture_marker: { args: ["u64"], returns: "i32" } }).symbols.fixture_marker;
  const callback = bindJsCallback(lib, { ret: "i32", params: ["i32"] }, (x) => marker + Number(x));
  const api = loadRuntimeV2(source, library, owned ? { lifecycle: "owner-v1", limit: 32 } : undefined);
  const session = owned ? manageSession(api) : undefined;
  const { later, rows, find } = api.functions;
  assert(later && rows && find);
  const batch = async (timings: number[], delay = false) => {
    assert.equal(probe(callback.handle), marker + 1);
    assert.equal(find(0n), 42);
    const stream = rows(0n) as AsyncIterableIterator<number>;
    assert.equal((await stream.next()).value, 7);
    const tasks = Array.from({ length: 16 }, () => {
      const start = performance.now();
      return (later(0n) as TaskV2).then((v) => {
        timings.push(performance.now() - start);
        assert.equal(v, 42);
        return v;
      });
    });
    if (delay) await Bun.sleep(25);
    await pumpUntil(Promise.all(tasks), api.pump);
    assert.equal((await stream.next()).value, 42);
    await stream.return?.();
  };
  for (let i = 0; i < 5; i++) await batch([]);
  const start = Promise.withResolvers<void>();
  addEventListener("message", () => start.resolve(), { once: true });
  postMessage({ ready: true });
  await start.promise;
  const timings: number[] = [];
  const begin = performance.timeOrigin + performance.now();
  for (let i = 0; i < rounds; i++) await batch(timings, slow && i === 0);
  const end = performance.timeOrigin + performance.now();
  const closeStart = performance.now();
  callback.revoke();
  assert.equal(probe(callback.handle), -1);
  if (session) assert.equal(await session.close({ timeoutMs: 3000, pump: api.pump }), "closed");
  else api.dispose();
  const closeMs = performance.now() - closeStart;
  const stats = owned ? api.ownerStats() : undefined;
  if (stats) {
    assert.equal(stats.outstanding, 0n);
    assert.equal(stats.undelivered, 0n);
    assert.equal(stats.pending + stats.retiring, 0);
    assert.equal(stats.delivered, BigInt((rounds + 5) * 16));
    assert(stats.peak <= stats.limit);
  }
  unsetJsThread(lib);
  postMessage({ begin, end, closeMs, timings, stats });
}
addEventListener(
  "message",
  (event: MessageEvent) => {
    void run(event.data).catch((error: unknown) => postMessage({ failure: String(error) }));
  },
  { once: true },
);
