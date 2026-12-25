/** Inspection is metadata-driven. Only an explicit library path runs native code. */
import { canonModule } from "#bffi/codegen/canonical.ts";
import { SchemaValidationError } from "#bffi/codegen/schema.ts";
import { initializeLib, resolveFeatures } from "#bffi/loader/api.ts";
import { BFFI_ABI_VERSION, buildDeclarations, type ModuleJson } from "#bffi/loader/loader.ts";
import { disposeLib } from "#bffi/runtime/dispose.ts";
import { compareContracts, type Change } from "./comparison.ts";

export interface InspectOptions {
  /** Second local JSON file, compared from first to second. Both are validated before native loading. */
  compare?: string;
  /** Explicit trust decision. Load this local cdylib against the FIRST manifest only.
   * Native code runs in this process and can stay mapped. No path is inferred. */
  library?: string;
}

type Manifest = Required<Omit<ModuleJson, "exportsHash">> & Pick<ModuleJson, "exportsHash">;

export interface Inspection {
  /** Report format, independent of manifest.bffi (the loader schema). */
  version: 1;
  /** First canonical schema including ordered TS types, transports, slots and docs. */
  manifest: Manifest;
  /** Selected loader groups, not a symbol scan. Callbacks are not inferred from v1. */
  features: ReturnType<typeof resolveFeatures> & { runtime: boolean; callbacks: boolean };
  /** Exact bun:ffi signatures by C name, including builtins, receivers and out pointers. */
  declarations: ReturnType<typeof buildDeclarations>;
  /** Schema v1 has no Rust source signatures. */
  rustSignatures: null;
  /** First manifest expectations. Legacy defaults are ABI 1 and no hash. */
  expected: { abiVersion: number; exportsHash: string | null };
  /** ABI supported by this loader, never an observation of a binary. */
  runtimeAbiVersion: typeof BFFI_ABI_VERSION;
  /** Unchecked means static. A successful handshake confirms ABI and, when supplied, hash.
   * Mismatch or loading failure rejects inspect() with a staged error and original cause. */
  libraryCheck: "unchecked" | "abi-only" | "abi-and-hash";
  /** Null without compare. Equality includes documentation and declaration order.
   * changes retains v1 text, structuredChanges carries the same entries sorted by path. */
  comparison: null | { equal: boolean; changes: string[]; structuredChanges: Change[] };
}

type Stage =
  | "read"
  | "parse"
  | "schema-version"
  | "missing-field"
  | "schema"
  | "abi"
  | "compare"
  | "library"
  | "mismatch";

function failure(stage: Stage, path: string, cause: unknown) {
  const reason = stage === "parse" ? "invalid JSON (check syntax and encoding)" : String(cause);
  return Object.assign(new Error(`[${stage}] ${path}: ${reason}`, { cause }), { stage, path });
}

async function localFile(path: string): Promise<string> {
  if (!path || /^[a-z][a-z0-9+.-]*:\/\//i.test(path) || path.includes("\0")) {
    throw new Error("expected a local file path");
  }
  const absolute = Bun.fileURLToPath(Bun.pathToFileURL(path));
  if (!(await Bun.file(absolute).stat()).isFile()) throw new Error(`expected a regular file: ${absolute}`);
  return absolute;
}

// Categorize the first validator diagnostic without maintaining a second schema.
function schemaStage(raw: unknown, cause: unknown): Stage {
  if (!(cause instanceof SchemaValidationError)) return "abi";
  const path = cause.issues[0]?.path ?? "$";
  let value = raw;
  for (const key of path.slice(1).match(/\w+/g) ?? []) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return "missing-field";
    value = Reflect.get(value, key);
  }
  if (path === "$.bffi") return "schema-version";
  return /\.(abi|ts|out)$/.test(path) ? "abi" : "schema";
}

async function readManifest(path: string) {
  let source: string;
  try {
    source = await Bun.file(await localFile(path)).text();
  } catch (cause) {
    throw failure("read", path, cause);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch (cause) {
    throw failure("parse", path, cause);
  }
  try {
    const manifest = canonModule(raw) as unknown as Manifest;
    const features = { runtime: true, callbacks: false, ...resolveFeatures(manifest) };
    const declarations = buildDeclarations(manifest, features);
    return { manifest, features, declarations };
  } catch (cause) {
    throw failure(schemaStage(raw, cause), path, cause);
  }
}

async function verify(manifest: Manifest, library: string): Promise<Inspection["libraryCheck"]> {
  if (manifest.abiVersion !== BFFI_ABI_VERSION) {
    throw failure(
      "mismatch",
      library,
      `ABI version mismatch: manifest ${manifest.abiVersion}, runtime ${BFFI_ABI_VERSION} (binary unchecked)`,
    );
  }
  try {
    const lib = initializeLib(manifest, await localFile(library));
    disposeLib(lib);
    return manifest.exportsHash === undefined ? "abi-only" : "abi-and-hash";
  } catch (cause) {
    // initializeLib wraps the loader's original handshake diagnostic.
    const inner = cause instanceof Error ? cause.cause : undefined;
    const mismatch = inner instanceof Error && /^(ABI version|exports hash) mismatch:/.test(inner.message);
    throw failure(mismatch ? "mismatch" : "library", library, cause);
  }
}

export async function inspect(path: string, options: InspectOptions = {}): Promise<Inspection> {
  const library = Object.hasOwn(options, "library") ? options.library : undefined;
  const compare = Object.hasOwn(options, "compare") ? options.compare : undefined;
  const metadata = await readManifest(path);
  const { manifest } = metadata;
  let comparison: Inspection["comparison"] = null;
  if (compare !== undefined) {
    const other = await readManifest(compare);
    try {
      comparison = compareContracts(metadata, other);
    } catch (cause) {
      throw failure("compare", `${path} -> ${compare}`, cause);
    }
  }
  const expected = { abiVersion: manifest.abiVersion, exportsHash: manifest.exportsHash ?? null };
  const libraryCheck = library === undefined ? "unchecked" : await verify(manifest, library);
  return {
    version: 1,
    ...metadata,
    rustSignatures: null,
    expected,
    runtimeAbiVersion: BFFI_ABI_VERSION,
    libraryCheck,
    comparison,
  };
}

export { inspectContract, type FullInspection, type InspectContractOptions } from "./full.ts";
