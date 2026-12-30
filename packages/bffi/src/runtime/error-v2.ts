import { readPayload, Budget } from "./typed-v2.ts";
import { isTyped, type RuntimeContract } from "#bffi/codegen/runtime-v2.ts";

type Binding = RuntimeContract["functions"][number];
import { NativeErrorV2, type Category, type Stage } from "./native-error-v2.ts";
export { NativeErrorV2, type Stage };
export const errorLimit = 1 << 20;
export function transport(m: RuntimeContract, reason: string, code = 19): never {
  throw new NativeErrorV2(
    m.moduleId,
    code,
    "wire.decode",
    "transport",
    code === 7 ? "InvalidUtf8" : "TransportError",
    reason,
  );
}
function categoryFor(code: number): Category {
  switch (code) {
    case 15:
      return "timeout";
    case 17:
      return "cancelled";
    case 18:
      return "resource";
    case 19:
      return "transport";
    default:
      return code >= 4096 ? "typed" : "framework";
  }
}
export function unavailable(m: RuntimeContract, status: number, stage: Stage) {
  return new NativeErrorV2(
    m.moduleId,
    status,
    stage,
    status >= 4096 ? "transport" : categoryFor(status),
    "DetailUnavailable",
    "native error details unavailable",
    undefined,
    undefined,
    undefined,
    undefined,
    true,
  );
}

// Closed E1 envelope. Only declared payload fields enter the bounded typed reader.
class Frame {
  private offset = 0;
  private view: DataView;
  constructor(
    readonly m: RuntimeContract,
    readonly bytes: Uint8Array,
    readonly fn?: Binding,
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  take(n: number) {
    const at = this.offset;
    if (n > this.bytes.length - at) transport(this.m, "invalid frame length");
    this.offset += n;
    return at;
  }
  byte() {
    return this.view.getUint8(this.take(1));
  }
  word() {
    return this.view.getUint32(this.take(4), true);
  }
  check(ok: boolean) {
    if (!ok) transport(this.m, "invalid frame structure");
  }
  tag(n: number) {
    this.check(this.byte() === n);
  }
  record(n: number) {
    this.tag(7);
    this.check(this.word() === n);
  }
  unit() {
    if (this.bytes[this.offset] !== 0) return false;
    this.offset++;
    return true;
  }
  end() {
    this.check(this.offset === this.bytes.length);
  }
  text() {
    this.tag(5);
    const n = this.word(),
      at = this.take(n);
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        this.bytes.subarray(at, at + n),
      );
    } catch {
      return transport(this.m, "invalid UTF-8", 7);
    }
  }
  bigint() {
    this.tag(10);
    return this.view.getBigUint64(this.take(8), true);
  }
  value() {
    this.tag(3);
    const n = this.view.getFloat64(this.take(8), true);
    this.check(Number.isInteger(n) && n >= 0 && n <= 0xffffffff && !Object.is(n, -0));
    this.end();
    return n;
  }
  error(allowed: readonly Stage[], status?: number, budget?: Budget) {
    this.check(
      this.bytes.length <= errorLimit &&
        this.word() === 0x52454642 &&
        this.word() === 1 &&
        this.word() === this.bytes.length - 12,
    );
    this.record(10);
    this.tag(1);
    const code = this.word();
    this.check(
      (status === undefined || status === code) &&
        ((code >= 1 && code <= 19 && code !== 14) || (code >= 4096 && code <= 65535)),
    );
    const kind = categoryFor(code);
    this.check(this.text() === kind);
    const id = this.unit() ? undefined : this.text();
    const name = this.text(),
      message = this.text();
    let payload: unknown[] | undefined;
    if (kind === "typed") {
      const family = this.m.types.find((t) => t.id === id);
      if (!family || family.kind !== "error") return transport(this.m, "unexpected typed family");
      const variant = family.variants.find(
        (v) => "code" in v && "name" in v && v.code === code && v.name === name,
      );
      if (!variant) return transport(this.m, "invalid error binding");
      if (variant.fields.length) {
        this.record(variant.fields.length);
        if (isTyped(this.m)) {
          try {
            const value = readPayload(
              this.m,
              this.bytes.subarray(this.offset),
              variant.fields,
              allowed[0] === "stream.item",
              budget,
            );
            this.take(value.consumed);
            payload = value.payload;
          } catch {
            return transport(this.m, "invalid typed payload");
          }
        } else payload = variant.fields.map(() => this.bigint());
      } else {
        // A unit variant still spends the E1 envelope allowance.
        this.tag(0);
        if (budget) for (let i = 0; i < 13; i++) budget.node("$.error");
      }
    } else {
      this.check(id === undefined);
      this.tag(0);
    }
    let cause: Error | undefined;
    if (!this.unit()) {
      this.record(2);
      const causeName = this.unit() ? undefined : this.text();
      cause = new Error(this.text());
      if (causeName !== undefined) cause.name = causeName;
    }
    const stage = this.text() as Stage;
    this.check(allowed.includes(stage));
    if (kind === "typed" && isTyped(this.m)) {
      const ids = stage === "stream.item" ? this.fn?.itemFailures : this.fn?.failures;
      this.check(id !== undefined && ids?.[0] === id);
    }
    if (stage === "stream.item" && kind !== "typed") transport(this.m, "unexpected stream error item");
    if (
      kind === "typed" &&
      stage !== "sync.call" &&
      stage !== "async.reject" &&
      stage !== "stream.producer" &&
      stage !== "stream.item"
    )
      transport(this.m, "unexpected typed error channel");
    this.tag(0); // no native-stack capability in this subset
    let diagnostic: NativeErrorV2["diagnostic"];
    if (code === 18) {
      this.record(4);
      const reason = this.text(),
        path = this.text(),
        limit = this.bigint();
      const limits = new Map([
        ["bytes", 64 << 20],
        ["depth", 64],
        ["nodes", 1 << 20],
        ["children", 1 << 18],
      ]);
      this.check(
        reason === "error-bytes"
          ? path === "$.error" && limit === BigInt(errorLimit)
          : isTyped(this.m) &&
              limits.get(reason) === Number(limit) &&
              /^\$\.(params|result|error)(\.[A-Za-z0-9_]+|\[\d+\])*$/.test(path),
      );
      diagnostic = { reason, path, limit, observed: this.unit() ? undefined : this.bigint() };
    } else this.tag(0);
    this.end();
    return new NativeErrorV2(
      this.m.moduleId,
      code,
      stage,
      kind,
      name,
      message,
      id,
      payload,
      cause,
      diagnostic,
    );
  }
  chunk(max: number, decode?: ItemDecoder) {
    this.tag(8);
    const count = this.word();
    this.check(count >= 1 && count <= max && max <= 1024);
    const budget = new Budget(this.m.moduleId, undefined, "wire.decode");
    budget.charge(this.bytes.length, "$.result");
    budget.node("$.result");
    budget.enter(1, count, "$.result");
    const items: unknown[] = [];
    for (let i = 0; i < count; i++) {
      const kind = this.byte();
      this.check(kind === 0 || kind === 1);
      const n = this.word(),
        at = this.take(n);
      const item = new Frame(this.m, this.bytes.subarray(at, at + n), this.fn);
      if (kind === 1) items.push(item.error(["stream.item"], undefined, budget));
      else if (!decode) items.push(item.value());
      else {
        try {
          items.push(decode(item.bytes, budget));
        } catch (e) {
          if (e instanceof NativeErrorV2) throw e;
          return transport(this.m, "invalid stream item");
        }
      }
    }
    this.end();
    return items;
  }
}
export function decodeFailure(m: RuntimeContract, b: Uint8Array, status: number, stage: Stage, fn?: Binding) {
  return new Frame(m, b, fn).error(stage === "stream.next" ? [stage, "stream.producer"] : [stage], status);
}
export function decodeSuccess(m: RuntimeContract, b: Uint8Array) {
  return new Frame(m, b).value();
}
export type ItemDecoder = (bytes: Uint8Array, budget: Budget) => unknown;
export function decodeChunk(
  m: RuntimeContract,
  b: Uint8Array,
  max: number,
  fn?: Binding,
  decode?: ItemDecoder,
) {
  return new Frame(m, b, fn).chunk(max, decode);
}
