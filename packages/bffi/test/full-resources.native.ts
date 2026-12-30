import { requirePresent } from "./require-present.ts";
import { dlopen, ptr } from "bun:ffi";
import { fullBunSymbols, parseProfile, verifyFullProbe } from "../src/codegen/full.ts";
import { openFullSession, type FullDeliveryTransport } from "../src/runtime/full-delivery.ts";
import type { FullDestination, FullHandoff } from "../src/runtime/full-classes.ts";
import { fullResourceTransport } from "../src/runtime/full-resource-transport.ts";
import { fullStreamTrampoline, fullTaskTrampoline } from "../src/runtime/full-trampoline.ts";

export async function loadResources(
  library: string,
  descriptor: string,
  instrument = false,
  profile: "full-1" | "fast-1" = process.env.BFFI_TEST_PROFILE === "fast-1" ? "fast-1" : "full-1",
) {
  const projection = parseProfile(await Bun.file(descriptor).text(), profile);
  const image = dlopen(
    library,
    Object.fromEntries(
      Object.entries(fullBunSymbols(projection)).map(([key, value]) => [
        key,
        {
          ...value,
          args: [...value.args],
        },
      ]),
    ),
  );
  const symbols = image.symbols;
  const probe = new Uint8Array(64);
  if (requirePresent(symbols.bffi_contract_probe_v2, "contract probe")(ptr(probe), 64) !== 0)
    throw new Error("full-1 probe failed");
  verifyFullProbe(probe, projection);
  const slots = new WeakSet<ArrayBufferLike>();
  const scratch = new WeakSet<ArrayBufferLike>();
  const storage = {
    slots: 0,
    replyDepth: 0,
    peakReplyDepth: 0,
    slotBytes: 0,
    frameEntries: 0,
    frameBytes: 0,
    scratchHits: 0,
    scratchNew: 0,
    scratchCapacityObserved: 0,
    resultCopies: 0,
    resultCopyBytes: 0,
  };
  const views = new Map<ReturnType<typeof ptr>, Uint8Array>();
  function observeSymbol(name: string, args: unknown[]) {
    for (const arg of args) {
      if (!(arg instanceof BigUint64Array || arg instanceof Uint32Array) || slots.has(arg.buffer)) continue;
      slots.add(arg.buffer);
      storage.slots++;
      storage.slotBytes += arg.buffer.byteLength;
    }
    const frameIndex = name === "call" || name === "exclusive_call" ? 3 : name === "batch" ? 2 : null;
    if (frameIndex !== null) {
      const frame = views.get(args[frameIndex] as ReturnType<typeof ptr>);
      if (frame) {
        storage.frameEntries++;
        storage.frameBytes += frame.byteLength;
        if (scratch.has(frame.buffer)) storage.scratchHits++;
        else {
          scratch.add(frame.buffer);
          storage.scratchNew++;
          storage.scratchCapacityObserved += frame.buffer.byteLength;
        }
      }
    }
    if (name === "buffer_copy_release") {
      storage.resultCopies++;
      storage.resultCopyBytes += Number(args[3]);
    }
    views.clear();
  }
  const symbol = <F>(name: string): F => {
    const fn = symbols["bffi_full1_" + name];
    if (!instrument || !fn) return fn as unknown as F;
    const invoke = fn as unknown as (...args: unknown[]) => unknown;
    return ((...args: unknown[]) => {
      observeSymbol(name, args);
      return invoke(...args);
    }) as F;
  };
  const projectedSymbols = instrument
    ? Object.fromEntries(
        Object.keys(symbols).map((name) => [
          name,
          name.startsWith("bffi_full1_") ? symbol(name.slice("bffi_full1_".length)) : symbols[name],
        ]),
      )
    : symbols;
  function fastSymbol(name: string): FullDeliveryTransport["fastGet"] {
    const fn = symbols[name] as unknown as FullDeliveryTransport["fastGet"];
    if (!fn || !instrument) return fn;
    return (...args) => {
      storage.peakReplyDepth = Math.max(storage.peakReplyDepth, ++storage.replyDepth);
      try {
        return fn(...args);
      } finally {
        storage.replyDepth--;
      }
    };
  }
  const ffi: FullDeliveryTransport = {
    ...fullResourceTransport(projection, projectedSymbols),
    pointer: (bytes) => {
      if (instrument && bytes.byteLength === 4120 && !slots.has(bytes.buffer)) {
        slots.add(bytes.buffer);
        storage.slots++;
        storage.slotBytes += bytes.byteLength;
      }
      const address = ptr(bytes);
      if (instrument) views.set(address, bytes);
      return address;
    },
    open: symbol("open"),
    call: symbol("call"),
    pump: symbol("pump"),
    close: symbol("close"),
    lost: symbol("lost"),
    snapshot: symbol("snapshot"),
    fastGet: fastSymbol("bffi_fast1_get"),
    fastDirect: (index) => fastSymbol("bffi_fast1_direct_" + index),
    direct: (index) => symbol("direct_" + index),
    batch: symbol("batch"),
    uncertainOutcome() {},
    bufferLength: symbol("buffer_length"),
    bufferCopyRelease: symbol("buffer_copy_release"),
    bufferFree: symbol("buffer_free"),
    taskAttach: symbol("task_attach"),
    taskCancel: symbol("task_cancel"),
    taskDiscard: symbol("task_discard"),
    taskTrampoline: fullTaskTrampoline,
    streamTrampoline: fullStreamTrampoline,
  };
  const session = openFullSession(projection.contract, ffi, 16, undefined, false, projection);
  // Keep the library object and its symbols live for this isolate.
  const keepImage = () => image;
  return {
    session,
    projection,
    storage: () => ({ ...storage }),
    closeImage() {
      if (session.state !== "closed") throw new Error("Owner must acknowledge close before unloading");
      image.close();
    },
    batch(name: string, args: readonly unknown[]) {
      const row = projection.rows.find((entry) => entry.classIndex === null && entry.row.name === name);
      if (!row?.row.batch) throw new TypeError("unknown batch function " + name);
      return session.batch(row, args);
    },
    call(name: string, ...args: unknown[]) {
      const row = projection.rows.find((entry) => entry.classIndex === null && entry.row.name === name);
      if (!row) throw new TypeError("unknown function " + name);
      keepImage();
      return session.bind(row)(...args);
    },
  };
}

export interface Handle {
  release(): void;
  clone(): Handle;
  retain(): Handle;
  shareTo(target: FullDestination): FullHandoff;
  transferTo(target: FullDestination): FullHandoff;
  downgrade(): { upgrade(): Handle | null; release(): void };
  next(): number;
}
