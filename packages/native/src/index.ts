/**
 * The `@z2net/bffi-native` entry: resolves the prebuilt binary of
 * the RUNNING platform (installed as an optional dependency of the
 * main package, napi-rs style) and opens it through the
 * `@z2net/bffi` typed loader.
 *
 * An explicit `libraryPath` overrides the resolution (useful for
 * tests and locally built artifacts).
 */
import { resolvePlatformBinary } from "@z2net/bffi";

import { load, type Api } from "./api.gen.ts";

export type { Api };

interface NativeOptions {
  libc?: "auto" | "glibc" | "musl";
}

/** Opens the prebuilt native library and returns the typed API.
 * Async because the resolution verifies the platform package's
 * integrity digest (`Bun.file` readers are async). */
export async function createNative(libraryPath?: string, options: NativeOptions = {}): Promise<Api> {
  // The platform package is our optional dependency, even when the
  // application starts outside the project that installed us.
  const path =
    libraryPath ??
    (await resolvePlatformBinary("@z2net/bffi-native", {
      abi: 2,
      binary: "bffi_native",
      from: import.meta.dir,
      ...(options.libc === undefined ? {} : { libc: options.libc }),
    }));
  return load(path);
}
