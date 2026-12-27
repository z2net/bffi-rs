import { CString, JSCallback, type Pointer } from "bun:ffi";
import type { FullDeliveryTransport, FullTrampoline } from "./full-delivery.ts";
import type { FullCallbackTransport } from "./full-callbacks.ts";

function trampoline(callback: JSCallback): FullTrampoline {
  if (callback.ptr == null) {
    callback.close();
    throw new Error("bun:ffi produced a null trampoline");
  }
  return { pointer: BigInt(callback.ptr), close: () => callback.close() };
}

export const fullTaskTrampoline: NonNullable<FullDeliveryTransport["taskTrampoline"]> = (notify) =>
  trampoline(new JSCallback(notify, { args: ["u64", "u32", "u64", "u64"], returns: "void" }));

export const fullStreamTrampoline: NonNullable<FullDeliveryTransport["streamTrampoline"]> = (notify) =>
  trampoline(new JSCallback(notify, { args: ["u64"], returns: "void" }));

export const fullCallbackTrampoline: NonNullable<FullCallbackTransport["trampoline"]> = (
  signature,
  callback,
) =>
  trampoline(
    new JSCallback(callback, {
      args: signature.args.map((slot) => slot.ffi),
      returns: signature.result.ffi === "cstring" ? "ptr" : signature.result.ffi,
    }),
  );

export const fullReadCString: NonNullable<FullCallbackTransport["cstring"]> = (value) => {
  if (typeof value === "number" && value !== 0) return new CString(value as Pointer).toString();
  if (typeof value === "string") return value;
  if (value instanceof CString) return (value as CString).toString();
  throw new TypeError("invalid callback cstring");
};
