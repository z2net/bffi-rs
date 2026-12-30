import mixed from "./full-1/mixed.json" with { type: "json" };
import { toArrayBuffer } from "bun:ffi";

export const fullSource = mixed.source;

export function mockFullImage(mode: "valid" | "mismatch" | "missing-direct" = "valid") {
  const counters = { dlopen: 0, probe: 0, open: 0, direct: 0, frame: 0, imageClose: 0 };
  const probe = Uint8Array.from(Buffer.from(mixed.probe, "hex"));
  if (mode === "mismatch") probe[20] = 1;
  return {
    counters,
    dlopen(_path: unknown, declarations: Record<string, unknown>) {
      counters.dlopen++;
      const symbols = Object.fromEntries(Object.keys(declarations).map((symbol) => [symbol, () => 0]));
      Object.assign(symbols, {
        bffi_contract_probe_v2(pointer: Parameters<typeof toArrayBuffer>[0], length: number) {
          counters.probe++;
          new Uint8Array(toArrayBuffer(pointer, 0, length)).set(probe);
          return 0;
        },
        bffi_full1_open(_limit: number, out: BigUint64Array) {
          counters.open++;
          out[0] = 1n;
          return 0;
        },
        bffi_full1_close(_owner: bigint, out: BigUint64Array) {
          out[0] = 1n;
          return 0;
        },
        bffi_full1_call() {
          counters.frame++;
          throw new Error("unexpected framed call");
        },
        bffi_full1_direct_0(_owner: bigint, a: number, b: number, out: BigUint64Array) {
          counters.direct++;
          out[0] = BigInt(a + b);
          return 0;
        },
      });
      if (mode === "missing-direct") delete symbols.bffi_full1_direct_0;
      return {
        symbols,
        close() {
          counters.imageClose++;
        },
      };
    },
  };
}
