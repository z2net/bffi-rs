import { dlopen, ptr } from "bun:ffi";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import {
  CompatibilityError,
  fullBunSymbols,
  fullProbeDeclaration,
  parseFullContract,
  requireFullCapabilities,
  verifyFullProbe,
  type FullContract,
  type FullProjection,
} from "../codegen/full.ts";
import { validateModule } from "../codegen/schema.ts";
import { openFullSession, type FullDeliveryTransport } from "../runtime/full-delivery.ts";
import { fullResourceTransport } from "../runtime/full-resource-transport.ts";
import { fullTaskTrampoline, fullStreamTrampoline } from "../runtime/full-trampoline.ts";
import { fullValueTypes } from "../runtime/full-value.ts";
import { createApi } from "./api.ts";
import type { ApiOf } from "./api-types.ts";
import type { ModuleJson } from "./loader.ts";
import type { DynamicFullApi, FullApi } from "./full-types.ts";

import {
  checkFullFeatures,
  selectAbi,
  type FullLoadOptions,
  type LegacyLoadOptions,
  type LoadOptions,
} from "./full-options.ts";

export function openFullImage(projection: FullProjection, library: string) {
  const declarations = fullBunSymbols(projection);
  let image: { symbols: Record<string, unknown>; close(): void };
  try {
    if (
      !library ||
      library.includes("\0") ||
      /^[a-z][a-z0-9+.-]*:\/\//i.test(library) ||
      !statSync(library).isFile()
    )
      throw new TypeError("expected a trusted local regular file");
    // Bind the probe and every declared control and direct slot together.
    image = dlopen(resolve(library), declarations as Parameters<typeof dlopen>[1]);
  } catch (cause) {
    throw new CompatibilityError("load", library, "LIBRARY_OR_SYMBOL_UNAVAILABLE", cause);
  }

  try {
    for (const symbol of Object.keys(declarations)) {
      if (typeof image.symbols[symbol] !== "function")
        throw new CompatibilityError("load", library, `MISSING_SYMBOL ${symbol}`);
    }
    const bytes = new Uint8Array(64);
    const probe = image.symbols[fullProbeDeclaration.symbol] as (
      address: ReturnType<typeof ptr>,
      len: number,
    ) => number;
    let status: number;
    try {
      status = probe(ptr(bytes), bytes.length);
    } catch (cause) {
      throw new CompatibilityError("probe", "$.probe", "PROBE_FAILED", cause);
    }
    if (status !== 0) throw new CompatibilityError("probe", "$.probe", "PROBE_FAILED");
    verifyFullProbe(bytes, projection);
    return image;
  } catch (error) {
    image.close();
    throw error;
  }
}

export function openProjectedFullBinding(
  projection: FullProjection,
  library: string,
  options: FullLoadOptions,
): DynamicFullApi {
  if (selectAbi(options.abi) !== 2) throw new TypeError("the prepared binding requires ABI 2");
  const limit = options.limit ?? 64;
  if (!Number.isInteger(limit) || limit < 1 || limit > 0xffffffff)
    throw new RangeError("invalid owner limit");
  checkFullFeatures(projection, options.features);
  requireFullCapabilities(projection, [
    ...(options.required ?? []),
    ...(options.nativeStack ? ["native-stack"] : []),
  ]);
  const image = openFullImage(projection, library);
  const controls = new Map(projection.operations.map((row) => [row.suffix, image.symbols[row.symbol]]));
  const get = <T>(suffix: string) => controls.get(suffix) as T;
  let uncertain = false;
  let session: ReturnType<typeof openFullSession>;
  try {
    const transport: FullDeliveryTransport = {
      ...fullResourceTransport(projection, image.symbols),
      pointer: (bytes) => ptr(bytes),
      open: get("open"),
      call: get("call"),
      close: get("close"),
      pump: get("pump"),
      lost: get("lost"),
      snapshot: get("snapshot"),
      bufferLength: get("buffer_length"),
      bufferCopyRelease: get("buffer_copy_release"),
      bufferFree: get("buffer_free"),
      batch: get("batch"),
      direct: (index) => get(`direct_${index}`),
      taskAttach: get("task_attach"),
      taskCancel: get("task_cancel"),
      taskDiscard: get("task_discard"),
      streamNext: get("stream_next"),
      streamWake: get("stream_wake"),
      streamDrop: get("stream_drop"),
      taskTrampoline: fullTaskTrampoline,
      streamTrampoline: fullStreamTrampoline,
      uncertainOutcome() {
        uncertain = true;
      },
    };
    session = openFullSession(
      projection.contract,
      transport,
      limit,
      undefined,
      options.nativeStack,
      projection,
    );
  } catch (error) {
    // An ambiguous native owner creation can have retained live state.
    if (!uncertain && !(error instanceof Error && "outcomeUnknown" in error && error.outcomeUnknown))
      image.close();
    throw error;
  }
  const batch: Record<string, (rows: readonly unknown[]) => unknown> = Object.create(null);
  const functions: Record<string, (...args: unknown[]) => unknown> = Object.create(null);
  for (const row of projection.rows) {
    if (row.classIndex !== null) continue;
    const name = row.row.name;
    functions[name] = session.bind(row);
    if (row.row.batch) batch[name] = (args) => session.batch(row, args);
  }
  return Object.freeze({
    __proto__: null,
    ...functions,
    ...session.constructors,
    contract: projection.contract,
    types: fullValueTypes,
    pools: session.pools,
    batch: Object.freeze(batch),
    callbacks: Object.freeze({
      bind: session.callbacks.bind,
      nativeTicket: session.callbacks.nativeTicket,
      invoke: session.callbacks.invoke,
      revoke: session.callbacks.revoke,
    }),
    destination: session.destination,
    claim: session.claim,
    revokeExport: session.revokeExport,
    pump: session.pump,
    ownerStats: session.snapshot,
    registry: session.registry,
    activity: session.activity,
    close: session.close,
    dispose: session[Symbol.dispose],
    [Symbol.dispose]: session[Symbol.dispose],
    get state() {
      return session.state;
    },
  });
}

/** A generated binding passes a canonical literal that determines its public types. */
export function prepareFullBinding<const C extends FullContract>(contract: C) {
  const projection = parseFullContract(
    JSON.stringify(contract, (_key, value: unknown) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      return Object.fromEntries(
        Object.keys(value)
          .toSorted()
          .map((key) => [key, Reflect.get(value, key)]),
      );
    }),
  );
  return Object.freeze({
    contract: projection.contract as C,
    load: (library: string, options: FullLoadOptions = {}): FullApi<C> =>
      openProjectedFullBinding(projection, library, options) as unknown as FullApi<C>,
  });
}

// Keep the signatures together when Bun splits the implementation into an AOT chunk.
type Load = {
  <const C extends FullContract>(source: C, library: string, options?: FullLoadOptions): FullApi<C>;
  (source: string, library: string, options: LegacyLoadOptions): ApiOf<ModuleJson>;
  (source: string, library: string, options?: FullLoadOptions): DynamicFullApi;
  (source: string, library: string, options: LoadOptions): DynamicFullApi | ApiOf<ModuleJson>;
};

export const load = function (source: string | FullContract, library: string, options: LoadOptions = {}) {
  const abi = selectAbi(options.abi);
  if (abi === 1) {
    if (typeof source !== "string") throw new TypeError("legacy load requires source text");
    return createApi(validateModule(JSON.parse(source)) as unknown as ModuleJson, library, options.features);
  }
  if (typeof source !== "string") return prepareFullBinding(source).load(library, options as FullLoadOptions);
  return openProjectedFullBinding(parseFullContract(source), library, options as FullLoadOptions);
} as Load;
