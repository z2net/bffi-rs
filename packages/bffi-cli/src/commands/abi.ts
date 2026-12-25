import { findProjectRoot, loadConfigFile, selectAbi, type Abi } from "@z2net/bffi";
import type { ParsedArgs } from "#cli/args.ts";
import { dirname, resolve } from "node:path";

export function parseAbi(value: string | true | undefined): Abi | undefined {
  if (value === undefined) return undefined;
  if (value === "1") return 1;
  if (value === "2") return 2;
  throw new TypeError("expected --abi 1 or --abi 2");
}

export function abiFlag(args: ParsedArgs): Abi | undefined {
  return parseAbi(args.flags.abi);
}

export async function projectAbi(input: string, requested: Abi | undefined) {
  const root = await findProjectRoot(dirname(resolve(input)));
  const config = root === undefined ? undefined : await loadConfigFile(root);
  return { abi: selectAbi(requested, config?.abi), config, root };
}

/** B's accepted workspace minimum. Keep this distribution value in sync with Cargo metadata. */
export const MIN_RUST_VERSION = "1.88.0";
