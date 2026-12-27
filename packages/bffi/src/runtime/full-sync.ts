import { fullLimits, type Contract, type Projection } from "../codegen/full.ts";
import { bindScalar, fullValueCodec, fullWireTags as tag } from "./full-value.ts";
import { WireScratchPool } from "./wire-pool.ts";

type IndexedRow = Projection["rows"][number];
type Failure = IndexedRow["row"]["failure"];
type ValueCodec = ReturnType<typeof fullValueCodec>;
type Reader = ReturnType<ValueCodec["reader"]>;
export type FullSlot = BigUint64Array<ArrayBuffer>;
export type FullPointer = number | bigint | null;

type Slot = FullSlot;
type OutputSlot = Slot & { 0: bigint };

function checkSlot(slot: Slot): asserts slot is OutputSlot {
  if (slot[0] === undefined) throw new TypeError("missing output slot");
}

function outputSlot() {
  const slot = new BigUint64Array(1);
  checkSlot(slot);
  return slot;
}
type Pointer = FullPointer;

type FastCall = (owner: bigint, ...args: (number | bigint)[]) => number;
export interface FullSyncTransport {
  fastGet?: FastCall;
  fastDirect?(index: number): FastCall | undefined;
  pointer(bytes: Uint8Array): Pointer;
  call(
    owner: bigint,
    index: number,
    self: bigint,
    frame: Pointer,
    size: bigint,
    out: Slot,
    err: Slot,
  ): number;
  exclusiveCall?(
    owner: bigint,
    index: number,
    self: bigint,
    frame: Pointer,
    size: bigint,
    admitted: Uint32Array<ArrayBuffer>,
    out: Slot,
    err: Slot,
  ): number;
  batch?(owner: bigint, index: number, frame: Pointer, size: bigint, out: Slot, err: Slot): number;
  direct(index: number): ((owner: bigint, ...args: (bigint | number | Slot)[]) => number) | undefined;
  bufferLength(owner: bigint, ticket: bigint, length: Slot): number;
  bufferCopyRelease(owner: bigint, ticket: bigint, destination: Pointer, capacity: bigint): number;
  bufferFree(owner: bigint, ticket: bigint): number;
  uncertainOutcome(): void;
}

const constructors = (status: number) =>
  [7, 9, 11].includes(status) ? TypeError : [8, 10].includes(status) ? RangeError : Error;

export function fullStatusError<D extends Record<string, unknown> = Record<never, never>>(
  status: number,
  stage: string,
  details?: D,
) {
  const Constructor = constructors(status);
  const message = typeof details?.message === "string" ? details.message : `Native status ${status}`;
  return Object.assign(
    new Constructor(message),
    {
      code: status,
      stage,
      category: "framework",
      detailLevel: details ? "full" : "status",
      detailUnavailable: details === undefined,
    },
    details,
  );
}

export function fullTransportError(stage: string, cause: unknown, outcomeUnknown = false): Error {
  return fullStatusError(19, stage, { message: "Native transport failure", cause, outcomeUnknown });
}

function optional<T>(reader: Reader, path: string, read: () => T): T | undefined {
  if (reader.peek() !== tag.unit) return read();
  reader.tag(tag.unit, path);
  return undefined;
}

function dynamic(reader: Reader, path: string, depth: number): unknown {
  const kind = reader.peek();
  switch (kind) {
    case tag.unit:
      reader.tag(tag.unit, path);
      return undefined;
    case tag.utf8:
      return reader.text(path);
    case tag.bytes:
      return reader.block(tag.bytes, path);
    case tag.bool: {
      reader.tag(tag.bool, path);
      const value = reader.byte(path);
      if (value !== 0 && value !== 1) throw new TypeError(path);
      return value === 1;
    }
    case tag.i32:
      reader.tag(tag.i32, path);
      return reader.view.getInt32(reader.take(4, path), true);
    case tag.i64:
      reader.tag(tag.i64, path);
      return reader.view.getBigInt64(reader.take(8, path), true);
    case tag.u64:
      reader.tag(tag.u64, path);
      return reader.view.getBigUint64(reader.take(8, path), true);
    case tag.f64: {
      reader.tag(tag.f64, path);
      const at = reader.take(8, path);
      const value = reader.view.getFloat64(at, true);
      if (Number.isNaN(value) && reader.view.getBigUint64(at, true) !== 0x7ff8000000000000n)
        throw new TypeError(path);
      return value;
    }
    case tag.record:
    case tag.seq: {
      const count = reader.count(kind, depth, path);
      const children: unknown[] = [];
      for (let i = 0; i < count; i++) children.push(dynamic(reader, `${path}[${i}]`, depth + 1));
      return children;
    }
    default:
      throw new TypeError(path);
  }
}

export function readFullError(
  contract: Pick<Contract, "moduleId" | "types" | "required">,
  codec: ValueCodec,
  bytes: Uint8Array,
  status: number | undefined,
  stage: string,
  failure: Failure,
  nativeStack: boolean,
  parent?: Reader,
  alternateStage?: string,
) {
  try {
    const r = codec.reader(bytes, fullLimits.errorBytes, parent);
    const p = "$.error";
    if (
      r.u32(p) !== 0x52454642 ||
      r.u32(p) !== 2 ||
      r.u32(p) !== bytes.length - 12 ||
      r.count(tag.record, 0, p) !== 10
    )
      throw new TypeError("Invalid E2 envelope");
    r.tag(tag.u64, p + ".code");
    const rawCode = r.view.getBigUint64(r.take(8, p + ".code"), true);
    if (rawCode < 1n || rawCode > 65535n || (status !== undefined && rawCode !== BigInt(status)))
      throw new TypeError("Invalid E2 status");
    const code = Number(rawCode);
    if (code === 14) throw new TypeError("Unexpected pending in E2");
    const category = r.text(p + ".category");
    const errorId = optional(r, p + ".errorId", () => r.text(p + ".errorId"));
    const name = r.text(p + ".name");
    const message = r.text(p + ".message");
    let payload: unknown;
    if (category === "typed") {
      if (failure?.kind !== "family" || failure.id !== errorId || code < 4096)
        throw new TypeError("Invalid E2 family");
      const family = contract.types.find((type) => type.kind === "error" && type.id === errorId);
      const variant =
        family?.kind === "error"
          ? family.variants.find((v) => v.code === code && v.name === name)
          : undefined;
      if (!variant || r.count(tag.record, 1, p + ".payload") !== variant.fields.length)
        throw new TypeError("Invalid E2 variant");
      payload = codec.readFields(variant.fields, r, p + ".payload", 2);
    } else if (category === "converted") {
      if (failure?.kind !== "converted" || errorId !== undefined) throw new TypeError("Invalid converted E2");
      payload = optional(r, p + ".payload", () => {
        if (r.peek() !== tag.record) throw new TypeError("Invalid converted payload");
        return dynamic(r, p + ".payload", 1);
      });
    } else if (category === "framework") {
      if (errorId !== undefined || code > 19 || code === 14) throw new TypeError("Invalid framework E2");
      r.tag(tag.unit, p + ".payload");
    } else {
      throw new TypeError("Invalid E2 category");
    }
    const cause = optional(r, p + ".cause", () => r.text(p + ".cause"));
    const nativeStage = r.text(p + ".stage");
    if (nativeStage !== stage && nativeStage !== alternateStage) throw new TypeError("Invalid E2 stage");
    const stack = optional(r, p + ".nativeStack", () => r.text(p + ".nativeStack"));
    if (stack !== undefined && !contract.required.includes("native-stack"))
      throw new TypeError("Unexpected E2 native stack");
    const diagnostic = optional(r, p + ".diagnostic", () => {
      if (r.count(tag.record, 1, p + ".diagnostic") !== 3) throw new TypeError("Invalid E2 diagnostic");
      const reason = r.text(p + ".diagnostic.reason");
      const path = r.text(p + ".diagnostic.path");
      r.tag(tag.u64, p + ".diagnostic.limit");
      return { reason, path, limit: r.view.getBigUint64(r.take(8, p + ".diagnostic.limit"), true) };
    });
    r.done(p);
    return fullStatusError(code, nativeStage, {
      category,
      message,
      errorId,
      nativeName: name,
      payload,
      cause,
      nativeStack: nativeStack ? stack : undefined,
      diagnostic,
      ...(category === "typed" ? { moduleId: contract.moduleId, variant: name } : {}),
    });
  } catch (cause) {
    throw fullTransportError(stage, cause);
  }
}

export function makeFullSync(
  contract: Contract,
  ffi: FullSyncTransport,
  owner: bigint,
  codec = fullValueCodec(contract),
  nativeStack = false,
  signalUnknown?: () => void,
) {
  type Pair = { out: OutputSlot; err: OutputSlot; admitted?: Uint32Array<ArrayBuffer> };
  const scratch = new WireScratchPool();
  const scratchStats = scratch.observe();
  const rent = <T>(size: number, consume: (bytes: Uint8Array<ArrayBuffer>) => T) =>
    scratch.withBytes(size, consume);
  const frameCopies = { snapshots: 0, snapshotBytes: 0, writes: 0, writeBytes: 0 };
  const stats = {
    slots: 0,
    slotBytes: 0,
    slotDepth: 0,
    peakSlotDepth: 0,
    ffiEntries: 0,
    frames: 0,
    frameBytes: 0,
    copies: 0,
    copyBytes: 0,
    releases: 0,
    bufferAllocations: 0,
    bufferBytes: 0,
    copyReleaseEntries: 0,
    uncertain: 0,
    frameCopies,
  };
  const allocate = (): Pair => {
    stats.slots += 2;
    stats.slotBytes += 16;
    return { out: outputSlot(), err: outputSlot() };
  };
  const primary = allocate();
  let active = false;
  function acquireSlots() {
    const slots = active ? allocate() : primary;
    active = true;
    stats.peakSlotDepth = Math.max(stats.peakSlotDepth, ++stats.slotDepth);
    slots.out[0] = 0n;
    slots.err[0] = 0n;
    return slots;
  }
  function restoreSlots(slots: Pair) {
    active = slots !== primary;
    stats.slotDepth--;
  }
  function withSlots<T>(run: (slots: Pair) => T): T {
    const slots = acquireSlots();
    try {
      return run(slots);
    } finally {
      restoreSlots(slots);
    }
  }
  function transportFailure(stage: string, cause: unknown): never {
    uncertain();
    throw fullTransportError(stage, cause, true);
  }

  function uncertain() {
    stats.uncertain++;
    signalUnknown?.();
    try {
      ffi.uncertainOutcome();
    } catch {
      /* Notification cannot replace the original exception. */
    }
  }

  function entered(stage: string, call: () => number) {
    stats.ffiEntries++;
    try {
      return call();
    } catch (cause) {
      return transportFailure(stage, cause);
    }
  }

  function readBuffer(ticket: bigint, stage: string, maximum: number, slot: OutputSlot, minimum = 0) {
    let primaryError: Error | undefined;
    let release = true;
    try {
      slot[0] = 0n;
      const status = entered(stage, () => ffi.bufferLength(owner, ticket, slot));
      if (status !== 0) {
        if (minimum) {
          release = false;
          return transportFailure(stage, fullStatusError(status, stage));
        }
        throw fullTransportError(stage, fullStatusError(status, stage));
      }
      const length = slot[0];
      if (length < BigInt(minimum) || length > BigInt(maximum))
        throw fullTransportError(stage, "invalid native buffer length");
      const bytes = new Uint8Array(new ArrayBuffer(Number(length)));
      stats.bufferAllocations++;
      stats.bufferBytes += bytes.length;
      const destination = bytes.length ? ffi.pointer(bytes) : null;
      if (bytes.length && !destination) throw fullTransportError(stage, "invalid buffer pointer");
      release = false;
      stats.copyReleaseEntries++;
      const copied = entered(stage, () => ffi.bufferCopyRelease(owner, ticket, destination, length));
      if (copied === 0 || copied === 9 || copied === 10) stats.releases++;
      if (minimum && copied !== 0 && copied !== 9 && copied !== 10)
        return transportFailure(stage, fullStatusError(copied, stage));
      if (copied !== 0) throw fullTransportError(stage, fullStatusError(copied, stage));
      stats.copies++;
      stats.copyBytes += bytes.length;
      return bytes;
    } catch (error) {
      primaryError = error instanceof Error ? error : fullTransportError(stage, error);
    } finally {
      if (release) {
        try {
          const status = entered(stage, () => ffi.bufferFree(owner, ticket));
          if (status !== 0) transportFailure(stage, fullStatusError(status, stage));
          stats.releases++;
        } catch (cleanupError) {
          primaryError = Object.assign(fullTransportError(stage, primaryError, true), { cleanupError });
        }
      }
    }
    throw primaryError;
  }

  function response(
    status: number,
    failure: Failure,
    slots: Pair,
    stage: string,
    transient: boolean,
    maximum: number = fullLimits.wireBytes,
    alternateStage?: string,
  ): bigint | Uint8Array {
    const result = slots.out[0];
    const error = slots.err[0];
    if (status !== 0) {
      if (result !== 0n) {
        uncertain();
        throw fullTransportError(stage, "result on failed call", true);
      }
      if (!error) throw fullStatusError(status, stage);
      throw readFullError(
        contract,
        codec,
        readBuffer(error, stage, fullLimits.errorBytes, slots.out),
        status,
        stage,
        failure,
        nativeStack,
        undefined,
        alternateStage,
      );
    }
    if (error || (transient && !result)) {
      uncertain();
      throw fullTransportError(stage, "invalid success slots", true);
    }
    return transient ? readBuffer(result, stage, maximum, slots.out) : result;
  }

  function start(row: IndexedRow, args: readonly unknown[], self = 0n) {
    const stage = row.row.mode === "task" ? "async.attach" : "sync.call";
    return codec.withArguments(
      row.row.params,
      args,
      rent,
      (input) => {
        const pointer = ffi.pointer(input);
        stats.frames++;
        stats.frameBytes += input.length;
        return withSlots((slots) => {
          const status = entered(stage, () =>
            ffi.call(owner, row.index, self, pointer, BigInt(input.length), slots.out, slots.err),
          );
          const ticket = response(
            status,
            row.row.mode === "task" ? null : row.row.failure,
            slots,
            stage,
            false,
          ) as bigint;
          if (!ticket) throw fullTransportError(stage, "missing delivery ticket");
          return ticket;
        });
      },
      frameCopies,
    );
  }

  function control(
    stage: string,
    invoke: (out: Slot, err: Slot) => number,
    settings?: {
      pending?: boolean;
      buffer?: boolean;
      failure?: Failure;
      alternateStage?: string;
    },
  ) {
    return withSlots((slots) => {
      const status = entered(stage, () => invoke(slots.out, slots.err));
      if (settings?.pending && status === 14) {
        if (slots.out[0] || slots.err[0]) throw fullTransportError(stage, "invalid pending slots", true);
        return { kind: "pending" } as const;
      }
      const result = response(
        status,
        settings?.failure ?? null,
        slots,
        stage,
        false,
        fullLimits.wireBytes,
        settings?.alternateStage,
      ) as bigint;
      return settings?.buffer && result !== 0n
        ? ({ kind: "buffer", bytes: readBuffer(result, stage, fullLimits.wireBytes, slots.out) } as const)
        : ({ kind: "value", value: result } as const);
    });
  }

  function completion(row: IndexedRow, status: number, value: bigint, error: bigint) {
    const stage = "async.reject";
    return withSlots((slots) => {
      slots.out[0] = value;
      slots.err[0] = error;
      const unit = row.row.result.kind === "unit";
      const bytes = response(status, row.row.failure, slots, stage, !unit);
      if (unit) {
        if (bytes !== 0n) throw fullTransportError(stage, "nonzero unit task result");
        return undefined;
      }
      try {
        return codec.decode(row.row.result, bytes as Uint8Array);
      } catch (cause) {
        throw fullTransportError(stage, cause);
      }
    });
  }

  function chunk(row: IndexedRow, bytes: Uint8Array, max: number) {
    const stage = "stream.next";
    try {
      const reader = codec.reader(bytes, fullLimits.wireBytes);
      const path = "$.chunk";
      const count = reader.count(tag.seq, 0, path);
      if (count < 1 || count > max) throw new TypeError("stream chunk count");
      const items: unknown[] = [];
      for (let i = 0; i < count; i++) {
        const kind = reader.byte(path);
        const size = reader.u32(path);
        const at = reader.take(size, path);
        const frame = bytes.subarray(at, at + size);
        if (kind === 0) items.push(codec.decode(row.row.result, frame, reader));
        else if (kind === 1 && row.row.itemFailure) {
          items.push(
            readFullError(
              contract,
              codec,
              frame,
              undefined,
              "stream.item",
              row.row.itemFailure,
              nativeStack,
              reader,
            ),
          );
        } else throw new TypeError("stream item kind");
      }
      reader.done(path);
      return items;
    } catch (cause) {
      throw fullTransportError(stage, cause);
    }
  }

  function frameCall(row: IndexedRow, args: readonly unknown[], self = 0n, onCommit?: () => void) {
    const stage = "sync.call";
    return codec.withArguments(
      row.row.params,
      args,
      rent,
      (input) => {
        const pointer = ffi.pointer(input);
        stats.frames++;
        stats.frameBytes += input.length;
        return withSlots((slots) => {
          let status: number;
          if (row.entry === "exclusive_call") {
            const exclusive = ffi.exclusiveCall;
            if (!exclusive) throw new TypeError("missing exclusive call control");
            if (!slots.admitted) {
              slots.admitted = new Uint32Array(1);
              stats.slots++;
              stats.slotBytes += slots.admitted.byteLength;
            }
            const admitted = slots.admitted;
            admitted[0] = 0;
            status = entered(stage, () =>
              exclusive.call(
                ffi,
                owner,
                row.index,
                self,
                pointer,
                BigInt(input.length),
                admitted,
                slots.out,
                slots.err,
              ),
            );
            if (admitted[0] === 1) onCommit?.();
            else if (admitted[0] !== 0 || status === 0) {
              uncertain();
              throw fullTransportError(stage, "invalid exclusive admission", true);
            }
          } else {
            status = entered(stage, () =>
              ffi.call(owner, row.index, self, pointer, BigInt(input.length), slots.out, slots.err),
            );
          }
          const bytes = response(status, row.row.failure, slots, stage, true) as Uint8Array;
          try {
            return codec.decode(row.row.result, bytes);
          } catch (cause) {
            throw fullTransportError(stage, cause);
          }
        });
      },
      frameCopies,
    );
  }

  function callbackFrame<T>(
    params: IndexedRow["row"]["params"],
    args: readonly unknown[],
    use: (bytes: Uint8Array) => T,
  ) {
    return codec.withArguments(
      params,
      args,
      rent,
      (bytes) => {
        stats.frames++;
        stats.frameBytes += bytes.length;
        return use(bytes);
      },
      frameCopies,
    );
  }

  const stageScalar = "sync.call";
  function allocateReply() {
    const backing = new ArrayBuffer(4120);
    const bytes = new Uint8Array(backing);
    const view = new DataView(backing);
    const length = new BigUint64Array(backing, 0, 1);
    checkSlot(length);
    const pointer = ffi.pointer(bytes);
    if (
      !pointer ||
      (typeof pointer === "number" && !Number.isSafeInteger(pointer)) ||
      BigInt(pointer) <= 0n ||
      BigInt(pointer) % 8n !== 0n
    )
      throw new TypeError("unaligned reply pointer");
    stats.slots++;
    stats.slotBytes += 4120;
    return { backing, bytes, view, pointer, length };
  }
  type Reply = ReturnType<typeof allocateReply>;
  let primaryReply: Reply | undefined;
  let busy = false;
  function bindReply(row: IndexedRow, call: FastCall) {
    const type = row.row.result;
    const repr = type.kind === "scalar" ? type.repr : type.kind === "unit" ? "unit" : "";
    const expected =
      16 + ["unit", "bool", "i8", "i16", "i32", "i64", "u8", "u16", "u32", "u64", "f32", "f64"].indexOf(repr);
    if (expected < 16) throw new TypeError("invalid scalar projection");
    const bad = (): never => {
      throw fullTransportError(stageScalar, "noncanonical scalar reply");
    };
    function decode(view: DataView) {
      if (expected >= 26) {
        const bits = view.getBigUint64(0, true);
        if ((bits & 0x7fffffffffffffffn) > 0x7ff0000000000000n && bits !== 0x7ff8000000000000n) bad();
        const x = view.getFloat64(0, true);
        return expected === 26 && !Object.is(x, Math.fround(x)) ? bad() : x;
      }
      if (expected === 21) return view.getBigInt64(0, true);
      if (expected === 25) return view.getBigUint64(0, true);
      const hi = view.getUint32(4, true);
      if (expected >= 18 && expected <= 20) {
        const x = view.getInt32(0, true);
        if (
          hi !== (x < 0 ? 0xffffffff : 0) ||
          (expected === 18 && (x << 24) >> 24 !== x) ||
          (expected === 19 && (x << 16) >> 16 !== x)
        )
          bad();
        return x;
      }
      const x = view.getUint32(0, true);
      if (hi || (expected === 22 && x > 255) || (expected === 23 && x > 65535)) bad();
      if (expected === 16) return x === 0 ? undefined : bad();
      if (expected === 17) return x <= 1 ? x === 1 : bad();
      return x;
    }
    return (x?: number | bigint, y?: number | bigint) => {
      const reply = busy ? allocateReply() : (primaryReply ??= allocateReply());
      const { backing, view, bytes, pointer } = reply;
      if (
        backing.byteLength !== 4120 ||
        bytes.byteLength !== 4120 ||
        bytes.byteOffset !== 0 ||
        view.byteLength !== 4120 ||
        view.byteOffset !== 0
      )
        throw new TypeError("invalid reply");
      busy = true;
      stats.peakSlotDepth = Math.max(stats.peakSlotDepth, ++stats.slotDepth);
      try {
        bytes.fill(0, 0, 24);
        const status = entered(stageScalar, () =>
          x === undefined
            ? call(owner, pointer, 4120)
            : y === undefined
              ? call(owner, x, pointer, 4120)
              : call(owner, x, y, pointer, 4120),
        );
        const kind = view.getUint32(8, true),
          n = view.getUint32(12, true),
          ticket = view.getBigUint64(16, true);
        if (status === 0 && kind === expected && !ticket && !n) return decode(view);
        if (
          !Number.isInteger(status) ||
          status < 1 ||
          status > 19 ||
          status === 14 ||
          view.getBigUint64(0, true) !== 0n ||
          !(
            (kind === 0 && !n && !ticket) ||
            (kind === 1 && n >= 12 && n <= 4096 && !ticket) ||
            (kind === 2 && !n && ticket)
          )
        ) {
          return transportFailure(stageScalar, "ambiguous scalar reply");
        }
        if (kind === 0) throw fullStatusError(status, stageScalar);
        const detail =
          kind === 1
            ? bytes.subarray(24, 24 + n)
            : readBuffer(ticket, stageScalar, fullLimits.errorBytes, reply.length, 4097);
        let decoded;
        try {
          decoded = readFullError(contract, codec, detail, status, stageScalar, null, nativeStack);
        } catch (cause) {
          throw fullTransportError(
            stageScalar,
            Object.assign(fullStatusError(status, stageScalar), { cause }),
          );
        }
        throw decoded;
      } finally {
        busy = reply !== primaryReply;
        stats.slotDepth--;
      }
    };
  }
  function bindGetter(row: IndexedRow) {
    if (!ffi.fastGet) throw new TypeError("missing scalar getter");
    const read = bindReply(row, ffi.fastGet);
    return (self: bigint) => read(row.index, self);
  }

  function bindDirect(
    row: IndexedRow,
    call: NonNullable<ReturnType<FullSyncTransport["direct"]>>,
    scope?: { enter(): void; leave(): void },
  ) {
    const stage = "sync.call";
    const type = row.row.result;
    const checks = row.row.params.map(({ type: input }, index) => {
      if (input.kind !== "scalar") throw new TypeError("invalid direct projection");
      return bindScalar(input.repr, `$.args[${index}]`);
    });
    const invalidResult = (): never => {
      throw fullTransportError(stage, "noncanonical direct result");
    };
    function decoder(): (result: bigint) => unknown {
      if (type.kind === "unit") return (result) => (result === 0n ? undefined : invalidResult());
      if (type.kind === "scalar") {
        switch (type.repr) {
          case "i64":
            return (result) => BigInt.asIntN(64, result);
          case "u64":
            return (result) => result;
          case "bool":
            return (result) => (result <= 1n ? result === 1n : invalidResult());
          case "u32":
            return (result) => (result <= 0xffffffffn ? Number(result) : invalidResult());
          case "i32":
            return (result) => {
              const signed = BigInt.asIntN(32, result);
              return BigInt.asUintN(64, signed) === result ? Number(signed) : invalidResult();
            };
        }
      }
      return invalidResult;
    }
    const decode = decoder();
    const fast = contract.profile === "fast-1" ? ffi.fastDirect?.(row.index) : undefined;
    if (contract.profile === "fast-1" && !fast) throw new TypeError("missing scalar direct");
    const invoke = fast ? bindReply(row, fast) : undefined;
    const [first, second] = checks;
    if (checks.length > 2) throw new TypeError("invalid direct arity");
    // An extracted method has no [[Construct]] and the first default keeps length zero.
    return {
      direct(a: unknown = undefined, b?: unknown) {
        scope?.enter();
        try {
          if (arguments.length !== checks.length) throw new TypeError("$.args wrong argument count");
          if (invoke) return invoke(first?.(a), second?.(b));
          const slots = acquireSlots();
          try {
            const x = first?.(a),
              y = second?.(b);
            let status: number;
            stats.ffiEntries++;
            try {
              status =
                x === undefined
                  ? call(owner, slots.out, slots.err)
                  : y === undefined
                    ? call(owner, x, slots.out, slots.err)
                    : call(owner, x, y, slots.out, slots.err);
            } catch (cause) {
              return transportFailure(stage, cause);
            }
            return decode(response(status, null, slots, stage, false) as bigint);
          } finally {
            restoreSlots(slots);
          }
        } finally {
          scope?.leave();
        }
      },
    }.direct;
  }

  const invokeBatch = ffi.batch?.bind(ffi);
  function batch(row: IndexedRow, args: readonly unknown[]) {
    if (!row.row.batch || row.classIndex !== null || row.entry !== "call" || !invokeBatch)
      throw new TypeError("invalid batch row");

    const count = args.length;
    const stage = "sync.call";
    return codec.withBatch(
      row.row.params,
      args,
      rent,
      (input) => {
        const pointer = ffi.pointer(input);
        stats.frames++;
        stats.frameBytes += input.length;
        return withSlots((slots) => {
          const status = entered(stage, () =>
            invokeBatch(owner, row.index, pointer, BigInt(input.length), slots.out, slots.err),
          );
          const bytes = response(status, null, slots, stage, true, 34 << 20) as Uint8Array;
          try {
            const r = codec.reader(bytes, 34 << 20);
            const p = "$.batch";
            if (r.count(tag.seq, 0, p) !== count) throw new TypeError("batch response count");
            const result: ({ ok: true; value: unknown } | { ok: false; error: Error })[] = [];
            let stopped = false;
            for (let i = 0; i < count; i++) {
              const kind = r.byte(p);
              const length = r.u32(p);
              const offset = r.take(length, p);
              const frame = bytes.subarray(offset, offset + length);
              if (kind === 0 && !stopped) {
                result.push({ ok: true, value: codec.decode(row.row.result, frame) });
              } else if (kind === 1) {
                const error = readFullError(
                  contract,
                  codec,
                  frame,
                  stopped ? 17 : undefined,
                  stopped ? "batch.skipped" : "batch.item",
                  row.row.failure,
                  nativeStack,
                );
                if (error.diagnostic?.path !== `$.batch[${i}]`) throw new TypeError("batch row path");
                if (stopped && error.category !== "framework") throw new TypeError("invalid skipped row");
                if (error.category === "framework") {
                  const code = error.code;
                  const valid = stopped ? code === 17 : code === 2 || code === 18 || code === 19;
                  if (length > 4096 || !valid) throw new TypeError("invalid compact batch error");
                  stopped = true;
                }
                result.push({ ok: false, error });
              } else {
                throw new TypeError("invalid batch item kind");
              }
            }
            r.done(p);
            return result;
          } catch (cause) {
            throw fullTransportError(stage, cause);
          }
        });
      },
      frameCopies,
    );
  }

  return {
    stats,
    scratchStats,
    start,
    control,
    completion,
    chunk,
    frameCall,
    bindGetter,
    callbackFrame,
    dispose: () => {
      primaryReply = undefined;
      scratch.close();
    },
    bind(
      row: IndexedRow,
      forceFrame = false,
      scope?: { enter(): void; leave(): void },
    ): (...args: unknown[]) => unknown {
      if (row.entry !== "call" || row.classIndex !== null || row.row.mode !== "sync")
        throw new TypeError("expected free sync row");
      if (row.row.route === "direct" && !forceFrame) {
        const call = ffi.direct(row.index);
        if (!call) throw new TypeError("missing direct symbol");
        return bindDirect(row, call, scope);
      }
      return (...args: unknown[]) => frameCall(row, args);
    },
    batch,
  };
}
