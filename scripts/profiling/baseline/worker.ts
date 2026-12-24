// SPDX-License-Identifier: MIT
import { cpus, release } from "node:os";
import { ptr, suffix } from "bun:ffi";
import {
  buildDeclarations,
  createApi,
  createApiFromLib,
  initializeLib,
  disposeLib,
  makeReadBuffer,
  makeTakeError,
  openStreamLib,
  sym,
  type FfiLib,
  type ModuleJson,
} from "@z2net/bffi";
import { callbackCounters, workloads, type Api } from "./workloads.ts";

function raw(lib: FfiLib) {
  const add = sym(lib, "bffi_add"),
    echo = sym(lib, "bffi_echo");
  const take = makeTakeError(lib),
    read = makeReadBuffer(lib);
  // Local slots for this single-threaded, non-reentrant pair only.
  const scalar = new Uint32Array(1),
    handle = new BigUint64Array(1);
  function success(status: number) {
    if (status !== 0) throw take(status) ?? new Error("native status " + status);
  }
  return {
    add(a: number, b: number) {
      success(Number(add(a, b, scalar)));
      return scalar[0] ?? 0;
    },
    echo(input: Uint8Array) {
      if (!(input instanceof Uint8Array)) throw new TypeError("expected bytes");
      success(Number(echo(input.length ? ptr(input) : null, input.length, handle)));
      return read(handle[0] ?? 0n);
    },
  };
}

async function countMechanisms(json: ModuleJson, path: string, bufferCopyRelease: boolean) {
  const lib = initializeLib(json, path, { callbacks: true, bufferCopyRelease });
  const addSlots = new Set<unknown>();
  const transport: string[] = [];
  const watched = new Set([
    "bffi_buffer_length",
    "bffi_buffer",
    "bffi_types_free",
    "bffi_buffer_copy_release_v1",
  ]);
  const observed = new Proxy({} as FfiLib, {
    get(_target, key) {
      const symbol = Reflect.get(lib, key);
      if (typeof symbol !== "function") return symbol;
      if (key === "bffi_add") {
        return (...args: unknown[]) => {
          addSlots.add(args[2]);
          return symbol(...args);
        };
      }
      if (typeof key === "string" && watched.has(key)) {
        return (...args: unknown[]) => {
          transport.push(key);
          return symbol(...args);
        };
      }
      return symbol;
    },
  });
  using api = createApiFromLib(json, observed) as unknown as Api;
  try {
    const calls = 16;
    for (let i = 0; i < calls; i++) {
      if (api.add(i, 1) !== i + 1) throw new Error("incorrect add result");
    }
    const input = Uint8Array.of(0, 127, 255);
    const output = api.echo(input);
    if (output.buffer === input.buffer || Buffer.compare(input, output) !== 0)
      throw new Error("incorrect echo result");
    const expected = bufferCopyRelease
      ? ["bffi_buffer_length", "bffi_buffer_copy_release_v1"]
      : ["bffi_buffer_length", "bffi_buffer", "bffi_types_free"];
    if (!Bun.deepEquals(transport, expected)) throw new Error("unexpected buffer transport");
    return {
      genericAdd: { calls, distinctOutSlots: addSlots.size },
      genericEcho: { transport, resultPayloadBytes: output.length },
      callbackScratch: await callbackCounters(api, lib),
    };
  } finally {
    disposeLib(lib);
  }
}

type BufferOptions = { bufferCopyRelease: boolean };

export async function execute(json: ModuleJson, generated: (path: string, options?: BufferOptions) => Api) {
  const entryMs = performance.now();
  const [mode, loader] = process.argv.slice(2);
  if (
    (mode !== "jit" && mode !== "aot") ||
    (loader !== "generic" && loader !== "generated" && loader !== "direct")
  )
    throw new Error("invalid comparison request");
  const countOnly = process.env.BFFI_COMPARE_COUNTERS === "1";
  const callbackTarget = process.env.BFFI_COMPARE_CALLBACK === "1";
  const bufferCopyRelease = process.env.BFFI_BUFFER_COPY_RELEASE === "1";
  const options = { bufferCopyRelease };
  if ((mode === "aot") !== Boolean(Bun.isStandaloneExecutable) || !Bun.main.endsWith("matrix.ts"))
    throw new Error("wrong comparison worker");
  if (!json.abiVersion || !json.exportsHash || json.module !== "profile_fixture")
    throw new Error("missing fixture metadata");
  const path = `target/profile/release/${suffix === "dll" ? "" : "lib"}profile_fixture.${suffix}`;
  const start = performance.now();
  let stages;
  let api: Api;
  let direct;
  if (loader === "direct") {
    const declarations = buildDeclarations(json, { async: true, stream: true, ...options });
    const prepared = performance.now();
    const symbols = openStreamLib(path, declarations);
    const opened = performance.now();
    // Only the diagnostic factory observes reads. Forward all symbols unchanged.
    // initializeSymbols reads the ABI first, then checks the optional thread hook
    // immediately after the handshake. Hot direct calls use the original table.
    let handshake = 0,
      wrappers = 0;
    const observed = new Proxy(symbols, {
      get(target, key) {
        if (key === "bffi_runtime_abi_version") handshake = performance.now();
        if (key === "bffi_callback_set_thread") wrappers = performance.now();
        return Reflect.get(target, key);
      },
    });
    api = createApiFromLib(json, observed) as unknown as Api;
    const checked = performance.now();
    if (!handshake || !wrappers || wrappers < handshake) throw new Error("loader stage boundaries changed");
    direct = raw(symbols);
    stages = {
      declarationsMs: prepared - start,
      openMs: opened - prepared,
      observerAndValidationMs: handshake - opened,
      handshakeMs: wrappers - handshake,
      threadLookupAndWrappersMs: checked - wrappers,
      rawSetupMs: performance.now() - checked,
    };
  } else {
    api =
      loader === "generated"
        ? generated(path, options)
        : (createApi(json, path, options) as unknown as Api);
  }
  const coldMs = performance.now() - start;
  using owned = api;
  const provenance = owned.provenance();
  // The generated factory hides its symbols. Register the callback through
  // the same companion binding for both loaders, outside factory timings.
  const lib = initializeLib(json, path, { callbacks: true, ...options });
  const copyReleaseSelected = typeof lib.bffi_buffer_copy_release_v1 === "function";
  const bufferTransport = copyReleaseSelected ? "copy-release-v1" : "pointer-free";
  let rows: Awaited<ReturnType<typeof workloads>>;
  let mechanisms;
  try {
    if (copyReleaseSelected !== bufferCopyRelease) throw new Error("requested buffer transport unavailable");
    if (countOnly) {
      rows = [];
      mechanisms = await countMechanisms(json, path, copyReleaseSelected);
    } else {
      rows = await workloads(owned, lib, json, direct, callbackTarget);
    }
  } finally {
    disposeLib(lib);
  }
  const artifactSha256 = new Bun.CryptoHasher("sha256")
    .update(await Bun.file(path).arrayBuffer())
    .digest("hex");
  const cpu = cpus();
  return {
    mode,
    loader,
    entryMs,
    coldMs,
    stages,
    bufferTransport,
    rows: rows.map((row) => ({ ...row, bufferTransport })),
    mechanisms,
    environment: {
      provenance,
      artifactSha256,
      abiVersion: json.abiVersion,
      exportsHash: json.exportsHash,
      bun: Bun.version,
      revision: Bun.revision,
      os: process.platform,
      release: release(),
      arch: process.arch,
      cpu: cpu[0]?.model,
      logicalCpus: cpu.length,
    },
  };
}
